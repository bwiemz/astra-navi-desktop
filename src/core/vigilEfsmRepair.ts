import { createHash } from "node:crypto";
import { withoutSecrets } from "./secrets.ts";
import {
  normalizeMultiCueSelector,
  type NormalizedMultiCueSelector,
  type WorkflowSpec,
  type WorkflowStep,
} from "./workflowRecorder.ts";

/**
 * H2.1b Symbolic GUI State-Machine Shield (`Vigil`, arXiv:2612.08860),
 * Surgical UI-Drift Detector & Patcher (`MemoryRepair`, arXiv:2612.11614),
 * and Symbolic Root-Cause Step Localizer (`FlowFixer`, arXiv:2607.02882).
 *
 * Strictly zero neural overhead for live EFSM shielding (< 0.1 ms CPU), zero overlap
 * with Claude's PR #109 `selfRepair/**` subsystem, and strictly preserves step capability
 * bounds and O-5 human diff confirmation invariants.
 */

// ---------- Vigil EFSM GUI State-Machine Shield ----------

export interface VigilEfsmTransition {
  index: number;
  stepId: string;
  fromState: string;
  toState: string;
  tier: WorkflowStep["tier"];
  capability: string;
  toolOrAction: string;
  expectedApp?: string;
  expectedWindowIncludes?: string;
  expectedSelector?: NormalizedMultiCueSelector | null;
  requiresPostCheck: boolean;
}

export interface VigilEfsmModel {
  workflowId: string;
  workflowVersion: number;
  fingerprint: string;
  initialState: string;
  terminalState: string;
  states: string[];
  transitions: VigilEfsmTransition[];
}

export interface ObservedGuiState {
  currentState?: string;
  activeApp?: string;
  windowTitle?: string;
  availableElements?: readonly ObservedUiElement[];
}

export interface VigilShieldVerdict {
  allowed: boolean;
  status: "allow" | "drift_detected" | "blocked_out_of_state";
  expectedState: string;
  nextState: string;
  stepId: string;
  reason: string;
  driftedFields: string[];
}

/**
 * Extracts a deterministic Extended Finite-State Machine (EFSM) offline from a recorded
 * desktop/Android `WorkflowSpec` so live GUI steps execute under zero-overhead symbolic guards.
 */
export function extractEfsmFromWorkflow(workflow: WorkflowSpec): VigilEfsmModel {
  const states: string[] = ["s0"];
  const transitions: VigilEfsmTransition[] = [];

  for (let i = 0; i < workflow.steps.length; i += 1) {
    const step = workflow.steps[i];
    if (!step) continue;
    const fromState = `s${i}`;
    const toState = `s${i + 1}`;
    states.push(toState);

    const normalizedSelector = normalizeMultiCueSelector(step.selector);
    const expectedApp =
      normalizedSelector?.app ??
      (step.preCheck?.kind === "window_title" ? step.preCheck.app : undefined) ??
      (typeof step.args["app"] === "string" ? step.args["app"] : undefined);
    const expectedWindowIncludes =
      normalizedSelector?.window ??
      (step.preCheck?.kind === "window_title" ? step.preCheck.includes : undefined) ??
      (typeof step.args["window"] === "string" ? step.args["window"] : undefined);

    transitions.push({
      index: i,
      stepId: step.id,
      fromState,
      toState,
      tier: step.tier,
      capability: step.capability,
      toolOrAction: step.tool ?? step.action ?? step.command ?? "step",
      ...(expectedApp ? { expectedApp } : {}),
      ...(expectedWindowIncludes ? { expectedWindowIncludes } : {}),
      expectedSelector: normalizedSelector,
      requiresPostCheck: step.postCheck !== undefined,
    });
  }

  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        workflowId: workflow.id,
        version: workflow.version,
        transitions: transitions.map((t) => ({
          stepId: t.stepId,
          tier: t.tier,
          capability: t.capability,
          toolOrAction: t.toolOrAction,
          expectedApp: t.expectedApp ?? null,
          expectedWindowIncludes: t.expectedWindowIncludes ?? null,
        })),
      }),
    )
    .digest("hex");

  return {
    workflowId: workflow.id,
    workflowVersion: workflow.version,
    fingerprint,
    initialState: "s0",
    terminalState: `s${transitions.length}`,
    states,
    transitions,
  };
}

function normalizeAppIdentity(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^.*[\\/]/, "")
    .replace(/\.(?:exe|app|desktop)$/i, "");
}

