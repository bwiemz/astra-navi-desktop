import { isMeetingActive, type AttentionSignals, type UrgencyTier } from "./attention.ts";
import { withoutSecrets } from "./secrets.ts";

/**
 * Covert Inner-Thoughts Stream (CHI 2025), Structured Theory-of-Mind (ToM) Slots
 * (ProactiveBench ICLR 2025 / PARE Apr 2026), and 4-Level Attention-Budget Ladder
 * (Roadmap H1.4a / §6.3).
 *
 * Architectural & Privacy Invariants:
 * - Strictly RAM-only bounded covert thought stream (zero disk writes, secret-scrubbed).
 * - Synchronous `setHandsOff(true)` / `setLocked(true)` wipe/hush without delaying callers.
 * - Peripheral cues (`Level 1`) carry strictly closed-set enums — NEVER window titles or raw text.
 * - Zero clock-triggered late-night sleep lecturing (`persona.ts:455`).
 */

export type BuildStateSlot = "idle" | "running" | "passing" | "failing";

export type BreakpointKind =
  | "none"
  | "build_finished"
  | "git_commit"
  | "window_switch"
  | "ten_second_lull";

export type AttentionLadderLevel = 0 | 1 | 2 | 3;

export type AttentionLadderChannel =
  | "silent_thought"
  | "peripheral_cue"
  | "breakpoint_whisper"
  | "phone_watch_tap"
  | "urgent_spoken";

export type PeripheralCueKind =
  | "none"
  | "head_tilt"
  | "brow_raise"
  | "terminal_glance"
  | "hologram_tint";

export type PeripheralTargetHint = "none" | "viewer" | "active_window" | "terminal";

export interface StructuredToMSlots {
  activeApp: string;
  /** Keystrokes / characters per minute proxy; >= 120 indicates active typing flow. */
  typingVelocityCpm: number;
  /** Repeated undo / compile-error / red-build loop count; >= 3 signals a stuck loop. */
  undoErrorLoopCount: number;
  buildState: BuildStateSlot;
  meetingActive: boolean;
  gameActive: boolean;
  screenLocked: boolean;
  handsOff: boolean;
  doNotDisturb: boolean;
  idleSeconds: number;
  phoneOnLan: boolean;
  watchConnected: boolean;
  lastInterruptionAtMs: number | null;
  interruptionCooldownMs: number;
  lastBreakpointKind: BreakpointKind;
  lastBreakpointAtMs: number | null;
}

export interface PeripheralCueSignal {
  thoughtId: string;
  cue: Exclude<PeripheralCueKind, "none">;
  targetHint: PeripheralTargetHint;
  intensity: number;
  atMs: number;
}

export interface BreakpointTapNotice {
  thoughtId: string;
  target: "watch" | "phone";
  category: string;
  summary: string;
  urgency: UrgencyTier;
  outsideText: boolean;
  atMs: number;
}

export interface InnerThoughtCandidate {
  id?: string;
  category: string;
  kind?: "alert" | "mission" | "reminder" | "briefing" | "routine" | "agenda";
  observation: string;
  plain?: string;
  urgency?: UrgencyTier;
  outsideText?: boolean;
  /** Base salience in [0, 1] before ToM modulation. */
  salience?: number;
  /** True strictly for destructive command / data-loss warnings. */
  destructiveRisk?: boolean;
  /** True strictly for runaway thermal / disk / system-critical faults. */
  criticalSystemFault?: boolean;
  /** Preferred Level-1 peripheral cue when held below spoken threshold. */
  preferredCue?: PeripheralCueKind;
  preferredTargetHint?: PeripheralTargetHint;
  ttlMs?: number;
}

export type InnerThoughtStatus =
  | "silent"
  | "peripheral"
  | "queued_breakpoint"
  | "surfaced"
  | "expired"
  | "suppressed";

