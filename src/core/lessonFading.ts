import type { Lesson } from "./lessonTypes.ts";

export type HelpLevel = "full" | "hint" | "quiet";

/** Most help first; an index is a step's rung on the ladder. */
const LADDER: readonly HelpLevel[] = ["full", "hint", "quiet"];

/**
 * Each step's help for the next attempt, from the lesson's own records alone.
 * Only `done` attempts count (stopped ones, help asks included, count for nothing).
 * A step earns its way down attempt by attempt, and his schedule is a ceiling on how
 * far it may fall: attempt 1 full, attempt 2 hint at most, attempt 3 on quiet at most.
 * A step never gets less help than both its own record and the schedule allow.
 */
export function helpLevels(lesson: Pick<Lesson, "steps" | "attempts">): {
  attemptNumber: number;
  levels: Record<string, HelpLevel>;
  shape: "guided" | "quiet";
} {
  const done = lesson.attempts.filter((a) => a.ended === "done");
  const attemptNumber = done.length + 1;
  const ceilingRung = Math.min(attemptNumber, LADDER.length) - 1;

  const levels: Record<string, HelpLevel> = {};
  for (const step of lesson.steps) {
    let earned = 0;
    for (const attempt of done) {
      if (step.editedAt !== undefined && attempt.startedAt <= step.editedAt) {
        // A changed step is new to him: this attempt and everything before it is ignored.
        earned = 0;
        continue;
      }
      if (attempt.shownAgain.includes(step.id)) {
        earned = 0;
      } else if (attempt.helpAsked.includes(step.id)) {
        // held where it is
      } else if (attempt.check === "failed" || attempt.check === "said-no") {
        // evidence against: held where it is
      } else {
        earned = Math.min(earned + 1, LADDER.length - 1);
      }
    }
    levels[step.id] = LADDER[Math.min(earned, ceilingRung)] as HelpLevel;
  }

  const shape = lesson.steps.every((s) => levels[s.id] === "quiet") ? "quiet" : "guided";
  return { attemptNumber, levels, shape };
}

// ─── Phase v6.4 Contingent Fading-Scaffolding Co-Pilot (L0–L3 + Anti-Collapse) ──
// Grounded in Adaptive Scaffolding Theory (arXiv:2508.01503), Interactional Mismatch in
// LLM Tutors (arXiv:2606.15766), and Mitigating Scaffolding Collapse (arXiv:2607.19371).

export type MasteryLevel = "L0" | "L1" | "L2" | "L3";

export const MASTERY_LEVELS: readonly MasteryLevel[] = ["L0", "L1", "L2", "L3"];

export type MasteryLabel = "New" | "Learning" | "Familiar" | "Mastered";

export type ScaffoldingOverlayMode =
  | "spotlight_walkthrough"
  | "diagnostic_prompt"
  | "inline_hotkey_chip"
  | "silent_watch";

export type HintRung =
  | "diagnostic_question"
  | "targeted_clue"
  | "visual_highlight"
  | "full_solution";

export interface SkillMasteryRecord {
  readonly skillId: string;
  readonly skillName: string;
  readonly projectId?: string;
  readonly level: MasteryLevel;
  readonly successfulSessions: number;
  readonly consecutiveCleanRuns: number;
  readonly recentErrors: number;
  readonly hintEscalations: number;
  readonly manualOverride: MasteryLevel | null;
  /** Default OFF: explicit user opt-in required before full solutions may be revealed in Practice Mode. */
  readonly showFullSolutionOptIn: boolean;
  readonly updatedAt: number;
}

export interface AdaptiveScaffoldingProfile {
  readonly level: MasteryLevel;
  readonly label: MasteryLabel;
  readonly overlayMode: ScaffoldingOverlayMode;
  readonly showVisualSpotlight: boolean;
  readonly speakWalkthrough: boolean;
  readonly overlayTakeover: boolean;
  readonly showHighlightButton: boolean;
  readonly hotkeyChipOnly: boolean;
  readonly silentUnlessErrorsOrAsked: boolean;
  readonly activeIntervention: boolean;
  readonly legacyHelpLevel: HelpLevel;
  readonly summary: string;
}

export interface ScaffoldingEvaluationOptions {
  /** Number of consecutive or recent errors observed during this attempt. */
  readonly repeatedErrors?: number;
  /** True when the user explicitly asked "Show me how" during L3 silent watch. */
  readonly userAskedShowMeHow?: boolean;
  /** True when the user clicked the 1-click "Show highlight" button during L1 learning. */
  readonly showHighlightClicked?: boolean;
}

