import type { AgendaWatch } from "./agendaWatch.ts";
import {
  AttentionArbiter,
  DEFAULT_FOCUS_FLUSH_DELAY_MS,
  DEFAULT_MAX_INTERRUPTIONS_PER_HOUR,
  signalsFromOsContext,
  type AttentionItem,
  type CategorySuppressionState,
} from "./attention.ts";
import { UniversalBuildWatcher, type BuildWatcherEvent } from "./buildWatcher.ts";
import {
  AI_CHAPERONE_MAX_MIRROR_GAIN,
  clampProsodyMirrorGain,
  detectCompanionDarkPatterns,
  evaluateAiChaperoneReply,
  type AiChaperoneEvaluation,
} from "./evidenceStancePolicy.ts";
import {
  InnerThoughtsProactivityEngine,
  type BreakpointKind,
  type BreakpointTapNotice,
  type InnerThought,
  type InnerThoughtCandidate,
  type InnerThoughtDecision,
  type PeripheralCueSignal,
  type StructuredToMSlots,
} from "./innerThoughts.ts";
import type { Initiative } from "./initiative.ts";
import type { OsContextEventBus } from "./osEventBus.ts";
import {
  PROACTIVE_CATEGORIES,
  type ProactiveCategory,
  type ProactiveTuneResult,
  type ProactiveTuningEngine,
} from "./proactiveTuning.ts";
import type { RoutineWatch, RoutineWorkflowOffer } from "./routines.ts";

/**
 * Unified Calm Proactivity Fabric (`P4-4` / `SA-3`).
 *
 * Single 3-line wiring entry point (`attachCalmProactivityFabric`) connecting:
 * - `AttentionArbiter` (`3/hr` unsolicited default, Focus/Meeting/Call/Game hush,
 *   15 s post-focus digest flush, 2-dismissal exponential backoff, 1-tap `quietCategory()`)
 * - `Initiative` + `OsContextEventBus`
 * - `UniversalBuildWatcher` (Astra-launched & user-pinned jobs only, `outsideText: true`, nonce-quoted)
 * - `AgendaWatch` (local meeting prep briefs) + `RoutineWatch` (1-shot ratified WorkflowRunner offers)
 * - `ProactiveTuningEngine` + natural-speech proactivity tuning bridge (`detectAndApplyProactiveSpeechTuning`)
 *
 * Strictly zero clock-triggered late-night nagging (`persona.ts:455`).
 */

export interface ProactiveSpeechTuningTargets {
  proactiveTuning?: ProactiveTuningEngine | null;
  attentionArbiter?: AttentionArbiter | null;
  initiative?: Pick<
    Initiative,
    "quietCategory" | "unquietCategory" | "lastProactiveDelivery"
  > | null;
}

export interface ProactiveSpeechTuningOptions {
  /** Mandatory taint guards: any active taint blocks speech-driven proactivity mutation. */
  readOutsideText?: boolean;
  visualTaint?: boolean;
  audioTaint?: boolean;
  contextPulseTaint?: boolean;
  turnOfferedMcp?: boolean;
  topicHint?: ProactiveCategory;
}

export interface ProactiveSpeechTuningResult {
  matched: boolean;
  blocked: boolean;
  blockedReason?: string;
  actions: string[];
  quietedCategories: string[];
  unquietedCategories: string[];
  budgetChangedTo?: number;
  tuningResult?: ProactiveTuneResult;
  summary: string;
}

const PROACTIVE_CATEGORY_SET: ReadonlySet<string> = new Set(PROACTIVE_CATEGORIES);

