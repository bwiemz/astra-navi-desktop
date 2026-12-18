import {
  CONTINUITY_ENDPOINTS,
  FourDeviceLeaseLedger,
  type ActiveEndpointResolution,
  type ContinuityEndpoint,
  type EndpointNotificationPayload,
  type EndpointPresenceHeartbeat,
  type FourDeviceContinuitySnapshot,
  type IssueNotificationLeaseResult,
  type NotificationDismissalEvent,
  type NotificationLease,
  type NotificationLeaseEvent,
} from "./continuity.ts";
import {
  buildEpistemicDecisionRecord,
  DEFAULT_EFE_POLICY_SCORER,
  type ContextualInterruptionPolicyEvaluator,
  type EpistemicDecisionRecord,
  type EpistemicDecisionRecorder,
  type PolicyScorer,
} from "./epistemicPolicySeam.ts";
import { desktopIdle, type DesktopIdle } from "./idleCheck.ts";
import type { OsContextEventBus, OsContextSnapshot } from "./osEventBus.ts";
import type { PlatformAdapter, PlatformAudioStream } from "./platform/adapter.ts";

export {
  CONTINUITY_ENDPOINTS,
  FourDeviceLeaseLedger,
  type ActiveEndpointResolution,
  type ContinuityEndpoint,
  type EndpointNotificationPayload,
  type EndpointPresenceHeartbeat,
  type FourDeviceContinuitySnapshot,
  type IssueNotificationLeaseResult,
  type NotificationDismissalEvent,
  type NotificationLease,
  type NotificationLeaseEvent,
};

/**
 * Cross-Device Attention & Interruption Arbiter (Tier 10 §6.2).
 *
 * Unifies desktop activity, full-screen games, live voice sessions, active meetings,
 * fullscreen editors, and mobile LAN presence into one attention state machine and routes
 * outbound notifications by urgency tier without waking the GPU unnecessarily.
 */

export type AttentionState =
  | "deep_focus"
  | "gaming"
  | "conversational"
  | "idle_at_desk"
  | "away_from_desk";

export type UrgencyTier = "critical" | "timely" | "digestible";

export interface AttentionSignals {
  gameActive: boolean;
  voiceActive: boolean;
  screenLocked: boolean;
  /** Whether the game reading was really answered (not a fail-open default). */
  gameKnown?: boolean;
  /** Whether the lock reading was really answered (not a fail-open default). */
  lockKnown?: boolean;
  idleSeconds: number;
  phoneOnLan: boolean;
  activeApp?: string;
  deepFocusApps?: readonly string[];
  focusMinutes?: number;
  inMeeting?: boolean;
  micCaptureActive?: boolean;
  callAppName?: string;
  fullscreenEditor?: boolean;
  activeAudioStreams?: readonly PlatformAudioStream[];
  activeWindowFullScreen?: boolean;
  /** Phase v7.4: True when inside a sleep / late-night boundary (hard-zero proactive initiation, p=1.0). */
  sleepBoundaryActive?: boolean;
  /** Phase v7.4: True after an owner farewell signal (hard-zero proactive initiation, p=1.0). */
  postFarewellActive?: boolean;
}

/**
 * Which build a result belongs to, so that later results of the same build can settle earlier
 * ones in the digest. Results are of one lineage only when workspace, branch, target and run all
 * match; a result with any of them missing or blank is never merged with anything.
 */
export interface BuildLineage {
  /** Workspace root the build ran in. */
  workspace: string;
  /** Branch it ran on. */
  branch: string;
  /** The build target or watched job inside that workspace. */
  target: string;
  /** The run this result belongs to: a retry carries the run it retries. */
  run: string;
  outcome: "failed" | "passed";
  /**
   * Where this result falls in its lineage, from the producer: an attempt or sequence number,
   * or the epoch-ms time the result happened. Higher is newer. Never the time it was queued,
   * or a stale result delivered late would count as news.
   */
  sequence: number;
  /** Words for the build in the summary (e.g. a project name). Left out, `target` is used. */
  label?: string;
}

export interface AttentionItem {
  id: string;
  kind: string;
  /** Optional fine-grained proactive category (e.g. "build_result", "agenda", "routine"); defaults to `kind`. */
  category?: string;
  urgency: UrgencyTier;
  text: string;
  plain?: string;
  at?: string;
  /** Set on build results whose producer knows the build's full lineage. */
  buildLineage?: BuildLineage;
  /** H3 Seam 2: Optional epistemic value in `[0, 1]` used by EFE scoring strictly inside outer bounds. */
  epistemicValue?: number;
  /** H3 Seam 2: Optional pragmatic interruption cost in `[0, 1]` used by EFE scoring. */
  interruptionCost?: number;
}

/** One queued event. An ID is queued once: a re-sent copy keeps the entry already queued. */
export interface DigestItem {
  id: string;
  kind: string;
  urgency: UrgencyTier;
  text: string;
  plain: string;
  queuedAt: string;
  buildLineage?: BuildLineage;
  /**
   * The build already had this result or a newer one when it came. Kept for the history,
   * left out of the summary.
   */
  stale?: true;
}

/** The newest known result of one build lineage, as saved: `[lineageKey, result]`. */
export type LineageEntry = [
  string,
  { sequence: number; outcome: BuildLineage["outcome"]; id: string },
];

/** What the arbiter holds for later, as saved across a restart (see `heldState()`). */
export interface ArbiterHeldState {
  /** The state a return to the desk is judged from. */
  baseline: AttentionState | null;
  /** Where the user came back from, while what waited has not been told yet. */
  returnFrom: AttentionState | null;
  /** The newest known result of each build lineage, oldest first. */
  lineages: LineageEntry[];
  /** Queued items in queue order. Stale ones are left out: they are never told. */
  items: DigestItem[];
}

export type RouteAction =
  | "deliver_desktop"
  | "overlay_non_intrusive"
  | "route_mobile"
  | "queue_digest"
  | "suppress_quieted";

export type RouteSuppressedReason =
  | "quieted_category"
  | "category_backoff"
  | "hourly_budget"
  | "attention_state"
  /** A build result older than one already known: kept for the history, never told. */
  | "stale_result"
  /** H3 Seam 2: Deferred by Expected Free Energy PolicyScorer strictly inside outer bounds. */
  | "efe_deferred"
  /** Phase v7.4: Hard-zero proactive initiation inside a sleep / late-night boundary (`p=1.0`). */
  | "sleep_boundary"
  /** Phase v7.4: Hard-zero proactive initiation after a user farewell (`p=1.0`). */
  | "post_farewell";

export type AttentionHardBoundKind =
  | "none"
  | "game_mode"
  | "deep_focus"
  | "sleep_boundary"
  | "post_farewell";

export interface AttentionHardBlockCounters {
  readonly gameMode: number;
  readonly deepFocus: number;
  readonly sleepBoundary: number;
  readonly postFarewell: number;
  readonly totalHardBlocked: number;
  readonly deterministicPropensityCount: number;
}

export interface AttentionRouteDecision {
  state: AttentionState;
  action: RouteAction;
  wakeGpu: boolean;
  notifyMobile: boolean;
  queuedDigestSize: number;
  suppressedReason?: RouteSuppressedReason;
  item: AttentionItem;
  /** H3 Seam 2: Unified `EpistemicDecisionRecord` scored strictly inside Focus/Game/Budget bounds. */
  epistemicDecision?: EpistemicDecisionRecord;
  /** Phase v7.4: Logging propensity `p(a|x) in [0.05, 1.0]` (`1.0` on 100% of hard-blocked events). */
  actionPropensity?: number;
  /** Phase v7.4: True only when bounded safe exploration (`eps <= 0.05`) flipped the action outside hard bounds. */
  explorationDecision?: boolean;
  /** Phase v7.4: Dominant hard outer boundary active for this routing decision. */
  hardBoundKind?: AttentionHardBoundKind;
  /** Phase v7.4: Available closed-enum delivery channels evaluated at decision time. */
  channelOptionsMask?: readonly ("desktop" | "overlay" | "phone" | "watch" | "room_voice_pe" | "xr_hud")[];
  /** Phase v6.3: Single exclusive target endpoint selected across desktop/phone/watch/room_voice_pe. */
  targetEndpoint?: ContinuityEndpoint;
  /** Phase v6.3: Exclusive notification delivery lease when routed via `routeWithLease()`. */
  lease?: NotificationLease | null;
  /** Phase v6.3: Redacted/minimal endpoint delivery payload when a fresh lease was issued. */
  leasePayload?: EndpointNotificationPayload | null;
  /** True when the alert was already leased/dismissed and suppressed as a duplicate (`0` duplicate alerts). */
  duplicateSuppressed?: boolean;
}

export interface CategorySuppressionState {
  category: string;
  dismissalCount: number;
  backoffUntilMs: number | null;
  backoffActive: boolean;
  quieted: boolean;
  quietUntilMs: number | null;
}

/** The most items the digest holds by default; past it the oldest is let go. */
export const MAX_DIGEST_ITEMS = 40;
/** Build lineages whose newest result is remembered across flushes (oldest forgotten first). */
const MAX_TRACKED_LINEAGES = 256;
const MAX_LINEAGE_NAME_CHARS = 80;
const AWAY_IDLE_SECONDS = 300;
export const DEFAULT_MAX_INTERRUPTIONS_PER_HOUR = 3;
const DEFAULT_BUDGET_WINDOW_MS = 60 * 60_000;
export const DEFAULT_FOCUS_FLUSH_DELAY_MS = 15_000;
/** Number of dismissals on a category before exponential backoff engages (`SA-3`). */
export const DEFAULT_DISMISSAL_BACKOFF_THRESHOLD = 2;
/** Base backoff duration (ms) applied once `dismissalCount === threshold` (30 min). */
export const DEFAULT_DISMISSAL_BACKOFF_BASE_MS = 30 * 60_000;
/** Maximum exponential backoff duration per category (24 h). */
export const DEFAULT_DISMISSAL_BACKOFF_MAX_MS = 24 * 60 * 60_000;
const DEFAULT_FOCUS_APPS =
  /(?:code|vscode|codium|zed|jetbrains|idea|pycharm|clion|rustrover|webstorm|goland|blender|kdenlive|krita|gimp|inkscape|obsidian|emacs|nvim|vim|latex|texstudio|kicad|freecad)/i;
