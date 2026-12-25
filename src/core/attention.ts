import {
  applyCategoryDismissal,
  applyCategoryEngagement,
  applyQuietCategory,
  applyUnquietCategory,
  formatCategoryState,
  isCategoryInBackoffInMap,
  isCategoryQuietedInMap,
  listSuppressedCategoriesInMap,
} from "./attention/categories.ts";
import {
  AWAY_IDLE_SECONDS,
  DEFAULT_BUDGET_WINDOW_MS,
  DEFAULT_DISMISSAL_BACKOFF_BASE_MS,
  DEFAULT_DISMISSAL_BACKOFF_MAX_MS,
  DEFAULT_DISMISSAL_BACKOFF_THRESHOLD,
  DEFAULT_FOCUS_FLUSH_DELAY_MS,
  DEFAULT_MAX_INTERRUPTIONS_PER_HOUR,
  MAX_DIGEST_ITEMS,
  normalizeCategoryKey,
  RETURN_FLUSH_LEADS,
} from "./attention/constants.ts";
import {
  formatDigestLines,
  lineageKey,
  noteLineageEntry,
  pushDigestItem,
  rememberLineageEntry,
} from "./attention/digest.ts";
import { evaluateAttentionRoute } from "./attention/routing.ts";
import {
  deriveAttentionState,
  detectFocusContext,
  isFullscreenEditorActive,
  isMeetingActive,
  parsePipeWireInputStreams,
  signalsFromOsContext,
} from "./attention/signals.ts";
import type {
  ArbiterHeldState,
  AttentionArbiterOptions,
  AttentionHardBlockCounters,
  AttentionHardBoundKind,
  AttentionItem,
  AttentionRouteDecision,
  AttentionSignals,
  AttentionState,
  AutoFlushDigestEvent,
  BuildLineage,
  CategoryRecord,
  CategorySuppressionState,
  DigestItem,
  LineageEntry,
  RouteAction,
  RouteSuppressedReason,
  UrgencyTier,
} from "./attention/types.ts";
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
  DEFAULT_EFE_POLICY_SCORER,
  type ContextualInterruptionPolicyEvaluator,
  type EpistemicDecisionRecord,
  type EpistemicDecisionRecorder,
  type PolicyScorer,
} from "./epistemicPolicySeam.ts";
import type { OsContextEventBus } from "./osEventBus.ts";

export {
  CONTINUITY_ENDPOINTS,
  DEFAULT_DISMISSAL_BACKOFF_BASE_MS,
  DEFAULT_DISMISSAL_BACKOFF_MAX_MS,
  DEFAULT_DISMISSAL_BACKOFF_THRESHOLD,
  DEFAULT_FOCUS_FLUSH_DELAY_MS,
  DEFAULT_MAX_INTERRUPTIONS_PER_HOUR,
  deriveAttentionState,
  detectFocusContext,
  FourDeviceLeaseLedger,
  isFullscreenEditorActive,
  isMeetingActive,
  lineageKey,
  MAX_DIGEST_ITEMS,
  parsePipeWireInputStreams,
  signalsFromOsContext,
  type ActiveEndpointResolution,
  type ArbiterHeldState,
  type AttentionArbiterOptions,
  type AttentionHardBlockCounters,
  type AttentionHardBoundKind,
  type AttentionItem,
  type AttentionRouteDecision,
  type AttentionSignals,
  type AttentionState,
  type AutoFlushDigestEvent,
  type BuildLineage,
  type CategorySuppressionState,
  type ContinuityEndpoint,
  type DigestItem,
  type EndpointNotificationPayload,
  type EndpointPresenceHeartbeat,
  type FourDeviceContinuitySnapshot,
  type IssueNotificationLeaseResult,
  type LineageEntry,
  type NotificationDismissalEvent,
  type NotificationLease,
  type NotificationLeaseEvent,
  type RouteAction,
  type RouteSuppressedReason,
  type UrgencyTier,
};