export interface InnerThought {
  id: string;
  createdAtMs: number;
  expiresAtMs: number;
  category: string;
  kind: "alert" | "mission" | "reminder" | "briefing" | "routine" | "agenda";
  observation: string;
  plain: string;
  urgency: UrgencyTier;
  outsideText: boolean;
  baseSalience: number;
  computedSalience: number;
  destructiveRisk: boolean;
  criticalSystemFault: boolean;
  preferredCue: PeripheralCueKind;
  preferredTargetHint: PeripheralTargetHint;
  level: AttentionLadderLevel;
  channel: AttentionLadderChannel;
  status: InnerThoughtStatus;
  rationale: string;
}

export interface AttentionLadderDecision {
  level: AttentionLadderLevel;
  channel: AttentionLadderChannel;
  salience: number;
  holdForBreakpoint: boolean;
  rationale: string;
  peripheralCue: PeripheralCueSignal | null;
  tapTarget: "watch" | "phone" | null;
}

export interface InnerThoughtDecision {
  thought: InnerThought;
  decision: AttentionLadderDecision;
  dispatched: boolean;
}

export interface InnerThoughtsEngineOptions {
  maxThoughts?: number;
  defaultTtlMs?: number;
  interruptionCooldownMs?: number;
  highTypingFlowCpm?: number;
  breakpointWindowMs?: number;
  nowMs?: () => number;
  onPeripheralCue?: (cue: PeripheralCueSignal) => void;
  onBreakpointWhisper?: (thought: InnerThought, decision: AttentionLadderDecision) => void;
  onWatchOrPhoneTap?: (tap: BreakpointTapNotice) => void;
  onUrgentSpoken?: (thought: InnerThought, decision: AttentionLadderDecision) => void;
}

export const DEFAULT_MAX_INNER_THOUGHTS = 32;
export const DEFAULT_INNER_THOUGHT_TTL_MS = 10 * 60_000;
export const DEFAULT_TOM_COOLDOWN_MS = 120_000;
export const DEFAULT_HIGH_TYPING_FLOW_CPM = 120;
export const DEFAULT_BREAKPOINT_WINDOW_MS = 30_000;
export const DEFAULT_LULL_IDLE_SECONDS = 10;
export const AWAY_IDLE_THRESHOLD_SECONDS = 300;
export const STUCK_ERROR_LOOP_THRESHOLD = 3;

const MAX_OBSERVATION_CHARS = 280;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function sanitizeObservation(raw: string): string {
  const scrubbed = withoutSecrets(raw).replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  return scrubbed.length > MAX_OBSERVATION_CHARS
    ? `${scrubbed.slice(0, MAX_OBSERVATION_CHARS - 1).trimEnd()}…`
    : scrubbed;
}

export function createDefaultToMSlots(cooldownMs = DEFAULT_TOM_COOLDOWN_MS): StructuredToMSlots {
  return {
    activeApp: "",
    typingVelocityCpm: 0,
    undoErrorLoopCount: 0,
    buildState: "idle",
    meetingActive: false,
    gameActive: false,
    screenLocked: false,
    handsOff: false,
    doNotDisturb: false,
    idleSeconds: 0,
    phoneOnLan: false,
    watchConnected: false,
    lastInterruptionAtMs: null,
    interruptionCooldownMs: Math.max(0, Math.trunc(cooldownMs)),
    lastBreakpointKind: "none",
    lastBreakpointAtMs: null,
  };
}

/** Projects `AttentionSignals` cleanly onto the structured ToM slots. */
export function deriveToMSlotsFromSignals(
  signals: AttentionSignals,
  previous: StructuredToMSlots = createDefaultToMSlots(),
  nowMs = Date.now(),
): StructuredToMSlots {
  const nextApp = signals.activeApp?.trim() ?? "";
  const prevApp = previous.activeApp.trim();
  let lastBreakpointKind = previous.lastBreakpointKind;
  let lastBreakpointAtMs = previous.lastBreakpointAtMs;

  if (nextApp && prevApp && nextApp.toLowerCase() !== prevApp.toLowerCase()) {
    lastBreakpointKind = "window_switch";
    lastBreakpointAtMs = nowMs;
  } else if (
    signals.idleSeconds >= DEFAULT_LULL_IDLE_SECONDS &&
    previous.idleSeconds < DEFAULT_LULL_IDLE_SECONDS
  ) {
    lastBreakpointKind = "ten_second_lull";
    lastBreakpointAtMs = nowMs;
  }

  return {
    ...previous,
    activeApp: nextApp,
    meetingActive: isMeetingActive(signals),
    gameActive: signals.gameActive === true,
    screenLocked: signals.screenLocked === true,
    idleSeconds: Math.max(0, Number.isFinite(signals.idleSeconds) ? signals.idleSeconds : 0),
    phoneOnLan: signals.phoneOnLan === true,
    lastBreakpointKind,
    lastBreakpointAtMs,
  };
}