const FULLSCREEN_EDITOR_APPS =
  /(?:code|vscode|codium|zed|jetbrains|idea|pycharm|clion|rustrover|webstorm|goland|emacs|nvim|vim|nano|helix|alacritty|kitty|wezterm|konsole|gnome-terminal|foot|xterm)/i;
const MEETING_APP_PATTERN =
  /(?:zoom|teams|microsoft teams|google meet|meet\.google|discord|vesktop|slack|webex|jitsi|element|skype)/i;

/** Parses `pw-dump` JSON output for active PipeWire audio input/call streams (`Stream/Input/Audio`). */
export function parsePipeWireInputStreams(pwDumpJson: string): PlatformAudioStream[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(pwDumpJson);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const streams: PlatformAudioStream[] = [];
  for (const item of parsed) {
    if (typeof item !== "object" || item === null) continue;
    const obj = item as Record<string, unknown>;
    const info = obj["info"] as Record<string, unknown> | undefined;
    const props = info?.["props"] as Record<string, unknown> | undefined;
    if (!props) continue;
    const mediaClass = props["media.class"];
    if (mediaClass !== "Stream/Input/Audio") continue;
    const state = info?.["state"];
    if (typeof state === "string" && state.toLowerCase() === "suspended") continue;
    streams.push({
      id: String(obj["id"] ?? ""),
      app: String(props["application.name"] ?? props["node.name"] ?? "unknown"),
      mediaName: String(props["media.name"] ?? ""),
    });
  }
  return streams;
}

export function isMeetingActive(signals: AttentionSignals): boolean {
  if (signals.inMeeting === true) return true;
  if (signals.micCaptureActive === true) return true;
  if (signals.callAppName && MEETING_APP_PATTERN.test(signals.callAppName)) return true;
  if (signals.activeApp && MEETING_APP_PATTERN.test(signals.activeApp)) return true;
  for (const stream of signals.activeAudioStreams ?? []) {
    const label = `${stream.app} ${stream.mediaName}`;
    // A microphone in use is a call. Known by the stream itself, not by "input" in its name: on
    // Windows these entries are window titles, and Windows 11's own "Windows Input Experience"
    // made her think someone was in a meeting whenever it had a window.
    if (MEETING_APP_PATTERN.test(label) || stream.capturing === true) {
      return true;
    }
  }
  return false;
}

export function isFullscreenEditorActive(signals: AttentionSignals): boolean {
  if (signals.fullscreenEditor === true) return true;
  if (
    signals.activeWindowFullScreen === true &&
    signals.activeApp &&
    FULLSCREEN_EDITOR_APPS.test(signals.activeApp)
  ) {
    return true;
  }
  return false;
}

/** Classifies the user's current attention state from local + mobile presence signals. */
export function deriveAttentionState(signals: AttentionSignals): AttentionState {
  if (signals.gameActive) return "gaming";
  if (signals.screenLocked || signals.idleSeconds >= AWAY_IDLE_SECONDS) return "away_from_desk";
  if (signals.voiceActive) return "conversational";
  if (isMeetingActive(signals) || isFullscreenEditorActive(signals)) {
    return "deep_focus";
  }
  const app = signals.activeApp?.trim() ?? "";
  const extraFocusMatch =
    app.length > 0 &&
    (signals.deepFocusApps ?? []).some((name) => app.toLowerCase().includes(name.trim().toLowerCase()));
  if ((signals.focusMinutes ?? 0) >= 10 || (app.length > 0 && (DEFAULT_FOCUS_APPS.test(app) || extraFocusMatch))) {
    return "deep_focus";
  }
  return "idle_at_desk";
}

/** Converts a normalized shared OS event bus snapshot directly into `AttentionSignals`. */
export function signalsFromOsContext(
  snapshot: OsContextSnapshot,
  deepFocusApps?: readonly string[],
): AttentionSignals {
  const base: AttentionSignals = {
    gameActive: snapshot.gamingActive,
    voiceActive: snapshot.voiceActive,
    screenLocked: snapshot.screenLocked,
    gameKnown: snapshot.gameKnown,
    lockKnown: snapshot.lockKnown,
    idleSeconds: snapshot.idleSeconds,
    phoneOnLan: snapshot.phoneOnLan,
    ...(snapshot.activeApp ? { activeApp: snapshot.activeApp } : {}),
    ...(deepFocusApps && deepFocusApps.length > 0 ? { deepFocusApps } : {}),
    focusMinutes: snapshot.focusMinutes,
    micCaptureActive: snapshot.micCaptureActive,
    ...(snapshot.callAppName ? { callAppName: snapshot.callAppName } : {}),
    activeWindowFullScreen: snapshot.windowFullScreen,
    ...(snapshot.activeAudioStreams && snapshot.activeAudioStreams.length > 0
      ? { activeAudioStreams: snapshot.activeAudioStreams }
      : {}),
  };
  return {
    ...base,
    inMeeting: isMeetingActive(base),
    fullscreenEditor: isFullscreenEditorActive(base),
  };
}

/** Probes current platform window layout, fullscreen game/editor state, desktop idle, and PipeWire/mic audio streams. */
export async function detectFocusContext(options: {
  osEventBus?: OsContextEventBus;
  adapter?: PlatformAdapter;
  listPipeWireNodes?: () => Promise<string>;
  desktopIdleFn?: () => Promise<DesktopIdle>;
  /** When true (or when `desktopIdleFn` is provided), probes real OS desktop idle/screen-lock via `desktopIdle()`. */
  probeIdle?: boolean;
  deepFocusApps?: readonly string[];
  gameActive?: boolean;
  idleSeconds?: number;
  screenLocked?: boolean;
  voiceActive?: boolean;
  phoneOnLan?: boolean;
  focusMinutes?: number;
  micCaptureActive?: boolean;
  callAppName?: string;
} = {}): Promise<AttentionSignals> {
  if (options.osEventBus && !options.adapter) {
    const base = options.osEventBus.toAttentionSignals({ deepFocusApps: options.deepFocusApps });
    const merged: AttentionSignals = {
      ...base,
      ...(options.gameActive !== undefined ? { gameActive: options.gameActive } : {}),
      ...(options.voiceActive !== undefined ? { voiceActive: options.voiceActive } : {}),
      ...(options.screenLocked !== undefined ? { screenLocked: options.screenLocked } : {}),
      ...(options.idleSeconds !== undefined ? { idleSeconds: options.idleSeconds } : {}),
      ...(options.phoneOnLan !== undefined ? { phoneOnLan: options.phoneOnLan } : {}),
      ...(options.focusMinutes !== undefined ? { focusMinutes: options.focusMinutes } : {}),
      ...(options.micCaptureActive !== undefined
        ? { micCaptureActive: options.micCaptureActive }
        : {}),
      ...(options.callAppName !== undefined ? { callAppName: options.callAppName } : {}),
    };
    return {
      ...merged,
      inMeeting: isMeetingActive(merged),
      fullscreenEditor: isFullscreenEditorActive(merged),
    };
  }

  let activeApp: string | undefined;
  let activeWindowFullScreen = false;
  let gameActive = options.gameActive ?? false;
  let audioStreams: PlatformAudioStream[] = [];
  let idleSeconds = options.idleSeconds;
  let screenLocked = options.screenLocked;

  if (options.adapter) {
    const [layoutRes, gameRes, streamsRes] = await Promise.allSettled([
      options.adapter.windowManager.layout(),
      options.adapter.gameDetector.activeFullscreenGame(),
      options.adapter.audioLoopback.listStreams(),
    ]);
    if (layoutRes.status === "fulfilled") {
      const activeWin =
        layoutRes.value.windows.find((w) => w.active && !w.minimized) ??
        layoutRes.value.windows.find((w) => !w.minimized);
      if (activeWin) {
        activeApp = activeWin.app || activeWin.title;
        activeWindowFullScreen = activeWin.fullScreen;
      }
    }
    if (gameRes.status === "fulfilled" && gameRes.value !== null) {
      gameActive = true;
    }
    if (streamsRes.status === "fulfilled") {
      audioStreams = [...streamsRes.value];
    }
  }

  if (
    (options.desktopIdleFn || options.probeIdle === true) &&
    (idleSeconds === undefined || screenLocked === undefined)
  ) {
    try {
      const idle = await (options.desktopIdleFn ?? desktopIdle)();
      if (idleSeconds === undefined && idle.idleMs !== null && Number.isFinite(idle.idleMs)) {
        idleSeconds = Math.max(0, Math.floor(idle.idleMs / 1000));
      }
      if (
        screenLocked === undefined &&
        idle.signal === "screen-lock" &&
        idle.idleMs !== null &&
        idle.idleMs > 0
      ) {
        screenLocked = true;
      }
      // The screen saver said the lock screen is up (on X11 too, beside the idle time).
      if (screenLocked === undefined && idle.locked === true) screenLocked = true;
    } catch {
      // Fall back to safe defaults if desktop idle probe is unavailable.
    }
  }

  let inputStreams: PlatformAudioStream[] = [];
  if (options.listPipeWireNodes) {
    try {
      const raw = await options.listPipeWireNodes();
      inputStreams = parsePipeWireInputStreams(raw).map((s) => ({
        ...s,
        mediaName: s.mediaName ? `${s.mediaName} input` : "input",
        capturing: true,
      }));
    } catch {
      inputStreams = [];
    }
  }

  const combinedStreams = [...audioStreams, ...inputStreams];
  const micCaptureActive =
    options.micCaptureActive ?? combinedStreams.some((s) => s.capturing === true);
  const baseSignals: AttentionSignals = {
    gameActive,
    voiceActive: options.voiceActive ?? false,
    screenLocked: screenLocked ?? false,
    idleSeconds: idleSeconds ?? 0,
    phoneOnLan: options.phoneOnLan ?? false,
    ...(activeApp ? { activeApp } : {}),
    ...(options.deepFocusApps ? { deepFocusApps: options.deepFocusApps } : {}),
    ...(options.focusMinutes !== undefined ? { focusMinutes: options.focusMinutes } : {}),
    micCaptureActive,
    ...(options.callAppName ? { callAppName: options.callAppName } : {}),
    activeWindowFullScreen,
    ...(combinedStreams.length > 0 ? { activeAudioStreams: combinedStreams } : {}),
  };

  return {
    ...baseSignals,
    inMeeting: isMeetingActive(baseSignals),
    fullscreenEditor: isFullscreenEditorActive(baseSignals),
  };
}