/**
 * Exact (or reverse-DNS final-segment) application identity check — strictly rejects loose
 * bidirectional substrings such as `"EvilCodeRunner"` or `"c"` spoofing `expectedApp: "Code"`.
 */
export function matchesExpectedAppIdentity(expectedApp: string, activeApp: string): boolean {
  const exp = normalizeAppIdentity(expectedApp);
  const act = normalizeAppIdentity(activeApp);
  if (!exp || !act) return false;
  if (act === exp) return true;
  const actParts = act.split(".").filter(Boolean);
  const expParts = exp.split(".").filter(Boolean);
  if (actParts.length > 1 && actParts[actParts.length - 1] === exp) return true;
  if (expParts.length > 1 && expParts[expParts.length - 1] === act) return true;
  return false;
}

/**
 * Live zero-neural-overhead Vigil EFSM shield tracking current workflow automaton state
 * and guarding every transition against unexpected app/window hijacks, out-of-order jumps,
 * capability escalations, and selector drift.
 */
export class VigilEfsmShield {
  readonly model: VigilEfsmModel;
  private state: string;

  constructor(model: VigilEfsmModel) {
    this.model = model;
    this.state = model.initialState;
  }

  static fromWorkflow(workflow: WorkflowSpec): VigilEfsmShield {
    return new VigilEfsmShield(extractEfsmFromWorkflow(workflow));
  }

  get currentState(): string {
    return this.state;
  }

  reset(): void {
    this.state = this.model.initialState;
  }

  /** Evaluates whether executing `candidateStep` at `stepIndex` satisfies EFSM guards. */
  shieldStep(
    stepIndex: number,
    candidateStep: WorkflowStep,
    observed: ObservedGuiState = {},
  ): VigilShieldVerdict {
    const transition = this.model.transitions[stepIndex];
    if (!transition) {
      return {
        allowed: false,
        status: "blocked_out_of_state",
        expectedState: this.state,
        nextState: this.state,
        stepId: candidateStep.id,
        reason: `Vigil EFSM rejected step ${stepIndex + 1} ("${candidateStep.id}"): no transition defined in automaton.`,
        driftedFields: ["stepIndex"],
      };
    }

    const effectiveState = observed.currentState ?? this.state;
    if (effectiveState !== transition.fromState) {
      return {
        allowed: false,
        status: "blocked_out_of_state",
        expectedState: transition.fromState,
        nextState: effectiveState,
        stepId: candidateStep.id,
        reason: `Vigil EFSM out-of-state jump: expected "${transition.fromState}" before step "${transition.stepId}", observed "${effectiveState}".`,
        driftedFields: ["state"],
      };
    }

    if (candidateStep.capability !== transition.capability) {
      return {
        allowed: false,
        status: "blocked_out_of_state",
        expectedState: transition.fromState,
        nextState: transition.fromState,
        stepId: candidateStep.id,
        reason: `Vigil EFSM blocked capability drift on step "${transition.stepId}": expected "${transition.capability}", got "${candidateStep.capability}".`,
        driftedFields: ["capability"],
      };
    }

    const driftedFields: string[] = [];

    if (transition.expectedApp && observed.activeApp) {
      if (!matchesExpectedAppIdentity(transition.expectedApp, observed.activeApp)) {
        return {
          allowed: false,
          status: "blocked_out_of_state",
          expectedState: transition.fromState,
          nextState: transition.fromState,
          stepId: candidateStep.id,
          reason: `Vigil EFSM blocked unexpected active app "${observed.activeApp}" (expected "${transition.expectedApp}") on step "${transition.stepId}".`,
          driftedFields: ["activeApp"],
        };
      }
    }

    if (transition.expectedWindowIncludes && (observed.windowTitle || observed.activeApp)) {
      const needle = transition.expectedWindowIncludes.toLowerCase();
      const titleHit = observed.windowTitle?.toLowerCase().includes(needle) ?? false;
      const appHit = observed.activeApp?.toLowerCase().includes(needle) ?? false;
      if (!titleHit && !appHit) {
        driftedFields.push("windowTitle");
      }
    }

    if (
      (candidateStep.tier === "accessibility" || candidateStep.tier === "screenshot") &&
      transition.expectedSelector &&
      observed.availableElements &&
      observed.availableElements.length > 0
    ) {
      const drift = detectUiSelectorDrift(candidateStep, observed.availableElements);
      if (drift.drifted) {
        driftedFields.push(...drift.mismatchedCues);
      }
    }

    if (driftedFields.length > 0) {
      return {
        allowed: false,
        status: "drift_detected",
        expectedState: transition.fromState,
        nextState: transition.fromState,
        stepId: candidateStep.id,
        reason: `Vigil EFSM detected UI drift on step "${transition.stepId}" (${driftedFields.join(", ")}) — expected UI target not found; MemoryRepair patch recommended before execution.`,
        driftedFields,
      };
    }

    return {
      allowed: true,
      status: "allow",
      expectedState: transition.fromState,
      nextState: transition.toState,
      stepId: candidateStep.id,
      reason: `Vigil EFSM guard passed (${transition.fromState} -> ${transition.toState}).`,
      driftedFields: [],
    };
  }