/**
 * Pure 4-Level Attention-Budget Ladder evaluator:
 * - **Level 0 (`silent_thought`)**: recorded quietly during high flow, meetings, games, cooldown,
 *   Hands-Off, or low salience.
 * - **Level 1 (`peripheral_cue`)**: embodied peripheral cue (0 text / 0 audio) for moderate
 *   salience or mid-flow focus hints.
 * - **Level 2 (`breakpoint_whisper` / `phone_watch_tap`)**: delivered strictly at subtask
 *   breakpoints (`build_finished`, `git_commit`, `window_switch`, `ten_second_lull`), or
 *   routed to watch/phone tap when away from desk.
 * - **Level 3 (`urgent_spoken`)**: strictly reserved for destructive command risk, critical
 *   thermal/disk faults, or repeated stuck error loops (`>= 3`) paired with a pause/breakpoint.
 */
export function evaluateAttentionLadder(
  thought: Pick<
    InnerThought,
    | "id"
    | "category"
    | "urgency"
    | "baseSalience"
    | "destructiveRisk"
    | "criticalSystemFault"
    | "preferredCue"
    | "preferredTargetHint"
  >,
  tom: StructuredToMSlots,
  options: {
    nowMs?: number;
    highTypingFlowCpm?: number;
    breakpointWindowMs?: number;
  } = {},
): AttentionLadderDecision {
  const nowMs = options.nowMs ?? Date.now();
  const highFlowCpm = options.highTypingFlowCpm ?? DEFAULT_HIGH_TYPING_FLOW_CPM;
  const breakpointWindowMs = options.breakpointWindowMs ?? DEFAULT_BREAKPOINT_WINDOW_MS;

  const urgencyBoost =
    thought.urgency === "critical" ? 0.35 : thought.urgency === "timely" ? 0.14 : 0;
  const loopBoost =
    tom.undoErrorLoopCount >= STUCK_ERROR_LOOP_THRESHOLD
      ? 0.25
      : tom.undoErrorLoopCount === 2
        ? 0.1
        : 0;
  const buildFailBoost = tom.buildState === "failing" && thought.category === "build_result" ? 0.12 : 0;
  const highFlow = tom.typingVelocityCpm >= highFlowCpm;
  const flowPenalty = highFlow ? 0.18 : 0;
  const cooldownActive =
    tom.lastInterruptionAtMs !== null &&
    nowMs - tom.lastInterruptionAtMs < tom.interruptionCooldownMs;
  const cooldownPenalty = cooldownActive ? 0.2 : 0;

  const salience = clamp01(
    thought.baseSalience + urgencyBoost + loopBoost + buildFailBoost - flowPenalty - cooldownPenalty,
  );

  // Hard invariant: Hands-Off suppresses ALL outward channels (Level 0 silent only).
  if (tom.handsOff) {
    return {
      level: 0,
      channel: "silent_thought",
      salience,
      holdForBreakpoint: false,
      rationale: "Hands-Off active: held silently at Level 0.",
      peripheralCue: null,
      tapTarget: null,
    };
  }

  const freshBreakpoint =
    tom.lastBreakpointKind !== "none" &&
    tom.lastBreakpointAtMs !== null &&
    nowMs - tom.lastBreakpointAtMs <= breakpointWindowMs;
  const atLullOrBreakpoint = freshBreakpoint || tom.idleSeconds >= DEFAULT_LULL_IDLE_SECONDS;
  const awayFromDesk = tom.screenLocked || tom.idleSeconds >= AWAY_IDLE_THRESHOLD_SECONDS;

  const resolvePeripheralCue = (): PeripheralCueSignal => {
    let cue: Exclude<PeripheralCueKind, "none"> =
      thought.preferredCue !== "none"
        ? thought.preferredCue
        : tom.buildState === "failing" || thought.category === "build_result"
          ? "terminal_glance"
          : tom.undoErrorLoopCount >= 2
            ? "brow_raise"
            : "head_tilt";
    let targetHint: PeripheralTargetHint =
      thought.preferredTargetHint !== "none"
        ? thought.preferredTargetHint
        : cue === "terminal_glance"
          ? "terminal"
          : "active_window";
    if (tom.gameActive) {
      cue = "hologram_tint";
      targetHint = "none";
    }
    return {
      thoughtId: thought.id,
      cue,
      targetHint,
      intensity: clamp01(Math.max(0.35, salience)),
      atMs: nowMs,
    };
  };

  // Level 3: Urgent spoken warning — destructive risk, runaway thermal/disk fault, or stuck loop + pause.
  const stuckLoopPause =
    tom.undoErrorLoopCount >= STUCK_ERROR_LOOP_THRESHOLD && atLullOrBreakpoint;
  const urgentSafety = thought.destructiveRisk || thought.criticalSystemFault;

  if (urgentSafety) {
    if (awayFromDesk && (tom.watchConnected || tom.phoneOnLan)) {
      const target = tom.watchConnected ? "watch" : "phone";
      return {
        level: 2,
        channel: "phone_watch_tap",
        salience: Math.max(salience, 0.92),
        holdForBreakpoint: false,
        rationale: `Urgent safety alert routed to ${target} while user is away/locked.`,
        peripheralCue: null,
        tapTarget: target,
      };
    }
    return {
      level: 3,
      channel: "urgent_spoken",
      salience: Math.max(salience, 0.95),
      holdForBreakpoint: false,
      rationale: thought.destructiveRisk
        ? "Destructive command risk escalated to Level 3 urgent spoken warning."
        : "Critical thermal/disk fault escalated to Level 3 urgent spoken warning.",
      peripheralCue: null,
      tapTarget: null,
    };
  }

  if (
    stuckLoopPause &&
    !tom.meetingActive &&
    !tom.gameActive &&
    !tom.doNotDisturb &&
    !awayFromDesk &&
    !cooldownActive
  ) {
    return {
      level: 3,
      channel: "urgent_spoken",
      salience: Math.max(salience, 0.88),
      holdForBreakpoint: false,
      rationale: `Repeated error/undo loop (${tom.undoErrorLoopCount}x) + pause escalated to Level 3.`,
      peripheralCue: null,
      tapTarget: null,
    };
  }

  // Meetings, active games, or Do Not Disturb hold non-urgent items silently at Level 0.
  if (tom.meetingActive || tom.gameActive || tom.doNotDisturb) {
    return {
      level: 0,
      channel: "silent_thought",
      salience,
      holdForBreakpoint: salience >= 0.55,
      rationale: tom.meetingActive
        ? "Active meeting/call: recorded covertly at Level 0."
        : tom.gameActive
          ? "Active game: recorded covertly at Level 0."
          : "Do Not Disturb active: recorded covertly at Level 0.",
      peripheralCue: null,
      tapTarget: null,
    };
  }

  // Away from desk: Level 2 phone/watch tap when salience is high enough and device is reachable.
  if (awayFromDesk) {
    if (salience >= 0.62 && !cooldownActive && (tom.watchConnected || tom.phoneOnLan)) {
      const target = tom.watchConnected ? "watch" : "phone";
      return {
        level: 2,
        channel: "phone_watch_tap",
        salience,
        holdForBreakpoint: false,
        rationale: `User away/locked: delivering Level 2 tap to ${target}.`,
        peripheralCue: null,
        tapTarget: target,
      };
    }
    return {
      level: 0,
      channel: "silent_thought",
      salience,
      holdForBreakpoint: salience >= 0.55,
      rationale: "User away with no reachable tap target or below salience: held at Level 0.",
      peripheralCue: null,
      tapTarget: null,
    };
  }

  // High typing velocity (deep active flow): never interrupt with text/audio!
  // Hold high-salience thoughts for the next breakpoint; keep low/mid-salience silent at Level 0.
  if (highFlow) {
    return {
      level: 0,
      channel: "silent_thought",
      salience,
      holdForBreakpoint: thought.baseSalience >= 0.6 || thought.urgency === "timely",
      rationale: `High typing velocity (${tom.typingVelocityCpm} cpm): recorded privately at Level 0 until breakpoint.`,
      peripheralCue: null,
      tapTarget: null,
    };
  }

  // Level 2: Breakpoint whisper when at a genuine subtask boundary and off cooldown.
  if (salience >= 0.62 && atLullOrBreakpoint && !cooldownActive) {
    return {
      level: 2,
      channel: "breakpoint_whisper",
      salience,
      holdForBreakpoint: false,
      rationale: freshBreakpoint
        ? `Subtask breakpoint (${tom.lastBreakpointKind}): delivering Level 2 whisper.`
        : `Desk lull (${tom.idleSeconds}s): delivering Level 2 whisper.`,
      peripheralCue: null,
      tapTarget: null,
    };
  }

  // Level 1: Embodied peripheral cue (0 text / 0 audio) for moderate salience or awaiting breakpoint.
  if (salience >= 0.42 || (thought.baseSalience >= 0.6 && !atLullOrBreakpoint)) {
    const cue = resolvePeripheralCue();
    return {
      level: 1,
      channel: "peripheral_cue",
      salience,
      holdForBreakpoint: thought.baseSalience >= 0.62 && !atLullOrBreakpoint,
      rationale: !atLullOrBreakpoint
        ? `Mid-task focus: emitting Level 1 peripheral cue (${cue.cue}) and holding whisper for breakpoint.`
        : `Moderate salience (${salience.toFixed(2)}): emitting Level 1 peripheral cue (${cue.cue}).`,
      peripheralCue: cue,
      tapTarget: null,
    };
  }

  return {
    level: 0,
    channel: "silent_thought",
    salience,
    holdForBreakpoint: false,
    rationale: `Below salience floor (${salience.toFixed(2)}): kept covert at Level 0.`,
    peripheralCue: null,
    tapTarget: null,
  };
}