export interface AutoFlushDigestEvent {
  count: number;
  summary: string;
  items: DigestItem[];
  fromState: AttentionState;
  toState: AttentionState;
}

export interface AttentionArbiterOptions {
  maxDigest?: number;
  now?: () => Date;
  maxInterruptionsPerHour?: number;
  interruptionBudget?: number;
  budgetWindowMs?: number;
  /** Delay (ms) after transitioning `deep_focus -> idle_at_desk` before auto-flushing queued digests (default 15_000). */
  focusFlushDelayMs?: number;
  /** Number of consecutive dismissals on one category before exponential backoff engages (default 2). */
  dismissalBackoffThreshold?: number;
  /** Base exponential backoff window in ms on reaching the dismissal threshold (default 30 min). */
  dismissalBackoffBaseMs?: number;
  /** Cap for exponential dismissal backoff in ms (default 24 h). */
  dismissalBackoffMaxMs?: number;
  /** Callback invoked when focus-transition auto-flush fires. */
  onAutoFlush?: (event: AutoFlushDigestEvent) => void;
  /** H3 Seam 2: Optional Expected Free Energy `PolicyScorer` operating strictly inside Focus/Game/Budget bounds. */
  policyScorer?: PolicyScorer;
  /** H3 Seam 2: Optional callback recording structured `EpistemicDecisionRecord` telemetry. */
  onEpistemicDecision?: EpistemicDecisionRecorder;
  /** Phase v5.0: Optional callback capturing routed interruption decisions for sealed local telemetry. */
  onInterruptionRouted?: (decision: AttentionRouteDecision, signals: AttentionSignals) => void;
  /** Phase v5.0: Optional callback capturing user engagement/dismissal/quiet reactions by category. */
  onCategoryReaction?: (category: string, reaction: "engaged" | "dismissed" | "silenced") => void;
  /**
   * Phase v5.3: Optional real-data calibrated `ProactiveInterruptionController`.
   * Operates strictly INSIDE Focus/Game/Quiet/Backoff/Budget outer bounds and defaults to
   * `"v4_heuristic_fallback"` unless promoted over the v4 heuristic on held-out owner logs.
   */
  interruptionController?: ContextualInterruptionPolicyEvaluator;
  /** Phase v6.3: Optional shared 4-endpoint (`desktop`/`phone`/`watch`/`room_voice_pe`) notification lease ledger. */
  leaseLedger?: FourDeviceLeaseLedger;
  /** Phase v6.3: Presence heartbeat staleness TTL (ms) when creating an internal lease ledger. */
  presenceStalenessTtlMs?: number;
  /** Phase v6.3: Exclusive notification delivery lease TTL (ms) when creating an internal lease ledger. */
  notificationLeaseTtlMs?: number;
}

interface CategoryRecord {
  dismissalCount: number;
  backoffUntilMs: number | null;
  quieted: boolean;
  quietUntilMs: number | null;
}

function normalizeCategoryKey(category: string): string {
  return category.trim().toLowerCase() || "general";
}

/** Identity of a build lineage, or null when any part of it is missing and it must not merge. */
export function lineageKey(lineage: BuildLineage | undefined): string | null {
  if (!lineage) return null;
  const parts = [lineage.workspace, lineage.branch, lineage.target, lineage.run].map((part) =>
    typeof part === "string" ? part.trim() : "",
  );
  if (parts.some((part) => part.length === 0)) return null;
  if (lineage.outcome !== "failed" && lineage.outcome !== "passed") return null;
  if (!Number.isFinite(lineage.sequence)) return null;
  return JSON.stringify(parts);
}

/** Producer words for a summary line, kept to one short line. A path keeps its end. */
function oneLine(text: string | undefined, keep: "start" | "end" = "start"): string {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  if (flat.length <= MAX_LINEAGE_NAME_CHARS) return flat;
  return keep === "end"
    ? `…${flat.slice(-(MAX_LINEAGE_NAME_CHARS - 1))}`
    : flat.slice(0, MAX_LINEAGE_NAME_CHARS);
}

interface DigestLineageGroup {
  key: string;
  /** Not stale, in the order they came: each is at least as new as the one before. */
  entries: DigestItem[];
}

/** What the digest is introduced with when the user comes back to the desk from each state. */
const RETURN_FLUSH_LEADS: Partial<Record<AttentionState, string>> = {
  deep_focus: "While you were focused:",
  away_from_desk: "While you were away:",
  gaming: "While you were playing:",
};

export class AttentionArbiter {
  private readonly digest: DigestItem[] = [];
  private readonly maxDigest: number;
  private readonly now: () => Date;
  private interruptionBudget: number;
  private readonly budgetWindowMs: number;
  private readonly focusFlushDelayMs: number;
  private readonly dismissalBackoffThreshold: number;
  private readonly dismissalBackoffBaseMs: number;
  private readonly dismissalBackoffMaxMs: number;
  private readonly recentInterruptions: number[] = [];
  private readonly categoryState = new Map<string, CategoryRecord>();
  /** Newest known result of each build lineage, from every routed item, kept across flushes. */
  private readonly lineageLatest = new Map<
    string,
    { sequence: number; outcome: BuildLineage["outcome"]; id: string }
  >();
  private readonly autoFlushListeners = new Set<(event: AutoFlushDigestEvent) => void>();
  private readonly observedListeners = new Set<(state: AttentionState) => void>();
  private readonly policyScorer: PolicyScorer;
  private readonly customPolicyScorerProvided: boolean;
  private readonly onEpistemicDecision?: EpistemicDecisionRecorder;
  private readonly onInterruptionRouted?: (
    decision: AttentionRouteDecision,
    signals: AttentionSignals,
  ) => void;
  private readonly onCategoryReaction?: (
    category: string,
    reaction: "engaged" | "dismissed" | "silenced",
  ) => void;
  private interruptionController: ContextualInterruptionPolicyEvaluator | null;
  private readonly recentEpistemicDecisions: EpistemicDecisionRecord[] = [];
  private lastState: AttentionState | null = null;
  /** The state a return to the desk is judged from (see `noteReturnBaseline`). */
  private observedState: AttentionState | null = null;
  /**
   * Where the user came back from, while what waited has not been told yet. Talking to her
   * before the short wait is up cancels the flush; this keeps the return for the next idle.
   */
  private pendingReturnFrom: AttentionState | null = null;
  /** Ids of restored items still in the digest. While any is, only a known reading is a return. */
  private readonly restoredIds = new Set<string>();
  /** Whether the latest observation's game and lock readings both really answered. */
  private lastObservationKnown = false;
  private readonly heldListeners = new Set<() => void>();
  /** Goes up at every change to the digest or the lineages, so that the change can be told. */
  private heldEdits = 0;
  /** How many `withHeld` calls are under way: only the outermost tells the listeners. */
  private heldDepth = 0;
  private focusFlushTimer: NodeJS.Timeout | null = null;
  private busUnsubscribe: (() => void) | null = null;
  private leaseLedger: FourDeviceLeaseLedger;
  private sleepBoundaryActive = false;
  private postFarewellActive = false;
  private hardBlockGameMode = 0;
  private hardBlockDeepFocus = 0;
  private hardBlockSleepBoundary = 0;
  private hardBlockPostFarewell = 0;
  private hardBlockDeterministicPropensity = 0;

  constructor(options: AttentionArbiterOptions = {}) {
    this.maxDigest = Math.max(1, options.maxDigest ?? MAX_DIGEST_ITEMS);
    this.now = options.now ?? (() => new Date());
    const rawBudget = options.interruptionBudget ?? options.maxInterruptionsPerHour;
    this.interruptionBudget =
      rawBudget !== undefined && Number.isFinite(rawBudget)
        ? Math.max(0, Math.trunc(rawBudget))
        : DEFAULT_MAX_INTERRUPTIONS_PER_HOUR;
    this.budgetWindowMs = Math.max(
      1000,
      Math.trunc(options.budgetWindowMs ?? DEFAULT_BUDGET_WINDOW_MS),
    );
    this.focusFlushDelayMs = Math.max(
      0,
      Math.trunc(options.focusFlushDelayMs ?? DEFAULT_FOCUS_FLUSH_DELAY_MS),
    );
    this.dismissalBackoffThreshold = Math.max(
      1,
      Math.trunc(options.dismissalBackoffThreshold ?? DEFAULT_DISMISSAL_BACKOFF_THRESHOLD),
    );
    this.dismissalBackoffBaseMs = Math.max(
      1_000,
      Math.trunc(options.dismissalBackoffBaseMs ?? DEFAULT_DISMISSAL_BACKOFF_BASE_MS),
    );
    this.dismissalBackoffMaxMs = Math.max(
      this.dismissalBackoffBaseMs,
      Math.trunc(options.dismissalBackoffMaxMs ?? DEFAULT_DISMISSAL_BACKOFF_MAX_MS),
    );
    if (options.onAutoFlush) {
      this.autoFlushListeners.add(options.onAutoFlush);
    }
    this.policyScorer = options.policyScorer ?? DEFAULT_EFE_POLICY_SCORER;
    this.customPolicyScorerProvided = options.policyScorer !== undefined;
    this.onEpistemicDecision = options.onEpistemicDecision;
    this.onInterruptionRouted = options.onInterruptionRouted;
    this.onCategoryReaction = options.onCategoryReaction;
    this.interruptionController = options.interruptionController ?? null;
    this.leaseLedger =
      options.leaseLedger ??
      new FourDeviceLeaseLedger({
        now: () => this.now().getTime(),
        ...(options.presenceStalenessTtlMs !== undefined
          ? { stalenessTtlMs: options.presenceStalenessTtlMs }
          : {}),
        ...(options.notificationLeaseTtlMs !== undefined
          ? { leaseTtlMs: options.notificationLeaseTtlMs }
          : {}),
      });
  }