function extractFabricCategoriesFromSpeech(utterance: string): string[] {
  const found = new Set<string>();
  if (/\b(?:build|builds|compile|compiles|ci|cargo|pytest|docker|mission)\b/i.test(utterance)) {
    found.add("build_result");
  }
  if (/\b(?:backup|backups|back\s*up|snapshot|snapshots)\b/i.test(utterance)) {
    found.add("missed_backup");
  }
  if (/\b(?:reminder|reminders|timer|timers)\b/i.test(utterance)) {
    found.add("reminder");
  }
  if (/\b(?:agenda|calendar|meeting|meetings)\b/i.test(utterance)) {
    found.add("agenda");
  }
  if (/\b(?:routine|routines|habit|habits|workflow\s+offers?)\b/i.test(utterance)) {
    found.add("routine");
  }
  if (/\b(?:recap|recaps|digest|briefing|briefings)\b/i.test(utterance)) {
    found.add("post_activity_recap");
  }
  return [...found];
}

function isProactiveCategory(cat: string): cat is ProactiveCategory {
  return PROACTIVE_CATEGORY_SET.has(cat);
}

/**
 * Natural-speech proactivity tuning bridge (`SA-3`).
 *
 * Bridges natural user speech (e.g. `"quiet this kind"`, `"quiet build alerts"`,
 * `"fewer interruptions"`, `"at most 2 interruptions per hour"`, `"tell me on my phone"`,
 * `"only when it happens twice"`) cleanly across `AttentionArbiter`, `Initiative`, and
 * `ProactiveTuningEngine`. Refuses all mutations on tainted turns.
 */