/**
 * Stateful Covert Inner-Thoughts & 4-Level Attention-Budget Engine.
 * Maintains the bounded RAM-only covert thought stream, Structured ToM slots,
 * and breakpoint release orchestration.
 */
export class InnerThoughtsProactivityEngine {
  private readonly maxThoughts: number;
  private readonly defaultTtlMs: number;
  private readonly highTypingFlowCpm: number;
  private readonly breakpointWindowMs: number;
  private readonly nowMs: () => number;
  private readonly onPeripheralCue?: (cue: PeripheralCueSignal) => void;
  private readonly onBreakpointWhisper?: (
    thought: InnerThought,
    decision: AttentionLadderDecision,
  ) => void;
  private readonly onWatchOrPhoneTap?: (tap: BreakpointTapNotice) => void;
  private readonly onUrgentSpoken?: (
    thought: InnerThought,
    decision: AttentionLadderDecision,
  ) => void;

  private tom: StructuredToMSlots;
  private readonly stream: InnerThought[] = [];
  private nextSeq = 1;

  constructor(options: InnerThoughtsEngineOptions = {}) {
    this.maxThoughts = Math.max(4, Math.min(128, Math.trunc(options.maxThoughts ?? DEFAULT_MAX_INNER_THOUGHTS)));
    this.defaultTtlMs = Math.max(
      10_000,
      Math.trunc(options.defaultTtlMs ?? DEFAULT_INNER_THOUGHT_TTL_MS),
    );
    this.highTypingFlowCpm = Math.max(
      40,
      Math.trunc(options.highTypingFlowCpm ?? DEFAULT_HIGH_TYPING_FLOW_CPM),
    );
    this.breakpointWindowMs = Math.max(
      5_000,
      Math.trunc(options.breakpointWindowMs ?? DEFAULT_BREAKPOINT_WINDOW_MS),
    );
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.onPeripheralCue = options.onPeripheralCue;
    this.onBreakpointWhisper = options.onBreakpointWhisper;
    this.onWatchOrPhoneTap = options.onWatchOrPhoneTap;
    this.onUrgentSpoken = options.onUrgentSpoken;
    this.tom = createDefaultToMSlots(options.interruptionCooldownMs ?? DEFAULT_TOM_COOLDOWN_MS);
  }

