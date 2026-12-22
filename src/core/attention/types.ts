import type { ContinuityEndpoint, FourDeviceLeaseLedger, NotificationLease, EndpointNotificationPayload } from "../continuity.ts";
import type {
  ContextualInterruptionPolicyEvaluator,
  EpistemicDecisionRecord,
  EpistemicDecisionRecorder,
  PolicyScorer,
} from "../epistemicPolicySeam.ts";
import type { PlatformAudioStream } from "../platform/adapter.ts";

export type AttentionState =
  | "deep_focus"
  | "gaming"
  | "conversational"
  | "idle_at_desk"
  | "away_from_desk";

export type UrgencyTier = "critical" | "timely" | "digestible";

export type ChannelOption =
  | "desktop"
  | "overlay"
  | "phone"
  | "watch"
  | "room_voice_pe"
  | "xr_hud";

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
  channelOptionsMask?: readonly ChannelOption[];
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

export interface CategoryRecord {
  dismissalCount: number;
  backoffUntilMs: number | null;
  quieted: boolean;
  quietUntilMs: number | null;
}

export interface DigestLineageGroup {
  key: string;
  /** Not stale, in the order they came: each is at least as new as the one before. */
  entries: DigestItem[];
}