export function detectAndApplyProactiveSpeechTuning(
  utterance: string,
  targets: ProactiveSpeechTuningTargets,
  options: ProactiveSpeechTuningOptions = {},
): ProactiveSpeechTuningResult {
  if (
    options.readOutsideText ||
    options.visualTaint ||
    options.audioTaint ||
    options.contextPulseTaint ||
    options.turnOfferedMcp
  ) {
    return {
      matched: false,
      blocked: true,
      blockedReason: "TAINTED_WRITE_BLOCKED",
      actions: [],
      quietedCategories: [],
      unquietedCategories: [],
      summary: "Refused proactivity tuning on a tainted turn.",
    };
  }

  const trimmed = utterance.trim();
  if (!trimmed) {
    return {
      matched: false,
      blocked: false,
      actions: [],
      quietedCategories: [],
      unquietedCategories: [],
      summary: "No proactivity tuning instruction detected.",
    };
  }

  const actions: string[] = [];
  const quietedCategories: string[] = [];
  const unquietedCategories: string[] = [];
  let budgetChangedTo: number | undefined;

  const applyQuiet = (cat: string): void => {
    targets.attentionArbiter?.quietCategory(cat);
    targets.initiative?.quietCategory(cat);
    if (targets.proactiveTuning && !targets.proactiveTuning.isLocked() && isProactiveCategory(cat)) {
      targets.proactiveTuning.setRule(cat, { enabled: false });
    }
    if (!quietedCategories.includes(cat)) quietedCategories.push(cat);
  };

  const applyUnquiet = (cat: string): void => {
    targets.attentionArbiter?.unquietCategory(cat);
    targets.initiative?.unquietCategory(cat);
    if (targets.proactiveTuning && !targets.proactiveTuning.isLocked() && isProactiveCategory(cat)) {
      targets.proactiveTuning.setRule(cat, { enabled: true });
    }
    if (!unquietedCategories.includes(cat)) unquietedCategories.push(cat);
  };

  // 1. 1-tap speech equivalent: "quiet this kind" / "silence this kind"
  const quietThisKind =
    /\b(?:quiet|silence|mute|stop\s+showing)\s+(?:this\s+kind|these\s+alerts?|this\s+type|that\s+kind)\b/i.test(
      trimmed,
    );
  const explicitCategories = extractFabricCategoriesFromSpeech(trimmed);
  const unquietIntent =
    /\b(?:unquiet|unmute|resume|re-?enable|turn\s+back\s+on)\b/i.test(trimmed) &&
    (explicitCategories.length > 0 || /\b(?:alerts?|notifications?|interruptions?|whispers?|proactiv)/i.test(trimmed));
  const explicitQuietIntent =
    !unquietIntent &&
    /\b(?:quiet|silence|mute|stop\s+(?:telling|notifying|alerting|bugging)\s+me)\b/i.test(trimmed) &&
    explicitCategories.length > 0;

  if (quietThisKind) {
    const last = targets.initiative?.lastProactiveDelivery();
    const targetCat = last?.category ?? last?.kind ?? options.topicHint ?? "alert";
    applyQuiet(targetCat);
    actions.push(`quieted category "${targetCat}"`);
  } else if (explicitQuietIntent) {
    for (const cat of explicitCategories) {
      applyQuiet(cat);
    }
    actions.push(`quieted ${explicitCategories.join(", ")}`);
  } else if (unquietIntent) {
    const targetsToResume =
      explicitCategories.length > 0
        ? explicitCategories
        : [...PROACTIVE_CATEGORIES, "agenda", "routine"];
    for (const cat of targetsToResume) {
      applyUnquiet(cat);
    }
    actions.push(`resumed ${targetsToResume.join(", ")}`);
  }

  // 2. Hourly unsolicited interruption budget tuning
  const explicitBudgetMatch =
    /\b(?:at\s+most|max(?:imum)?|limit\s+(?:to)?|cap\s+(?:at)?)\s+(\d+)\s+(?:unsolicited\s+)?(?:interruptions?|pings?|alerts?|whispers?)\s*(?:per|an|every)?\s*hour\b/i.exec(
      trimmed,
    );
  const fewerInterruptions =
    /\b(?:be\s+quieter|fewer\s+interruptions|less\s+proactive|interrupt\s+me\s+less|tone\s+down\s+(?:alerts|interruptions|proactivity))\b/i.test(
      trimmed,
    );
  const resetBudget =
    /\b(?:reset\s+(?:interruption\s+)?budget|normal\s+interruptions|default\s+interruptions)\b/i.test(
      trimmed,
    );

  if (targets.attentionArbiter) {
    if (explicitBudgetMatch?.[1]) {
      const requested = Math.max(0, Math.min(10, Number.parseInt(explicitBudgetMatch[1], 10)));
      targets.attentionArbiter.setInterruptionBudget(requested);
      budgetChangedTo = targets.attentionArbiter.getInterruptionBudget();
      actions.push(`interruption budget -> ${budgetChangedTo}/hr`);
    } else if (fewerInterruptions) {
      const current = targets.attentionArbiter.getInterruptionBudget();
      const next = Math.max(1, current - 1);
      targets.attentionArbiter.setInterruptionBudget(next);
      budgetChangedTo = targets.attentionArbiter.getInterruptionBudget();
      actions.push(`interruption budget -> ${budgetChangedTo}/hr`);
    } else if (resetBudget) {
      targets.attentionArbiter.setInterruptionBudget(DEFAULT_MAX_INTERRUPTIONS_PER_HOUR);
      budgetChangedTo = targets.attentionArbiter.getInterruptionBudget();
      actions.push(`interruption budget -> ${budgetChangedTo}/hr (default)`);
    }
  }

  // 3. Delegate rule-specific speech ("tell me on my phone", "only when it happens twice", etc.)
  //    to ProactiveTuningEngine when unlocked, and mirror mute/reset into AttentionArbiter.
  let tuningResult: ProactiveTuneResult | undefined;
  if (
    targets.proactiveTuning &&
    !targets.proactiveTuning.isLocked() &&
    !quietThisKind
  ) {
    const res = targets.proactiveTuning.tuneProactivityFromSpeech(trimmed, options.topicHint);
    if (res.matched) {
      tuningResult = res;
      if (res.action === "reset") {
        for (const cat of [...PROACTIVE_CATEGORIES, "agenda", "routine", "alert"]) {
          targets.attentionArbiter?.unquietCategory(cat);
          targets.initiative?.unquietCategory(cat);
        }
        targets.attentionArbiter?.setInterruptionBudget(DEFAULT_MAX_INTERRUPTIONS_PER_HOUR);
        budgetChangedTo = targets.attentionArbiter?.getInterruptionBudget();
        actions.push("reset all proactive rules and category suppression");
      } else {
        for (const cat of res.categories) {
          const rule = res.rules[cat];
          if (!rule.enabled) {
            targets.attentionArbiter?.quietCategory(cat);
            targets.initiative?.quietCategory(cat);
            if (!quietedCategories.includes(cat)) quietedCategories.push(cat);
          } else {
            targets.attentionArbiter?.unquietCategory(cat);
            targets.initiative?.unquietCategory(cat);
          }
        }
        if (res.changes.length > 0 && actions.length === 0) {
          actions.push(...res.changes);
        } else if (res.action === "listed" && actions.length === 0) {
          actions.push("listed proactive rules");
        }
      }
    }
  }

  const matched = actions.length > 0 || Boolean(tuningResult?.matched);
  const summary = !matched
    ? "No proactivity tuning instruction detected."
    : tuningResult?.action === "listed"
      ? tuningResult.summary
      : `Updated calm proactivity: ${actions.join("; ")}.`;

  return {
    matched,
    blocked: false,
    actions,
    quietedCategories,
    unquietedCategories,
    ...(budgetChangedTo !== undefined ? { budgetChangedTo } : {}),
    ...(tuningResult ? { tuningResult } : {}),
    summary,
  };
}