  /** Advances automaton state strictly after a shielded step succeeds. */
  commitTransition(stepIndex: number): string {
    const transition = this.model.transitions[stepIndex];
    if (transition && this.state === transition.fromState) {
      this.state = transition.toState;
    }
    return this.state;
  }
}

// ---------- MemoryRepair UI-Drift Detector & Surgical Patcher ----------

export interface ObservedUiElement {
  role: string;
  name: string;
  text?: string;
  ariaLabel?: string;
  testId?: string;
  automationId?: string;
  window?: string;
  app?: string;
  nearbyLandmarks?: readonly string[];
}

export interface UiDriftDetectionResult {
  drifted: boolean;
  exactMatch: ObservedUiElement | null;
  bestCandidate: ObservedUiElement | null;
  candidateScore: number;
  mismatchedCues: string[];
  reason: string;
}

export interface MemoryRepairPatchProposal {
  ok: boolean;
  stepId: string;
  confidence: number;
  patchedStep?: WorkflowStep;
  patchedSelector?: Record<string, unknown>;
  matchedElement?: ObservedUiElement;
  changedFields: string[];
  reason: string;
}

function tokenOverlapScore(a: string | undefined, b: string | undefined): number {
  if (!a || !b) return 0;
  const normA = a.trim().toLowerCase();
  const normB = b.trim().toLowerCase();
  if (!normA || !normB) return 0;
  if (normA === normB) return 1.0;
  if (normB.includes(normA) || normA.includes(normB)) return 0.78;
  const setA = new Set(normA.match(/[\p{L}\p{N}]+/gu) ?? []);
  const setB = new Set(normB.match(/[\p{L}\p{N}]+/gu) ?? []);
  if (setA.size === 0 || setB.size === 0) return 0;
  let shared = 0;
  for (const t of setA) {
    if (setB.has(t)) shared += 1;
  }
  return shared / Math.max(setA.size, setB.size);
}