  getToM(): StructuredToMSlots {
    return { ...this.tom };
  }

  /** Updates one or more Structured ToM slots and prunes expired covert thoughts. */
  updateToM(patch: Partial<StructuredToMSlots>): StructuredToMSlots {
    const now = this.nowMs();
    const prevApp = this.tom.activeApp.trim();
    const nextApp = patch.activeApp !== undefined ? patch.activeApp.trim() : prevApp;

    this.tom = {
      ...this.tom,
      ...patch,
      activeApp: nextApp,
      typingVelocityCpm: Math.max(
        0,
        Number.isFinite(patch.typingVelocityCpm ?? this.tom.typingVelocityCpm)
          ? (patch.typingVelocityCpm ?? this.tom.typingVelocityCpm)
          : 0,
      ),
      undoErrorLoopCount: Math.max(
        0,
        Math.trunc(patch.undoErrorLoopCount ?? this.tom.undoErrorLoopCount),
      ),
      idleSeconds: Math.max(
        0,
        Number.isFinite(patch.idleSeconds ?? this.tom.idleSeconds)
          ? (patch.idleSeconds ?? this.tom.idleSeconds)
          : 0,
      ),
    };

    if (nextApp && prevApp && nextApp.toLowerCase() !== prevApp.toLowerCase() && !patch.lastBreakpointKind) {
      this.tom.lastBreakpointKind = "window_switch";
      this.tom.lastBreakpointAtMs = now;
    }

    if (this.tom.handsOff) {
      this.clearPendingOnKillSwitch("hands-off");
    }
    this.pruneExpired(now);
    return this.getToM();
  }

