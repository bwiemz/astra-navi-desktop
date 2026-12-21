import type {
  AgencyMode,
  AgencyTelemetryView,
  ScaffoldingLevel,
} from "../shared/v91CausalGroundIpc.ts";

/**
 * Roadmap v9 Phase `v9.1` Track 2 — Adaptive Anti-Deskilling & Agency Slider
 * (`src/core/agencyScaffolding.ts`).
 *
 * Open-core user-tunable Agency Slider (`config.companion.agencyMode`):
 * - `"delegate"`: executes tasks end-to-end and reports verified outcomes concisely.
 * - `"copilot"` (default): balanced collaborative partner; returns `""` prompt delta by default
 *   so the canonical Astra Navi system prompt stays 100% byte-identical (`tests/characterLayer.test.ts`).
 * - `"socratic_mentor"`: contingent fading scaffolding — leads with diagnostic hints and
 *   verification checkpoints, automatically fading scaffolding as user unaided accuracy rises
 *   so long-term companionship strengthens user mastery instead of causing cognitive atrophy.
 *
 * Strictly local-only encrypted telemetry (`outboundTelemetryBytes: 0`).
 */

export const DEFAULT_AGENCY_MODE: AgencyMode = "copilot";

export interface AgencyInteractionRecord {
  readonly mode: AgencyMode;
  readonly delegated: boolean;
  readonly unaidedAttempt: boolean;
  readonly unaidedVerified: boolean;
  readonly timestampMs: number;
}

export interface AgencyScaffoldingComputation {
  readonly agencyMode: AgencyMode;
  readonly scaffoldingLevel: ScaffoldingLevel;
  readonly scaffoldingFaded: boolean;
  readonly totalInteractions: number;
  readonly delegatedCount: number;
  readonly unaidedAttemptCount: number;
  readonly unaidedSuccessCount: number;
  readonly cognitiveOffloadingRatio: number | null;
  readonly unaidedAccuracy: number | null;
}

export interface AgencyTransferEvalTrial {
  readonly taskId: string;
  readonly trainingMode: AgencyMode;
  readonly assistedAccuracy: number;
  readonly unaidedTransferAccuracy: number;
}

export interface AgencyTransferEvalSummary {
  readonly mode: AgencyMode;
  readonly trialCount: number;
  readonly meanAssistedAccuracy: number;
  readonly meanUnaidedTransferAccuracy: number;
  readonly retentionRatio: number;
  readonly nonDegraded: boolean;
}

function round4(n: number): number {
  return Number(n.toFixed(4));
}

export function normalizeAgencyMode(raw: unknown): AgencyMode {
  if (raw === "delegate" || raw === "copilot" || raw === "socratic_mentor") {
    return raw;
  }
  return DEFAULT_AGENCY_MODE;
}

/**
 * Computes contingent fading-scaffolding state and local-only cognitive-offloading vs.
 * unaided execution accuracy ratios.
 */
export function computeAdaptiveScaffolding(
  mode: AgencyMode,
  events: readonly AgencyInteractionRecord[],
): AgencyScaffoldingComputation {
  const totalInteractions = events.length;
  let delegatedCount = 0;
  let unaidedAttemptCount = 0;
  let unaidedSuccessCount = 0;

  for (const ev of events) {
    if (ev.delegated) delegatedCount += 1;
    if (ev.unaidedAttempt) {
      unaidedAttemptCount += 1;
      if (ev.unaidedVerified) unaidedSuccessCount += 1;
    }
  }

  const cognitiveOffloadingRatio =
    totalInteractions > 0 ? round4(delegatedCount / totalInteractions) : null;
  const unaidedAccuracy =
    unaidedAttemptCount > 0 ? round4(unaidedSuccessCount / unaidedAttemptCount) : null;

  let scaffoldingLevel: ScaffoldingLevel;
  let scaffoldingFaded = false;

  if (mode === "delegate") {
    scaffoldingLevel = "autonomous_delegate";
  } else if (mode === "socratic_mentor") {
    if (unaidedAttemptCount >= 3 && (unaidedAccuracy ?? 0) >= 0.85) {
      scaffoldingLevel = "faded_minimal";
      scaffoldingFaded = true;
    } else if (unaidedAttemptCount >= 2 && (unaidedAccuracy ?? 0) >= 0.65) {
      scaffoldingLevel = "balanced_copilot";
      scaffoldingFaded = true;
    } else {
      scaffoldingLevel = "high_guidance";
    }
  } else {
    // Default `"copilot"` mode: stays `"balanced_copilot"` until strong unaided mastery (>= 3 trials, >= 80%).
    if (unaidedAttemptCount >= 3 && (unaidedAccuracy ?? 0) >= 0.8) {
      scaffoldingLevel = "faded_minimal";
      scaffoldingFaded = true;
    } else {
      scaffoldingLevel = "balanced_copilot";
    }
  }

  return {
    agencyMode: mode,
    scaffoldingLevel,
    scaffoldingFaded,
    totalInteractions,
    delegatedCount,
    unaidedAttemptCount,
    unaidedSuccessCount,
    cognitiveOffloadingRatio,
    unaidedAccuracy,
  };
}