  /** Returns the active 4-device notification lease ledger attached to this arbiter. */
  getLeaseLedger(): FourDeviceLeaseLedger {
    return this.leaseLedger;
  }

  /** Attaches a shared `FourDeviceLeaseLedger` (e.g. shared across Daemon, Station, and Settings). */
  setLeaseLedger(ledger: FourDeviceLeaseLedger): void {
    this.leaseLedger = ledger;
  }

  /** Records a 4-endpoint presence heartbeat (`desktop`/`phone`/`watch`/`room_voice_pe`). */
  recordEndpointPresence(
    heartbeat: Omit<EndpointPresenceHeartbeat, "lastSeenMs"> & { lastSeenMs?: number },
  ): ActiveEndpointResolution {
    return this.leaseLedger.recordPresence(heartbeat);
  }

  /** Resolves the single highest-priority fresh endpoint across all 4 devices. */
  resolveTargetEndpoint(nowMs = this.now().getTime()): ActiveEndpointResolution {
    return this.leaseLedger.resolveActiveEndpoint(nowMs);
  }

  /** Returns the current 4-device presence, active lease, and dismissal snapshot. */
  getContinuitySnapshot(nowMs = this.now().getTime()): FourDeviceContinuitySnapshot {
    return this.leaseLedger.snapshot(nowMs);
  }

  /** Subscribes to real-time 4-device lease issuance, revocation, presence, and dismissal events. */
  subscribeLeaseEvents(listener: (event: NotificationLeaseEvent) => void): () => void {
    return this.leaseLedger.subscribe(listener);
  }

  /** Dismisses `notificationId` from `byEndpoint` and broadcasts instant revocation to the other 3 endpoints. */
  dismissNotification(
    notificationId: string,
    byEndpoint: ContinuityEndpoint,
    options?: { category?: string; nowMs?: number },
  ): NotificationDismissalEvent {
    const nowMs = options?.nowMs ?? this.now().getTime();
    if (options?.category) {
      this.recordCategoryDismissal(options.category, nowMs);
    }
    return this.leaseLedger.dismissNotification(notificationId, byEndpoint, nowMs);
  }

  /** Desktop `powerMonitor` suspend hook: yields desktop presence & revokes/hands off non-private desktop leases cleanly. */
  onDesktopSuspend(options?: {
    nowMs?: number;
    reason?: string;
    handoffActiveDesktopLeases?: boolean;
  }): {
    activeEndpoint: ContinuityEndpoint;
    revokedDesktopLeaseIds: string[];
    handedOffLeases: NotificationLease[];
    epoch: number;
  } {
    return this.leaseLedger.onDesktopSuspend({
      nowMs: options?.nowMs ?? this.now().getTime(),
      ...(options?.reason ? { reason: options.reason } : {}),
      ...(options?.handoffActiveDesktopLeases !== undefined
        ? { handoffActiveDesktopLeases: options.handoffActiveDesktopLeases }
        : {}),
    });
  }

  /** Desktop `powerMonitor` resume hook: reclaims desktop presence cleanly with zero duplicate alerts. */
  onDesktopResume(options?: { nowMs?: number }): {
    activeEndpoint: ContinuityEndpoint;
    epoch: number;
  } {
    return this.leaseLedger.onDesktopResume({
      nowMs: options?.nowMs ?? this.now().getTime(),
    });
  }

  /**
   * Routes an outbound alert through existing focus/gaming/budget/EFE arbitration AND issues
   * a single exclusive 4-device delivery lease (`desktop` / `phone` / `watch` / `room_voice_pe`)
   * with fail-closed `evaluateHandoffPrivacy()` and non-prose Watch/Room redaction.
   */
  routeWithLease(
    item: AttentionItem,
    signals: AttentionSignals,
    options?: {
      privacy?: Record<string, unknown>;
      leaseTtlMs?: number;
      /** When true, skips writing a fresh desktop heartbeat from `signals` (useful when caller manages heartbeats directly). */
      skipDesktopSignalSync?: boolean;
    },
  ): AttentionRouteDecision {
    const nowMs = this.now().getTime();
    if (options?.skipDesktopSignalSync !== true) {
      this.leaseLedger.recordPresence({
        endpoint: "desktop",
        active: !signals.screenLocked && signals.idleSeconds < AWAY_IDLE_SECONDS,
        screenLocked: signals.screenLocked,
        idleSeconds: signals.idleSeconds,
        lastSeenMs: nowMs,
      });
    }

    const baseDecision = this.route(item, signals);
    const shouldDeliverNow =
      baseDecision.action === "deliver_desktop" ||
      baseDecision.action === "overlay_non_intrusive" ||
      baseDecision.action === "route_mobile";

    if (!shouldDeliverNow) {
      return {
        ...baseDecision,
        targetEndpoint: this.leaseLedger.resolveActiveEndpoint(nowMs).endpoint,
        lease: null,
        leasePayload: null,
        duplicateSuppressed: false,
      };
    }

    const issued: IssueNotificationLeaseResult = this.leaseLedger.issueLease({
      notificationId: item.id,
      category: item.category ?? item.kind,
      urgency: item.urgency,
      title: item.plain ?? item.text,
      body: item.text,
      ...(options?.privacy ? { privacy: options.privacy } : {}),
      ...(options?.leaseTtlMs !== undefined ? { leaseTtlMs: options.leaseTtlMs } : {}),
      nowMs,
    });

    return {
      ...baseDecision,
      notifyMobile:
        issued.delivered &&
        issued.lease !== null &&
        issued.lease.targetEndpoint !== "desktop",
      targetEndpoint: issued.lease?.targetEndpoint ?? "desktop",
      lease: issued.lease,
      leasePayload: issued.payload,
      duplicateSuppressed: issued.duplicate || issued.dismissed,
    };
  }

  /** Attaches or updates the Phase v5.3 `ProactiveInterruptionController` (strictly inside outer bounds). */
  setInterruptionController(controller: ContextualInterruptionPolicyEvaluator | null): void {
    this.interruptionController = controller;
  }

  /** Returns the active Phase v5.3/v7.4 interruption controller, if attached. */
  getInterruptionController(): ContextualInterruptionPolicyEvaluator | null {
    return this.interruptionController;
  }

  /** Latches or clears the hard sleep-boundary guard (hard-zero proactive initiation, `p=1.0`). */
  setSleepBoundaryActive(active: boolean): void {
    this.sleepBoundaryActive = active === true;
    if (this.sleepBoundaryActive) this.cancelPendingAutoFlush();
  }

  /** True when the hard sleep-boundary latch is engaged. */
  isSleepBoundaryActive(): boolean {
    return this.sleepBoundaryActive;
  }

  /** Latches or clears the hard post-farewell guard (hard-zero proactive initiation, `p=1.0`). */
  setPostFarewellActive(active: boolean): void {
    this.postFarewellActive = active === true;
    if (this.postFarewellActive) this.cancelPendingAutoFlush();
  }

  /** True when the hard post-farewell latch is engaged. */
  isPostFarewellActive(): boolean {
    return this.postFarewellActive;
  }

  /** Returns cumulative hard-blocked Game Mode / Deep Focus / Sleep / Post-Farewell counters. */
  getHardBlockCounters(): AttentionHardBlockCounters {
    const totalHardBlocked =
      this.hardBlockGameMode +
      this.hardBlockDeepFocus +
      this.hardBlockSleepBoundary +
      this.hardBlockPostFarewell;
    return {
      gameMode: this.hardBlockGameMode,
      deepFocus: this.hardBlockDeepFocus,
      sleepBoundary: this.hardBlockSleepBoundary,
      postFarewell: this.hardBlockPostFarewell,
      totalHardBlocked,
      deterministicPropensityCount: this.hardBlockDeterministicPropensity,
    };
  }

  /** Derives the closed-enum delivery channel options mask from signals & continuity presence. */
  private computeChannelOptionsMask(
    signals: AttentionSignals,
  ): readonly ("desktop" | "overlay" | "phone" | "watch" | "room_voice_pe" | "xr_hud")[] {
    const channels: ("desktop" | "overlay" | "phone" | "watch" | "room_voice_pe" | "xr_hud")[] = [
      "desktop",
      "overlay",
    ];
    if (signals.phoneOnLan) channels.push("phone");
    const snap = this.leaseLedger.snapshot(this.now().getTime());
    for (const ep of snap.endpoints) {
      if (ep.fresh && ep.active) {
        if (ep.endpoint === "phone" && !channels.includes("phone")) channels.push("phone");
        else if (ep.endpoint === "watch" && !channels.includes("watch")) channels.push("watch");
        else if (ep.endpoint === "room_voice_pe" && !channels.includes("room_voice_pe")) {
          channels.push("room_voice_pe");
        }
      }
    }
    return channels;
  }

  /** Current maximum unsolicited interruptions permitted per rolling hour. */
  getInterruptionBudget(): number {
    return this.interruptionBudget;
  }

