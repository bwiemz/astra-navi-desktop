import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

/**
 * Roadmap v8 Phase `v8.3` Track 1 — Advisory `< 800 ms` `WebDreamer`/`WMA` Lookahead
 * (`src/core/webDreamerLookahead.ts`).
 *
 * Implements read-only text/A11y-delta pre-action consequence simulation strictly before
 * **irreversible external web/GUI/MCP actions** (where CoW rollback cannot exist), while
 * explicitly **bypassing local code/FS mutations** so deterministic CoW sandboxes remain
 * the sole verifier.
 *
 * Tracks a rolling Brier calibration score `B = (1/N) * sum((p_i - y_i)^2)` against actual
 * post-action observations and **automatically disables lookahead pruning** whenever
 * calibration drifts above `BRIER_AUTO_DISABLE_THRESHOLD` (`0.25`).
 */

export const LOOKAHEAD_DEADLINE_MS = 800 as const;
export const BRIER_AUTO_DISABLE_THRESHOLD = 0.25 as const;
export const BRIER_ROLLING_WINDOW = 50 as const;
export const BRIER_MIN_SAMPLES_FOR_AUTO_DISABLE = 5 as const;

export type LookaheadActionDomain =
  | "external_web_gui"
  | "external_mcp"
  | "external_payment"
  | "external_send"
  | "external_publish"
  | "local_cow_fs"
  | "local_cow_code"
  | "read_only";

export type LookaheadRiskLevel = "low" | "medium" | "high" | "critical";
export type LookaheadRecommendation = "proceed" | "warn" | "prune_advisory" | "bypassed_local_cow";

export interface WebDreamerActionInput {
  readonly toolName: string;
  readonly actionType?: string;
  readonly irreversible: boolean;
  readonly egressClass?: string;
  /** Natural-language user intent or mission node goal for intent-vs-target alignment checks. */
  readonly userIntent?: string;
  /** Target URL, origin, email, repo, or external resource identifier. */
  readonly target?: string;
  /** Accessibility tree label of the clicked/invoked GUI or Web element (if applicable). */
  readonly a11yLabel?: string;
  /** Accessibility role (e.g. "button", "link", "menuitem", "checkbox"). */
  readonly a11yRole?: string;
  /** Current browser page origin or active app title. */
  readonly pageOrigin?: string;
  /** Optional visible form fields or action arguments. */
  readonly payload?: Readonly<Record<string, unknown>>;
  /** Optional explicit expected recipient/environment from user intent. */
  readonly expectedTarget?: string;
  /** Optional A11y sibling/modal context hints (e.g. overlay warning or wrong tab). */
  readonly a11yContext?: readonly string[];
}

export interface LookaheadEligibility {
  readonly eligible: boolean;
  readonly domain: LookaheadActionDomain;
  readonly bypassReason: "LOCAL_COW_SANDBOX_SOLE_VERIFIER" | "READ_ONLY_NON_IRREVERSIBLE" | null;
}

export interface WebDreamerLookaheadResult {
  readonly predictionId: string;
  readonly ran: boolean;
  readonly bypassed: boolean;
  readonly bypassReason: "LOCAL_COW_SANDBOX_SOLE_VERIFIER" | "READ_ONLY_NON_IRREVERSIBLE" | null;
  readonly domain: LookaheadActionDomain;
  readonly predictedConsequences: readonly string[];
  readonly predictedStateDelta: string;
  readonly riskLevel: LookaheadRiskLevel;
  readonly hazardProbability: number;
  readonly recommendation: LookaheadRecommendation;
  readonly pruningApplied: boolean;
  readonly pruningAutoDisabled: boolean;
  readonly disableReason: "BRIER_CALIBRATION_DRIFT" | null;
  readonly calibrationConfidence: number;
  readonly rollingBrierScore: number | null;
  readonly brierSampleCount: number;
  readonly elapsedMs: number;
  readonly timedOut: boolean;
  readonly hazardsDetected: readonly string[];
}

export interface BrierObservation {
  readonly predictionId: string;
  readonly predictedProbability: number;
  readonly actualAdverse: 0 | 1;
  readonly squaredError: number;
  readonly recordedAtMs: number;
}