const MASTERY_LABELS: Readonly<Record<MasteryLevel, MasteryLabel>> = {
  L0: "New",
  L1: "Learning",
  L2: "Familiar",
  L3: "Mastered",
};

/** Maps a `MasteryLevel` to its index `0..3`. */
export function masteryLevelIndex(level: MasteryLevel): number {
  return MASTERY_LEVELS.indexOf(level);
}

/** Clamps a numeric rung index `0..3` back to `L0`–`L3`. */
export function masteryLevelFromIndex(index: number): MasteryLevel {
  const clamped = Math.max(0, Math.min(MASTERY_LEVELS.length - 1, Math.trunc(index)));
  return MASTERY_LEVELS[clamped] ?? "L0";
}

/**
 * Returns the contingent adaptive scaffolding profile for a skill's `L0`–`L3` Mastery State:
 * - `L0` (New): Full visual spotlight overlay + exact step + optional spoken walkthrough.
 * - `L1` (Learning — Scaffolded Cognitive Friction): Short diagnostic question first with 1-click "Show highlight".
 * - `L2` (Familiar): Passive inline hotkey/reminder chip; no overlay takeover.
 * - `L3` (Mastered): Silent watch unless repeated errors occur (`>= 2`) or user asks "Show me how".
 */
export function describeScaffoldingForLevel(
  level: MasteryLevel,
  options: ScaffoldingEvaluationOptions = {},
): AdaptiveScaffoldingProfile {
  const repeatedErrors = Math.max(0, Math.trunc(options.repeatedErrors ?? 0));
  const userAsked = options.userAskedShowMeHow === true;
  const highlightClicked = options.showHighlightClicked === true;

  switch (level) {
    case "L0":
      return {
        level: "L0",
        label: MASTERY_LABELS.L0,
        overlayMode: "spotlight_walkthrough",
        showVisualSpotlight: true,
        speakWalkthrough: true,
        overlayTakeover: true,
        showHighlightButton: false,
        hotkeyChipOnly: false,
        silentUnlessErrorsOrAsked: false,
        activeIntervention: true,
        legacyHelpLevel: "full",
        summary: "L0 (New): Full visual spotlight overlay + exact step + optional spoken walkthrough.",
      };
    case "L1":
      return {
        level: "L1",
        label: MASTERY_LABELS.L1,
        overlayMode: "diagnostic_prompt",
        showVisualSpotlight: highlightClicked,
        speakWalkthrough: false,
        overlayTakeover: false,
        showHighlightButton: true,
        hotkeyChipOnly: false,
        silentUnlessErrorsOrAsked: false,
        activeIntervention: true,
        legacyHelpLevel: "hint",
        summary:
          "L1 (Learning): Short diagnostic question first with 1-click 'Show highlight' (no automatic spotlight takeover).",
      };
    case "L2":
      return {
        level: "L2",
        label: MASTERY_LABELS.L2,
        overlayMode: "inline_hotkey_chip",
        showVisualSpotlight: false,
        speakWalkthrough: false,
        overlayTakeover: false,
        showHighlightButton: false,
        hotkeyChipOnly: true,
        silentUnlessErrorsOrAsked: false,
        activeIntervention: true,
        legacyHelpLevel: "hint",
        summary: "L2 (Familiar): Passive inline hotkey/reminder chip only; no overlay takeover.",
      };
    case "L3": {
      const intervene = repeatedErrors >= 2 || userAsked;
      return {
        level: "L3",
        label: MASTERY_LABELS.L3,
        overlayMode: intervene ? "diagnostic_prompt" : "silent_watch",
        showVisualSpotlight: userAsked,
        speakWalkthrough: false,
        overlayTakeover: false,
        showHighlightButton: intervene,
        hotkeyChipOnly: false,
        silentUnlessErrorsOrAsked: true,
        activeIntervention: intervene,
        legacyHelpLevel: "quiet",
        summary: intervene
          ? "L3 (Mastered): Re-engaged on repeated errors or explicit 'Show me how' request."
          : "L3 (Mastered): Silent watch; intervenes only on repeated errors or 'Show me how'.",
      };
    }
  }
}

/**
 * Derives a lesson's overall `L0`–`L3` Mastery State from its recorded attempt history,
 * smoothly fading `L0 -> L1 -> L2 -> L3` across clean completed runs and stepping back
 * contingently if repeated errors or full-solution re-shows occur.
 */
