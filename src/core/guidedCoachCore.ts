import { randomUUID } from "node:crypto";
import type { ScreenRect } from "../shared/hologramCamera.ts";
import { assertAntiCheatBoundary, findProtectedGameTarget, type AntiCheatBoundaryGuard } from "./antiCheatGuard.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import {
  buildAntiCollapsePromptGuardrail,
  describeScaffoldingForLevel,
  evaluateAntiCollapseTurn,
  type AdaptiveScaffoldingProfile,
  type AntiCollapseTurnDecision,
  type HintRung,
  type MasteryLevel,
} from "./lessonFading.ts";
import type { PlatformAdapter } from "./platform/adapter.ts";
import { isBankingWindowTitle, isPrivateAppName, isPrivateWindowTitle } from "./privacyDefaults.ts";
import { withoutSecrets } from "./secrets.ts";
import { SemanticResolver, type PriorityTier } from "./semanticBridge.ts";
import type { SpatialContextBinder } from "./spatialBinding.ts";
import {
  computeUnifiedTargetGazeSignal,
  UnifiedTargetBindingRegistry,
  type UnifiedTargetBinding,
  type UnifiedTargetGazeSignal,
} from "./unifiedTargetBinding.ts";
import { allWords, listOfWords, type WordsKept } from "./wordsKept.ts";
import { cleanForSpeech } from "./voice/speechText.ts";
import {
  resolveVerifiedTargetRect,
  tokenizeQuery,
  validateCoachBounds,
  verifyCoachTargetRect,
  windowGeometryChanged,
} from "./guidedCoachCore/geometry.ts";
import { groundTargetViaAccessibility, resolveTargetWindow } from "./guidedCoachCore/grounding.ts";
import type {
  GuidedCoachUnifiedTargetContext, InternalSession, VoiceCommandDispatchOptions, VoiceCommandDispatchResult, VoiceCommandHandlers,
} from "./guidedCoachCore/types.ts";
import { matchAndDispatchVoiceCommand } from "./guidedCoachCore/voiceCommands.ts";
export { validateCoachBounds, verifyCoachTargetRect }; export type { GuidedCoachUnifiedTargetContext, VoiceCommandDispatchOptions, VoiceCommandDispatchResult, VoiceCommandHandlers };

export interface CoachBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CoachWindowTarget {
  id?: string;
  title?: string;
  app?: string;
  pid?: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CoachAccessibilityElement {
  name: string;
  role?: string;
  subrole?: string;
  password?: boolean;
  bounds?: CoachBounds | null;
  selector?: string;
}

export type CoachGroundingSource =
  | "accessibility"
  | "spatial-binder"
  | "explicit-rect"
  | "window-region"
  | "none";

export interface CoachHighlight {
  bounds: CoachBounds | null;
  selector: string;
  label: string;
  verified: boolean;
  windowId?: string;
  windowTitle?: string;
}

/** A lesson the coach is walking him through; `say` and `asking` are the run's note on the card. */
export interface CoachPractice {
  lessonId: string;
  name: string;
  say?: string;
  /** `say` names a file found in his folder: her voice speaks it as outside text. */
  sayNamesFile?: true;
  asking?: "which-part" | "did-it-work";
  /** While "Which part?" is asked: each step's number and title, one button each on the card. */
  parts?: CoachPracticePart[];
  /** Phase v6.4 Contingent Fading-Scaffolding mastery state (L0–L3). */
  masteryLevel?: MasteryLevel;
  scaffolding?: AdaptiveScaffoldingProfile;
  showFullSolutionEnabled?: boolean;
  hintRung?: HintRung;
}

/** One step of a lesson as "Which part?" lists it. */
export interface CoachPracticePart {
  number: number;
  title: string;
}

/** The most parts a card lists: a lesson has at most 20 steps. */
const MAX_PRACTICE_PARTS = 20;

export type GuidedCoachChange =
  | "start"
  | "next"
  | "prev"
  | "repeat"
  | "replace"
  | "stop"
  | "completed";

export type GuidedCoachSessionListener = (
  session: GuidedCoachSession,
  change: GuidedCoachChange,
) => void;

export interface CoachOverlayPayload {
  sessionId: string;
  active: boolean;
  stepIndex: number;
  totalSteps: number;
  label: string;
  title: string;
  instruction: string;
  targetRect: CoachBounds | null;
  windowTitle: string | null;
  targetVerified: boolean;
  highlight: CoachHighlight | null;
  ariaAnnouncement: string;
  reanchorRequired: boolean;
  bindingId?: string;
  /** Present only while a practice runs. */
  practice?: CoachPractice;
}

export interface AriaNarration {
  ariaAnnouncement: string;
  spokenDescription: string;
  voiceHints: readonly string[];
  bindingId?: string;
}

export interface GuidedCoachStep {
  index: number;
  stepIndex: number;
  totalSteps: number;
  label: string;
  title: string;
  instruction: string;
  status: "active" | "paused" | "reanchor" | "completed";
  reanchorRequired: boolean;
  reanchored?: boolean;
  targetRect: CoachBounds | null;
  windowTitle: string | null;
  targetVerified: boolean;
  groundingSource?: CoachGroundingSource;
  groundingTier?: PriorityTier | null;
  highlight: CoachHighlight | null;
  bounds: CoachBounds | null;
  selector: string | null;
  executedMutatingAction: false;
  readOnly: true;
  ariaAnnouncement: string;
  spokenDescription: string;
  voiceHints: readonly string[];
  bindingId?: string;
}

export interface GuidedCoachSession {
  sessionId: string;
  task: string;
  active: boolean;
  completed: boolean;
  stepIndex: number;
  totalSteps: number;
  currentStep: GuidedCoachStep | null;
  steps: readonly GuidedCoachStep[];
  practice?: CoachPractice | null;
}

export interface GuidedCoachStepInput {
  /** Concise step target label (preferred structured field; falls back to `title`). */
  label?: string;
  /** Backwards-compatible alias for `label`. */
  title?: string;
  instruction: string;
  /** Verified target screen rectangle (preferred structured field; falls back to `bounds`). */
  targetRect?: CoachBounds | null;
  /** Backwards-compatible alias for `targetRect`. */
  bounds?: CoachBounds | null;
  selector?: string;
  windowTitle?: string;
  windowId?: string;
  /** Practice only: `false` shows the card alone (no window lookup, no controls read, no ring). */
  highlight?: boolean;
  /** Practice only: the control's name, matched against control names. Never a selector. */
  control?: string;
  /** Optional custom predicate verifying that the step's target is currently valid. */
  verifyTarget?: (win: CoachWindowTarget | null) => boolean;
}

export type GuidedCoachBlockReason =
  | "hands-off"
  | "anti-cheat"
  | "fullscreen-game"
  | "excluded-window"
  | "password-field";

export class GuidedCoachBlockedError extends Error {
  readonly code: "GUIDED_COACH_BLOCKED";
  readonly reason: GuidedCoachBlockReason;