  /** Syncs `AttentionSignals` (from `OsContextEventBus`) directly into ToM slots. */
  syncFromAttentionSignals(signals: AttentionSignals): StructuredToMSlots {
    const now = this.nowMs();
    const prevKind = this.tom.lastBreakpointKind;
    const prevAt = this.tom.lastBreakpointAtMs;
    this.tom = deriveToMSlotsFromSignals(signals, this.tom, now);
    if (this.tom.handsOff) {
      this.clearPendingOnKillSwitch("hands-off");
    } else if (
      this.tom.lastBreakpointKind !== "none" &&
      this.tom.lastBreakpointAtMs !== null &&
      (this.tom.lastBreakpointKind !== prevKind || this.tom.lastBreakpointAtMs !== prevAt)
    ) {
      this.releasePendingForBreakpoint(this.tom.lastBreakpointKind);
    }
    this.pruneExpired(now);
    return this.getToM();
  }

  /**
   * Records a build outcome into ToM slots (incrementing stuck-loop count on consecutive failures).
   * `still_failing`: one target passed while another is broken, so the build is failing as before
   * and nothing new failed.
   */
  observeBuildOutcome(
    outcome: "running" | "passing" | "failing" | "still_failing",
  ): StructuredToMSlots {
    const now = this.nowMs();
    if (outcome === "running") {
      this.tom.buildState = "running";
      return this.getToM();
    }
    if (outcome === "passing") {
      this.tom.buildState = "passing";
      this.tom.undoErrorLoopCount = 0;
      // Supersede stale pending build_result thoughts when the build turns green.
      for (const item of this.stream) {
        if (item.category === "build_result" && item.status === "queued_breakpoint") {
          item.status = "suppressed";
          item.rationale = "Superseded by green build.";
        }
      }
      this.tom.lastBreakpointKind = "build_finished";
      this.tom.lastBreakpointAtMs = now;
      return this.getToM();
    }
    this.tom.buildState = "failing";
    if (outcome === "failing") this.tom.undoErrorLoopCount += 1;
    this.tom.lastBreakpointKind = "build_finished";
    this.tom.lastBreakpointAtMs = now;
    return this.getToM();
  }