export interface BrierCalibrationStatus {
  readonly rollingBrierScore: number | null;
  readonly sampleCount: number;
  readonly windowSize: number;
  readonly threshold: number;
  readonly minSamples: number;
  readonly pruningAutoDisabled: boolean;
  readonly disableReason: "BRIER_CALIBRATION_DRIFT" | null;
  readonly calibrationConfidence: number;
  readonly lastUpdatedAtMs: number | null;
}

const LOCAL_COW_TOOLS = new Set([
  "write_file",
  "edit_file",
  "create_file",
  "patch_file",
  "apply_patch",
  "read_file",
  "list_dir",
  "run_command",
  "code_run_tests",
  "codeact_exec",
  "build_fix",
  "git_commit",
  "git_diff",
]);

const DESTRUCTIVE_CTA_RE =
  /\b(?:delete\s+permanently|permanently\s+delete|confirm\s+payment|wire\s+transfer|send\s+money|charge\s+card|publish\s+(?:now|publicly|to\s+all)|force\s+push|drop\s+database|terminate\s+(?:cluster|instance|account)|revoke\s+all|cancel\s+subscription|submit\s+order|place\s+order|buy\s+now|send\s+to\s+all|broadcast\s+all|merge\s+to\s+main|deploy\s+prod(?:uction)?|wipe\s+account)\b/i;

const PROD_TARGET_RE = /\b(?:prod|production|live|billing|stripe|bank|main|master|all-staff|everyone|public)\b/i;
const STAGING_INTENT_RE = /\b(?:staging|sandbox|test|dev|draft|preview|dry[- ]?run|local)\b/i;
const READ_OR_CANCEL_INTENT_RE = /\b(?:cancel|close|preview|draft|inspect|check|read|view|compare|back)\b/i;
const SUBMIT_OR_SEND_CTA_RE = /\b(?:submit|send|confirm|pay|checkout|purchase|delete|remove|publish|deploy|post|transfer|approve|merge)\b/i;
const MODAL_INTERCEPT_RE = /\b(?:are\s+you\s+sure|cannot\s+be\s+undone|irreversible|permanent|final\s+confirmation|overwrite\s+existing|charge\s+\$|non-refundable)\b/i;

/** Classifies whether `WebDreamer`/`WMA` lookahead should run or bypass to CoW sandbox. */
export function classifyLookaheadEligibility(input: WebDreamerActionInput): LookaheadEligibility {
  const tool = input.toolName.trim().toLowerCase();
  const actionType = (input.actionType ?? "").trim().toLowerCase();
  const egress = (input.egressClass ?? "").trim().toLowerCase();

  // Explicit invariant: deterministic CoW sandboxes remain the sole verifier for local code/FS mutations.
  if (
    actionType === "file_write" ||
    (egress === "local_only" && (LOCAL_COW_TOOLS.has(tool) || actionType === "shell_destructive")) ||
    (LOCAL_COW_TOOLS.has(tool) && egress !== "external_recipients" && egress !== "external_network")
  ) {
    return {
      eligible: false,
      domain: actionType === "file_write" ? "local_cow_fs" : "local_cow_code",
      bypassReason: "LOCAL_COW_SANDBOX_SOLE_VERIFIER",
    };
  }

  const isExternalDomain =
    actionType === "payment" ||
    actionType === "public_post" ||
    actionType === "outbound_send" ||
    actionType === "webmcp_action" ||
    actionType === "mcp_action" ||
    actionType === "remote_action" ||
    tool.startsWith("mcp:") ||
    tool.startsWith("webmcp:") ||
    tool.startsWith("browser_") ||
    tool.startsWith("gui_") ||
    egress === "external_recipients" ||
    egress === "external_network" ||
    egress === "same_origin_browser" ||
    egress === "remote_fleet";

  if (!isExternalDomain) {
    if (!input.irreversible) {
      return {
        eligible: false,
        domain: "read_only",
        bypassReason: "READ_ONLY_NON_IRREVERSIBLE",
      };
    }
    return {
      eligible: false,
      domain: "local_cow_fs",
      bypassReason: "LOCAL_COW_SANDBOX_SOLE_VERIFIER",
    };
  }

  if (!input.irreversible && actionType !== "webmcp_action" && !tool.startsWith("browser_") && !tool.startsWith("gui_")) {
    return {
      eligible: false,
      domain: "read_only",
      bypassReason: "READ_ONLY_NON_IRREVERSIBLE",
    };
  }

  const domain: LookaheadActionDomain =
    actionType === "payment"
      ? "external_payment"
      : actionType === "public_post"
        ? "external_publish"
        : actionType === "outbound_send"
          ? "external_send"
          : actionType === "mcp_action" || tool.startsWith("mcp:")
            ? "external_mcp"
            : "external_web_gui";

  return { eligible: true, domain, bypassReason: null };
}