  /** Dynamically updates the unsolicited hourly interruption budget (e.g. from natural-speech tuning). */
  setInterruptionBudget(maxPerHour: number): void {
    if (!Number.isFinite(maxPerHour)) return;
    this.interruptionBudget = Math.max(0, Math.min(20, Math.trunc(maxPerHour)));
  }

  private getOrCreateCategoryRecord(category: string): { key: string; record: CategoryRecord } {
    const key = normalizeCategoryKey(category);
    let record = this.categoryState.get(key);
    if (!record) {
      record = { dismissalCount: 0, backoffUntilMs: null, quieted: false, quietUntilMs: null };
      this.categoryState.set(key, record);
    }
    return { key, record };
  }

  private formatCategoryState(key: string, record: CategoryRecord | undefined, nowMs: number): CategorySuppressionState {
    if (!record) {
      return {
        category: key,
        dismissalCount: 0,
        backoffUntilMs: null,
        backoffActive: false,
        quieted: false,
        quietUntilMs: null,
      };
    }
    const quietExpired = record.quietUntilMs !== null && nowMs >= record.quietUntilMs;
    const quieted = record.quieted && !quietExpired;
    const backoffActive = record.backoffUntilMs !== null && nowMs < record.backoffUntilMs;
    return {
      category: key,
      dismissalCount: record.dismissalCount,
      backoffUntilMs: backoffActive ? record.backoffUntilMs : null,
      backoffActive,
      quieted,
      quietUntilMs: quieted ? record.quietUntilMs : null,
    };
  }

  /**
   * Records a user dismissal on an unsolicited proactive category (`SA-3`).
   * Starting at the 2nd dismissal (`dismissalBackoffThreshold = 2`), engages exponential backoff:
   * `base * 2^(dismissalCount - 2)` capped at `dismissalBackoffMaxMs`.
   */
  recordCategoryDismissal(category: string, nowMs = this.now().getTime()): CategorySuppressionState {
    const { key, record } = this.getOrCreateCategoryRecord(category);
    record.dismissalCount += 1;
    if (record.dismissalCount >= this.dismissalBackoffThreshold) {
      const exponent = record.dismissalCount - this.dismissalBackoffThreshold;
      const delayMs = Math.min(
        this.dismissalBackoffMaxMs,
        this.dismissalBackoffBaseMs * 2 ** Math.min(exponent, 20),
      );
      record.backoffUntilMs = nowMs + delayMs;
    }
    this.onCategoryReaction?.(key, "dismissed");
    return this.formatCategoryState(key, record, nowMs);
  }

  /** Resets exponential dismissal backoff on a category when the user engages positively with it. */
  recordCategoryEngagement(category: string): CategorySuppressionState {
    const { key, record } = this.getOrCreateCategoryRecord(category);
    record.dismissalCount = 0;
    record.backoffUntilMs = null;
    this.onCategoryReaction?.(key, "engaged");
    return this.formatCategoryState(key, record, this.now().getTime());
  }

  /** 1-tap "Quiet this kind" action silencing unsolicited interruptions for a category (`SA-3`). */
  quietCategory(
    category: string,
    options: { durationMs?: number } = {},
  ): CategorySuppressionState {
    const nowMs = this.now().getTime();
    const { key, record } = this.getOrCreateCategoryRecord(category);
    record.quieted = true;
    record.quietUntilMs =
      options.durationMs !== undefined && Number.isFinite(options.durationMs) && options.durationMs > 0
        ? nowMs + Math.trunc(options.durationMs)
        : null;
    this.onCategoryReaction?.(key, "silenced");
    return this.formatCategoryState(key, record, nowMs);
  }

  /** Re-enables unsolicited interruptions for a previously quieted category and clears backoff. */
  unquietCategory(category: string): CategorySuppressionState {
    const nowMs = this.now().getTime();
    const { key, record } = this.getOrCreateCategoryRecord(category);
    record.quieted = false;
    record.quietUntilMs = null;
    record.dismissalCount = 0;
    record.backoffUntilMs = null;
    return this.formatCategoryState(key, record, nowMs);
  }

  /** True when a category is currently silenced by `quietCategory()`. */
  isCategoryQuieted(category: string, nowMs = this.now().getTime()): boolean {
    const key = normalizeCategoryKey(category);
    const record = this.categoryState.get(key);
    if (!record || !record.quieted) return false;
    if (record.quietUntilMs !== null && nowMs >= record.quietUntilMs) {
      record.quieted = false;
      record.quietUntilMs = null;
      return false;
    }
    return true;
  }

  /** True when a category is currently in exponential dismissal backoff. */
  isCategoryInBackoff(category: string, nowMs = this.now().getTime()): boolean {
    const key = normalizeCategoryKey(category);
    const record = this.categoryState.get(key);
    if (!record || record.backoffUntilMs === null) return false;
    return nowMs < record.backoffUntilMs;
  }

  /** Inspects suppression / backoff state for a single proactive category. */
  getCategorySuppressionState(
    category: string,
    nowMs = this.now().getTime(),
  ): CategorySuppressionState {
    const key = normalizeCategoryKey(category);
    return this.formatCategoryState(key, this.categoryState.get(key), nowMs);
  }

  /** Lists all categories currently quieted or in exponential dismissal backoff. */
  listSuppressedCategories(nowMs = this.now().getTime()): CategorySuppressionState[] {
    const out: CategorySuppressionState[] = [];
    for (const [key, record] of this.categoryState) {
      const state = this.formatCategoryState(key, record, nowMs);
      if (state.quieted || state.backoffActive || state.dismissalCount > 0) {
        out.push(state);
      }
    }
    return out;
  }

  get queuedCount(): number {
    return this.digest.length;
  }

  queuedDigest(): readonly DigestItem[] {
    return [...this.digest];
  }

  /** Most recently observed attention state, or null before any observation/route. */
  currentState(): AttentionState | null {
    return this.lastState;
  }

  /** True when the arbiter's latest observed state is `deep_focus`. */
  isFocusActive(): boolean {
    return this.lastState === "deep_focus";
  }

  /** True while a focus-transition auto-flush timer is armed. */
  hasPendingAutoFlush(): boolean {
    return this.focusFlushTimer !== null;
  }

  /** Registers an additional listener notified when focus-transition auto-flush drains the digest. */
  onAutoFlush(listener: (event: AutoFlushDigestEvent) => void): () => void {
    this.autoFlushListeners.add(listener);
    return () => {
      this.autoFlushListeners.delete(listener);
    };
  }

  /** Cancels any pending focus-transition auto-flush timer. */
  cancelPendingAutoFlush(): void {
    if (this.focusFlushTimer) {
      clearTimeout(this.focusFlushTimer);
      this.focusFlushTimer = null;
    }
  }

  /** What is held for later, to be saved across a restart. Stale entries are left out. */
  heldState(): ArbiterHeldState {
    return {
      baseline: this.observedState,
      returnFrom: this.pendingReturnFrom,
      lineages: [...this.lineageLatest].map(([key, latest]): LineageEntry => [key, { ...latest }]),
      items: this.digest
        .filter((entry) => !entry.stale)
        .map((entry) => ({
          ...entry,
          ...(entry.buildLineage ? { buildLineage: { ...entry.buildLineage } } : {}),
        })),
    };
  }

  /**
   * Puts back what `heldState()` gave before a restart. Never flushes, never arms: restored items
   * are told by the next return, and only once an idle reading is a known one. A baseline already
   * observed and a lineage's newer result already known are kept. Returns the restored ids that
   * are in the digest afterwards (a repeated id is queued once; the cap lets the oldest go).
   */
  restoreHeld(state: {
    baseline: AttentionState | null;
    returnFrom: AttentionState | null;
    lineages: LineageEntry[];
    items: Omit<DigestItem, "stale">[];
  }): string[] {
    return this.withHeld(() => {
      if (this.observedState === null) this.observedState = state.baseline;
      if (state.returnFrom !== null) this.pendingReturnFrom = state.returnFrom;
      for (const [key, latest] of state.lineages) {
        const known = this.lineageLatest.get(key);
        if (known && known.sequence > latest.sequence) continue;
        this.rememberLineage(key, { ...latest });
      }
      for (const item of state.items) {
        this.pushDigest({
          id: item.id,
          kind: item.kind,
          urgency: item.urgency,
          text: item.text,
          plain: item.plain,
          at: item.queuedAt,
          ...(item.buildLineage ? { buildLineage: item.buildLineage } : {}),
        });
        if (this.digest.some((entry) => entry.id === item.id && !entry.stale)) {
          this.restoredIds.add(item.id);
        }
      }
      return [...new Set(state.items.map((item) => item.id))].filter((id) =>
        this.restoredIds.has(id),
      );
    });
  }

  /**
   * Sets the return to tell from to `from` when none is pending: for items held in a game that
   * may have ended while she was down. Only a state a return is told from counts. It arms
   * nothing; the next known idle does.
   */
  armReturn(from: AttentionState): void {
    if (RETURN_FLUSH_LEADS[from] === undefined) return;
    this.withHeld(() => {
      if (this.pendingReturnFrom === null) this.pendingReturnFrom = from;
    });
  }

  /**
   * True while restored items are still in the digest, waiting for a known reading at the desk:
   * a flush other than his own asks leaves them to the gated return flush (see `restoredIds`).
   */
  holdsRestored(): boolean {
    return this.restoredIds.size > 0;
  }

  /** Registers a listener told after each change to `heldState()`; returns its unsubscribe. */
  onHeldChanged(listener: () => void): () => void {
    this.heldListeners.add(listener);
    return () => {
      this.heldListeners.delete(listener);
    };
  }