/**
 * Builds the live Agency Mode directive injected into `buildSystemPrompt(...)`.
 *
 * BYTE-IDENTITY INVARIANT:
 * Returns `""` for default `"copilot"` mode at `"balanced_copilot"` scaffolding so the default
 * Astra Navi system prompt remains 100% byte-identical (`tests/characterLayer.test.ts`).
 */
export function buildAgencyModeSystemPromptSection(
  mode: AgencyMode,
  scaffoldingLevel: ScaffoldingLevel = mode === "delegate"
    ? "autonomous_delegate"
    : mode === "socratic_mentor"
      ? "high_guidance"
      : "balanced_copilot",
  userRef = "Captain",
): string {
  if (mode === "copilot" && scaffoldingLevel === "balanced_copilot") {
    return "";
  }

  if (mode === "delegate") {
    return [
      "# Agency mode (Delegate)",
      `- ${userRef} chose Delegate mode: carry out multi-step tasks end-to-end with your tools within normal safety approvals, and report verified outcomes concisely without asking unnecessary intermediate questions.`,
    ].join("\n");
  }

  if (mode === "socratic_mentor") {
    if (scaffoldingLevel === "faded_minimal") {
      return [
        "# Agency mode (Socratic Mentor — Faded Scaffolding)",
        `- ${userRef}'s unaided verification accuracy is high: step back to minimal scaffolding. Confirm key invariants only when asked or when a concrete failure appears, and let ${userRef} drive design and verification.`,
      ].join("\n");
    }
    if (scaffoldingLevel === "balanced_copilot") {
      return [
        "# Agency mode (Socratic Mentor — Contingent Co-Pilot Fade)",
        `- ${userRef} is building steady unaided accuracy: give a concise hint or verification checkpoint first, then collaborate directly without over-explaining basics.`,
      ].join("\n");
    }
    return [
      "# Agency mode (Socratic Mentor — Guided Scaffolding)",
      `- ${userRef} chose Socratic Mentor mode to build durable mastery. Before dumping a full solution on learning or debugging tasks, ask one targeted diagnostic question or offer a crisp conceptual hint and invite ${userRef} to verify the next step. If ${userRef} asks for the direct answer or an urgent action, help plainly without lecturing.`,
    ].join("\n");
  }

  // `mode === "copilot"` with `"faded_minimal"` earned from high unaided accuracy
  return [
    "# Agency mode (Co-Pilot — Mastery Fade)",
    `- ${userRef} shows consistently high unaided verification accuracy: keep guidance lightweight and concise so ${userRef} retains full technical ownership.`,
  ].join("\n");
}

/**
 * Evaluates assisted-vs-unaided transfer task retention across agency modes to prove
 * non-degradation of user verification accuracy under Socratic/Co-pilot scaffolding.
 */
export function evaluateAgencyTransferRetention(
  trials: readonly AgencyTransferEvalTrial[],
  mode: AgencyMode,
): AgencyTransferEvalSummary {
  const matching = trials.filter((t) => t.trainingMode === mode);
  if (matching.length === 0) {
    return {
      mode,
      trialCount: 0,
      meanAssistedAccuracy: 0,
      meanUnaidedTransferAccuracy: 0,
      retentionRatio: 0,
      nonDegraded: false,
    };
  }
  const meanAssisted =
    matching.reduce((acc, t) => acc + t.assistedAccuracy, 0) / matching.length;
  const meanUnaided =
    matching.reduce((acc, t) => acc + t.unaidedTransferAccuracy, 0) / matching.length;
  const retentionRatio = meanAssisted > 0 ? meanUnaided / meanAssisted : 0;
  return {
    mode,
    trialCount: matching.length,
    meanAssistedAccuracy: round4(meanAssisted),
    meanUnaidedTransferAccuracy: round4(meanUnaided),
    retentionRatio: round4(retentionRatio),
    nonDegraded: meanUnaided >= 0.8 && retentionRatio >= 0.85,
  };
}

/**
 * Helper converting raw records + active mode into the truthful IPC view (`outboundTelemetryBytes: 0`).
 */
export function buildAgencyTelemetryView(
  mode: AgencyMode,
  events: readonly AgencyInteractionRecord[],
): AgencyTelemetryView {
  const computed = computeAdaptiveScaffolding(mode, events);
  const lastEvent = events.length > 0 ? events[events.length - 1] : null;
  return {
    agencyMode: computed.agencyMode,
    scaffoldingLevel: computed.scaffoldingLevel,
    hasSamples: computed.totalInteractions > 0,
    totalInteractions: computed.totalInteractions,
    delegatedCount: computed.delegatedCount,
    unaidedAttemptCount: computed.unaidedAttemptCount,
    unaidedSuccessCount: computed.unaidedSuccessCount,
    cognitiveOffloadingRatio: computed.cognitiveOffloadingRatio,
    unaidedAccuracy: computed.unaidedAccuracy,
    scaffoldingFaded: computed.scaffoldingFaded,
    outboundTelemetryBytes: 0,
    lastUpdatedAtMs: lastEvent ? lastEvent.timestampMs : null,
  };
}