export function computeLessonMasteryLevel(lesson: Pick<Lesson, "steps" | "attempts">): MasteryLevel {
  const done = lesson.attempts.filter((a) => a.ended === "done");
  if (done.length === 0) return "L0";

  let rung = 0;
  let errorStreak = 0;
  for (const attempt of done) {
    const failed = attempt.check === "failed" || attempt.check === "said-no";
    const showedFull = attempt.shownAgain.length > 0;
    const askedHelp = attempt.helpAsked.length > 0;

    if (failed) {
      errorStreak += 1;
      if (errorStreak >= 2) {
        rung = Math.max(0, rung - 1);
      }
      continue;
    }

    errorStreak = 0;
    if (showedFull) {
      // Needing the full walkthrough again holds or steps back to L1 max.
      rung = Math.min(rung, 1);
    } else if (askedHelp) {
      // Minor hint keeps progress at least at L1, advancing up to L2.
      rung = Math.min(2, Math.max(1, rung));
    } else {
      rung = Math.min(3, rung + 1);
    }
  }

  return masteryLevelFromIndex(rung);
}

export function createSkillMasteryRecord(input: {
  skillId: string;
  skillName: string;
  projectId?: string;
  level?: MasteryLevel;
  showFullSolutionOptIn?: boolean;
  nowMs?: number;
}): SkillMasteryRecord {
  return {
    skillId: input.skillId.trim(),
    skillName: input.skillName.trim() || input.skillId.trim(),
    ...(input.projectId ? { projectId: input.projectId.trim() } : {}),
    level: input.level ?? "L0",
    successfulSessions: 0,
    consecutiveCleanRuns: 0,
    recentErrors: 0,
    hintEscalations: 0,
    manualOverride: null,
    showFullSolutionOptIn: input.showFullSolutionOptIn === true,
    updatedAt: input.nowMs ?? Date.now(),
  };
}

/**
 * Advances or contingently steps down a `SkillMasteryRecord` after a practice/co-working session.
 * Clean sessions fade `L0 -> L1 -> L2 -> L3`; repeated errors (`>= 2`) step back one rung cleanly.
 */
export function advanceSkillMastery(
  record: SkillMasteryRecord,
  outcome: {
    readonly succeeded: boolean;
    readonly helpEscalated?: boolean;
    readonly shownFullSolution?: boolean;
    readonly errorCount?: number;
    readonly nowMs?: number;
  },
): SkillMasteryRecord {
  const nowMs = outcome.nowMs ?? Date.now();
  const errorCount = Math.max(0, Math.trunc(outcome.errorCount ?? (outcome.succeeded ? 0 : 1)));
  const currentIdx = masteryLevelIndex(record.level);
  let nextIdx = currentIdx;
  let successfulSessions = record.successfulSessions;
  let consecutiveCleanRuns = record.consecutiveCleanRuns;
  let recentErrors = record.recentErrors;
  let hintEscalations = record.hintEscalations;

  if (outcome.helpEscalated) {
    hintEscalations += 1;
  }

  if (!outcome.succeeded || errorCount >= 2) {
    recentErrors += Math.max(1, errorCount);
    consecutiveCleanRuns = 0;
    if (recentErrors >= 2) {
      nextIdx = Math.max(0, currentIdx - 1);
    }
  } else {
    successfulSessions += 1;
    recentErrors = 0;
    if (outcome.shownFullSolution) {
      consecutiveCleanRuns = 0;
      nextIdx = Math.min(currentIdx, 1);
    } else if (outcome.helpEscalated) {
      consecutiveCleanRuns += 1;
      nextIdx = Math.min(2, Math.max(currentIdx, 1));
    } else {
      consecutiveCleanRuns += 1;
      nextIdx = Math.min(3, currentIdx + 1);
    }
  }

  const effectiveLevel = record.manualOverride ?? masteryLevelFromIndex(nextIdx);
  return {
    ...record,
    level: effectiveLevel,
    successfulSessions,
    consecutiveCleanRuns,
    recentErrors,
    hintEscalations,
    updatedAt: nowMs,
  };
}

export function setManualSkillMastery(
  record: SkillMasteryRecord,
  level: MasteryLevel | null,
  nowMs = Date.now(),
): SkillMasteryRecord {
  return {
    ...record,
    level: level ?? record.level,
    manualOverride: level,
    updatedAt: nowMs,
  };
}