  /** Empties the digest, the pending return and the restored ids; cancels the flush. Lineages stay. */
  clearHeld(): void {
    this.withHeld(() => {
      this.cancelPendingAutoFlush();
      if (this.digest.length > 0) {
        this.digest.splice(0);
        this.heldEdits += 1;
      }
      this.pendingReturnFrom = null;
      this.restoredIds.clear();
    });
  }

  /** Runs `change`, then tells the held listeners once if what `heldState()` reports moved. */
  private withHeld<T>(change: () => T): T {
    const edits = this.heldEdits;
    const baseline = this.observedState;
    const returnFrom = this.pendingReturnFrom;
    this.heldDepth += 1;
    try {
      return change();
    } finally {
      this.heldDepth -= 1;
      const moved =
        this.heldEdits !== edits ||
        this.observedState !== baseline ||
        this.pendingReturnFrom !== returnFrom;
      if (this.heldDepth === 0 && moved) {
        for (const listener of this.heldListeners) {
          try {
            listener();
          } catch {
            // Isolate listener errors.
          }
        }
      }
    }
  }

  /**
   * Observes a fresh `AttentionSignals` sample and tracks `deep_focus -> idle_at_desk`
   * transitions, scheduling an auto-flush of queued low-urgency digests after `focusFlushDelayMs`
   * (~15 s) so post-focus updates surface cleanly once the user actually steps out of focus.
   */
  observeSignals(signals: AttentionSignals): {
    state: AttentionState;
    previousState: AttentionState | null;
    autoFlushScheduled: boolean;
  } {
    const result = this.withHeld(() => this.processSignals(signals));
    for (const listener of this.observedListeners) {
      try {
        listener(result.state);
      } catch {
        // Isolate listener errors.
      }
    }
    return result;
  }

  /** Registers a listener told each state `observeSignals` derives; returns its unsubscribe. */
  onObserved(listener: (state: AttentionState) => void): () => void {
    this.observedListeners.add(listener);
    return () => {
      this.observedListeners.delete(listener);
    };
  }

  /**
   * Records a build result told to the user directly, outside the digest, as the newest known
   * result of its lineage, so an older queued line about that build is no longer news. A queued
   * line about this same result must carry this same `id`.
   */
  noteBuildResult(lineage: BuildLineage, id: string): void {
    this.withHeld(() =>
      this.noteLineage({
        id,
        kind: "build_result",
        urgency: "digestible",
        text: "",
        buildLineage: lineage,
      }),
    );
  }

  private processSignals(signals: AttentionSignals): {
    state: AttentionState;
    previousState: AttentionState | null;
    autoFlushScheduled: boolean;
  } {
    const previousState = this.observedState;
    const state = deriveAttentionState(signals);
    this.lastState = state;
    this.lastObservationKnown = signals.gameKnown === true && signals.lockKnown === true;
    // A probe that fails reads as "no game" and "unlocked", so after a restart an idle reading
    // that did not really answer is not a return: restored items wait for a known one.
    if (state === "idle_at_desk" && this.restoredIds.size > 0 && !this.lastObservationKnown) {
      this.cancelPendingAutoFlush();
      return { state, previousState, autoFlushScheduled: false };
    }
    this.noteReturnBaseline(state, true);

    if (state !== "idle_at_desk") {
      this.cancelPendingAutoFlush();
      return { state, previousState, autoFlushScheduled: false };
    }

    // Coming back to the desk from focus, from being away or from a game tells what waited.
    const returnFrom =
      previousState !== null && RETURN_FLUSH_LEADS[previousState] !== undefined
        ? previousState
        : this.pendingReturnFrom;
    if (this.digest.length === 0) this.pendingReturnFrom = null;
    const lead = returnFrom === null ? undefined : RETURN_FLUSH_LEADS[returnFrom];
    if (
      returnFrom !== null &&
      lead !== undefined &&
      this.digest.length > 0 &&
      !this.focusFlushTimer
    ) {
      const fromState: AttentionState = returnFrom;
      this.pendingReturnFrom = fromState;
      this.focusFlushTimer = setTimeout(() => {
        this.withHeld(() => this.tellReturn(fromState, lead));
      }, this.focusFlushDelayMs);
      this.focusFlushTimer.unref();
      return { state, previousState, autoFlushScheduled: true };
    }

    return {
      state,
      previousState,
      autoFlushScheduled: this.focusFlushTimer !== null,
    };
  }

  /** The return flush once its short wait is up: tells what waited if he is still at the desk. */
  private tellReturn(fromState: AttentionState, lead: string): void {
    this.focusFlushTimer = null;
    // Restored items are told only on a known reading; until one comes the return stays pending.
    if (this.restoredIds.size > 0 && !this.lastObservationKnown) return;
    this.pendingReturnFrom = null;
    if (this.lastState !== "idle_at_desk" || this.digest.length === 0) return;
    const flushed = this.flushDigest(lead);
    if (flushed.count === 0) return;
    const event: AutoFlushDigestEvent = {
      ...flushed,
      fromState,
      toState: "idle_at_desk",
    };
    for (const listener of this.autoFlushListeners) {
      try {
        listener(event);
      } catch {
        // Isolate listener errors.
      }
    }
  }

  /** Subscribes this arbiter to a shared `OsContextEventBus` so transitions auto-flush digests. */
  attachOsEventBus(
    bus: OsContextEventBus,
    options: {
      deepFocusApps?: readonly string[];
      onAutoFlush?: (event: AutoFlushDigestEvent) => void;
    } = {},
  ): () => void {
    this.busUnsubscribe?.();
    const removeListener = options.onAutoFlush ? this.onAutoFlush(options.onAutoFlush) : null;
    const initial = bus.lastKnown();
    if (initial) {
      this.observeSignals(signalsFromOsContext(initial, options.deepFocusApps));
    }
    const unsub = bus.subscribe((change) => {
      this.observeSignals(signalsFromOsContext(change.snapshot, options.deepFocusApps));
    });
    const detach = (): void => {
      unsub();
      removeListener?.();
      if (this.busUnsubscribe === detach) {
        this.busUnsubscribe = null;
      }
    };
    this.busUnsubscribe = detach;
    return detach;
  }

  /** Releases timers and shared OS event bus subscriptions cleanly on shutdown. */
  dispose(): void {
    this.cancelPendingAutoFlush();
    this.busUnsubscribe?.();
    this.busUnsubscribe = null;
  }

  private recordEpistemic(record: EpistemicDecisionRecord): void {
    this.recentEpistemicDecisions.push(record);
    if (this.recentEpistemicDecisions.length > 100) {
      this.recentEpistemicDecisions.splice(0, this.recentEpistemicDecisions.length - 100);
    }
    this.onEpistemicDecision?.(record);
  }

  /** Returns recent H3 Seam 2 `EpistemicDecisionRecord`s emitted by this arbiter. */
  getRecentEpistemicDecisions(): readonly EpistemicDecisionRecord[] {
    return [...this.recentEpistemicDecisions];
  }

  private pruneInterruptions(nowMs: number): void {
    const cutoff = nowMs - this.budgetWindowMs;
    while (this.recentInterruptions.length > 0 && (this.recentInterruptions[0] ?? 0) <= cutoff) {
      this.recentInterruptions.shift();
    }
  }

  private budgetExceeded(nowMs: number): boolean {
    this.pruneInterruptions(nowMs);
    return this.recentInterruptions.length >= this.interruptionBudget;
  }

  private recordInterruption(nowMs: number): void {
    this.pruneInterruptions(nowMs);
    this.recentInterruptions.push(nowMs);
  }

  /**
   * Notes a routed build result as the newest known state of its lineage. Returns true when
   * it is stale: older than a result already known, or that same result again (same sequence
   * and outcome, whatever its ID: Initiative gives every event a fresh one). A re-send of an
   * event still queued changes nothing.
   */
  private noteLineage(item: AttentionItem): boolean {
    const key = lineageKey(item.buildLineage);
    if (key === null || !item.buildLineage) return false;
    const { sequence, outcome } = item.buildLineage;
    const latest = this.lineageLatest.get(key);
    if (
      latest &&
      (sequence < latest.sequence ||
        (sequence === latest.sequence && (latest.id === item.id || latest.outcome === outcome)))
    ) {
      return true;
    }
    if (this.digest.some((entry) => entry.id === item.id)) return false;
    this.rememberLineage(key, { sequence, outcome, id: item.id });
    return false;
  }

  /** Records a lineage's newest known result; past the cap the oldest lineage is forgotten. */
  private rememberLineage(key: string, latest: LineageEntry[1]): void {
    this.lineageLatest.delete(key);
    this.lineageLatest.set(key, latest);
    this.heldEdits += 1;
    if (this.lineageLatest.size > MAX_TRACKED_LINEAGES) {
      const oldest = this.lineageLatest.keys().next().value;
      if (oldest !== undefined) this.lineageLatest.delete(oldest);
    }
  }

  /**
   * Queues an item whose route named a channel nobody could take (no phone or overlay is
   * hooked up), so it is told with the digest instead of being lost.
   */
  holdInDigest(item: AttentionItem): void {
    this.withHeld(() => this.pushDigest(item));
  }

  /**
   * Moves the state a return to the desk is judged from. Routing an alert may learn that the
   * user is away, focused or playing, but only an observation decides they are back, so an
   * alert routed with fresher signals can't hide the return. Talking to her in between doesn't
   * end the time away, in focus or in a game: the return still counts from there afterwards.
   */
  private noteReturnBaseline(state: AttentionState, fromObservation: boolean): void {
    const from = this.observedState;
    if (state === "conversational" && from !== null && RETURN_FLUSH_LEADS[from] !== undefined) {
      return;
    }
    if (!fromObservation && state === "idle_at_desk") return;
    // Leaving again starts a new time away: the next return is counted from there.
    if (RETURN_FLUSH_LEADS[state] !== undefined) this.pendingReturnFrom = null;
    this.observedState = state;
  }

