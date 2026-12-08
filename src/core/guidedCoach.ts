import { randomUUID } from "node:crypto";
import {
  assertAntiCheatBoundary,
  findProtectedGameTarget,
  type AntiCheatBoundaryGuard,
} from "./antiCheatGuard.ts";
import { withoutSecrets } from "./secrets.ts";
import type { SpatialContextBinder } from "./spatialBinding.ts";
import { cleanForSpeech } from "./voice/speechText.ts";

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
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CoachHighlight {
  bounds: CoachBounds | null;
  selector: string;
  label: string;
  verified: boolean;
  windowId?: string;
  windowTitle?: string;
}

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
}

export interface AriaNarration {
  ariaAnnouncement: string;
  spokenDescription: string;
  voiceHints: readonly string[];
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
  targetRect: CoachBounds | null;
  windowTitle: string | null;
  targetVerified: boolean;
  highlight: CoachHighlight | null;
  bounds: CoachBounds | null;
  selector: string | null;
  executedMutatingAction: false;
  readOnly: true;
  ariaAnnouncement: string;
  spokenDescription: string;
  voiceHints: readonly string[];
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
  /** Optional custom predicate verifying that the step's target is currently valid. */
  verifyTarget?: (win: CoachWindowTarget | null) => boolean;
}

export type GuidedCoachBlockReason = "hands-off" | "anti-cheat" | "fullscreen-game";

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
  onStepChange?: (session: GuidedCoachSession) => void;
  onHighlight?: (payload: CoachOverlayPayload | null) => void;
  spatialBinder?: SpatialContextBinder;
}

const DEFAULT_VOICE_HINTS: readonly string[] = ["next", "previous", "repeat", "skip", "stop"];