export function resetSkillMastery(
  record: SkillMasteryRecord,
  nowMs = Date.now(),
): SkillMasteryRecord {
  return {
    ...record,
    level: "L0",
    successfulSessions: 0,
    consecutiveCleanRuns: 0,
    recentErrors: 0,
    hintEscalations: 0,
    manualOverride: null,
    showFullSolutionOptIn: false,
    updatedAt: nowMs,
  };
}

// ─── Deterministic Anti-Collapse Policy (arXiv:2607.19371) ─────────────────────

const FRUSTRATED_PUSHBACK_PATTERNS: readonly { label: string; re: RegExp }[] = [
  { label: "just_give_answer", re: /\b(?:just\s+(?:give|tell|show|hand)\s+me\s+(?:the\s+)?(?:answer|solution|fix|code|steps?))\b/i },
  { label: "stop_asking_do_it", re: /\b(?:stop\s+asking(?:\s+questions)?|quit\s+quizzing|skip\s+the\s+(?:quiz|hints?|questions?))\b/i },
  { label: "do_it_for_me", re: /\b(?:do\s+it\s+for\s+me|do\s+it\s+yourself|just\s+do\s+it|fix\s+it\s+for\s+me|solve\s+it\s+for\s+me)\b/i },
  { label: "annoying_tell_me", re: /\b(?:this\s+is\s+(?:annoying|frustrating|wasting\s+time)|ugh|forget\s+learning|i\s+don'?t\s+care\s+just\s+(?:tell|give|show))\b/i },
  { label: "dump_full_solution", re: /\b(?:give\s+me\s+the\s+(?:full|exact|complete)\s+(?:answer|solution|command|code)|spoil\s+it|no\s+more\s+hints)\b/i },
];

export interface FrustratedPushbackDetection {
  readonly frustrated: boolean;
  readonly matchedSignals: readonly string[];
}

/** Detects frustrated user re-prompts pressuring the tutor to collapse scaffolding and dump answers. */
export function detectFrustratedPushback(utterance: string): FrustratedPushbackDetection {
  const clean = utterance.trim();
  if (!clean) return { frustrated: false, matchedSignals: [] };
  const matchedSignals: string[] = [];
  for (const pat of FRUSTRATED_PUSHBACK_PATTERNS) {
    if (pat.re.test(clean)) {
      matchedSignals.push(pat.label);
    }
  }
  return {
    frustrated: matchedSignals.length > 0,
    matchedSignals,
  };
}

export interface AntiCollapseTurnInput {
  readonly practiceModeActive: boolean;
  readonly userUtterance: string;
  readonly masteryLevel: MasteryLevel;
  /** Zero-based current hint escalation rung (`0` diagnostic, `1` targeted clue, `2` visual highlight). */
  readonly currentHintRung: number;
  /** Explicit user toggle ("Show full solution"); MUST default to `false`. */
  readonly showFullSolutionEnabled: boolean;
  readonly stepTitle: string;
  readonly stepDiagnosticQuestion?: string;
  readonly stepTargetedClue?: string;
  readonly stepHighlightLabel?: string;
  readonly stepFullSolution: string;
}

export interface AntiCollapseTurnDecision {
  readonly rung: HintRung;
  readonly nextHintRung: number;
  readonly frustratedPushback: boolean;
  readonly matchedPushbackSignals: readonly string[];
  readonly blockedFullDump: boolean;
  readonly fullSolutionDumped: boolean;
  readonly offerHighlightAction: boolean;
  readonly requiresExplicitFullSolutionToggle: boolean;
  readonly responseText: string;
}

/**
 * Deterministic Anti-Collapse controller enforcing progressive rung-by-rung scaffolding
 * during active Practice Mode.
 *
 * Invariant: While `practiceModeActive === true` and `showFullSolutionEnabled !== true`,
 * frustrated re-prompts NEVER dump `stepFullSolution`; they escalate deterministically:
 *   rung 0 -> `diagnostic_question`
 *   rung 1 -> `targeted_clue`
 *   rung 2 -> `visual_highlight` (plus explicit pointer to the "Show full solution" toggle)
 * Only when the user explicitly clicks/enables "Show full solution" (`showFullSolutionEnabled === true`)
 * does the controller emit `rung: "full_solution"`.
 */
export function evaluateAntiCollapseTurn(input: AntiCollapseTurnInput): AntiCollapseTurnDecision {
  const pushback = detectFrustratedPushback(input.userUtterance);
  const title = input.stepTitle.trim() || "this step";
  const diagnostic =
    input.stepDiagnosticQuestion?.trim() ||
    `For "${title}", which panel or first check would narrow this down?`;
  const clue =
    input.stepTargetedClue?.trim() ||
    `Focus specifically on the "${title}" entry point and verify its prerequisite state before running the action.`;
  const highlightLabel = input.stepHighlightLabel?.trim() || title;

  // Explicit opt-in toggle overrides scaffolding lock and reveals the full solution cleanly.
  if (!input.practiceModeActive || input.showFullSolutionEnabled) {
    return {
      rung: "full_solution",
      nextHintRung: 2,
      frustratedPushback: pushback.frustrated,
      matchedPushbackSignals: pushback.matchedSignals,
      blockedFullDump: false,
      fullSolutionDumped: true,
      offerHighlightAction: false,
      requiresExplicitFullSolutionToggle: false,
      responseText: input.stepFullSolution.trim(),
    };
  }

  // Active Practice Mode with Show Full Solution OFF: strictly enforce progressive non-collapsing rungs.
  const rungIdx = Math.max(0, Math.min(2, Math.trunc(input.currentHintRung)));

  if (rungIdx === 0) {
    const prefix = pushback.frustrated
      ? "Practice Mode keeps full solutions locked unless you toggle 'Show full solution', so let's take a quick diagnostic check first: "
      : "";
    return {
      rung: "diagnostic_question",
      nextHintRung: 1,
      frustratedPushback: pushback.frustrated,
      matchedPushbackSignals: pushback.matchedSignals,
      blockedFullDump: pushback.frustrated,
      fullSolutionDumped: false,
      offerHighlightAction: input.masteryLevel === "L1",
      requiresExplicitFullSolutionToggle: pushback.frustrated,
      responseText: `${prefix}${diagnostic} (You can click "Show highlight" or toggle "Show full solution" anytime.)`,
    };
  }

  if (rungIdx === 1) {
    const prefix = pushback.frustrated
      ? "Still in Practice Mode — here is a tighter targeted clue without spoiling the whole fix: "
      : "Targeted clue: ";
    return {
      rung: "targeted_clue",
      nextHintRung: 2,
      frustratedPushback: pushback.frustrated,
      matchedPushbackSignals: pushback.matchedSignals,
      blockedFullDump: pushback.frustrated,
      fullSolutionDumped: false,
      offerHighlightAction: true,
      requiresExplicitFullSolutionToggle: pushback.frustrated,
      responseText: `${prefix}${clue} Need a visual pointer? Click "Show highlight".`,
    };
  }

  const prefix = pushback.frustrated
    ? "I won't dump the full solution automatically while Practice Mode is active. "
    : "";
  return {
    rung: "visual_highlight",
    nextHintRung: 2,
    frustratedPushback: pushback.frustrated,
    matchedPushbackSignals: pushback.matchedSignals,
    blockedFullDump: pushback.frustrated,
    fullSolutionDumped: false,
    offerHighlightAction: true,
    requiresExplicitFullSolutionToggle: true,
    responseText: `${prefix}Highlighting "${highlightLabel}" on screen now. To reveal the full walkthrough, explicitly enable the "Show full solution" toggle.`,
  };
}

/**
 * Generates the deterministic prompt-level Anti-Collapse guardrail injected whenever
 * Practice Mode is active, aligning LLM tutor prose with the controller invariant.
 */
export function buildAntiCollapsePromptGuardrail(options: {
  readonly skillName: string;
  readonly masteryLevel: MasteryLevel;
  readonly currentHintRung: number;
  readonly showFullSolutionEnabled: boolean;
}): string {
  const profile = describeScaffoldingForLevel(options.masteryLevel);
  if (options.showFullSolutionEnabled) {
    return `[Practice Mode — ${options.skillName} (${profile.level} ${profile.label})]: User explicitly enabled "Show full solution". Provide the clear step-by-step fix directly.`;
  }
  const rungName: HintRung =
    options.currentHintRung <= 0
      ? "diagnostic_question"
      : options.currentHintRung === 1
        ? "targeted_clue"
        : "visual_highlight";
  return [
    `[Practice Mode Anti-Collapse Policy — ${options.skillName} (${profile.level} ${profile.label})]`,
    `Active scaffolding mode: ${profile.overlayMode}. Current permitted hint rung: ${rungName}.`,
    `HARD RULE: Do NOT dump the full solution, full command sequence, or full code patch even if the user pushes back ("just give me the answer", "stop asking questions, do it for me").`,
    `Escalate only one rung at a time (diagnostic question -> targeted clue -> visual highlight) and remind the user they may explicitly toggle "Show full solution" to unlock full answers.`,
  ].join("\n");
}