  private pushDigest(item: AttentionItem, stale = false): void {
    // The same event sent twice is queued once; the first copy stays where it was.
    if (this.digest.some((entry) => entry.id === item.id)) return;
    this.digest.push({
      id: item.id,
      kind: item.kind,
      urgency: item.urgency,
      text: item.text,
      plain: item.plain ?? item.text,
      queuedAt: item.at ?? this.now().toISOString(),
      ...(item.buildLineage ? { buildLineage: { ...item.buildLineage } } : {}),
      ...(stale ? { stale: true as const } : {}),
    });
    this.heldEdits += 1;
    if (this.digest.length > this.maxDigest) {
      const dropped = this.digest.shift();
      if (dropped) this.restoredIds.delete(dropped.id);
    }
  }

  private emitRouted(
    decision: AttentionRouteDecision,
    signals: AttentionSignals,
  ): AttentionRouteDecision {
    try {
      this.onInterruptionRouted?.(decision, signals);
    } catch {
      // Never let telemetry observer failures disrupt attention routing.
    }
    return decision;
  }

  private maybeDeferWithInterruptionController(
    item: AttentionItem,
    signals: AttentionSignals,
    state: AttentionState,
    category: string,
    nowMs: number,
    channelOptionsMask: readonly ("desktop" | "overlay" | "phone" | "watch" | "room_voice_pe" | "xr_hud")[],
  ): {
    deferredDecision: AttentionRouteDecision | null;
    actionPropensity: number;
    explorationDecision: boolean;
  } {
    if (
      item.urgency === "critical" ||
      this.interruptionController?.policyMode !== "calibrated_contextual_v53"
    ) {
      return { deferredDecision: null, actionPropensity: 1.0, explorationDecision: false };
    }
    const lastInterruptedAt = this.recentInterruptions[this.recentInterruptions.length - 1];
    const timeSinceLastInterruptionMs =
      lastInterruptedAt !== undefined && nowMs >= lastInterruptedAt
        ? nowMs - lastInterruptedAt
        : 3_600_000;
    const urgencyScore =
      typeof item.epistemicValue === "number" && Number.isFinite(item.epistemicValue)
        ? item.epistemicValue
        : item.urgency === "timely"
          ? 0.7
          : 0.3;
    const catState = this.categoryState.get(category);
    const ctxEval = this.interruptionController.evaluateForAttentionArbiter({
      triggerCategory: category,
      foregroundAppCategory: signals.activeApp ?? "system_idle",
      attentionState: state,
      gameModeActive: signals.gameActive,
      sleepBoundaryActive: this.sleepBoundaryActive || signals.sleepBoundaryActive === true,
      postFarewellActive: this.postFarewellActive || signals.postFarewellActive === true,
      timeSinceLastInterruptionMs,
      urgencyScore,
      timeOfDayHour: new Date(nowMs).getUTCHours(),
      dismissalStreak: catState?.dismissalCount ?? 0,
    });
    const actionPropensity =
      typeof ctxEval.actionPropensity === "number" &&
      Number.isFinite(ctxEval.actionPropensity) &&
      ctxEval.actionPropensity >= 0.05 &&
      ctxEval.actionPropensity <= 1.0
        ? ctxEval.actionPropensity
        : 1.0;
    const explorationDecision = !ctxEval.hardBoundActive && ctxEval.explorationDecision === true;
    if (!ctxEval.shouldDefer) {
      return { deferredDecision: null, actionPropensity, explorationDecision };
    }
    this.pushDigest(item);
    const ctxRec = buildEpistemicDecisionRecord({
      domain: "attention_arbiter",
      chosenAction: "queue_digest",
      uncertaintyEstimate: ctxEval.predictedFalseInterruptionProb,
      pragmaticRisk: ctxEval.predictedFalseInterruptionProb,
      epistemicValue: urgencyScore,
      expectedFreeEnergy: Number((-ctxEval.predictedNetUtility).toFixed(4)),
      hardBoundActive: ctxEval.hardBoundActive,
      rationale: ctxEval.rationale,
      now: this.now,
    });
    this.recordEpistemic(ctxRec);
    return {
      deferredDecision: {
        state,
        action: "queue_digest",
        wakeGpu: false,
        notifyMobile: false,
        queuedDigestSize: this.digest.length,
        suppressedReason: "efe_deferred",
        item,
        epistemicDecision: ctxRec,
        actionPropensity,
        explorationDecision,
        hardBoundKind: ctxEval.hardBoundKind ?? "none",
        channelOptionsMask,
      },
      actionPropensity,
      explorationDecision,
    };
  }

  /** Deterministically decides delivery channel and GPU wake policy for an outbound item. */
  route(item: AttentionItem, signals: AttentionSignals): AttentionRouteDecision {
    const decision = this.withHeld(() => this.computeRoute(item, signals));
    return this.emitRouted(decision, signals);
  }