const HTML_TAG_RE = /<[^>]*>/g;
// eslint-disable-next-line no-control-regex
const CONTROL_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Strips HTML tags, control/bidi characters, and credentials from coach overlay/ARIA text. */
export function sanitizeCoachText(raw: string, maxChars = 320): string {
  const withoutScripts = raw
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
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

/** Validates and clamps a target rectangle; returns null for zero-area or non-finite bounds. */
export function validateCoachBounds(raw: CoachBounds | null | undefined): CoachBounds | null {
  if (!raw) return null;
  if (
    !Number.isFinite(raw.x) ||
    !Number.isFinite(raw.y) ||
    !Number.isFinite(raw.width) ||
    !Number.isFinite(raw.height)
  ) {
    return null;
  }
  const width = Math.round(raw.width);
  const height = Math.round(raw.height);
  if (width < 8 || height < 8 || width > 16_384 || height > 16_384) {
    return null;
  }
  return {
    x: Math.round(raw.x),
    y: Math.round(raw.y),
    width,
    height,
  };
}

/**
 * Verifies that an explicit `targetRect` is geometrically grounded against an optional
 * resolved window (intersecting or within a small toolbar/popover margin) so stale or
 * fabricated off-window coordinates are never highlighted.
 */
export function verifyCoachTargetRect(
  rect: CoachBounds | null,
  win: CoachWindowTarget | null,
): boolean {
  if (!rect) return false;
  if (!win) return true;
  if (
    !Number.isFinite(win.x) ||
    !Number.isFinite(win.y) ||
    !Number.isFinite(win.width) ||
    !Number.isFinite(win.height) ||
    win.width < 16 ||
    win.height < 16
  ) {
    return false;
  }
  const margin = 48;
  const rx2 = rect.x + rect.width;
  const ry2 = rect.y + rect.height;
  const wx1 = win.x - margin;
  const wy1 = win.y - margin;
  const wx2 = win.x + win.width + margin;
  const wy2 = win.y + win.height + margin;
  return rect.x < wx2 && rx2 > wx1 && rect.y < wy2 && ry2 > wy1;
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

/**
 * Resolves a verified target rectangle strictly from real explicit `targetRect` or verified
 * window geometry. NEVER invents hardcoded `(120, 120 + 40*i)` screen coordinates.
 */
function resolveVerifiedTargetRect(
  win: CoachWindowTarget | null,
  customRaw: CoachBounds | null | undefined,
): { rect: CoachBounds | null; verified: boolean } {
  const custom = validateCoachBounds(customRaw);
  if (custom) {
    const ok = verifyCoachTargetRect(custom, win);
    return ok ? { rect: custom, verified: true } : { rect: null, verified: false };
  }
  if (win && validateCoachBounds(win)) {
    const padX = Math.min(16, Math.max(4, Math.round(win.width * 0.03)));
    const padY = Math.min(16, Math.max(4, Math.round(win.height * 0.04)));
    const rect = validateCoachBounds({
      x: win.x + padX,
      y: win.y + padY,
      width: Math.max(32, win.width - padX * 2),
      height: Math.max(32, Math.min(win.height - padY * 2, Math.round(win.height * 0.28))),
    });
    return { rect, verified: rect !== null };
  }
  return { rect: null, verified: false };
}

interface InternalSession {
  sessionId: string;
  task: string;
  active: boolean;
  completed: boolean;
  stepIndex: number;
  templates: GuidedCoachStepInput[];
  steps: GuidedCoachStep[];
  resolveWindow?: (task: string) => Promise<CoachWindowTarget | null>;
  getTargetLabel?: (task: string, stepIndex: number) => Promise<string>;
}

/**
 * Strictly read-only "Show Me How" interactive coach (`O-3b`).
 *
 * - Plans and steps through verified structured targets (`label`, `instruction`, `targetRect?`,
 *   `windowTitle?`, `stepIndex`, `totalSteps`) with ZERO fabricated screen coordinates.
 * - Never invokes mutating OS input injectors or modifies target state.
 * - Refuses and auto-tears down immediately on `AntiCheatBoundaryGuard` locks, protected/fullscreen
 *   games, or Hands-Off mode.
 */
export class GuidedCoach {
  private readonly options: GuidedCoachOptions;
  private readonly sessions = new Map<string, InternalSession>();
  private activeSessionId: string | null = null;
  private guardUnsubscribe: (() => void) | null = null;

  constructor(options: GuidedCoachOptions = {}) {
    this.options = options;
    if (options.antiCheatGuard) {
      this.guardUnsubscribe = options.antiCheatGuard.onLockChange((locked) => {
        if (locked && this.activeSessionId) {
          void this.stop(this.activeSessionId);
        }
      });
    }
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

  /** Enforces `handsOff` and `AntiCheatBoundaryGuard` / protected-game refusal before any step. */
  private assertCoachingAllowed(
    task: string,
    targets: readonly (string | null | undefined)[] = [],
  ): void {
    if (this.options.isHandsOff?.()) {
      throw new GuidedCoachBlockedError(
        "hands-off",
        "Guided Coach is disabled while Hands-Off mode is active.",
      );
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

    const resolveWindowFn = session.resolveWindow ?? this.options.resolveWindow;
    let win: CoachWindowTarget | null = null;
    let windowMissing = false;
    if (resolveWindowFn) {
      try {
        win = await resolveWindowFn(session.task);
        if (!win) windowMissing = true;
      } catch {
        windowMissing = true;
      }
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

    const cleanLabel = sanitizeCoachText(rawLabel, 160) || "Target element";
    const cleanTitle = sanitizeCoachText(baseTitle, 160) || `Step ${clampedIdx + 1}`;
    const cleanInstruction = sanitizeCoachText(template.instruction, 280) || cleanTitle;
    const cleanWindowTitle =
      sanitizeCoachText(win?.title ?? template.windowTitle ?? "", 160) || null;
    const cleanWindowId = sanitizeCoachText(win?.id ?? template.windowId ?? "", 120) || undefined;
    const selector = sanitizeCoachText(
      template.selector ?? `#coach-target-step-${clampedIdx + 1}`,
      120,
    );

    const customVerifyOk = template.verifyTarget ? template.verifyTarget(win) : true;
    const explicitRect = template.targetRect ?? template.bounds;
    const { rect: resolvedRect, verified: rectVerified } = windowMissing
      ? { rect: null, verified: false }
      : resolveVerifiedTargetRect(win, explicitRect);

    const targetVerified = !windowMissing && customVerifyOk && rectVerified;
    const reanchorRequired =
      windowMissing ||
      !customVerifyOk ||
      (!isInitial && resolveWindowFn !== undefined && !win);

    const status: GuidedCoachStep["status"] = reanchorRequired
      ? "reanchor"
      : session.completed
        ? "completed"
        : "active";

    const targetRect = reanchorRequired || !targetVerified ? null : resolvedRect;

    const highlight: CoachHighlight | null = reanchorRequired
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

    const step: GuidedCoachStep = {
      index: clampedIdx,
      stepIndex: clampedIdx,
      totalSteps,
      label: cleanLabel,
      title: cleanTitle,
      instruction: cleanInstruction,
      status,
      reanchorRequired,
      targetRect,
      windowTitle: cleanWindowTitle,
      targetVerified,
      highlight,
      bounds: targetRect,
      selector: highlight?.selector ?? null,
      executedMutatingAction: false,
      readOnly: true,
      ariaAnnouncement: narration.ariaAnnouncement,
      spokenDescription: narration.spokenDescription,
      voiceHints: narration.voiceHints,
    };
    session.steps[clampedIdx] = step;
    return step;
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
    };
  }

  private emitUpdate(session: InternalSession): GuidedCoachSession {
    const view = this.toPublicSession(session);
    this.options.onStepChange?.(view);
    if (this.options.onHighlight) {
      if (!view.active || !view.currentStep) {
        this.options.onHighlight(null);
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
        });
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
    } = {},
  ): Promise<GuidedCoachSession> {
    const cleanTask = sanitizeCoachText(task, 200) || "Guided walkthrough";
    const stepWindowTitles = (options.steps ?? []).map((s) => s.windowTitle);
    this.assertCoachingAllowed(cleanTask, stepWindowTitles);

    const resolveWindowFn = options.resolveWindow ?? this.options.resolveWindow;
    let initialWindow: CoachWindowTarget | null = null;
    if (resolveWindowFn) {
      try {
        initialWindow = await resolveWindowFn(cleanTask);
      } catch {
        initialWindow = null;
      }
    }
    if (initialWindow) {
      this.assertCoachingAllowed(cleanTask, [initialWindow.title, initialWindow.app]);
    }

    let rawSteps: readonly GuidedCoachStepInput[] | null =
      options.steps && options.steps.length > 0 ? options.steps : null;
    if (!rawSteps && this.options.planSteps) {
      rawSteps = await this.options.planSteps(cleanTask, initialWindow);
    }

    const templates: GuidedCoachStepInput[] =
      rawSteps && rawSteps.length > 0
        ? rawSteps.map((s) => {
            const label = sanitizeCoachText(s.label ?? s.title ?? "Step", 160) || "Step";
            const rect = validateCoachBounds(s.targetRect ?? s.bounds);
            return {
              label,
              title: label,
              instruction: sanitizeCoachText(s.instruction, 280) || "Follow step.",
              ...(s.selector ? { selector: sanitizeCoachText(s.selector, 120) } : {}),
              ...(rect ? { targetRect: rect, bounds: rect } : {}),
              ...(s.windowTitle ? { windowTitle: sanitizeCoachText(s.windowTitle, 160) } : {}),
              ...(s.windowId ? { windowId: sanitizeCoachText(s.windowId, 120) } : {}),
              ...(s.verifyTarget ? { verifyTarget: s.verifyTarget } : {}),
            };
          })
        : buildStructuredFallbackPlan(cleanTask, initialWindow);

    const sessionId = randomUUID();
    const session: InternalSession = {
      sessionId,
      task: cleanTask,
      active: true,
      completed: false,
      stepIndex: 0,
      templates,
      steps: [],
      resolveWindow: options.resolveWindow,
      getTargetLabel: options.getTargetLabel,
    };
    this.sessions.set(sessionId, session);
    this.activeSessionId = sessionId;

    for (let i = templates.length - 1; i >= 0; i -= 1) {
      await this.resolveStep(session, i, i === 0);
    }
    session.stepIndex = 0;
    return this.emitUpdate(session);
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
    if (session.stepIndex >= session.templates.length - 1) {
      session.completed = true;
    }
    session.stepIndex = nextIdx;
    const step = await this.resolveStep(session, nextIdx, false);
    this.emitUpdate(session);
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
    const step = await this.resolveStep(session, prevIdx, false);
    this.emitUpdate(session);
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
    this.emitUpdate(session);
    return step;
  }

  async stop(sessionId?: string): Promise<GuidedCoachSession | null> {
    const session = this.findSession(sessionId);
    if (!session) return null;
    if (session.active) {
      session.active = false;
      if (this.activeSessionId === session.sessionId) {
        this.activeSessionId = null;
      }
      return this.emitUpdate(session);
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

export interface VoiceCommandHandlers {
  coachStart?: (task: string) => Promise<unknown> | unknown;
  coachNext?: () => Promise<unknown> | unknown;
  coachPrev?: () => Promise<unknown> | unknown;
  coachRepeat?: () => Promise<unknown> | unknown;
  coachStop?: () => Promise<unknown> | unknown;
  setHandsOff?: (enabled: boolean) => Promise<unknown> | unknown;
  stopListening?: () => Promise<unknown> | unknown;
  openWorkbench?: () => Promise<unknown> | unknown;
  openSettings?: () => Promise<unknown> | unknown;
  forgetLastTurn?: () => Promise<unknown> | unknown;
}

export interface VoiceCommandDispatchResult {
  matched: boolean;
  handled: boolean;
  command?: string;
  detail?: string;
}

/**
 * Dispatches normalized post-wake voice commands for coaching, accessibility, and app controls.
 * Unmatched conversational utterances fall through (`matched: false`) to the LLM Brain.
 */
export async function dispatchVoiceCommand(
  utterance: string,
  handlers: VoiceCommandHandlers,
): Promise<VoiceCommandDispatchResult> {
  const clean = utterance.trim();
  if (!clean) return { matched: false, handled: false };
  const lower = clean.toLowerCase().replace(/(?<![.!?])[.!?]+$/g, "").trim();

  const showMeMatch = /^show me how(?:\s+to)?\s+(.+)$/i.exec(lower);
  if (showMeMatch?.[1]) {
    const task = clean.slice(clean.toLowerCase().indexOf(showMeMatch[1])).trim();
    if (handlers.coachStart) {
      await handlers.coachStart(task);
      return {
        matched: true,
        handled: true,
        command: "coach.start",
        detail: `Started coaching: ${task}`,
      };
    }
    return { matched: true, handled: false, command: "coach.start" };
  }

  if (/^(?:next step|coach next)$/.test(lower)) {
    if (handlers.coachNext) {
      await handlers.coachNext();
      return { matched: true, handled: true, command: "coach.nextStep" };
    }
    return { matched: true, handled: false, command: "coach.nextStep" };
  }

  if (/^(?:previous step|prev step|coach back)$/.test(lower)) {
    if (handlers.coachPrev) {
      await handlers.coachPrev();
      return { matched: true, handled: true, command: "coach.prevStep" };
    }
    return { matched: true, handled: false, command: "coach.prevStep" };
  }

  if (/^(?:repeat step|repeat coaching)$/.test(lower)) {
    if (handlers.coachRepeat) {
      await handlers.coachRepeat();
      return { matched: true, handled: true, command: "coach.repeatStep" };
    }
    return { matched: true, handled: false, command: "coach.repeatStep" };
  }

  if (/^(?:stop coaching|exit coaching|end coaching)$/.test(lower)) {
    if (handlers.coachStop) {
      await handlers.coachStop();
      return { matched: true, handled: true, command: "coach.stop" };
    }
    return { matched: true, handled: false, command: "coach.stop" };
  }

  if (/^(?:hands off|enable hands off)$/.test(lower)) {
    if (handlers.setHandsOff) {
      await handlers.setHandsOff(true);
      return { matched: true, handled: true, command: "handsOff.on" };
    }
    return { matched: true, handled: false, command: "handsOff.on" };
  }

  if (/^(?:resume hands|hands on|disable hands off)$/.test(lower)) {
    if (handlers.setHandsOff) {
      await handlers.setHandsOff(false);
      return { matched: true, handled: true, command: "handsOff.off" };
    }
    return { matched: true, handled: false, command: "handsOff.off" };
  }

  if (/^(?:mute|stop listening|go to sleep)$/.test(lower)) {
    if (handlers.stopListening) {
      await handlers.stopListening();
      return { matched: true, handled: true, command: "voice.mute" };
    }
    return { matched: true, handled: false, command: "voice.mute" };
  }

  if (/^(?:open workbench|show workbench)$/.test(lower)) {
    if (handlers.openWorkbench) {
      await handlers.openWorkbench();
      return { matched: true, handled: true, command: "ui.workbench" };
    }
    return { matched: true, handled: false, command: "ui.workbench" };
  }

  if (/^(?:open settings|show settings)$/.test(lower)) {
    if (handlers.openSettings) {
      await handlers.openSettings();
      return { matched: true, handled: true, command: "ui.settings" };
    }
    return { matched: true, handled: false, command: "ui.settings" };
  }

  if (/^(?:forget last turn|forget that)$/.test(lower)) {
    if (handlers.forgetLastTurn) {
      await handlers.forgetLastTurn();
      return { matched: true, handled: true, command: "chat.forgetLast" };
    }
    return { matched: true, handled: false, command: "chat.forgetLast" };
  }

  return { matched: false, handled: false };
}

export {
  registerContinuityAndUxSubsystem,
  type ContinuityAndUxSubsystemDeps,
} from "./crossDevice.ts";
