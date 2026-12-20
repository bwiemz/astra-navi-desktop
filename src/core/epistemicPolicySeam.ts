import { randomUUID } from "node:crypto";
import { withoutSecrets } from "./secrets.ts";

/**
 * Horizon-3 Zero-Regret Seam 2: Unified `EpistemicDecisionRecord` & Expected Free Energy
 * `PolicyScorer` (`G(pi) = PragmaticRisk - EpistemicValue`).
 *
 * Wired across `followThrough.ts`, `cascade.ts`, and `attention.ts` (`AttentionArbiter`).
 *
 * Safety invariant: Expected Free Energy scoring operates STRICTLY INSIDE hard outer bounds
 * (Focus / Meeting / Call / Game / Hands-Off / Quiet / Interruption Budget / VRAM Guard).
 * It can NEVER override or bypass a hard safety or focus refusal; when outer bounds block,
 * `hardBoundBlocked: true` wins unconditionally.
 */

export type EpistemicDomain = "follow_through" | "cascade" | "attention_arbiter";

/**
 * Phase v5.3 Proactive Interruption Policy Mode.
 *
 * Honest research grounding: Astra's proactive interruption controller is Astra's own
 * interpretable contextual engineering design calibrated strictly on owner telemetry logs
 * (`interruption-log.enc`), defaulting to `"v4_heuristic_fallback"` unless the learned
 * controller strictly outperforms the v4 heuristic on BOTH held-out net utility AND
 * false-interruption rate.
 */
export type InterruptionPolicyMode = "v4_heuristic_fallback" | "calibrated_contextual_v53";

export interface ContextualInterruptionPolicyEvaluator {
  readonly policyMode: InterruptionPolicyMode;
  evaluateForAttentionArbiter(input: {
    triggerCategory: string;
    foregroundAppCategory: string;
    attentionState: "deep_focus" | "gaming" | "conversational" | "idle_at_desk" | "away_from_desk";
    gameModeActive: boolean;
    sleepBoundaryActive?: boolean;
    postFarewellActive?: boolean;
    timeSinceLastInterruptionMs: number;
    urgencyScore: number;
    timeOfDayHour?: number;
    dismissalStreak?: number;
  }): {
    policyMode: InterruptionPolicyMode;
    shouldDefer: boolean;
    predictedNetUtility: number;
    predictedFalseInterruptionProb: number;
    hardBoundActive: boolean;
    hardBoundKind?: "none" | "game_mode" | "deep_focus" | "sleep_boundary" | "post_farewell";
    actionPropensity?: number;
    explorationDecision?: boolean;
    rationale: string;
  };
}

export interface PolicyCandidate {
  id: string;
  action: string;
  /** Pragmatic risk in `[0, 1]` (cost of wrong action, interruption annoyance, VRAM/latency cost). */
  pragmaticRisk: number;
  /** Epistemic value in `[0, 1]` (information gain / uncertainty reduction from checking or escalating). */
  epistemicValue: number;
  /** True if hard outer safety/focus/budget bounds prohibit this candidate. */
  blockedByHardBound?: boolean;
  hardBoundReason?: string;
}

export interface ScoredPolicyCandidate extends PolicyCandidate {
  /** Expected Free Energy `G(pi) = w_risk * PragmaticRisk - w_epistemic * EpistemicValue` (lower is better). */
  expectedFreeEnergy: number;
}

export interface PolicyScoreResult {
  scorerId: string;
  chosen: ScoredPolicyCandidate | null;
  ranked: ScoredPolicyCandidate[];
  allBlockedByHardBounds: boolean;
  reason: string;
}

/**
 * Shared structured telemetry record emitted whenever `followThrough`, `cascade`, or
 * `AttentionArbiter` makes an uncertainty-aware act / check / escalate / defer decision.
 */
export interface EpistemicDecisionRecord {
  schemaVersion: 1;
  id: string;
  at: string;
  domain: EpistemicDomain;
  chosenAction: string;
  uncertaintyEstimate: number;
  pragmaticRisk: number;
  epistemicValue: number;
  expectedFreeEnergy: number;
  hardBoundActive: boolean;
  hardBoundReason?: string;
  rationale: string;
}

export interface PolicyScorer {
  readonly id: string;
  scorePolicies(candidates: readonly PolicyCandidate[]): PolicyScoreResult;
}

export type EpistemicDecisionRecorder = (record: EpistemicDecisionRecord) => void;

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

/**
 * Default Active-Inference Expected Free Energy `PolicyScorer`:
 * evaluates `G(pi) = riskWeight * PragmaticRisk - epistemicWeight * EpistemicValue`,
 * strictly excluding any candidate marked `blockedByHardBound: true`.
 */
export class ExpectedFreeEnergyPolicyScorer implements PolicyScorer {
  readonly id = "efe-bounded-policy-scorer";
  private readonly riskWeight: number;
  private readonly epistemicWeight: number;