/**
 * Cross-Device Attention & Interruption Arbiter (Tier 10 §6.2).
 *
 * Unifies desktop activity, full-screen games, live voice sessions, active meetings,
 * fullscreen editors, and mobile LAN presence into one attention state machine and routes
 * outbound notifications by urgency tier without waking the GPU unnecessarily.
 */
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

  /** Current maximum unsolicited interruptions permitted per rolling hour. */
  getInterruptionBudget(): number {
    return this.interruptionBudget;
  }

  /** Dynamically updates the unsolicited hourly interruption budget (e.g. from natural-speech tuning). */
  setInterruptionBudget(maxPerHour: number): void {
    if (!Number.isFinite(maxPerHour)) return;
    this.interruptionBudget = Math.max(0, Math.min(20, Math.trunc(maxPerHour)));
  }

  /**
   * Records a user dismissal on an unsolicited proactive category (`SA-3`).
   * Starting at the 2nd dismissal (`dismissalBackoffThreshold = 2`), engages exponential backoff:
   * `base * 2^(dismissalCount - 2)` capped at `dismissalBackoffMaxMs`.
   */
  recordCategoryDismissal(category: string, nowMs = this.now().getTime()): CategorySuppressionState {
    return applyCategoryDismissal(
      this.categoryState,
      category,
      nowMs,
      {
        threshold: this.dismissalBackoffThreshold,
        baseMs: this.dismissalBackoffBaseMs,
        maxMs: this.dismissalBackoffMaxMs,
      },
      this.onCategoryReaction,
    );
  }

  /** Resets exponential dismissal backoff on a category when the user engages positively with it. */
  recordCategoryEngagement(category: string): CategorySuppressionState {
    return applyCategoryEngagement(
      this.categoryState,
      category,
      this.now().getTime(),
      this.onCategoryReaction,
    );
  }

  /** 1-tap "Quiet this kind" action silencing unsolicited interruptions for a category (`SA-3`). */
  quietCategory(
    category: string,
    options: { durationMs?: number } = {},
  ): CategorySuppressionState {
    return applyQuietCategory(
      this.categoryState,
      category,
      this.now().getTime(),
      options,
      this.onCategoryReaction,
    );
  }

  /** Re-enables unsolicited interruptions for a previously quieted category and clears backoff. */
  unquietCategory(category: string): CategorySuppressionState {
    return applyUnquietCategory(this.categoryState, category, this.now().getTime());
  }

  /** True when a category is currently silenced by `quietCategory()`. */
  isCategoryQuieted(category: string, nowMs = this.now().getTime()): boolean {
    return isCategoryQuietedInMap(this.categoryState, category, nowMs);
  }

  /** True when a category is currently in exponential dismissal backoff. */
  isCategoryInBackoff(category: string, nowMs = this.now().getTime()): boolean {
    return isCategoryInBackoffInMap(this.categoryState, category, nowMs);
  }

  /** Inspects suppression / backoff state for a single proactive category. */
  getCategorySuppressionState(
    category: string,
    nowMs = this.now().getTime(),
  ): CategorySuppressionState {
    const key = normalizeCategoryKey(category);
    return formatCategoryState(key, this.categoryState.get(key), nowMs);
  }

  /** Lists all categories currently quieted or in exponential dismissal backoff. */
  listSuppressedCategories(nowMs = this.now().getTime()): CategorySuppressionState[] {
    return listSuppressedCategoriesInMap(this.categoryState, nowMs);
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

  /** Takes the items `goes` says yes to out of the digest, untold; answers their ids. */
  dropHeld(goes: (item: DigestItem) => boolean): string[] {
    return this.withHeld(() => {
      const gone = this.digest.filter((item) => goes(item)).map(({ id }) => id);
      if (gone.length === 0) return gone;
      this.digest.splice(0, this.digest.length, ...this.digest.filter((d) => !gone.includes(d.id)));
      for (const id of gone) this.restoredIds.delete(id);
      if (this.digest.length === 0) {
        this.cancelPendingAutoFlush();
        this.pendingReturnFrom = null;
      }
      this.heldEdits += 1;
      return gone;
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

  private noteLineage(item: AttentionItem): boolean {
    const result = noteLineageEntry(this.lineageLatest, this.digest, item);
    if (result.edited) this.heldEdits += 1;
    return result.stale;
  }

  private rememberLineage(key: string, latest: LineageEntry[1]): void {
    rememberLineageEntry(this.lineageLatest, key, latest);
    this.heldEdits += 1;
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
    if (pushDigestItem(this.digest, this.restoredIds, this.maxDigest, this.now, item, stale)) {
      this.heldEdits += 1;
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

  /** Deterministically decides delivery channel and GPU wake policy for an outbound item. */
  route(item: AttentionItem, signals: AttentionSignals): AttentionRouteDecision {
    const decision = this.withHeld(() =>
      evaluateAttentionRoute(
        {
          now: this.now,
          leaseLedger: this.leaseLedger,
          categoryState: this.categoryState,
          recentInterruptions: this.recentInterruptions,
          policyScorer: this.policyScorer,
          customPolicyScorerProvided: this.customPolicyScorerProvided,
          interruptionController: this.interruptionController,
          sleepBoundaryActive: this.sleepBoundaryActive,
          postFarewellActive: this.postFarewellActive,
          setLastState: (next) => {
            this.lastState = next;
          },
          noteReturnBaseline: (next, fromObservation) =>
            this.noteReturnBaseline(next, fromObservation),
          cancelPendingAutoFlush: () => this.cancelPendingAutoFlush(),
          noteLineage: (entry) => this.noteLineage(entry),
          pushDigest: (entry, stale) => this.pushDigest(entry, stale),
          getDigestLength: () => this.digest.length,
          recordEpistemic: (record) => this.recordEpistemic(record),
          recordHardBlock: (kind) => {
            if (kind === "game_mode") this.hardBlockGameMode += 1;
            else if (kind === "deep_focus") this.hardBlockDeepFocus += 1;
            else if (kind === "sleep_boundary") this.hardBlockSleepBoundary += 1;
            else this.hardBlockPostFarewell += 1;
            this.hardBlockDeterministicPropensity += 1;
          },
          isCategoryQuieted: (cat, nowMs) => this.isCategoryQuieted(cat, nowMs),
          isCategoryInBackoff: (cat, nowMs) => this.isCategoryInBackoff(cat, nowMs),
          budgetExceeded: (nowMs) => this.budgetExceeded(nowMs),
          recordInterruption: (nowMs) => this.recordInterruption(nowMs),
        },
        item,
        signals,
      ),
    );
    return this.emitRouted(decision, signals);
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
    const lines = formatDigestLines(this.lineageLatest, items).map((line) => `- ${line}`);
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
}