  constructor(reason: GuidedCoachBlockReason, message: string) {
    super(message);
    this.name = "GuidedCoachBlockedError";
    this.code = "GUIDED_COACH_BLOCKED";
    this.reason = reason;
  }
}

export type GuidedCoachReadOnlyPlatformAdapter = Pick<PlatformAdapter, "platform"> & {
  readonly windowManager?: Pick<PlatformAdapter["windowManager"], "layout">;
  readonly accessibilityTree?: Pick<PlatformAdapter["accessibilityTree"], "controls">;
};

export interface GuidedCoachOptions {
  resolveWindow?: (task: string) => Promise<CoachWindowTarget | null>;
  getTargetLabel?: (task: string, stepIndex: number) => Promise<string>;
  /** Optional real step-plan builder (e.g., from LLM/UI inspector) replacing generic fallbacks. */
  planSteps?: (
    task: string,
    targetWindow: CoachWindowTarget | null,
  ) => Promise<readonly GuidedCoachStepInput[] | null> | readonly GuidedCoachStepInput[] | null;
  /** Anti-Cheat boundary guard refusing coaching over fullscreen or anti-cheat protected games. */
  antiCheatGuard?: AntiCheatBoundaryGuard | null;
  /** Returns true when Hands-Off mode is active (refuses/tears down coaching immediately). */
  isHandsOff?: () => boolean;
  /** Unified ExclusionPolicy blocking private/password/banking windows before a11y grounding. */
  exclusionPolicy?: ExclusionPolicy | (() => ExclusionPolicy | null | undefined) | null;
  /** SemanticResolver prioritizing AT-SPI2 / UIA / AXUIElement (`accessibility`) first. */
  semanticResolver?: SemanticResolver | null;
  /** Strictly read-only platform adapter (`windowManager.layout` + `accessibilityTree.controls` ONLY). */
  platformAdapter?: GuidedCoachReadOnlyPlatformAdapter | null;
  /** Optional read-only accessibility control resolver (AT-SPI2 / Windows UIA / macOS AXUIElement). */
  resolveAccessibilityControls?: (target: {
    window: CoachWindowTarget;
    query: string;
  }) => Promise<readonly CoachAccessibilityElement[] | null>;
  onStepChange?: (session: GuidedCoachSession) => void;
  onHighlight?: (payload: CoachOverlayPayload | null) => void;
  spatialBinder?: SpatialContextBinder;
  /** Optional shared `UnifiedTargetBindingRegistry` carrying `"show me"` targets to gaze & `"do that one"`. */
  bindingRegistry?: UnifiedTargetBindingRegistry | null;
  /** Optional live stage window rect for computing geometry-only unified avatar gaze targets. */
  getStageBounds?: () => ScreenRect | null;
  /** Optional observer receiving geometry-only gaze signals matching the highlighted control. */
  onUnifiedGazeTarget?: (signal: UnifiedTargetGazeSignal | null) => void;
}

const DEFAULT_VOICE_HINTS: readonly string[] = ["next", "previous", "repeat", "skip", "stop"];

const HTML_TAG_RE = /<[^>]*>/g;
// eslint-disable-next-line no-control-regex
const CONTROL_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Strips HTML tags, control/bidi characters, and credentials from coach overlay/ARIA text. */
export function sanitizeCoachText(raw: string, maxChars = 320): string {
  const withoutScripts = raw
    .replace(/<script[\s\S]*?<\/script[^>]*>/gi, " ")
    .replace(/<style[\s\S]*?<\/style[^>]*>/gi, " ")
    .replace(HTML_TAG_RE, " ")
    .replace(CONTROL_BIDI_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  return withoutSecrets(withoutScripts).slice(0, maxChars).trim();
}

/** Builds screen-reader-quality ARIA narration and speech-clean spoken output for a coach step. */
export function buildAriaNarration(input: {
  stepIndex: number;
  totalSteps: number;
  title: string;
  instruction: string;
  targetLabel?: string;
  windowTitle?: string | null;
  status?: GuidedCoachStep["status"];
}): AriaNarration {
  const stepNum = Math.max(1, input.stepIndex + 1);
  const total = Math.max(stepNum, input.totalSteps);
  const title = sanitizeCoachText(input.title, 120) || `Step ${stepNum}`;
  const instruction = sanitizeCoachText(input.instruction, 240) || title;
  const target = input.targetLabel ? sanitizeCoachText(input.targetLabel, 120) : "";
  const winTitle = input.windowTitle ? sanitizeCoachText(input.windowTitle, 100) : "";

  if (input.status === "reanchor") {
    const msg = `Step ${stepNum} of ${total} paused: target window moved or closed. Bring the window back into view and say next or repeat.`;
    return {
      ariaAnnouncement: msg,
      spokenDescription: cleanForSpeech(msg),
      voiceHints: DEFAULT_VOICE_HINTS,
    };
  }

  const windowClause = winTitle ? ` Window: ${winTitle}.` : "";
  const targetClause = target ? ` Focus target: ${target}.` : "";
  const ariaAnnouncement = sanitizeCoachText(
    `Step ${stepNum} of ${total}: ${title}. ${instruction}.${windowClause}${targetClause} Say next, previous, repeat, skip, or stop.`,
    360,
  );
  const spokenDescription = cleanForSpeech(
    `Step ${stepNum} of ${total}: ${title}. ${instruction}.`,
  );
  return {
    ariaAnnouncement,
    spokenDescription: spokenDescription || ariaAnnouncement,
    voiceHints: DEFAULT_VOICE_HINTS,
  };
}

/**
 * Builds a structured read-only step plan when the caller did not supply explicit steps.
 * Anchors to real resolved window context when available and NEVER fabricates dummy
 * `(120, 120 + 40 * i)` screen coordinates.
 */
function buildStructuredFallbackPlan(
  task: string,
  targetWindow: CoachWindowTarget | null,
): GuidedCoachStepInput[] {
  const cleanTask = sanitizeCoachText(task, 140) || "requested action";
  const winName = targetWindow?.title ? sanitizeCoachText(targetWindow.title, 100) : null;
  const where = winName ? `in "${winName}"` : "in the target application";

  return [
    {
      label: winName ? `Focus ${winName}` : `Confirm target for "${cleanTask}"`,
      instruction: `Verify ${winName ? `"${winName}"` : "the target window"} is visible for "${cleanTask}". Coaching is read-only and will not click automatically.`,
      ...(winName ? { windowTitle: winName } : {}),
      ...(targetWindow?.id ? { windowId: targetWindow.id } : {}),
    },
    {
      label: `Complete "${cleanTask}"`,
      instruction: `Perform "${cleanTask}" manually ${where}, then say "next" or "stop coaching" when finished.`,
      ...(winName ? { windowTitle: winName } : {}),
      ...(targetWindow?.id ? { windowId: targetWindow.id } : {}),
    },
  ];
}

function sanitizeStepInput(s: GuidedCoachStepInput): GuidedCoachStepInput {
  const label = sanitizeCoachText(s.label ?? s.title ?? "Step", 160) || "Step";
  const rect = validateCoachBounds(s.targetRect ?? s.bounds);
  const control = s.control ? sanitizeCoachText(s.control, 80) : "";
  return {
    label,
    title: label,
    instruction: sanitizeCoachText(s.instruction, 280) || "Follow step.",
    ...(s.selector ? { selector: sanitizeCoachText(s.selector, 120) } : {}),
    ...(control ? { control } : {}),
    ...(s.highlight === false ? { highlight: false } : {}),
    ...(rect ? { targetRect: rect, bounds: rect } : {}),
    ...(s.windowTitle ? { windowTitle: sanitizeCoachText(s.windowTitle, 160) } : {}),
    ...(s.windowId ? { windowId: sanitizeCoachText(s.windowId, 120) } : {}),
    ...(s.verifyTarget ? { verifyTarget: s.verifyTarget } : {}),
  };
}

/**
 * Strictly read-only "Show Me How" interactive coach (`O-3b` / `EM-5a`).
 *
 * - Grounds real target bounding boxes via `resolveWindow` + `SemanticResolver` (AT-SPI2 /
 *   Windows UIA / macOS AXUIElement first) + `SpatialContextBinder` with ZERO fabricated
 *   screen coordinates and automatic re-anchoring on window move/resize.
 * - Never invokes mutating OS input injectors or modifies target state.
 * - Refuses and auto-tears down immediately on `ExclusionPolicy` private/password/banking
 *   windows or password fields, `AntiCheatBoundaryGuard` locks, protected/fullscreen games,
 *   or Hands-Off mode.
 */
export class GuidedCoach {
  private readonly options: GuidedCoachOptions;
  private readonly semanticResolver: SemanticResolver;
  private readonly bindingRegistry: UnifiedTargetBindingRegistry;
  private readonly sessions = new Map<string, InternalSession>();
  private activeSessionId: string | null = null;
  private guardUnsubscribe: (() => void) | null = null;
  private readonly listeners = new Set<GuidedCoachSessionListener>();

  /** What he was guided through. A guide under way ends with its words. */
  readonly words: WordsKept = allWords(
    listOfWords<InternalSession>({
      all: () => [...this.sessions.values()],
      words: ({ task, templates, steps, lastAnchorWindow, practice }) => [
        ...[task, lastAnchorWindow?.title, practice?.name, practice?.say],
        ...(practice?.parts ?? []).map(({ title }) => title),
        ...[...templates, ...steps].flatMap((step) => [
          ...[step.label, step.title, step.instruction, step.windowTitle, step.selector],
          "control" in step ? step.control : null,
        ]),
      ],
      at: ({ startedAtMs }) => startedAtMs,
      remove: (gone) => {
        for (const { sessionId } of gone) {
          void this.stop(sessionId);
          this.sessions.delete(sessionId);
        }
      },
    }),
    {
      find: (erased) => this.bindingRegistry.words.find(erased),
      drop: (erased) => this.bindingRegistry.words.drop(erased),
    },
  );

  constructor(options: GuidedCoachOptions = {}) {
    this.options = options;
    this.semanticResolver = options.semanticResolver ?? new SemanticResolver();
    this.bindingRegistry =
      options.bindingRegistry ??
      new UnifiedTargetBindingRegistry({
        exclusionPolicy: () => this.resolveExclusionPolicy(),
        antiCheatGuard: () => this.options.antiCheatGuard ?? null,
      });
    if (options.antiCheatGuard) {
      this.guardUnsubscribe = options.antiCheatGuard.onLockChange((locked) => {
        if (locked && this.activeSessionId) {
          void this.stop(this.activeSessionId);
        }
      });
    }
  }

  /**
   * Reports every change to any session (start, next, prev, repeat, replace, stop, completed)
   * to `fn`, whoever caused it. Returns the function that removes the listener.
   */
  addSessionListener(fn: GuidedCoachSessionListener): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private notify(view: GuidedCoachSession, change: GuidedCoachChange): void {
    for (const fn of [...this.listeners]) {
      try {
        fn(view, change);
      } catch {
        // One listener's failure must not break the coach or the listeners after it.
      }
    }
  }

  /** True while the active session is a practice. */
  isPracticeActive(): boolean {
    const session = this.findSession();
    return session !== null && session.active && session.practice !== undefined;
  }

  /**
   * Sets (or, with null, clears) the run's note on a practice card, then re-emits. `parts` go
   * with "Which part?" only: any other question, or none, takes them off.
   */
  setPracticeNote(
    sessionId: string,
    note: {
      say?: string;
      /** With `say`: the line names a file found in his folder. */
      sayNamesFile?: boolean;
      asking?: "which-part" | "did-it-work";
      parts?: readonly CoachPracticePart[];
    } | null,
  ): void {
    const session = this.findSession(sessionId);
    if (!session || !session.active || !session.practice) return;
    const { lessonId, name, say: oldSay, asking: oldAsking, parts: oldParts } = session.practice;
    const say = note ? (note.say === undefined ? oldSay : sanitizeCoachText(note.say, 400)) : "";
    const namesFile = note
      ? note.say === undefined
        ? session.practice.sayNamesFile === true
        : note.sayNamesFile === true
      : false;
    const asking = note ? (note.asking ?? oldAsking) : undefined;
    const parts =
      asking !== "which-part"
        ? undefined
        : note?.parts
          ? note.parts.slice(0, MAX_PRACTICE_PARTS).map((part) => ({
              number: Math.trunc(part.number),
              title: sanitizeCoachText(part.title, 80),
            }))
          : oldParts;
    session.practice = {
      ...session.practice,
      lessonId,
      name,
      ...(say ? { say } : {}),
      ...(say && namesFile ? { sayNamesFile: true as const } : {}),
      ...(asking ? { asking } : {}),
      ...(parts && parts.length > 0 ? { parts } : {}),
    };
    if (!say) {
      delete session.practice.say;
      delete session.practice.sayNamesFile;
    }
    if (!asking) delete session.practice.asking;
    if (!parts || parts.length === 0) delete session.practice.parts;
    this.emitUpdate(session);
  }

  /**
   * Configures the active Practice Mode session's L0–L3 Mastery State and explicit
   * "Show full solution" opt-in toggle, re-emitting the adaptive scaffolding profile.
   */
  setPracticeMasteryState(
    sessionId: string,
    state: {
      masteryLevel: MasteryLevel;
      showFullSolutionEnabled?: boolean;
      repeatedErrors?: number;
      userAskedShowMeHow?: boolean;
      showHighlightClicked?: boolean;
    },
  ): AdaptiveScaffoldingProfile | null {
    const session = this.findSession(sessionId);
    if (!session || !session.active || !session.practice) return null;
    session.masteryLevel = state.masteryLevel;
    if (state.showFullSolutionEnabled !== undefined) {
      session.showFullSolutionEnabled = state.showFullSolutionEnabled === true;
    }
    if (state.repeatedErrors !== undefined) {
      session.repeatedErrors = Math.max(0, Math.trunc(state.repeatedErrors));
    }
    const profile = describeScaffoldingForLevel(state.masteryLevel, {
      repeatedErrors: session.repeatedErrors,
      userAskedShowMeHow: state.userAskedShowMeHow,
      showHighlightClicked: state.showHighlightClicked,
    });
    session.practice = {
      ...session.practice,
      masteryLevel: state.masteryLevel,
      scaffolding: profile,
      showFullSolutionEnabled: session.showFullSolutionEnabled,
    };
    this.emitUpdate(session);
    return profile;
  }

  /** Explicitly toggles "Show full solution" opt-in for an active Practice Mode session. */
  setShowFullSolutionOptIn(sessionId: string, enabled: boolean): boolean {
    const session = this.findSession(sessionId);
    if (!session || !session.active || !session.practice) return false;
    session.showFullSolutionEnabled = enabled === true;
    session.practice = {
      ...session.practice,
      showFullSolutionEnabled: session.showFullSolutionEnabled,
    };
    this.emitUpdate(session);
    return true;
  }

  /** Builds the deterministic Anti-Collapse prompt guardrail for an active Practice Mode session. */
  getPracticePromptGuardrail(sessionId?: string): string | null {
    const session = this.findSession(sessionId);
    if (!session || !session.active || !session.practice) return null;
    return buildAntiCollapsePromptGuardrail({
      skillName: session.practice.name,
      masteryLevel: session.masteryLevel ?? "L0",
      currentHintRung: session.hintRungIndex,
      showFullSolutionEnabled: session.showFullSolutionEnabled,
    });
  }

  /**
   * Evaluates a user turn during active Practice Mode under the deterministic Anti-Collapse policy:
   * frustrated pushback escalates rung-by-rung (`diagnostic_question -> targeted_clue -> visual_highlight`)
   * and NEVER dumps the full solution unless `showFullSolutionEnabled === true`.
   */
  handlePracticeUserTurn(
    sessionId: string,
    userUtterance: string,
    options: {
      stepDiagnosticQuestion?: string;
      stepTargetedClue?: string;
      stepHighlightLabel?: string;
      stepFullSolution?: string;
    } = {},
  ): AntiCollapseTurnDecision | null {
    const session = this.findSession(sessionId);
    if (!session || !session.active || !session.practice) return null;
    const currentStep = session.steps[session.stepIndex];
    const template = session.templates[session.stepIndex];
    const stepTitle = currentStep?.title ?? template?.title ?? template?.label ?? session.task;
    const stepFullSolution =
      options.stepFullSolution ?? template?.instruction ?? currentStep?.instruction ?? stepTitle;

    const decision = evaluateAntiCollapseTurn({
      practiceModeActive: true,
      userUtterance,
      masteryLevel: session.masteryLevel ?? "L1",
      currentHintRung: session.hintRungIndex,
      showFullSolutionEnabled: session.showFullSolutionEnabled,
      stepTitle,
      stepDiagnosticQuestion: options.stepDiagnosticQuestion,
      stepTargetedClue: options.stepTargetedClue,
      stepHighlightLabel: options.stepHighlightLabel ?? currentStep?.label,
      stepFullSolution,
    });

    session.hintRungIndex = decision.nextHintRung;
    session.practice = {
      ...session.practice,
      say: sanitizeCoachText(decision.responseText, 400),
      hintRung: decision.rung,
      showFullSolutionEnabled: session.showFullSolutionEnabled,
    };
    this.emitUpdate(session);
    return decision;
  }

  /** Returns the `UnifiedTargetBindingRegistry` synced with highlighted Guided Coach steps. */
  getBindingRegistry(): UnifiedTargetBindingRegistry {
    return this.bindingRegistry;
  }

  /** Returns the active highlighted `UnifiedTargetBinding`, if any. */
  getActiveUnifiedBinding(): UnifiedTargetBinding | null {
    const active = this.findSession();
    if (active?.bindingId) {
      return this.bindingRegistry.get(active.bindingId);
    }
    return this.bindingRegistry.getActive();
  }

  /** Releases any `AntiCheatBoundaryGuard` subscription and stops active sessions cleanly. */
  async dispose(): Promise<void> {
    if (this.guardUnsubscribe) {
      this.guardUnsubscribe();
      this.guardUnsubscribe = null;
    }
    if (this.activeSessionId) {
      await this.stop(this.activeSessionId);
    }
  }

  private resolveExclusionPolicy(): ExclusionPolicy | null {
    const raw = this.options.exclusionPolicy;
    if (!raw) return null;
    return typeof raw === "function" ? (raw() ?? null) : raw;
  }

  /** Checks `ExclusionPolicy`, canonical private apps, private titles, and banking titles. */
  private findPrivacyBlockReason(
    target: { app?: string | null; title?: string | null },
  ): string | null {
    const app = target.app?.trim() ?? "";
    const title = target.title?.trim() ?? "";
    if (!app && !title) return null;
    const policy = this.resolveExclusionPolicy();
    if (policy) {
      if (app && policy.isExcluded({ app })) {
        return `Guided Coach blocked excluded application "${sanitizeCoachText(app, 60)}".`;
      }
      if (title && policy.isExcluded({ title })) {
        return "Guided Coach blocked window excluded by ExclusionPolicy.";
      }
    }
    if (app && isPrivateAppName(app)) {
      return `Guided Coach refused private/credential application "${sanitizeCoachText(app, 60)}".`;
    }
    if (title && (isPrivateWindowTitle(title) || isBankingWindowTitle(title))) {
      return "Guided Coach refused private, password, or banking window.";
    }
    return null;
  }

  /** Enforces `handsOff`, `ExclusionPolicy` / private-banking guards, and `AntiCheatBoundaryGuard`. */
  private assertCoachingAllowed(
    task: string,
    targets: readonly (string | null | undefined)[] = [],
    windowMeta?: { app?: string | null; title?: string | null },
  ): void {
    if (this.options.isHandsOff?.()) {
      throw new GuidedCoachBlockedError(
        "hands-off",
        "Guided Coach is disabled while Hands-Off mode is active.",
      );
    }
    const privacyReason = this.findPrivacyBlockReason({
      app: windowMeta?.app,
      title: windowMeta?.title,
    });
    if (privacyReason) {
      throw new GuidedCoachBlockedError("excluded-window", privacyReason);
    }
    for (const candidate of targets) {
      if (!candidate) continue;
      const targetReason = this.findPrivacyBlockReason({ title: candidate });
      if (targetReason) {
        throw new GuidedCoachBlockedError("excluded-window", targetReason);
      }
    }
    assertAntiCheatBoundary("guided_coach", {
      guard: this.options.antiCheatGuard,
      targets: [task, ...targets],
    });
  }

  private async resolveStep(
    session: InternalSession,
    stepIndex: number,
    isInitial: boolean,
  ): Promise<GuidedCoachStep> {
    const totalSteps = session.templates.length;
    const clampedIdx = Math.max(0, Math.min(totalSteps - 1, stepIndex));
    const template = session.templates[clampedIdx] ?? {
      label: "Guided step",
      instruction: "Follow the highlighted element.",
    };

    if (this.options.isHandsOff?.()) {
      await this.stop(session.sessionId);
      throw new GuidedCoachBlockedError(
        "hands-off",
        "Guided Coach stopped because Hands-Off mode is active.",
      );
    }

    const gen = this.bumpResolveGen(session, clampedIdx);
    const practice = session.practice !== undefined;
    // Practice: `highlight: false` is a card with no window lookup, no controls read and no ring.
    const cardOnly = practice && template.highlight === false;
    const resolveWindowFn = practice
      ? session.resolveWindow
      : (session.resolveWindow ?? this.options.resolveWindow);
    const windowResolution = cardOnly
      ? { win: null, windowMissing: false, spatialContext: null }
      : await resolveTargetWindow(
          this.options,
          session.task,
          resolveWindowFn,
          { windowTitle: template.windowTitle, windowId: template.windowId },
          practice,
        );

    if (windowResolution.blocked) {
      await this.stop(session.sessionId);
      throw new GuidedCoachBlockedError(
        windowResolution.blocked.reason,
        windowResolution.blocked.message,
      );
    }

    const win = windowResolution.win;
    // A practice with no window just shows the card; it never pauses for a re-anchor.
    const windowMissing = !practice && windowResolution.windowMissing;

    // Refuse and immediately tear down on excluded/private/banking windows.
    const privacyBlock = this.findPrivacyBlockReason({
      app: win?.app,
      title: win?.title ?? template.windowTitle,
    });
    if (privacyBlock) {
      await this.stop(session.sessionId);
      throw new GuidedCoachBlockedError("excluded-window", privacyBlock);
    }

    // Refuse immediately if the resolved window or step target belongs to a protected/anti-cheat game.
    const protectedHit = findProtectedGameTarget(
      session.task,
      win?.title,
      win?.app,
      template.windowTitle,
    );
    if (protectedHit || this.options.antiCheatGuard?.isVirtualHidLocked()) {
      await this.stop(session.sessionId);
      assertAntiCheatBoundary("guided_coach", {
        guard: this.options.antiCheatGuard,
        targets: [session.task, win?.title, win?.app, template.windowTitle],
      });
    }

    const prevAnchor = session.lastAnchorWindow;
    const movedOrResized = windowGeometryChanged(prevAnchor, win);

    const baseTitle = template.label ?? template.title ?? `Step ${clampedIdx + 1}`;
    const labelFn = session.getTargetLabel ?? this.options.getTargetLabel;
    let rawLabel = baseTitle;
    if (labelFn) {
      try {
        rawLabel = await labelFn(session.task, clampedIdx);
      } catch {
        rawLabel = baseTitle;
      }
    } else if (win?.title && !template.label) {
      rawLabel = win.title;
    }

    const customVerifyOk = template.verifyTarget ? template.verifyTarget(win) : true;
    const rawExplicitRect = template.targetRect ?? template.bounds;
    let adjustedExplicitRect = rawExplicitRect;
    if (rawExplicitRect && prevAnchor && win && movedOrResized) {
      const dx = win.x - prevAnchor.x;
      const dy = win.y - prevAnchor.y;
      if (prevAnchor.width === win.width && prevAnchor.height === win.height) {
        adjustedExplicitRect = {
          x: rawExplicitRect.x + dx,
          y: rawExplicitRect.y + dy,
          width: rawExplicitRect.width,
          height: rawExplicitRect.height,
        };
      }
    }

    // Attempt real AT-SPI2 / Windows UIA / macOS AXUIElement grounding via SemanticResolver first.
    let a11yGrounded: {
      rect: CoachBounds | null;
      label?: string;
      selector?: string;
      source: CoachGroundingSource;
      tier: PriorityTier | null;
      blockedPassword?: boolean;
    } = { rect: null, source: "none", tier: null };

    if (!windowMissing && !rawExplicitRect && !cardOnly) {
      const control = template.control?.trim();
      a11yGrounded = await groundTargetViaAccessibility(this.semanticResolver, this.options, {
        win,
        spatialContext: windowResolution.spatialContext,
        query: practice
          ? (control || baseTitle)
          : `${baseTitle} ${template.instruction} ${session.task}`,
        selectorHint: template.selector,
        ...(practice
          ? {
              practice: {
                ...(control ? { control } : {}),
                titleTokens: tokenizeQuery(baseTitle),
              },
            }
          : {}),
      });
      if (a11yGrounded.blockedPassword) {
        await this.stop(session.sessionId);
        throw new GuidedCoachBlockedError(
          "password-field",
          "Guided Coach refused and stopped over a password or secure input field.",
        );
      }
    }

    // A newer resolution or template swap for this index began while this one awaited: its
    // card is the one to keep, so this stale one writes nothing and hands back the current step.
    const current = session.steps[clampedIdx];
    if (session.resolveGen.get(clampedIdx) !== gen && current) return current;

    if (a11yGrounded.label && !labelFn && !template.label) {
      rawLabel = a11yGrounded.label;
    }

    const cleanLabel = sanitizeCoachText(rawLabel, 160) || "Target element";
    const cleanTitle = sanitizeCoachText(baseTitle, 160) || `Step ${clampedIdx + 1}`;
    const cleanInstruction = sanitizeCoachText(template.instruction, 280) || cleanTitle;
    const cleanWindowTitle =
      sanitizeCoachText(win?.title ?? template.windowTitle ?? "", 160) || null;
    const cleanWindowId = sanitizeCoachText(win?.id ?? template.windowId ?? "", 120) || undefined;
    const selector = sanitizeCoachText(
      template.selector ?? a11yGrounded.selector ?? `#coach-target-step-${clampedIdx + 1}`,
      120,
    );

    let resolvedRect: CoachBounds | null = null;
    let rectVerified = false;
    let groundingSource: CoachGroundingSource = "none";
    let groundingTier: PriorityTier | null = null;

    if (!windowMissing && !cardOnly) {
      if (a11yGrounded.rect) {
        resolvedRect = a11yGrounded.rect;
        rectVerified = true;
        groundingSource = a11yGrounded.source;
        groundingTier = a11yGrounded.tier;
      } else if (adjustedExplicitRect) {
        const res = resolveVerifiedTargetRect(win, adjustedExplicitRect);
        resolvedRect = res.rect;
        rectVerified = res.verified;
        groundingSource = res.verified ? "explicit-rect" : "none";
        groundingTier = res.verified ? "os_api" : null;
      } else if (win && !practice) {
        const res = resolveVerifiedTargetRect(win, null);
        resolvedRect = res.rect;
        rectVerified = res.verified;
        groundingSource = res.verified ? "window-region" : "none";
        groundingTier = res.verified ? "os_api" : null;
      }
    }

    if (win) {
      session.lastAnchorWindow = { ...win };
    }

    const targetVerified = !windowMissing && customVerifyOk && rectVerified;
    const reanchorRequired =
      windowMissing ||
      !customVerifyOk ||
      (!practice && !isInitial && resolveWindowFn !== undefined && !win);

    const status: GuidedCoachStep["status"] = reanchorRequired
      ? "reanchor"
      : session.completed
        ? "completed"
        : "active";

    const targetRect = reanchorRequired || !targetVerified ? null : resolvedRect;

    const highlight: CoachHighlight | null = reanchorRequired || (practice && !targetRect)
      ? null
      : {
          bounds: targetRect,
          selector,
          label: cleanLabel,
          verified: targetVerified,
          ...(cleanWindowId ? { windowId: cleanWindowId } : {}),
          ...(cleanWindowTitle ? { windowTitle: cleanWindowTitle } : {}),
        };

    const narration = buildAriaNarration({
      stepIndex: clampedIdx,
      totalSteps,
      title: cleanTitle,
      instruction: cleanInstruction,
      targetLabel: cleanLabel,
      windowTitle: cleanWindowTitle,
      status,
    });

    let bindingId = session.bindingId ?? session.unifiedTarget?.bindingId;
    if (targetVerified && targetRect) {
      const windowBounds = win
        ? { x: win.x, y: win.y, width: win.width, height: win.height }
        : undefined;
      if (bindingId && this.bindingRegistry.get(bindingId)) {
        const updated = this.bindingRegistry.markHighlighted(bindingId, {
          bounds: targetRect,
          windowBounds,
          highlightLabel: cleanLabel,
        });
        bindingId = updated?.bindingId ?? bindingId;
      } else {
        try {
          const bound = this.bindingRegistry.bindTarget({
            bindingId,
            app: win?.app ?? "desktop",
            windowId: cleanWindowId ?? `coach:${session.sessionId}`,
            windowTitle: cleanWindowTitle ?? cleanLabel,
            controlIdentity: {
              controlId: session.unifiedTarget?.controlId ?? selector,
              name: cleanLabel,
              selector,
            },
            taskRevision: session.unifiedTarget?.taskRevision ?? 1,
            requestRevision: session.unifiedTarget?.requestRevision ?? 1,
            projectKey: session.unifiedTarget?.projectKey ?? "",
            branch: session.unifiedTarget?.branch ?? "",
            targetName: session.unifiedTarget?.targetName ?? cleanLabel,
            bounds: targetRect,
            windowBounds,
            state: {
              label: cleanLabel,
              visible: true,
              ...(session.unifiedTarget?.buildStatus
                ? { buildStatus: session.unifiedTarget.buildStatus }
                : {}),
              ...(session.unifiedTarget?.errorSummary
                ? { errorSummary: session.unifiedTarget.errorSummary }
                : {}),
            },
            status: "highlighted",
            ...(groundingTier ? { lastResolvedTier: groundingTier } : {}),
            highlightLabel: cleanLabel,
          });
          bindingId = bound.bindingId;
          session.bindingId = bindingId;
        } catch {
          // Privacy / game guards on the registry fail closed cleanly without breaking read-only status.
        }
      }
    }

    const step: GuidedCoachStep = {
      index: clampedIdx,
      stepIndex: clampedIdx,
      totalSteps,
      label: cleanLabel,
      title: cleanTitle,
      instruction: cleanInstruction,
      status,
      reanchorRequired,
      ...(movedOrResized && targetVerified ? { reanchored: true } : {}),
      targetRect,
      windowTitle: cleanWindowTitle,
      targetVerified,
      groundingSource: reanchorRequired || !targetVerified ? "none" : groundingSource,
      groundingTier: reanchorRequired || !targetVerified ? null : groundingTier,
      highlight,
      bounds: targetRect,
      selector: highlight?.selector ?? null,
      executedMutatingAction: false,
      readOnly: true,
      ariaAnnouncement: narration.ariaAnnouncement,
      spokenDescription: narration.spokenDescription,
      voiceHints: narration.voiceHints,
      ...(bindingId ? { bindingId } : {}),
    };
    session.steps[clampedIdx] = step;
    return step;
  }

  private bumpResolveGen(session: InternalSession, index: number): number {
    const gen = (session.resolveGen.get(index) ?? 0) + 1;
    session.resolveGen.set(index, gen);
    return gen;
  }

  private toPublicSession(session: InternalSession): GuidedCoachSession {
    const currentStep = session.steps[session.stepIndex] ?? null;
    return {
      sessionId: session.sessionId,
      task: session.task,
      active: session.active,
      completed: session.completed,
      stepIndex: session.stepIndex,
      totalSteps: session.templates.length,
      currentStep,
      steps: [...session.steps],
      ...(session.practice ? { practice: { ...session.practice } } : {}),
    };
  }

  private emitUpdate(session: InternalSession): GuidedCoachSession {
    const view = this.toPublicSession(session);
    this.options.onStepChange?.(view);
    if (this.options.onHighlight) {
      if (!view.active || !view.currentStep) {
        // A session closed by a newer one (a resolve still finishing) leaves the live card up.
        const live = this.activeSessionId ? this.sessions.get(this.activeSessionId) : undefined;
        const anotherLive = live?.active === true && live.sessionId !== view.sessionId;
        if (view.active || !anotherLive) this.options.onHighlight(null);
      } else {
        this.options.onHighlight({
          sessionId: view.sessionId,
          active: view.active,
          stepIndex: view.stepIndex,
          totalSteps: view.totalSteps,
          label: view.currentStep.label,
          title: view.currentStep.title,
          instruction: view.currentStep.instruction,
          targetRect: view.currentStep.targetRect,
          windowTitle: view.currentStep.windowTitle,
          targetVerified: view.currentStep.targetVerified,
          highlight: view.currentStep.highlight,
          ariaAnnouncement: view.currentStep.ariaAnnouncement,
          reanchorRequired: view.currentStep.reanchorRequired,
          ...(view.currentStep.bindingId ? { bindingId: view.currentStep.bindingId } : {}),
          ...(view.practice ? { practice: view.practice } : {}),
        });
      }
    }
    if (this.options.onUnifiedGazeTarget) {
      if (!view.active || !view.currentStep?.targetVerified || !view.currentStep.targetRect) {
        this.options.onUnifiedGazeTarget(null);
      } else {
        const bound = view.currentStep.bindingId
          ? this.bindingRegistry.get(view.currentStep.bindingId)
          : this.bindingRegistry.getActive();
        const stageRect = this.options.getStageBounds?.() ?? null;
        if (stageRect) {
          const gaze = computeUnifiedTargetGazeSignal({
            binding: bound,
            targetRect: view.currentStep.targetRect,
            stageRect,
            handsOff: this.options.isHandsOff?.() === true,
          });
          this.options.onUnifiedGazeTarget(gaze.targetKind === "none" ? null : gaze);
        }
      }
    }
    return view;
  }

  async start(
    task: string,
    options: {
      steps?: readonly GuidedCoachStepInput[];
      resolveWindow?: (task: string) => Promise<CoachWindowTarget | null>;
      getTargetLabel?: (task: string, stepIndex: number) => Promise<string>;
      unifiedTarget?: GuidedCoachUnifiedTargetContext;
      /** Walks a lesson he wrote: anchors only to `resolveWindow`, rings only a name match. */
      practice?: {
        lessonId: string;
        name: string;
        masteryLevel?: MasteryLevel;
        showFullSolutionEnabled?: boolean;
      };
    } = {},
  ): Promise<GuidedCoachSession> {
    const cleanTask = sanitizeCoachText(task, 200) || "Guided walkthrough";
    const stepWindowTitles = (options.steps ?? []).map((s) => s.windowTitle);
    this.assertCoachingAllowed(cleanTask, stepWindowTitles);

    const practice = options.practice !== undefined;
    // A practice where no step can highlight (a quiet run, a run of hints) looks up no window at
    // start; a step he later asks to see in full still anchors through `session.resolveWindow`.
    const anyRing = (options.steps ?? []).some((s) => s.highlight !== false);
    const resolveWindowFn = practice
      ? anyRing
        ? options.resolveWindow
        : undefined
      : (options.resolveWindow ?? this.options.resolveWindow);
    const initialResolution = await resolveTargetWindow(
      this.options,
      cleanTask,
      resolveWindowFn,
      {},
      practice,
    );
    if (initialResolution.blocked) {
      throw new GuidedCoachBlockedError(
        initialResolution.blocked.reason,
        initialResolution.blocked.message,
      );
    }
    const initialWindow = initialResolution.win;
    if (initialWindow) {
      this.assertCoachingAllowed(
        cleanTask,
        [initialWindow.title, initialWindow.app],
        { app: initialWindow.app, title: initialWindow.title },
      );
    }

    let rawSteps: readonly GuidedCoachStepInput[] | null =
      options.steps && options.steps.length > 0 ? options.steps : null;
    if (!rawSteps && this.options.planSteps) {
      rawSteps = await this.options.planSteps(cleanTask, initialWindow);
    }

    const templates: GuidedCoachStepInput[] =
      rawSteps && rawSteps.length > 0
        ? rawSteps.map(sanitizeStepInput)
        : buildStructuredFallbackPlan(cleanTask, initialWindow);

    const sessionId = randomUUID();
    const session: InternalSession = {
      sessionId,
      startedAtMs: Date.now(),
      task: cleanTask,
      active: true,
      completed: false,
      stepIndex: 0,
      templates,
      steps: [],
      resolveGen: new Map(),
      lastAnchorWindow: initialWindow ? { ...initialWindow } : null,
      resolveWindow: options.resolveWindow,
      getTargetLabel: options.getTargetLabel,
      showFullSolutionEnabled: options.practice?.showFullSolutionEnabled === true,
      hintRungIndex: 0,
      repeatedErrors: 0,
      ...(options.practice?.masteryLevel ? { masteryLevel: options.practice.masteryLevel } : {}),
      ...(options.unifiedTarget ? { unifiedTarget: { ...options.unifiedTarget } } : {}),
      ...(options.unifiedTarget?.bindingId ? { bindingId: options.unifiedTarget.bindingId } : {}),
      ...(options.practice
        ? {
            practice: {
              lessonId: sanitizeCoachText(options.practice.lessonId, 80),
              name: sanitizeCoachText(options.practice.name, 120),
              ...(options.practice.masteryLevel
                ? {
                    masteryLevel: options.practice.masteryLevel,
                    scaffolding: describeScaffoldingForLevel(options.practice.masteryLevel),
                    showFullSolutionEnabled: options.practice.showFullSolutionEnabled === true,
                  }
                : {}),
            },
          }
        : {}),
    };
    // A new session replaces an active one: say so, so a listener is not left with a live ghost.
    const prior = this.activeSessionId ? this.sessions.get(this.activeSessionId) : undefined;
    if (prior?.active) {
      prior.active = false;
      this.notify(this.toPublicSession(prior), "stop");
    }
    this.sessions.set(sessionId, session);
    this.activeSessionId = sessionId;

    for (let i = templates.length - 1; i >= 0; i -= 1) {
      await this.resolveStep(session, i, i === 0);
    }
    session.stepIndex = 0;
    const view = this.emitUpdate(session);
    this.notify(view, "start");
    return view;
  }

  /**
   * Swaps one step's input. On the current step it re-resolves, re-emits and fires "replace"
   * and returns the new step; on any other index it only stores the swap (fires nothing,
   * returns null; the step is resolved when reached). Never stops the session. Returns null
   * for an unknown or inactive session or an index out of range.
   */
  async replaceStep(
    sessionId: string,
    index: number,
    input: GuidedCoachStepInput,
  ): Promise<GuidedCoachStep | null> {
    const session = this.sessions.get(sessionId);
    if (!session || !session.active) return null;
    if (!Number.isInteger(index) || index < 0 || index >= session.templates.length) return null;
    session.templates[index] = sanitizeStepInput(input);
    this.bumpResolveGen(session, index);
    if (index !== session.stepIndex) return null;
    const step = await this.resolveStep(session, index, false);
    const view = this.emitUpdate(session);
    this.notify(view, "replace");
    return step;
  }

  private findSession(sessionId?: string): InternalSession | null {
    const id = sessionId?.trim() || this.activeSessionId;
    if (!id) return null;
    return this.sessions.get(id) ?? null;
  }

  async nextStep(sessionId?: string): Promise<GuidedCoachStep | null> {
    const session = this.findSession(sessionId);
    if (!session || !session.active) return null;
    if (this.options.isHandsOff?.() || this.options.antiCheatGuard?.isVirtualHidLocked()) {
      await this.stop(session.sessionId);
      return null;
    }
    const nextIdx = Math.min(session.templates.length - 1, session.stepIndex + 1);
    const onLast = session.stepIndex >= session.templates.length - 1;
    if (onLast) {
      session.completed = true;
    }
    session.stepIndex = nextIdx;
    session.hintRungIndex = 0;
    const step = await this.resolveStep(session, nextIdx, false);
    this.notify(this.emitUpdate(session), onLast ? "completed" : "next");
    return step;
  }

  async prevStep(sessionId?: string): Promise<GuidedCoachStep | null> {
    const session = this.findSession(sessionId);
    if (!session || !session.active) return null;
    if (this.options.isHandsOff?.() || this.options.antiCheatGuard?.isVirtualHidLocked()) {
      await this.stop(session.sessionId);
      return null;
    }
    const prevIdx = Math.max(0, session.stepIndex - 1);
    session.completed = false;
    session.stepIndex = prevIdx;
    session.hintRungIndex = 0;
    const step = await this.resolveStep(session, prevIdx, false);
    this.notify(this.emitUpdate(session), "prev");
    return step;
  }

  async repeatStep(sessionId?: string): Promise<GuidedCoachStep | null> {
    const session = this.findSession(sessionId);
    if (!session || !session.active) return null;
    if (this.options.isHandsOff?.() || this.options.antiCheatGuard?.isVirtualHidLocked()) {
      await this.stop(session.sessionId);
      return null;
    }
    const step = await this.resolveStep(session, session.stepIndex, false);
    this.notify(this.emitUpdate(session), "repeat");
    return step;
  }

  /**
   * Re-grounds the active step's bounding box after a window move or resize, re-querying
   * live accessibility bounds via `SemanticResolver` and pausing cleanly if the window vanished.
   */
  async reanchor(sessionId?: string): Promise<GuidedCoachStep | null> {
    return this.repeatStep(sessionId);
  }

  async stop(sessionId?: string): Promise<GuidedCoachSession | null> {
    const session = this.findSession(sessionId);
    if (!session) return null;
    if (session.active) {
      session.active = false;
      if (this.activeSessionId === session.sessionId) {
        this.activeSessionId = null;
      }
      const view = this.emitUpdate(session);
      this.notify(view, "stop");
      return view;
    }
    return this.toPublicSession(session);
  }

  getSession(sessionId?: string): GuidedCoachSession | null {
    const session = this.findSession(sessionId);
    return session ? this.toPublicSession(session) : null;
  }

  async handleVoiceCommand(
    command: string,
    sessionId?: string,
  ): Promise<{
    handled: boolean;
    action: string;
    session: GuidedCoachSession | null;
    step?: GuidedCoachStep | null;
  }> {
    const normalized = command.trim().toLowerCase();
    if (/^(?:next|next step|skip|continue)$/.test(normalized)) {
      const step = await this.nextStep(sessionId);
      return { handled: true, action: "next", session: this.getSession(sessionId), step };
    }
    if (/^(?:prev|previous|previous step|back|go back)$/.test(normalized)) {
      const step = await this.prevStep(sessionId);
      return { handled: true, action: "prev", session: this.getSession(sessionId), step };
    }
    if (/^(?:repeat|say again|again)$/.test(normalized)) {
      const step = await this.repeatStep(sessionId);
      return { handled: true, action: "repeat", session: this.getSession(sessionId), step };
    }
    if (/^(?:stop|stop coaching|exit coaching|cancel|quit)$/.test(normalized)) {
      const session = await this.stop(sessionId);
      return { handled: true, action: "stop", session, step: null };
    }
    if (/^(?:status|where am i)$/.test(normalized)) {
      const session = this.getSession(sessionId);
      return { handled: true, action: "status", session, step: session?.currentStep ?? null };
    }
    return { handled: false, action: "unknown", session: this.getSession(sessionId), step: null };
  }
}

/**
 * Dispatches normalized post-wake voice commands for coaching, accessibility, and app controls.
 * Unmatched conversational utterances fall through (`matched: false`) to the LLM Brain.
 */
export async function dispatchVoiceCommand(
  utterance: string,
  handlers: VoiceCommandHandlers,
  options: VoiceCommandDispatchOptions = {},
): Promise<VoiceCommandDispatchResult> {
  return matchAndDispatchVoiceCommand(utterance, handlers, options);
}