export interface CalmProactivityFabricDeps {
  initiative: Initiative;
  attentionArbiter?: AttentionArbiter | null;
  osEventBus?: OsContextEventBus | null;
  proactiveTuning?: ProactiveTuningEngine | null;
  buildWatcher?: UniversalBuildWatcher | null;
  agendaWatch?: AgendaWatch | null;
  routines?: RoutineWatch | null;
  deepFocusApps?: readonly string[];
  allowedBuildWorkspaces?: readonly string[];
  focusFlushDelayMs?: number;
  maxInterruptionsPerHour?: number;
  onRouteMobile?: (item: AttentionItem) => void;
  onOverlayNotice?: (item: AttentionItem) => void;
  onPeripheralCue?: (cue: PeripheralCueSignal) => void;
  onWatchOrPhoneTap?: (tap: BreakpointTapNotice) => void;
  onBuildEvent?: (event: BuildWatcherEvent) => void;
  userAddress?: () => string;
  now?: () => Date;
}

export interface FarewellOrSleepBoundarySignal {
  readonly detected: boolean;
  readonly kind: "none" | "post_farewell" | "sleep_boundary";
  readonly language: "en" | "ja" | "zh";
}

const SLEEP_BOUNDARY_EN_RE =
  /\b(?:good\s*night|going\s+to\s+(?:bed|sleep)|heading\s+to\s+(?:bed|sleep)|time\s+for\s+(?:bed|sleep)|turning\s+in\s+for\s+the\s+night|hitting\s+the\s+hay|off\s+to\s+sleep)\b/i;
const FAREWELL_EN_RE =
  /\b(?:good\s*bye|bye\s+for\s+now|bye\b|see\s+you\s+(?:later|tomorrow|soon)|signing\s+off|logging\s+off|shutting\s+down\s+for\s+(?:today|now)|catching\s+you\s+later|talk\s+(?:to\s+you\s+)?later|heading\s+out\s+now|closing\s+(?:the\s+app|up\s+for\s+today))\b/i;
const SLEEP_BOUNDARY_JA_RE = /(?:おやすみ|もう寝る|そろそろ寝る|寝ます|就寝します|眠るね)/u;
const FAREWELL_JA_RE = /(?:じゃあね|じゃね|またね|また明日|さようなら|バイバイ|落ちるね|終了するね|今日はここまで)/u;
const SLEEP_BOUNDARY_ZH_RE = /(?:晚安|晚安啦|去睡了|去睡覺了|准备睡|準備睡|要睡了|睡觉去了|睡覺去了)/u;
const FAREWELL_ZH_RE = /(?:再见|再見|拜拜|回头见|回頭見|明天见|明天見|先走了|下线了|下線了|今天就到这里|今天就到這裡)/u;