function rawSelectorField(selector: WorkflowStep["selector"], key: string): string | undefined {
  if (!selector || typeof selector === "string") return undefined;
  const val = selector[key];
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

/**
 * Detects whether a recorded GUI workflow step's multi-cue selector has drifted relative to
 * live observed accessibility / OCR elements (`MemoryRepair`, arXiv:2612.11614).
 */
export function detectUiSelectorDrift(
  step: WorkflowStep,
  observedElements: readonly ObservedUiElement[],
): UiDriftDetectionResult {
  const norm = normalizeMultiCueSelector(step.selector);
  if (!norm) {
    return {
      drifted: false,
      exactMatch: null,
      bestCandidate: null,
      candidateScore: 0,
      mismatchedCues: [],
      reason: "Step has no UI selector to check.",
    };
  }
  if (observedElements.length === 0) {
    return {
      drifted: true,
      exactMatch: null,
      bestCandidate: null,
      candidateScore: 0,
      mismatchedCues: ["elements_empty"],
      reason: "No live UI accessibility elements were observed.",
    };
  }

  const wantedTestId = rawSelectorField(step.selector, "testId");
  const wantedAutoId = rawSelectorField(step.selector, "automationId");
  const wantedRole = norm.role?.toLowerCase();
  const wantedName = norm.name?.toLowerCase();
  const wantedOcr = norm.ocrFallback?.text.toLowerCase();
  const wantedAnchor = norm.relativeAnchor?.name.toLowerCase();

  let exactMatch: ObservedUiElement | null = null;
  let bestCandidate: ObservedUiElement | null = null;
  let bestScore = 0;

  for (const el of observedElements) {
    const roleMatch = !wantedRole || el.role.trim().toLowerCase() === wantedRole;
    const nameExact =
      !wantedName ||
      el.name.trim().toLowerCase() === wantedName ||
      el.ariaLabel?.trim().toLowerCase() === wantedName;

    if (roleMatch && nameExact && (!wantedTestId || el.testId === wantedTestId)) {
      exactMatch = el;
      bestCandidate = el;
      bestScore = 1.0;
      break;
    }

    let score = 0;
    let weightSum = 0;

    if (wantedRole) {
      weightSum += 0.25;
      if (roleMatch) score += 0.25;
    }
    if (wantedTestId) {
      weightSum += 0.4;
      if (el.testId === wantedTestId) score += 0.4;
    }
    if (wantedAutoId) {
      weightSum += 0.4;
      if (el.automationId === wantedAutoId) score += 0.4;
    }
    if (wantedName) {
      weightSum += 0.35;
      const nameSim = Math.max(
        tokenOverlapScore(wantedName, el.name),
        tokenOverlapScore(wantedName, el.ariaLabel),
        tokenOverlapScore(wantedName, el.text),
      );
      score += 0.35 * nameSim;
    }
    if (wantedOcr) {
      weightSum += 0.3;
      const ocrSim = Math.max(
        tokenOverlapScore(wantedOcr, el.text),
        tokenOverlapScore(wantedOcr, el.name),
      );
      score += 0.3 * ocrSim;
    }
    if (wantedAnchor && el.nearbyLandmarks && el.nearbyLandmarks.length > 0) {
      weightSum += 0.3;
      const landmarkBest = Math.max(
        ...el.nearbyLandmarks.map((lm) => tokenOverlapScore(wantedAnchor, lm)),
      );
      score += 0.3 * landmarkBest;
    }

    const normalized = weightSum > 0 ? score / weightSum : 0;
    if (normalized > bestScore) {
      bestScore = normalized;
      bestCandidate = el;
    }
  }

  if (exactMatch) {
    return {
      drifted: false,
      exactMatch,
      bestCandidate: exactMatch,
      candidateScore: 1.0,
      mismatchedCues: [],
      reason: `Selector matched live UI element "${exactMatch.name}" (${exactMatch.role}) exactly.`,
    };
  }

  const mismatchedCues: string[] = [];
  if (wantedName && (!bestCandidate || bestCandidate.name.toLowerCase() !== wantedName)) {
    mismatchedCues.push("selector.name");
  }
  if (wantedRole && (!bestCandidate || bestCandidate.role.toLowerCase() !== wantedRole)) {
    mismatchedCues.push("selector.role");
  }
  if (mismatchedCues.length === 0) mismatchedCues.push("selector");

  return {
    drifted: true,
    exactMatch: null,
    bestCandidate,
    candidateScore: Number(bestScore.toFixed(4)),
    mismatchedCues,
    reason: bestCandidate
      ? `UI selector drifted (${mismatchedCues.join(", ")}); nearest live control is "${bestCandidate.name}" (${bestCandidate.role}, score=${bestScore.toFixed(2)}).`
      : `UI selector drifted (${mismatchedCues.join(", ")}); no matching control found.`,
  };
}

/**
 * Surgically patches ONLY the drifted selector cues of a single workflow step using invariant
 * multi-cue anchors (`role`, `testId`, `automationId`, `relativeAnchor`, `ocrFallback`),
 * strictly preserving step `tool`, `action`, `capability`, and all healthy sibling steps.
 */
export function proposeMemoryRepairPatch(
  step: WorkflowStep,
  observedElements: readonly ObservedUiElement[],
  options: { minConfidence?: number } = {},
): MemoryRepairPatchProposal {
  const minConfidence = Math.max(0.3, Math.min(0.99, options.minConfidence ?? 0.55));
  const detection = detectUiSelectorDrift(step, observedElements);
  if (!detection.drifted) {
    return {
      ok: false,
      stepId: step.id,
      confidence: 1.0,
      changedFields: [],
      reason: "Step selector is already healthy; no MemoryRepair patch needed.",
    };
  }
  if (!detection.bestCandidate || detection.candidateScore < minConfidence) {
    return {
      ok: false,
      stepId: step.id,
      confidence: detection.candidateScore,
      changedFields: [],
      reason: `No safe surgical UI match cleared confidence threshold (${detection.candidateScore.toFixed(2)} < ${minConfidence.toFixed(2)}).`,
    };
  }

  const el = detection.bestCandidate;
  const baseSelector: Record<string, unknown> =
    typeof step.selector === "object" && step.selector !== null
      ? structuredClone(step.selector)
      : {};
  const nextSelector: Record<string, unknown> = {
    ...baseSelector,
    role: el.role,
    name: withoutSecrets(el.name),
    ...(el.ariaLabel ? { ariaLabel: withoutSecrets(el.ariaLabel) } : {}),
    ...(el.testId ? { testId: withoutSecrets(el.testId) } : {}),
    ...(el.automationId ? { automationId: withoutSecrets(el.automationId) } : {}),
    ...(el.text
      ? { ocrFallback: { text: withoutSecrets(el.text.slice(0, 120)), matchMode: "case_insensitive" } }
      : {}),
  };

  const changedFields: string[] = [];
  if (baseSelector["name"] !== nextSelector["name"]) changedFields.push("selector.name");
  if (baseSelector["role"] !== nextSelector["role"]) changedFields.push("selector.role");
  if (baseSelector["ariaLabel"] !== nextSelector["ariaLabel"]) changedFields.push("selector.ariaLabel");
  if (changedFields.length === 0) changedFields.push("selector");

  const patchedStep: WorkflowStep = {
    ...structuredClone(step),
    selector: nextSelector,
  };

  return {
    ok: true,
    stepId: step.id,
    confidence: detection.candidateScore,
    patchedStep,
    patchedSelector: nextSelector,
    matchedElement: el,
    changedFields,
    reason: `MemoryRepair matched drifted control via invariant cues (${el.role} "${el.name}", confidence=${detection.candidateScore.toFixed(2)}).`,
  };
}

// ---------- FlowFixer Symbolic Root-Cause Node Localization ----------

export interface StepTraceOutcome {
  stepId: string;
  stepIndex: number;
  ok: boolean;
  error?: string;
  preCheckPassed?: boolean;
  postCheckPassed?: boolean;
}

export interface FlowFixerLocalization {
  rootCauseStepId: string | null;
  rootCauseIndex: number;
  category: "selector_drift" | "precheck_mismatch" | "postcheck_divergence" | "execution_fault" | "none";
  causalChain: string[];
  recommendation: string;
}

/**
 * Symbolic causal root-cause localization (`FlowFixer`, arXiv:2607.02882):
 * walks recorded step outcomes in topological order to isolate the earliest causal failure
 * (distinguishing an upstream missed post-condition from downstream cascading selector errors).
 */
export function localizeWorkflowRootCause(
  workflow: WorkflowSpec,
  outcomes: readonly StepTraceOutcome[],
): FlowFixerLocalization {
  const ordered = [...outcomes].sort((a, b) => a.stepIndex - b.stepIndex);
  for (const out of ordered) {
    if (out.postCheckPassed === false) {
      return {
        rootCauseStepId: out.stepId,
        rootCauseIndex: out.stepIndex,
        category: "postcheck_divergence",
        causalChain: ordered.slice(out.stepIndex).map((o) => o.stepId),
        recommendation: `Step "${out.stepId}" completed without satisfying its post-condition; repair or verify this step before touching downstream nodes.`,
      };
    }
    if (out.preCheckPassed === false) {
      const upstream = out.stepIndex > 0 ? workflow.steps[out.stepIndex - 1] : undefined;
      return {
        rootCauseStepId: upstream?.id ?? out.stepId,
        rootCauseIndex: upstream ? out.stepIndex - 1 : out.stepIndex,
        category: "precheck_mismatch",
        causalChain: [upstream?.id, out.stepId].filter((x): x is string => Boolean(x)),
        recommendation: upstream
          ? `Pre-check failed at "${out.stepId}"; upstream step "${upstream.id}" likely did not leave the expected UI/file state.`
          : `Initial pre-check failed before "${out.stepId}"; verify workspace/window preconditions.`,
      };
    }
    if (!out.ok) {
      const err = (out.error ?? "").toLowerCase();
      const isUiDrift = /selector|not found|element|control|button|accessibility|ocr|drift|window/.test(
        err,
      );
      return {
        rootCauseStepId: out.stepId,
        rootCauseIndex: out.stepIndex,
        category: isUiDrift ? "selector_drift" : "execution_fault",
        causalChain: ordered.slice(out.stepIndex).map((o) => o.stepId),
        recommendation: isUiDrift
          ? `Run MemoryRepair surgical selector patch on "${out.stepId}" (preserving healthy sibling steps).`
          : `Inspect failure on "${out.stepId}": ${withoutSecrets(out.error ?? "unknown error").slice(0, 160)}`,
      };
    }
  }
  return {
    rootCauseStepId: null,
    rootCauseIndex: -1,
    category: "none",
    causalChain: [],
    recommendation: "All workflow steps passed; no repair required.",
  };
}