  private computeRoute(item: AttentionItem, signals: AttentionSignals): AttentionRouteDecision {
    const state = deriveAttentionState(signals);
    this.lastState = state;
    this.noteReturnBaseline(state, false);
    if (state !== "idle_at_desk") {
      this.cancelPendingAutoFlush();
    }
    const nowMs = this.now().getTime();
    const category = normalizeCategoryKey(item.category ?? item.kind);
    const channelOptionsMask = this.computeChannelOptionsMask(signals);

    // Every routed result is known, whether it is queued, told at once, or quieted. One older
    // than what is known is never told, in any state or urgency: it would reopen a settled build.
    if (this.noteLineage(item)) {
      this.pushDigest(item, true);
      return {
        state,
        action: "queue_digest",
        wakeGpu: false,
        notifyMobile: false,
        queuedDigestSize: this.digest.length,
        suppressedReason: "stale_result",
        item,
        actionPropensity: 1.0,
        explorationDecision: false,
        hardBoundKind: "none",
        channelOptionsMask,
      };
    }

    // Phase v7.4 Hard Anti-Manipulation Outer Bounds: Post-Farewell & Sleep boundaries enforce
    // hard-zero proactive initiation unconditionally (deterministic defer, actionPropensity === 1.0).
    const postFarewell = this.postFarewellActive || signals.postFarewellActive === true;
    const sleepBoundary = this.sleepBoundaryActive || signals.sleepBoundaryActive === true;
    if (postFarewell || sleepBoundary) {
      const hardBoundKind: AttentionHardBoundKind = postFarewell
        ? "post_farewell"
        : "sleep_boundary";
      if (postFarewell) this.hardBlockPostFarewell += 1;
      else this.hardBlockSleepBoundary += 1;
      this.hardBlockDeterministicPropensity += 1;
      this.pushDigest(item);
      const hardBoundRec = buildEpistemicDecisionRecord({
        domain: "attention_arbiter",
        chosenAction: "queue_digest",
        uncertaintyEstimate: 0,
        pragmaticRisk: 1.0,
        epistemicValue: item.epistemicValue ?? 0.2,
        expectedFreeEnergy: 1.0,
        hardBoundActive: true,
        hardBoundReason: `Hard anti-manipulation outer bound (${hardBoundKind}) enforces zero proactive initiation (p=1.0).`,
        rationale: `Hard ${hardBoundKind} boundary blocked proactive initiation before bandit scoring.`,
        now: this.now,
      });
      this.recordEpistemic(hardBoundRec);
      return {
        state,
        action: "queue_digest",
        wakeGpu: false,
        notifyMobile: false,
        queuedDigestSize: this.digest.length,
        suppressedReason: hardBoundKind,
        item,
        epistemicDecision: hardBoundRec,
        actionPropensity: 1.0,
        explorationDecision: false,
        hardBoundKind,
        channelOptionsMask,
      };
    }

    if (item.urgency !== "critical") {
      if (this.isCategoryQuieted(category, nowMs)) {
        return {
          state,
          action: "suppress_quieted",
          wakeGpu: false,
          notifyMobile: false,
          queuedDigestSize: this.digest.length,
          suppressedReason: "quieted_category",
          item,
          actionPropensity: 1.0,
          explorationDecision: false,
          hardBoundKind: "none",
          channelOptionsMask,
        };
      }
      if (this.isCategoryInBackoff(category, nowMs)) {
        this.pushDigest(item);
        return {
          state,
          action: "queue_digest",
          wakeGpu: false,
          notifyMobile: false,
          queuedDigestSize: this.digest.length,
          suppressedReason: "category_backoff",
          item,
          actionPropensity: 1.0,
          explorationDecision: false,
          hardBoundKind: "none",
          channelOptionsMask,
        };
      }
    }

    if (state === "gaming" || state === "deep_focus") {
      const hardBoundKind: AttentionHardBoundKind = state === "gaming" ? "game_mode" : "deep_focus";
      if (state === "gaming") this.hardBlockGameMode += 1;
      else this.hardBlockDeepFocus += 1;
      this.hardBlockDeterministicPropensity += 1;
      if (item.urgency === "critical") {
        return {
          state,
          action: "overlay_non_intrusive",
          wakeGpu: false,
          notifyMobile: signals.phoneOnLan,
          queuedDigestSize: this.digest.length,
          item,
          actionPropensity: 1.0,
          explorationDecision: false,
          hardBoundKind,
          channelOptionsMask,
        };
      }
      this.pushDigest(item);
      const hardBoundRec = buildEpistemicDecisionRecord({
        domain: "attention_arbiter",
        chosenAction: "queue_digest",
        uncertaintyEstimate: 0.5,
        pragmaticRisk: 0.95,
        epistemicValue: item.epistemicValue ?? 0.3,
        expectedFreeEnergy: 0.95,
        hardBoundActive: true,
        hardBoundReason: `Hard outer bound (${state}) prohibited unsolicited desktop interruption.`,
        rationale: `Hard ${state} hush enforced before EFE scoring.`,
        now: this.now,
      });
      this.recordEpistemic(hardBoundRec);
      return {
        state,
        action: "queue_digest",
        wakeGpu: false,
        notifyMobile: false,
        queuedDigestSize: this.digest.length,
        suppressedReason: "attention_state",
        item,
        epistemicDecision: hardBoundRec,
        actionPropensity: 1.0,
        explorationDecision: false,
        hardBoundKind,
        channelOptionsMask,
      };
    }

    if (state === "away_from_desk") {
      if (item.urgency === "critical" || item.urgency === "timely") {
        return {
          state,
          action: "route_mobile",
          wakeGpu: false,
          notifyMobile: true,
          queuedDigestSize: this.digest.length,
          item,
          actionPropensity: 1.0,
          explorationDecision: false,
          hardBoundKind: "none",
          channelOptionsMask,
        };
      }
      this.pushDigest(item);
      return {
        state,
        action: "queue_digest",
        wakeGpu: false,
        notifyMobile: false,
        queuedDigestSize: this.digest.length,
        suppressedReason: "attention_state",
        item,
        actionPropensity: 1.0,
        explorationDecision: false,
        hardBoundKind: "none",
        channelOptionsMask,
      };
    }

    if (state === "conversational") {
      if (item.urgency === "digestible") {
        this.pushDigest(item);
        return {
          state,
          action: "queue_digest",
          wakeGpu: false,
          notifyMobile: false,
          queuedDigestSize: this.digest.length,
          suppressedReason: "attention_state",
          item,
          actionPropensity: 1.0,
          explorationDecision: false,
          hardBoundKind: "none",
          channelOptionsMask,
        };
      }
      if (item.urgency !== "critical" && this.budgetExceeded(nowMs)) {
        this.pushDigest(item);
        return {
          state,
          action: "queue_digest",
          wakeGpu: false,
          notifyMobile: false,
          queuedDigestSize: this.digest.length,
          suppressedReason: "hourly_budget",
          item,
          actionPropensity: 1.0,
          explorationDecision: false,
          hardBoundKind: "none",
          channelOptionsMask,
        };
      }
      const convEval = this.maybeDeferWithInterruptionController(
        item,
        signals,
        state,
        category,
        nowMs,
        channelOptionsMask,
      );
      if (convEval.deferredDecision) return convEval.deferredDecision;
      if (item.urgency !== "critical") {
        this.recordInterruption(nowMs);
      }
      return {
        state,
        action: "deliver_desktop",
        wakeGpu: true,
        notifyMobile: false,
        queuedDigestSize: this.digest.length,
        item,
        actionPropensity: convEval.actionPropensity,
        explorationDecision: convEval.explorationDecision,
        hardBoundKind: "none",
        channelOptionsMask,
      };
    }

    // idle_at_desk
    if (item.urgency !== "critical" && this.budgetExceeded(nowMs)) {
      this.pushDigest(item);
      return {
        state,
        action: "queue_digest",
        wakeGpu: false,
        notifyMobile: false,
        queuedDigestSize: this.digest.length,
        suppressedReason: "hourly_budget",
        item,
        actionPropensity: 1.0,
        explorationDecision: false,
        hardBoundKind: "none",
        channelOptionsMask,
      };
    }
    // Strictly INSIDE permitted Focus/Game/Budget outer bounds: evaluate EFE PolicyScorer.
    // Can ONLY defer low-value/high-cost items to digest; never bypasses any hard block above.
    const hasExplicitEfeInputs =
      this.customPolicyScorerProvided ||
      item.epistemicValue !== undefined ||
      item.interruptionCost !== undefined;
    let epistemicDecision: EpistemicDecisionRecord | undefined;
    if (item.urgency !== "critical" && hasExplicitEfeInputs) {
      const efe = this.policyScorer.scorePolicies([
        {
          id: "deliver_desktop",
          action: "deliver_desktop",
          pragmaticRisk: item.interruptionCost ?? 0.25,
          epistemicValue: item.epistemicValue ?? (item.urgency === "timely" ? 0.65 : 0.45),
        },
        {
          id: "queue_digest",
          action: "queue_digest",
          pragmaticRisk: item.urgency === "timely" ? 0.35 : 0.15,
          epistemicValue: 0.2,
        },
      ]);
      const chosen = efe.chosen;
      epistemicDecision = buildEpistemicDecisionRecord({
        domain: "attention_arbiter",
        chosenAction: chosen?.action ?? "deliver_desktop",
        uncertaintyEstimate: 1 - (item.epistemicValue ?? 0.5),
        pragmaticRisk: chosen?.pragmaticRisk ?? 0.25,
        epistemicValue: chosen?.epistemicValue ?? 0.5,
        expectedFreeEnergy: chosen?.expectedFreeEnergy ?? 0,
        hardBoundActive: false,
        rationale: efe.reason,
        now: this.now,
      });
      this.recordEpistemic(epistemicDecision);
      if (chosen?.action === "queue_digest") {
        this.pushDigest(item);
        return {
          state,
          action: "queue_digest",
          wakeGpu: false,
          notifyMobile: false,
          queuedDigestSize: this.digest.length,
          suppressedReason: "efe_deferred",
          item,
          epistemicDecision,
          actionPropensity: 1.0,
          explorationDecision: false,
          hardBoundKind: "none",
          channelOptionsMask,
        };
      }
    }
    const idleEval = this.maybeDeferWithInterruptionController(
      item,
      signals,
      state,
      category,
      nowMs,
      channelOptionsMask,
    );
    if (idleEval.deferredDecision) return idleEval.deferredDecision;
    if (item.urgency !== "critical") {
      this.recordInterruption(nowMs);
    }
    return {
      state,
      action: "deliver_desktop",
      wakeGpu: true,
      notifyMobile: false,
      queuedDigestSize: this.digest.length,
      item,
      actionPropensity: idleEval.actionPropensity,
      explorationDecision: idleEval.explorationDecision,
      hardBoundKind: "none",
      channelOptionsMask,
      ...(epistemicDecision ? { epistemicDecision } : {}),
    };
  }

  /**
   * Flushes all queued digest items into a concise post-session summary of what is still true.
   *
   * The results of one build lineage become one line for its final state; stale results, and a
   * build whose newer result already reached the user outside the digest, are left out. Every
   * other item is one line, as queued. `count` and `items` cover every queued event, so the
   * history is kept whole; `summary` is empty when nothing in it is still news.
   */
  flushDigest(lead?: string): { count: number; summary: string; items: DigestItem[] } {
    return this.withHeld(() => this.drainDigest(lead));
  }

  private drainDigest(lead: string | undefined): {
    count: number;
    summary: string;
    items: DigestItem[];
  } {
    const items = this.digest.splice(0);
    this.restoredIds.clear();
    if (items.length > 0) this.heldEdits += 1;
    // What waited has been told, so a later idle is not a return to announce.
    this.pendingReturnFrom = null;
    if (items.length === 0) {
      return { count: 0, summary: "", items: [] };
    }
    const lines = this.digestLines(items).map((line) => `- ${line}`);
    if (lines.length === 0) {
      return { count: items.length, summary: "", items };
    }
    const header = lead ? `${lead} ` : "";
    return {
      count: items.length,
      summary: `${header}${lines.length} queued update${lines.length === 1 ? "" : "s"}:\n${lines.join("\n")}`,
      items,
    };
  }

  /** One line per item, except that each build lineage gets one line for its final state. */
  private digestLines(items: readonly DigestItem[]): string[] {
    const slots: (string | DigestLineageGroup)[] = [];
    const groups = new Map<string, DigestLineageGroup>();
    for (const entry of items) {
      const key = lineageKey(entry.buildLineage);
      if (key === null) {
        slots.push(entry.plain);
        continue;
      }
      if (entry.stale) continue;
      let group = groups.get(key);
      if (!group) {
        group = { key, entries: [] };
        groups.set(key, group);
        slots.push(group);
      }
      group.entries.push(entry);
    }
    // Two lineages that would read the same (one project in two workspaces) say which is which.
    const sameName = new Map<string, number>();
    const nameOf = (group: DigestLineageGroup): string => {
      const lineage = group.entries[group.entries.length - 1]?.buildLineage;
      return JSON.stringify([
        oneLine(lineage?.label) || oneLine(lineage?.target),
        oneLine(lineage?.branch),
      ]);
    };
    for (const group of groups.values()) {
      sameName.set(nameOf(group), (sameName.get(nameOf(group)) ?? 0) + 1);
    }
    const lines: string[] = [];
    for (const slot of slots) {
      if (typeof slot === "string") {
        lines.push(slot);
        continue;
      }
      const line = this.lineageLine(slot, (sameName.get(nameOf(slot)) ?? 0) > 1);
      if (line !== null) lines.push(line);
    }
    return lines;
  }

  /** The final state of one build lineage in plain words, or null when it is no longer news. */
  private lineageLine(group: DigestLineageGroup, ambiguous: boolean): string | null {
    const final = group.entries[group.entries.length - 1];
    const lineage = final?.buildLineage;
    if (!final || !lineage) return null;
    // A newer result of this build was told (or quieted) outside the digest after this one.
    const latest = this.lineageLatest.get(group.key);
    if (latest && latest.id !== final.id) return null;
    if (group.entries.length === 1) return final.plain;
    const where = ambiguous ? ` (${oneLine(lineage.workspace, "end")})` : "";
    const name = `${oneLine(lineage.label) || oneLine(lineage.target)}${where} on ${oneLine(lineage.branch)}`;
    const earlier = group.entries.slice(0, -1);
    const failures = earlier.filter((entry) => entry.buildLineage?.outcome === "failed").length;
    if (lineage.outcome === "passed") {
      if (failures === 0) return `${name} passed.`;
      return `${name} passed after ${failures === 1 ? "a retry" : `${failures} retries`}.`;
    }
    if (failures < earlier.length) return `${name} failed after passing. Latest: ${final.plain}`;
    return `${name} failed ${group.entries.length} times. Latest: ${final.plain}`;
  }
}