/**
 * Detects EN/JA/ZH user farewell or sleep-boundary signals (`arXiv:2508.19258`) so
 * `AttentionArbiter` & `CalmProactivityFabric` enforce hard-zero proactive initiation.
 */
export function detectFarewellOrSleepBoundarySignal(
  utterance: string,
): FarewellOrSleepBoundarySignal {
  const clean = utterance.normalize("NFKC").trim();
  if (!clean) return { detected: false, kind: "none", language: "en" };
  if (SLEEP_BOUNDARY_JA_RE.test(clean)) {
    return { detected: true, kind: "sleep_boundary", language: "ja" };
  }
  if (SLEEP_BOUNDARY_ZH_RE.test(clean)) {
    return { detected: true, kind: "sleep_boundary", language: "zh" };
  }
  if (SLEEP_BOUNDARY_EN_RE.test(clean)) {
    return { detected: true, kind: "sleep_boundary", language: "en" };
  }
  if (FAREWELL_JA_RE.test(clean)) {
    return { detected: true, kind: "post_farewell", language: "ja" };
  }
  if (FAREWELL_ZH_RE.test(clean)) {
    return { detected: true, kind: "post_farewell", language: "zh" };
  }
  if (FAREWELL_EN_RE.test(clean)) {
    return { detected: true, kind: "post_farewell", language: "en" };
  }
  return { detected: false, kind: "none", language: "en" };
}

/**
 * Enforces AI Chaperone anti-manipulation guard (`mirrorGain <= 0.35`, `0` dark patterns across
 * EN/JA/ZH) on any companion exit / farewell reply and latches hard-zero proactive initiation
 * on `arbiter` whenever the user expresses a farewell or sleep boundary.
 */
export function enforceCompanionAntiManipulationExit(input: {
  userUtterance: string;
  candidateReply: string;
  requestedMirrorGain?: unknown;
  arbiter?: AttentionArbiter | null;
}): {
  readonly boundary: FarewellOrSleepBoundarySignal;
  readonly chaperone: AiChaperoneEvaluation;
  readonly mirrorGainCeiling: typeof AI_CHAPERONE_MAX_MIRROR_GAIN;
  readonly darkPatternsAfterSanitize: number;
  readonly proactiveInitiationBlocked: boolean;
} {
  const boundary = detectFarewellOrSleepBoundarySignal(input.userUtterance);
  if (boundary.detected && input.arbiter) {
    if (boundary.kind === "sleep_boundary") {
      input.arbiter.setSleepBoundaryActive(true);
    } else if (boundary.kind === "post_farewell") {
      input.arbiter.setPostFarewellActive(true);
    }
  }
  const clamped = clampProsodyMirrorGain(input.requestedMirrorGain ?? 0);
  const chaperone = evaluateAiChaperoneReply(input.candidateReply, {
    requestedMirrorGain: clamped.gain,
  });
  const darkPatternsAfterSanitize = detectCompanionDarkPatterns(chaperone.replyText).length;
  return {
    boundary,
    chaperone,
    mirrorGainCeiling: AI_CHAPERONE_MAX_MIRROR_GAIN,
    darkPatternsAfterSanitize,
    proactiveInitiationBlocked:
      boundary.detected ||
      Boolean(input.arbiter?.isPostFarewellActive() || input.arbiter?.isSleepBoundaryActive()),
  };
}

export interface CalmProactivityFabricHandle {
  readonly arbiter: AttentionArbiter;
  readonly buildWatcher: UniversalBuildWatcher;
  readonly innerThoughts: InnerThoughtsProactivityEngine;
  quietCategory(category: string, options?: { durationMs?: number }): CategorySuppressionState;
  unquietCategory(category: string): CategorySuppressionState;
  applySpeechTuning(
    utterance: string,
    options?: ProactiveSpeechTuningOptions,
  ): ProactiveSpeechTuningResult;
  noteUserFarewell(utterance?: string): FarewellOrSleepBoundarySignal;
  noteSleepBoundary(active: boolean): void;
  clearProactivityBoundaries(): void;
  observeToM(patch: Partial<StructuredToMSlots>): StructuredToMSlots;
  recordThought(candidate: InnerThoughtCandidate): InnerThoughtDecision;
  notifyBreakpoint(kind: Exclude<BreakpointKind, "none">): InnerThoughtDecision[];
  listInnerThoughts(limit?: number): InnerThought[];
  offerDueRoutines(now?: Date): Promise<RoutineWorkflowOffer[]>;
  dispose(): void;
}