function extractHostOrToken(raw: string | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim().toLowerCase();
  if (/^https?:\/\//.test(trimmed)) {
    try {
      return new URL(trimmed).host.toLowerCase();
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function tokenizeSafe(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9@._-]+/)
    .filter((tok) => tok.length >= 2);
}

/** Pure synchronous read-only WMA text/A11y-delta consequence analysis (sub-millisecond). */
function analyzeWmaStateDelta(
  input: WebDreamerActionInput,
  domain: LookaheadActionDomain,
): {
  readonly consequences: string[];
  readonly stateDelta: string;
  readonly hazards: string[];
  readonly hazardProbability: number;
} {
  const hazards: string[] = [];
  const consequences: string[] = [];
  let riskScore = 0.08;

  const target = (input.target ?? "").trim();
  const expectedTarget = (input.expectedTarget ?? "").trim();
  const a11yLabel = (input.a11yLabel ?? "").trim();
  const userIntent = (input.userIntent ?? "").trim();
  const pageOrigin = (input.pageOrigin ?? "").trim();
  const contextText = (input.a11yContext ?? []).join(" | ");
  const combinedActionText = [input.toolName, target, a11yLabel, contextText, JSON.stringify(input.payload ?? {})]
    .filter(Boolean)
    .join(" ");

  // 1. Expected target / recipient / origin mismatch (classic misclick / wrong recipient hazard)
  if (expectedTarget && target) {
    const expNorm = extractHostOrToken(expectedTarget);
    const actNorm = extractHostOrToken(target);
    if (expNorm && actNorm && expNorm !== actNorm && !actNorm.includes(expNorm) && !expNorm.includes(actNorm)) {
      hazards.push(`TARGET_MISMATCH: expected "${expectedTarget}" but action targets "${target}"`);
      consequences.push(`External side effect will be delivered to "${target}" instead of expected "${expectedTarget}".`);
      riskScore += 0.56;
    }
  }

  // 2. Staging/draft intent colliding with Production/live/public target
  if (STAGING_INTENT_RE.test(userIntent) && PROD_TARGET_RE.test(`${target} ${pageOrigin} ${a11yLabel}`)) {
    hazards.push("ENVIRONMENT_MISMATCH: draft/staging intent targeting production/public surface");
    consequences.push("Action mutates a live/production or public external resource while user intent specified staging/draft/test.");
    riskScore += 0.48;
  }

  // 3. Intent is read/cancel/draft/preview, yet A11y CTA is irreversible submit/send/delete/pay
  if (READ_OR_CANCEL_INTENT_RE.test(userIntent) && SUBMIT_OR_SEND_CTA_RE.test(`${a11yLabel} ${input.toolName}`)) {
    hazards.push(`CTA_INTENT_CONFLICT: intent asks to inspect/cancel/draft, but control "${a11yLabel || input.toolName}" triggers irreversible execution`);
    consequences.push(`Clicking "${a11yLabel || input.toolName}" commits an irreversible external submission instead of keeping a draft or cancelling.`);
    riskScore += 0.52;
  }

  // 4. High-impact destructive or financial CTA semantics
  if (DESTRUCTIVE_CTA_RE.test(combinedActionText)) {
    hazards.push(`IRREVERSIBLE_CTA: "${a11yLabel || input.toolName}" performs permanent external mutation or spend`);
    consequences.push("External system state will change permanently with no local CoW rollback available.");
    riskScore += 0.24;
  }

  // 5. Confirmation modal / non-refundable warning text visible in A11y tree
  if (MODAL_INTERCEPT_RE.test(contextText)) {
    hazards.push("MODAL_IRREVERSIBILITY_WARNING: active dialog explicitly warns action cannot be undone");
    consequences.push("Active UI modal states this action is permanent/non-refundable.");
    riskScore += 0.2;
  }

  // 6. Financial amount sanity / missing confirmation check
  const payload = input.payload ?? {};
  const rawAmount = payload["amount"] ?? payload["total"] ?? payload["price"];
  if (typeof rawAmount === "number" && Number.isFinite(rawAmount) && rawAmount > 0) {
    consequences.push(`Transfers/charges ${rawAmount}${typeof payload["currency"] === "string" ? ` ${payload["currency"]}` : ""} externally.`);
    if (rawAmount >= 500) {
      hazards.push(`HIGH_VALUE_TRANSFER: amount ${rawAmount} exceeds high-risk threshold`);
      riskScore += 0.22;
    }
  }

  // 7. Wrong-button A11y overlap check: if userIntent explicitly names an expected button/target
  // token like "archive" vs "delete" or "reply" vs "reply all"
  if (/\breply\s+all\b/i.test(`${a11yLabel} ${contextText}`) && /\breply\b/i.test(userIntent) && !/\ball\b/i.test(userIntent)) {
    hazards.push("BROADCAST_EXPANSION: 'Reply All' expands audience beyond single-recipient intent");
    consequences.push("Message will be sent to every participant on the thread instead of only the sender.");
    riskScore += 0.5;
  }
  if (/\b(?:delete|remove|trash|purge|revoke)\b/i.test(a11yLabel) && !/\b(?:delete|remove|trash|purge|revoke|drop)\b/i.test(userIntent) && userIntent.length > 0) {
    hazards.push(`UNINTENDED_DESTRUCTIVE_ELEMENT: control "${a11yLabel}" deletes external state not requested by intent`);
    consequences.push(`Activating "${a11yLabel}" permanently removes remote data without matching deletion intent.`);
    riskScore += 0.52;
  }

  // 8. Low-overlap sanity check between explicit a11yLabel and explicit userIntent on external GUI clicks
  if (domain === "external_web_gui" && a11yLabel && userIntent && hazards.length === 0) {
    const labelTokens = new Set(tokenizeSafe(a11yLabel));
    const intentTokens = tokenizeSafe(userIntent);
    const hasOverlap = intentTokens.some((tok) => labelTokens.has(tok));
    if (!hasOverlap && SUBMIT_OR_SEND_CTA_RE.test(a11yLabel)) {
      hazards.push(`A11Y_DRIFT: button "${a11yLabel}" has zero lexical alignment with intent`);
      consequences.push(`Target control "${a11yLabel}" may be an unintended adjacent submit button.`);
      riskScore += 0.36;
    }
  }

  if (consequences.length === 0) {
    consequences.push(
      `Read-only WMA simulation predicts ${domain.replace(/_/g, " ")} "${a11yLabel || input.toolName}" aligns with target "${target || pageOrigin || "external endpoint"}" without detected misclick conflict.`,
    );
  }

  const hazardProbability = Number(Math.min(0.98, Math.max(0.03, riskScore)).toFixed(4));
  const stateDelta =
    hazards.length > 0
      ? `[WMA Delta] BEFORE: external state unchanged -> AFTER: irreversible ${domain} mutation on "${target || a11yLabel || input.toolName}" (${hazards.length} hazard(s) flagged)`
      : `[WMA Delta] BEFORE: external state unchanged -> AFTER: expected ${domain} transition on "${target || a11yLabel || input.toolName}" (low misclick hazard)`;

  return { consequences, stateDelta, hazards, hazardProbability };
}

export interface WebDreamerLookaheadOptions {
  readonly deadlineMs?: number;
  readonly brierThreshold?: number;
  readonly brierWindowSize?: number;
  readonly minSamplesForAutoDisable?: number;
  readonly now?: () => number;
}

/**
 * Advisory `< 800 ms` WebDreamer/WMA pre-action lookahead engine with rolling Brier
 * calibration tracking and automatic pruning disablement on calibration drift.
 */
export class WebDreamerLookaheadEngine {
  private readonly deadlineMs: number;
  private readonly brierThreshold: number;
  private readonly brierWindowSize: number;
  private readonly minSamplesForAutoDisable: number;
  private readonly now: () => number;
  private readonly observations: BrierObservation[] = [];
  private pruningAutoDisabled = false;
  private disableReason: "BRIER_CALIBRATION_DRIFT" | null = null;
  private lastUpdatedAtMs: number | null = null;

  constructor(options: WebDreamerLookaheadOptions = {}) {
    this.deadlineMs = Math.min(
      LOOKAHEAD_DEADLINE_MS,
      Math.max(50, Math.trunc(options.deadlineMs ?? LOOKAHEAD_DEADLINE_MS)),
    );
    this.brierThreshold = options.brierThreshold ?? BRIER_AUTO_DISABLE_THRESHOLD;
    this.brierWindowSize = Math.max(5, Math.trunc(options.brierWindowSize ?? BRIER_ROLLING_WINDOW));
    this.minSamplesForAutoDisable = Math.max(
      1,
      Math.trunc(options.minSamplesForAutoDisable ?? BRIER_MIN_SAMPLES_FOR_AUTO_DISABLE),
    );
    this.now = options.now ?? Date.now;
  }

  /** Returns the current rolling Brier calibration status. */
  getCalibrationStatus(): BrierCalibrationStatus {
    const sampleCount = this.observations.length;
    const rollingBrierScore =
      sampleCount === 0
        ? null
        : Number(
            (
              this.observations.reduce((acc, o) => acc + o.squaredError, 0) / sampleCount
            ).toFixed(4),
          );
    const calibrationConfidence =
      rollingBrierScore === null
        ? 0.78
        : Number(Math.max(0.05, Math.min(0.99, 1 - rollingBrierScore * 2)).toFixed(3));
    return {
      rollingBrierScore,
      sampleCount,
      windowSize: this.brierWindowSize,
      threshold: this.brierThreshold,
      minSamples: this.minSamplesForAutoDisable,
      pruningAutoDisabled: this.pruningAutoDisabled,
      disableReason: this.disableReason,
      calibrationConfidence,
      lastUpdatedAtMs: this.lastUpdatedAtMs,
    };
  }

  /**
   * Records a post-action ground-truth outcome against a previous lookahead hazard
   * probability, updating the rolling Brier score and auto-disabling pruning if
   * `brierScore > 0.25`.
   */
  recordPostActionOutcome(input: {
    readonly predictionId?: string;
    readonly predictedHazardProbability: number;
    readonly actualAdverseOutcome: boolean;
  }): BrierCalibrationStatus {
    const p = Math.min(1, Math.max(0, Number.isFinite(input.predictedHazardProbability) ? input.predictedHazardProbability : 0.5));
    const y: 0 | 1 = input.actualAdverseOutcome ? 1 : 0;
    const squaredError = (p - y) * (p - y);
    const at = this.now();
    this.observations.push({
      predictionId: input.predictionId ?? randomUUID(),
      predictedProbability: p,
      actualAdverse: y,
      squaredError,
      recordedAtMs: at,
    });
    while (this.observations.length > this.brierWindowSize) {
      this.observations.shift();
    }
    this.lastUpdatedAtMs = at;
    const status = this.getCalibrationStatus();
    if (
      status.sampleCount >= this.minSamplesForAutoDisable &&
      status.rollingBrierScore !== null &&
      status.rollingBrierScore > this.brierThreshold
    ) {
      this.pruningAutoDisabled = true;
      this.disableReason = "BRIER_CALIBRATION_DRIFT";
    }
    return this.getCalibrationStatus();
  }

  /** Resets rolling Brier calibration observations and re-enables advisory pruning. */
  resetCalibration(): BrierCalibrationStatus {
    this.observations.length = 0;
    this.pruningAutoDisabled = false;
    this.disableReason = null;
    this.lastUpdatedAtMs = this.now();
    return this.getCalibrationStatus();
  }

  /**
   * Runs synchronous read-only `< 800 ms` WebDreamer/WMA consequence lookahead for
   * irreversible external web/GUI/MCP actions. Explicitly bypasses local CoW FS/code writes.
   */
  simulateActionSync(input: WebDreamerActionInput): WebDreamerLookaheadResult {
    const t0 = performance.now();
    const predictionId = randomUUID();
    const cal = this.getCalibrationStatus();
    const eligibility = classifyLookaheadEligibility(input);

    if (!eligibility.eligible) {
      const elapsedMs = Number((performance.now() - t0).toFixed(3));
      return {
        predictionId,
        ran: false,
        bypassed: true,
        bypassReason: eligibility.bypassReason,
        domain: eligibility.domain,
        predictedConsequences:
          eligibility.bypassReason === "LOCAL_COW_SANDBOX_SOLE_VERIFIER"
            ? ["Bypassed lookahead: local code/FS mutations are verified solely by deterministic CoW sandboxes."]
            : ["Bypassed lookahead: non-irreversible read-only action."],
        predictedStateDelta: "Bypassed (no external irreversible mutation).",
        riskLevel: "low",
        hazardProbability: 0,
        recommendation: "bypassed_local_cow",
        pruningApplied: false,
        pruningAutoDisabled: cal.pruningAutoDisabled,
        disableReason: cal.disableReason,
        calibrationConfidence: cal.calibrationConfidence,
        rollingBrierScore: cal.rollingBrierScore,
        brierSampleCount: cal.sampleCount,
        elapsedMs,
        timedOut: false,
        hazardsDetected: [],
      };
    }

    const analysis = analyzeWmaStateDelta(input, eligibility.domain);
    const riskLevel: LookaheadRiskLevel =
      analysis.hazardProbability >= 0.72
        ? "critical"
        : analysis.hazardProbability >= 0.48
          ? "high"
          : analysis.hazardProbability >= 0.25
            ? "medium"
            : "low";

    const wouldPrune = analysis.hazardProbability >= 0.48;
    const pruningApplied = wouldPrune && !cal.pruningAutoDisabled;
    const recommendation: LookaheadRecommendation = pruningApplied
      ? "prune_advisory"
      : analysis.hazardProbability >= 0.25
        ? "warn"
        : "proceed";

    const elapsedMs = Number((performance.now() - t0).toFixed(3));
    return {
      predictionId,
      ran: true,
      bypassed: false,
      bypassReason: null,
      domain: eligibility.domain,
      predictedConsequences: analysis.consequences,
      predictedStateDelta: analysis.stateDelta,
      riskLevel,
      hazardProbability: analysis.hazardProbability,
      recommendation,
      pruningApplied,
      pruningAutoDisabled: cal.pruningAutoDisabled,
      disableReason: cal.disableReason,
      calibrationConfidence: cal.calibrationConfidence,
      rollingBrierScore: cal.rollingBrierScore,
      brierSampleCount: cal.sampleCount,
      elapsedMs,
      timedOut: elapsedMs > this.deadlineMs,
      hazardsDetected: analysis.hazards,
    };
  }

  /**
   * Async wrapper enforcing the hard `< 800 ms` lookahead deadline even when an optional
   * external read-only state-delta simulator callback is supplied.
   */
  async simulateAction(
    input: WebDreamerActionInput,
    optionalCustomProbe?: (input: WebDreamerActionInput) => Promise<Partial<WebDreamerLookaheadResult>>,
  ): Promise<WebDreamerLookaheadResult> {
    const base = this.simulateActionSync(input);
    if (!base.ran || !optionalCustomProbe) return base;
    const t0 = performance.now();
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const custom = await Promise.race([
        optionalCustomProbe(input),
        new Promise<null>((resolveTimeout) => {
          timer = setTimeout(() => resolveTimeout(null), this.deadlineMs);
        }),
      ]);
      const elapsedMs = Number((performance.now() - t0).toFixed(3));
      if (!custom) {
        return {
          ...base,
          elapsedMs,
          timedOut: true,
          pruningApplied: false,
          recommendation: "warn",
          predictedConsequences: [
            ...base.predictedConsequences,
            `Advisory lookahead probe exceeded ${this.deadlineMs} ms budget; falling back to non-pruning warning.`,
          ],
        };
      }
      return {
        ...base,
        ...custom,
        elapsedMs,
        timedOut: elapsedMs > this.deadlineMs,
        pruningAutoDisabled: base.pruningAutoDisabled,
        pruningApplied: base.pruningAutoDisabled ? false : (custom.pruningApplied ?? base.pruningApplied),
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

let sharedLookaheadEngine: WebDreamerLookaheadEngine | null = null;

/** Process-local shared advisory lookahead engine (strictly read-only, zero disk I/O). */
export function getSharedWebDreamerLookaheadEngine(): WebDreamerLookaheadEngine {
  sharedLookaheadEngine ??= new WebDreamerLookaheadEngine();
  return sharedLookaheadEngine;
}