  /** Synchronously propagates Hands-Off kill switch (hushes and wipes buffered RAM thoughts). */
  setHandsOff(off: boolean): void {
    this.tom.handsOff = Boolean(off);
    if (this.tom.handsOff) {
      this.clearPendingOnKillSwitch("hands-off");
    }
  }

  /** Synchronously propagates screen/vault lock kill switch (wipes buffered RAM thoughts). */
  setLocked(locked: boolean): void {
    this.tom.screenLocked = Boolean(locked);
    if (this.tom.screenLocked) {
      this.clearPendingOnKillSwitch("locked");
    }
  }

  /** Records a candidate covert observation, scores salience, and routes across the 4-level ladder. */
  recordThought(candidate: InnerThoughtCandidate): InnerThoughtDecision {
    const now = this.nowMs();
    this.pruneExpired(now);

    const id = candidate.id?.trim() || `thought-${this.nextSeq++}`;
    const observation = sanitizeObservation(candidate.observation);
    const plain = sanitizeObservation(candidate.plain ?? observation);
    const urgency: UrgencyTier = candidate.urgency ?? "digestible";
    const baseSalience = clamp01(
      candidate.salience ?? (urgency === "critical" ? 0.9 : urgency === "timely" ? 0.66 : 0.45),
    );
    const ttlMs = Math.max(5_000, Math.trunc(candidate.ttlMs ?? this.defaultTtlMs));

    const thought: InnerThought = {
      id,
      createdAtMs: now,
      expiresAtMs: now + ttlMs,
      category: candidate.category.trim() || "observation",
      kind: candidate.kind ?? "alert",
      observation,
      plain,
      urgency,
      outsideText: candidate.outsideText === true,
      baseSalience,
      computedSalience: baseSalience,
      destructiveRisk: candidate.destructiveRisk === true,
      criticalSystemFault: candidate.criticalSystemFault === true,
      preferredCue: candidate.preferredCue ?? "none",
      preferredTargetHint: candidate.preferredTargetHint ?? "none",
      level: 0,
      channel: "silent_thought",
      status: "silent",
      rationale: "",
    };

    const decision = evaluateAttentionLadder(thought, this.tom, {
      nowMs: now,
      highTypingFlowCpm: this.highTypingFlowCpm,
      breakpointWindowMs: this.breakpointWindowMs,
    });

    thought.computedSalience = decision.salience;
    thought.level = decision.level;
    thought.channel = decision.channel;
    thought.rationale = decision.rationale;

    const dispatched = this.dispatchDecision(thought, decision, now);
    // While Hands-Off is active, never retain observation text in the RAM stream.
    if (!this.tom.handsOff) {
      this.pushThought(thought);
    }
    return { thought: { ...thought }, decision, dispatched };
  }

  /**
   * Signals a subtask breakpoint (`build_finished`, `git_commit`, `window_switch`,
   * `ten_second_lull`) and evaluates queued covert thoughts for calm Level 2 / Level 3 delivery.
   */
  notifyBreakpoint(kind: Exclude<BreakpointKind, "none">): InnerThoughtDecision[] {
    const now = this.nowMs();
    this.tom.lastBreakpointKind = kind;
    this.tom.lastBreakpointAtMs = now;
    // A breakpoint implies typing burst paused unless immediately overridden.
    if (this.tom.typingVelocityCpm >= this.highTypingFlowCpm) {
      this.tom.typingVelocityCpm = 0;
    }
    return this.releasePendingForBreakpoint(kind);
  }

  /** Lists covert inner thoughts (newest first, strictly read-only copies). */
  listThoughts(limit = 20): InnerThought[] {
    this.pruneExpired(this.nowMs());
    const bounded = Math.max(1, Math.min(this.maxThoughts, Math.trunc(limit)));
    return this.stream.slice(-bounded).reverse().map((item) => ({ ...item }));
  }