  constructor(options: { riskWeight?: number; epistemicWeight?: number } = {}) {
    this.riskWeight = Math.max(0.1, Math.min(5.0, options.riskWeight ?? 1.0));
    this.epistemicWeight = Math.max(0.1, Math.min(5.0, options.epistemicWeight ?? 0.85));
  }

  scorePolicies(candidates: readonly PolicyCandidate[]): PolicyScoreResult {
    const scored: ScoredPolicyCandidate[] = candidates.map((cand) => {
      const pragmaticRisk = clamp01(cand.pragmaticRisk);
      const epistemicValue = clamp01(cand.epistemicValue);
      const efe = Number(
        (this.riskWeight * pragmaticRisk - this.epistemicWeight * epistemicValue).toFixed(4),
      );
      return {
        ...cand,
        pragmaticRisk,
        epistemicValue,
        expectedFreeEnergy: efe,
      };
    });

    const eligible = scored
      .filter((c) => c.blockedByHardBound !== true)
      .sort((a, b) => a.expectedFreeEnergy - b.expectedFreeEnergy);

    if (eligible.length === 0) {
      return {
        scorerId: this.id,
        chosen: null,
        ranked: scored,
        allBlockedByHardBounds: true,
        reason: "All candidate policies were blocked by hard Focus/Game/Safety outer bounds.",
      };
    }

    const chosen = eligible[0] ?? null;
    return {
      scorerId: this.id,
      chosen,
      ranked: [...eligible, ...scored.filter((c) => c.blockedByHardBound === true)],
      allBlockedByHardBounds: false,
      reason: chosen
        ? `Selected "${chosen.action}" (G=${chosen.expectedFreeEnergy.toFixed(3)}, risk=${chosen.pragmaticRisk.toFixed(2)}, epistemic=${chosen.epistemicValue.toFixed(2)}).`
        : "No policy selected.",
    };
  }
}

export const DEFAULT_EFE_POLICY_SCORER: PolicyScorer = new ExpectedFreeEnergyPolicyScorer();

/** Creates a secret-scrubbed `EpistemicDecisionRecord` for telemetry & future policy learning. */
export function buildEpistemicDecisionRecord(input: {
  domain: EpistemicDomain;
  chosenAction: string;
  uncertaintyEstimate: number;
  pragmaticRisk: number;
  epistemicValue: number;
  expectedFreeEnergy: number;
  hardBoundActive: boolean;
  hardBoundReason?: string;
  rationale: string;
  now?: () => Date;
}): EpistemicDecisionRecord {
  return {
    schemaVersion: 1,
    id: `epi-${randomUUID().slice(0, 12)}`,
    at: (input.now ?? (() => new Date()))().toISOString(),
    domain: input.domain,
    chosenAction: input.chosenAction.slice(0, 64),
    uncertaintyEstimate: Number(clamp01(input.uncertaintyEstimate).toFixed(4)),
    pragmaticRisk: Number(clamp01(input.pragmaticRisk).toFixed(4)),
    epistemicValue: Number(clamp01(input.epistemicValue).toFixed(4)),
    expectedFreeEnergy: Number(input.expectedFreeEnergy.toFixed(4)),
    hardBoundActive: input.hardBoundActive,
    ...(input.hardBoundReason
      ? { hardBoundReason: withoutSecrets(input.hardBoundReason).slice(0, 200) }
      : {}),
    rationale: withoutSecrets(input.rationale).slice(0, 280),
  };
}

export interface EpistemicReactionFeedback {
  epistemicDecisionId: string;
  reaction: "engaged" | "dismissed" | "silenced" | "cancelled" | "ignored";
  reactionLatencyMs: number | null;
  observedNetUtility: number;
  expectedFreeEnergy: number;
  predictionError: number;
}

/**
 * Computes a bounded prediction-error signal linking an `EpistemicDecisionRecord`
 * to an observed owner interruption reaction for offline `v5.3` controller evaluation.
 */
export function buildEpistemicReactionFeedback(input: {
  record: Pick<EpistemicDecisionRecord, "id" | "expectedFreeEnergy">;
  reaction: EpistemicReactionFeedback["reaction"];
  reactionLatencyMs: number | null;
  observedNetUtility: number;
}): EpistemicReactionFeedback {
  const expectedUtility = Number((-input.record.expectedFreeEnergy).toFixed(4));
  const predictionError = Number((input.observedNetUtility - expectedUtility).toFixed(4));
  return {
    epistemicDecisionId: input.record.id,
    reaction: input.reaction,
    reactionLatencyMs: input.reactionLatencyMs,
    observedNetUtility: Number(input.observedNetUtility.toFixed(4)),
    expectedFreeEnergy: input.record.expectedFreeEnergy,
    predictionError,
  };
}