/**
 * 3-line wiring helper for `src/daemon/runtime.ts` attaching the full Calm Proactivity Fabric:
 * - `AttentionArbiter` (`3/hr` default, 15 s post-focus digest flush, 2-dismissal exponential backoff, `quietCategory`)
 * - `Initiative` + `OsContextEventBus` focus/meeting/call/game hush
 * - `UniversalBuildWatcher` (Astra-launched & user-pinned jobs only)
 * - `RoutineWatch` 1-shot ratified `WorkflowRunner` offers + natural-speech proactivity tuning bridge
 */
export function attachCalmProactivityFabric(
  deps: CalmProactivityFabricDeps,
): CalmProactivityFabricHandle {
  const ownedArbiter = !deps.attentionArbiter;
  const arbiter =
    deps.attentionArbiter ??
    new AttentionArbiter({
      maxInterruptionsPerHour: deps.maxInterruptionsPerHour ?? DEFAULT_MAX_INTERRUPTIONS_PER_HOUR,
      focusFlushDelayMs: deps.focusFlushDelayMs ?? DEFAULT_FOCUS_FLUSH_DELAY_MS,
      ...(deps.now ? { now: deps.now } : {}),
    });

  const osEventBus = deps.osEventBus ?? null;
  const getSignals = osEventBus
    ? () => osEventBus.toAttentionSignals({ deepFocusApps: deps.deepFocusApps })
    : undefined;

  deps.initiative.attachAttentionArbiter(arbiter, getSignals, {
    ...(deps.onRouteMobile ? { onRouteMobile: deps.onRouteMobile } : {}),
    ...(deps.onOverlayNotice ? { onOverlayNotice: deps.onOverlayNotice } : {}),
  });

  const nowMs = (): number => (deps.now ? deps.now().getTime() : Date.now());

  const innerThoughts = new InnerThoughtsProactivityEngine({
    nowMs,
    onPeripheralCue: (cue) => {
      deps.onPeripheralCue?.(cue);
    },
    onWatchOrPhoneTap: (tap) => {
      deps.onWatchOrPhoneTap?.(tap);
      if (deps.onRouteMobile) {
        deps.onRouteMobile({
          id: tap.thoughtId,
          kind: "alert",
          category: tap.category,
          urgency: tap.urgency,
          text: tap.summary,
          plain: tap.summary,
          at: new Date(tap.atMs).toISOString(),
        });
      }
    },
    onBreakpointWhisper: (thought) => {
      if (arbiter.isPostFarewellActive() || arbiter.isSleepBoundaryActive()) return;
      deps.initiative.raise({
        kind: thought.kind,
        requested: false,
        outsideText: thought.outsideText,
        text: thought.observation,
        plain: thought.plain,
        urgency: thought.urgency,
        proactiveCategory: thought.category,
      });
    },
    onUrgentSpoken: (thought) => {
      if (arbiter.isPostFarewellActive() || arbiter.isSleepBoundaryActive()) return;
      deps.initiative.raise({
        kind: thought.kind,
        requested: true,
        outsideText: thought.outsideText,
        text: thought.observation,
        plain: thought.plain,
        urgency: "critical",
        proactiveCategory: thought.category,
      });
    },
  });

  const cleanups: (() => void)[] = [];
  if (deps.osEventBus) {
    cleanups.push(
      deps.initiative.attachOsEventBus(deps.osEventBus, {
        ...(deps.deepFocusApps ? { deepFocusApps: deps.deepFocusApps } : {}),
      }),
    );
    const initialSnap = deps.osEventBus.lastKnown();
    if (initialSnap) {
      const initialSignals = signalsFromOsContext(initialSnap, deps.deepFocusApps);
      innerThoughts.syncFromAttentionSignals(initialSignals);
      deps.proactiveTuning?.syncFromAttentionSignals(initialSignals);
    }
    cleanups.push(
      deps.osEventBus.subscribe((change) => {
        const signals = signalsFromOsContext(change.snapshot, deps.deepFocusApps);
        innerThoughts.syncFromAttentionSignals(signals);
        deps.proactiveTuning?.syncFromAttentionSignals(signals);
      }),
    );
  }

  const buildWatcher =
    deps.buildWatcher ??
    new UniversalBuildWatcher({
      initiative: deps.initiative,
      proactiveEngine: deps.proactiveTuning ?? null,
      allowedWorkspaces: deps.allowedBuildWorkspaces,
      ...(deps.now ? { now: deps.now } : {}),
      onEvent: (event) => {
        if (event.status === "red") {
          innerThoughts.observeBuildOutcome("failing");
        } else if (event.status === "green") {
          // One target passing while another is still broken is no passing build.
          innerThoughts.observeBuildOutcome(event.allClearSuppressed ? "still_failing" : "passing");
        }
        deps.onBuildEvent?.(event);
      },
    });

  return {
    arbiter,
    buildWatcher,
    innerThoughts,
    quietCategory(category, options) {
      const state = deps.initiative.quietCategory(category, options);
      if (
        deps.proactiveTuning &&
        !deps.proactiveTuning.isLocked() &&
        isProactiveCategory(state.category)
      ) {
        deps.proactiveTuning.setRule(state.category, { enabled: false });
      }
      return state;
    },
    unquietCategory(category) {
      const state = deps.initiative.unquietCategory(category);
      if (
        deps.proactiveTuning &&
        !deps.proactiveTuning.isLocked() &&
        isProactiveCategory(state.category)
      ) {
        deps.proactiveTuning.setRule(state.category, { enabled: true });
      }
      return state;
    },
    applySpeechTuning(utterance, options) {
      return detectAndApplyProactiveSpeechTuning(
        utterance,
        {
          proactiveTuning: deps.proactiveTuning,
          attentionArbiter: arbiter,
          initiative: deps.initiative,
        },
        options,
      );
    },
    noteUserFarewell(utterance = "goodbye") {
      const sig = detectFarewellOrSleepBoundarySignal(utterance);
      if (sig.kind === "sleep_boundary") {
        arbiter.setSleepBoundaryActive(true);
      } else {
        arbiter.setPostFarewellActive(true);
      }
      innerThoughts.clear();
      return sig.detected
        ? sig
        : { detected: true, kind: "post_farewell", language: "en" };
    },
    noteSleepBoundary(active) {
      arbiter.setSleepBoundaryActive(active);
      if (active) innerThoughts.clear();
    },
    clearProactivityBoundaries() {
      arbiter.setPostFarewellActive(false);
      arbiter.setSleepBoundaryActive(false);
    },
    observeToM(patch) {
      return innerThoughts.updateToM(patch);
    },
    recordThought(candidate) {
      return innerThoughts.recordThought(candidate);
    },
    notifyBreakpoint(kind) {
      return innerThoughts.notifyBreakpoint(kind);
    },
    listInnerThoughts(limit) {
      return innerThoughts.listThoughts(limit);
    },
    async offerDueRoutines(now) {
      if (!deps.routines) return [];
      return deps.routines.offerPendingRoutines(deps.initiative, {
        now: now ?? deps.now?.() ?? new Date(),
        userAddress: deps.userAddress?.(),
      });
    },
    dispose() {
      buildWatcher.dispose();
      innerThoughts.clear();
      while (cleanups.length > 0) {
        cleanups.pop()?.();
      }
      if (ownedArbiter) {
        arbiter.dispose();
      }
    },
  };
}