  /** Returns the count of pending thoughts waiting for the next subtask breakpoint. */
  pendingBreakpointCount(): number {
    this.pruneExpired(this.nowMs());
    return this.stream.filter((item) => item.status === "queued_breakpoint").length;
  }

  /** Clears all covert inner thoughts from RAM immediately. */
  clear(): void {
    this.stream.length = 0;
  }

  private releasePendingForBreakpoint(kind: BreakpointKind): InnerThoughtDecision[] {
    const now = this.nowMs();
    this.pruneExpired(now);
    if (this.tom.handsOff || this.tom.meetingActive || this.tom.gameActive) {
      return [];
    }
    const candidates = this.stream
      .filter((item) => item.status === "queued_breakpoint")
      .sort((a, b) => b.baseSalience - a.baseSalience);

    const results: InnerThoughtDecision[] = [];
    for (const thought of candidates) {
      const decision = evaluateAttentionLadder(thought, this.tom, {
        nowMs: now,
        highTypingFlowCpm: this.highTypingFlowCpm,
        breakpointWindowMs: this.breakpointWindowMs,
      });
      if (decision.level >= 2) {
        thought.computedSalience = decision.salience;
        thought.level = decision.level;
        thought.channel = decision.channel;
        thought.rationale = `${decision.rationale} (released on ${kind})`;
        const dispatched = this.dispatchDecision(thought, decision, now);
        results.push({ thought: { ...thought }, decision, dispatched });
        // Deliver at most one breakpoint interruption per boundary to prevent bursts.
        break;
      }
    }
    return results;
  }

  private dispatchDecision(
    thought: InnerThought,
    decision: AttentionLadderDecision,
    now: number,
  ): boolean {
    if (decision.level === 0) {
      thought.status = decision.holdForBreakpoint ? "queued_breakpoint" : "silent";
      return false;
    }
    if (decision.level === 1 && decision.peripheralCue) {
      thought.status = decision.holdForBreakpoint ? "queued_breakpoint" : "peripheral";
      this.onPeripheralCue?.(decision.peripheralCue);
      return true;
    }
    if (decision.level === 2 && decision.channel === "phone_watch_tap" && decision.tapTarget) {
      thought.status = "surfaced";
      this.tom.lastInterruptionAtMs = now;
      this.onWatchOrPhoneTap?.({
        thoughtId: thought.id,
        target: decision.tapTarget,
        category: thought.category,
        summary: thought.plain,
        urgency: thought.urgency,
        outsideText: thought.outsideText,
        atMs: now,
      });
      return true;
    }
    if (decision.level === 2 && decision.channel === "breakpoint_whisper") {
      thought.status = "surfaced";
      this.tom.lastInterruptionAtMs = now;
      this.onBreakpointWhisper?.(thought, decision);
      return true;
    }
    if (decision.level === 3 && decision.channel === "urgent_spoken") {
      thought.status = "surfaced";
      this.tom.lastInterruptionAtMs = now;
      this.onUrgentSpoken?.(thought, decision);
      return true;
    }
    return false;
  }

  private pushThought(thought: InnerThought): void {
    const existingIdx = this.stream.findIndex((item) => item.id === thought.id);
    if (existingIdx !== -1) {
      this.stream.splice(existingIdx, 1);
    }
    this.stream.push(thought);
    while (this.stream.length > this.maxThoughts) {
      this.stream.shift();
    }
  }

  private pruneExpired(now: number): void {
    for (const item of this.stream) {
      if (
        (item.status === "silent" || item.status === "queued_breakpoint") &&
        now >= item.expiresAtMs
      ) {
        item.status = "expired";
      }
    }
  }

  private clearPendingOnKillSwitch(reason: string): void {
    for (const item of this.stream) {
      item.observation = "";
      item.plain = "";
      item.status = "suppressed";
      item.rationale = `Suppressed (${reason}).`;
    }
    this.stream.length = 0;
  }
}
