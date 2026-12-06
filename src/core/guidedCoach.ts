import { randomUUID } from "node:crypto";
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
  bounds: CoachBounds;
  selector: string;
  label: string;
  windowId?: string;
  windowTitle?: string;
}

export interface CoachOverlayPayload {
  sessionId: string;
  active: boolean;
  stepIndex: number;
  totalSteps: number;
  title: string;
  instruction: string;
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
  title: string;
  instruction: string;
  status: "active" | "paused" | "reanchor" | "completed";
  reanchorRequired: boolean;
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
  title: string;
  instruction: string;
  selector?: string;
  bounds?: CoachBounds;
}

export interface GuidedCoachOptions {
  resolveWindow?: (task: string) => Promise<CoachWindowTarget | null>;
  getTargetLabel?: (task: string, stepIndex: number) => Promise<string>;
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
  status?: GuidedCoachStep["status"];
}): AriaNarration {
  const stepNum = Math.max(1, input.stepIndex + 1);
  const total = Math.max(stepNum, input.totalSteps);
  const title = sanitizeCoachText(input.title, 120) || `Step ${stepNum}`;
  const instruction = sanitizeCoachText(input.instruction, 240) || title;
  const target = input.targetLabel ? sanitizeCoachText(input.targetLabel, 120) : "";

  if (input.status === "reanchor") {
    const msg = `Step ${stepNum} of ${total} paused: target window moved or closed. Bring the window back into view and say next or repeat.`;
    return {
      ariaAnnouncement: msg,
      spokenDescription: cleanForSpeech(msg),
      voiceHints: DEFAULT_VOICE_HINTS,
    };
  }

  const targetClause = target ? ` Focus target: ${target}.` : "";
  const ariaAnnouncement = sanitizeCoachText(
    `Step ${stepNum} of ${total}: ${title}. ${instruction}.${targetClause} Say next, previous, repeat, skip, or stop.`,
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

function buildDefaultStepTemplates(task: string): GuidedCoachStepInput[] {
  const cleanTask = sanitizeCoachText(task, 140) || "requested action";
  return [
    {
      title: `Locate target for "${cleanTask}"`,
      instruction: `Bring the relevant window or menu into view for "${cleanTask}". No automatic click will be run.`,
      selector: "#coach-target-step-1",
    },
    {
      title: `Inspect controls for "${cleanTask}"`,
      instruction: `Verify the highlighted control and confirm its parameters before taking action yourself.`,
      selector: "#coach-target-step-2",
    },
    {
      title: `Complete "${cleanTask}"`,
      instruction: `Perform the highlighted step manually when ready, then say stop coaching or next to finish.`,
      selector: "#coach-target-step-3",
    },
  ];
}

function clampBounds(raw: CoachBounds): CoachBounds {
  return {
    x: Number.isFinite(raw.x) ? Math.round(raw.x) : 0,
    y: Number.isFinite(raw.y) ? Math.round(raw.y) : 0,
    width: Number.isFinite(raw.width) ? Math.max(16, Math.round(raw.width)) : 240,
    height: Number.isFinite(raw.height) ? Math.max(16, Math.round(raw.height)) : 40,
  };
}

function computeStepBounds(
  win: CoachWindowTarget | null,
  custom: CoachBounds | undefined,
  stepIndex: number,
): CoachBounds {
  if (custom) return clampBounds(custom);
  if (win) {
    return clampBounds({
      x: win.x + 24,
      y: win.y + 48 + stepIndex * 36,
      width: Math.min(320, Math.max(80, Math.round(win.width * 0.6))),
      height: 44,
    });
  }
  return {
    x: 120,
    y: 120 + stepIndex * 40,
    width: 320,
    height: 44,
  };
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
 * Strictly read-only "Show Me How" interactive coach.
 * Generates visual highlight overlays and screen-reader ARIA narration without
 * ever invoking mutating OS input injectors or modifying target state.
 */
export class GuidedCoach {
  private readonly options: GuidedCoachOptions;
  private readonly sessions = new Map<string, InternalSession>();
  private activeSessionId: string | null = null;

  constructor(options: GuidedCoachOptions = {}) {
    this.options = options;
  }

  private async resolveStep(
    session: InternalSession,
    stepIndex: number,
    isInitial: boolean,
  ): Promise<GuidedCoachStep> {
    const totalSteps = session.templates.length;
    const clampedIdx = Math.max(0, Math.min(totalSteps - 1, stepIndex));
    const template = session.templates[clampedIdx] ?? {
      title: "Guided step",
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

    const labelFn = session.getTargetLabel ?? this.options.getTargetLabel;
    let rawLabel = template.title;
    if (labelFn) {
      try {
        rawLabel = await labelFn(session.task, clampedIdx);
      } catch {
        rawLabel = template.title;
      }
    } else if (win?.title) {
      rawLabel = win.title;
    }
    const cleanLabel = sanitizeCoachText(rawLabel, 160) || "Target element";
    const cleanTitle = sanitizeCoachText(template.title, 160) || `Step ${clampedIdx + 1}`;
    const cleanInstruction = sanitizeCoachText(template.instruction, 280) || cleanTitle;
    const selector = sanitizeCoachText(
      template.selector ?? `#coach-target-step-${clampedIdx + 1}`,
      120,
    );

    const status: GuidedCoachStep["status"] = windowMissing
      ? "reanchor"
      : session.completed
        ? "completed"
        : "active";
    const bounds = windowMissing
      ? null
      : computeStepBounds(win, template.bounds, clampedIdx);
    const highlight: CoachHighlight | null =
      windowMissing || !bounds
        ? null
        : {
            bounds,
            selector: selector || `#coach-target-step-${clampedIdx + 1}`,
            label: cleanLabel,
            ...(win?.id ? { windowId: sanitizeCoachText(win.id, 120) } : {}),
            ...(win?.title ? { windowTitle: sanitizeCoachText(win.title, 160) } : {}),
          };

    const narration = buildAriaNarration({
      stepIndex: clampedIdx,
      totalSteps,
      title: cleanTitle,
      instruction: cleanInstruction,
      targetLabel: cleanLabel,
      status,
    });

    const step: GuidedCoachStep = {
      index: clampedIdx,
      stepIndex: clampedIdx,
      title: cleanTitle,
      instruction: cleanInstruction,
      status,
      reanchorRequired: windowMissing || (!isInitial && resolveWindowFn !== undefined && !win),
      highlight,
      bounds,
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
    const currentStep = session.active
      ? (session.steps[session.stepIndex] ?? null)
      : (session.steps[session.stepIndex] ?? null);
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
          title: view.currentStep.title,
          instruction: view.currentStep.instruction,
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
    const templates =
      options.steps && options.steps.length > 0
        ? options.steps.map((s) => ({
            title: sanitizeCoachText(s.title, 160) || "Step",
            instruction: sanitizeCoachText(s.instruction, 280) || "Follow step.",
            ...(s.selector ? { selector: sanitizeCoachText(s.selector, 120) } : {}),
            ...(s.bounds ? { bounds: clampBounds(s.bounds) } : {}),
          }))
        : buildDefaultStepTemplates(cleanTask);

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

    // Pre-build all steps cleanly (re-anchoring step 0 immediately).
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
  ): Promise<{ handled: boolean; action: string; session: GuidedCoachSession | null; step?: GuidedCoachStep | null }> {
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
      return { matched: true, handled: true, command: "coach.start", detail: `Started coaching: ${task}` };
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
