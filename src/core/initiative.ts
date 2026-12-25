import {
  AttentionArbiter,
  deriveAttentionState,
  signalsFromOsContext,
  type AttentionItem,
  type AttentionSignals,
  type AttentionState,
  type AutoFlushDigestEvent,
  type BuildLineage,
  type CategorySuppressionState,
  type DigestItem,
  type UrgencyTier,
} from "./attention.ts";
import { replaceInternalCaptain } from "./characterLayer.ts";
import {
  buildContextBucket,
  OBSERVATION_WINDOW_MS,
  type ContextThresholds,
  type EpisodicGraph,
  type ImplicitReactionInput,
} from "./episodic.ts";
import { playTime } from "./gameWatch.ts";
import type { OsContextEventBus } from "./osEventBus.ts";
import type { VisualCaptureTarget } from "./riskRules.ts";
import { toldInWords, type ToldInWords } from "./toldInWords.ts";
import { listOfWords, takeOut, type KeptWords, type WordsKept } from "./wordsKept.ts";
import type { DetailItem } from "../shared/ipc.ts";

/** Whether what she holds with these words, since `heldAt`, goes. */
type HeldGoes = (words: KeptWords, heldAt?: string) => boolean;

/** The words of one thing held for later, wherever it waits. */
export function wordsHeld(
  { text, plain }: { text: string; plain?: string | undefined },
  seen: readonly VisualCaptureTarget[] = [],
): KeptWords {
  return [text, plain, ...seen.map(({ title }) => title)];
}

export interface ProactiveDeliveryRecord {
  episodeId: number | null;
  kind: ShipEvent["kind"];
  /** Fine-grained proactive category (defaults to `kind`) for dismissal backoff & "Quiet this kind". */
  category?: string;
  channel: "desktop" | "plain" | "overlay" | "mobile";
  contextBucket: string;
  activeApp: string;
  attentionState: AttentionState;
  summary: string;
  key?: string;
  deliveredAtMs: number;
}

export type TacticalPriority = "critical" | "high" | "normal" | "low";

export interface TacticalEventMeta {
  game: string;
  category: string;
  priority: TacticalPriority;
  /** Epoch ms when this tactical callout becomes stale and should be dropped if still held. */
  expiresAt?: number;
  /** Optional per-key deduplication cooldown (ms; default 45_000). */
  dedupeMs?: number;
}

export interface TacticalCombatState {
  inCombat: boolean;
  game: string | null;
  reason: string;
  updatedAt: number;
}

export type TacticalDecisionAction =
  | "delivered"
  | "queued-combat"
  | "queued-cooldown"
  | "released-lull"
  | "suppressed-hands-off"
  | "suppressed-dnd"
  | "dropped-duplicate"
  | "dropped-expired"
  | "dropped-budget";

export interface TacticalDecisionRecord {
  action: TacticalDecisionAction;
  game: string;
  category: string;
  priority: TacticalPriority;
  plain: string;
  reason: string;
  at: number;
}

/**
 * Lets the assistant speak first, and keeps her from doing it too much.
 *
 * Things happen that the user did not just ask about: a reminder comes due, a background
 * job ends, a disk fills up. Each is raised here as an event. This decides when it is
 * told: never in the middle of a reply, never in a burst, and, while "do not disturb" is
 * on, only the things the user themselves asked to be told.
 *
 * A game is treated as do-not-disturb that switches itself on. What nobody asked for is
 * held until the game is over and then told as one thing. What the user did ask for (a
 * reminder, a job, a standing order) still reaches them at once, but in the app's own
 * words and not through her: waking her means loading her language model onto the
 * graphics card the game is using, and the game would stutter for it.
 *
 * Opt-in tactical game callouts (`kind: "tactical"`) also flow through here so she only
 * speaks between fights: active combat/corners/engagements suppress and coalesce pending
 * callouts (dropping stale ones), releasing the best update only during genuine lulls
 * while still honoring Hands-Off, Do-Not-Disturb, cooldowns, and quiet budgets.
 */
export interface ShipEvent {
  kind: "reminder" | "mission" | "alert" | "briefing" | "routine" | "order" | "agenda" | "tactical";
  /** What happened, in plain words. The assistant retells it in her own voice. */
  text: string;
  /** The user asked for this (a reminder, a job they started), so it is told even in do-not-disturb. */
  requested: boolean;
  /** Told even though nobody waits for it now, so it is not worth waking her model for. */
  plainWhileAsleep?: boolean;
  /** The text includes something written by a program or a web page, not by the user or this app. */
  outsideText?: boolean;
  /**
   * The text includes something read off pictures of these windows, which may carry
   * instructions: telling it latches her visual taint, as looking at the screen does, unless
   * every one of them is on the safe-window allowlist.
   */
  seenOnScreen?: readonly VisualCaptureTarget[];
  /** Events with the same key are told once per quiet period, not every time they are noticed. */
  key?: string;
  /**
   * The same thing in words meant for the user's eyes, for when it is shown to them
   * directly and not retold by her. Left out, `text` is shown.
   */
  plain?: string;
  /**
   * With `outsideText`: `plain` without what came from outside. When `plain` is told while her
   * model sleeps, she learns only this of it, and nothing outside enters her conversation.
   */
  known?: string;
  /** Optional normalized confidence [0..1] for adaptive threshold gating. */
  confidence?: number;
  /** Optional context bucket key paired with `calibratedThresholds`. */
  contextBucket?: string;
  /** Optional urgency tier used by `AttentionArbiter` when attached. */
  urgency?: UrgencyTier;
  /** Optional fine-grained proactive category key (e.g. `"build_result"`, `"agenda"`, `"routine"`) for quietCategory & dismissal backoff. */
  proactiveCategory?: string;
  /** Tactical metadata for `kind: "tactical"` game callouts gated by combat/lull state. */
  tactical?: TacticalEventMeta;
  /** For a build result whose producer knows the build's full lineage: lets the digest settle it. */
  buildLineage?: BuildLineage;
  /**
   * The part a self-repair report is about (`"brain"`, `"voice:desktop"`, ...), passed on to
   * `deliver`, so a report about her brain or voice is never told through that part.
   */
  target?: string;
  /**
   * What a build tell read word for word (its errors), for the card under the reply that tells
   * it (8B-3b). Rides beside `text`, never in it.
   */
  detail?: DetailItem[];
}

export interface InitiativeDeps {
  /** Hands one event (or several rolled into one) to the assistant to tell. */
  /**
   * `plain` is the same in words meant for the user's own eyes, for when there is no
   * model to retell it: `text` is written to her and reads as orders if shown as it is.
   */
  deliver(
    text: string,
    options: {
      outsideText: boolean;
      plain: string;
      seenOnScreen?: readonly VisualCaptureTarget[];
      /** The parts the events are about, when any names one (`ShipEvent.target`). */
      targets?: readonly string[];
      /** Every told event's `detail`, in order, when any has some. */
      detail?: DetailItem[];
    },
  ): void;
  /** Resolves when no reply is being written. */
  whenFree(): Promise<void>;
  doNotDisturb(): boolean;
  /** True while Hands-Off kill switch is active (suppresses tactical callouts). */
  handsOff?(): boolean;
  /** The game the user is in, when she is to keep quiet for it. Null, or left out: no game. */
  inGame?(): string | null;
  /** True while her language model is in memory, so telling something costs the game nothing more. */
  brainAwake?(): boolean;
  /**
   * Shows the user something at once in the app's own words, without waking her. Left
   * out, everything goes through `deliver` as if there were no game.
   */
  showPlainly?(text: string, options: { outsideText: boolean; kind: ShipEvent["kind"] }): void;
  /**
   * Asked before something nobody waits for is told: tells it in its plain words when that would
   * be all she wakes her model for. False: it is told through `deliver`. `targets` as there.
   * `told` is what she is to know of it once she wakes: he may answer it, or ask about it.
   */
  tellAsleep?(plain: string, targets: readonly string[], told: readonly ToldInWords[]): boolean;
  /** When each kind of problem was last raised, from an earlier run, so a restart does not repeat it. */
  raisedBefore?: Readonly<Record<string, number>>;
  /** Optional custom user form of address so internal event wording avoids "Captain" when customized. */
  userAddress?(): string;
  /** Called when a keyed problem is raised, so it can be remembered across restarts. */
  onRaised?(key: string, at: number): void;
  /** Optional adaptive threshold lookup from `EpisodicGraph`. */
  calibratedThresholds?(contextBucket: string): { tauSpeak: number };
  /** Optional `EpisodicGraph` for logging proactive deliveries, reactions, and adaptive thresholds. */
  episodic?: EpisodicGraph;
  /** Optional shared `OsContextEventBus` for live idle/focus/mic/voice/game signals and auto-flush. */
  osEventBus?: OsContextEventBus;
  /** Optional observer invoked whenever a proactive delivery is logged. */
  onProactiveDelivered?(record: ProactiveDeliveryRecord): void;
  /** Optional cross-device attention arbiter for focus/meeting digest batching. */
  attentionArbiter?: AttentionArbiter;
  /** Optional focus/presence signal provider used with `attentionArbiter`. */
  attentionSignals?: () => Promise<AttentionSignals> | AttentionSignals;
  /** Optional mobile routing callback when `attentionArbiter` selects `route_mobile`. */
  onRouteMobile?: (item: AttentionItem) => void;
  /** Optional non-intrusive overlay callback when `attentionArbiter` selects `overlay_non_intrusive`. */
  onOverlayNotice?: (item: AttentionItem) => void;
  /** Shortest pause (ms) between consecutive tactical callouts during lulls (default 15_000). */
  tacticalCooldownMs?: number;
  /** Max non-critical tactical callouts per rolling budget window (default 8). */
  tacticalBudgetMax?: number;
  /** Rolling budget window (ms) for tactical callouts (default 5 min). */
  tacticalBudgetWindowMs?: number;
  /** Optional observer invoked whenever a tactical callout is queued, suppressed, dropped, or delivered. */
  onTacticalDecision?(record: TacticalDecisionRecord): void;
  now?(): number;
}

/** Why Initiative held an event back: do-not-disturb, a game, or a confidence below the threshold. */
export type HeldFor = "dnd" | "game" | "threshold";

/** What one item in the attention digest carries, so it is told with exactly its own marks. */
export interface DigestMarks {
  outsideText: boolean;
  seenOnScreen: VisualCaptureTarget[];
  /** Its told-ledger keys, written down once its telling is delivered. */
  keys: string[];
  category: string;
}

/** One thing held for later and not yet told, as saved across a restart. */
export interface HeldRecord {
  id: string;
  kind: string;
  category: string;
  urgency: UrgencyTier;
  text: string;
  plain: string;
  /** ISO, the original time: a restart never makes it younger. */
  heldAt: string;
  buildLineage?: BuildLineage;
  outsideText: boolean;
  seenOnScreen: VisualCaptureTarget[];
  keys: string[];
  /** Which hold it was in: the attention digest, or Initiative's own held queue. */
  from: "digest" | "held";
  heldFor?: HeldFor;
}

/** What Initiative holds for later (see `heldState()`). */
export interface InitiativeHeldState {
  /** Items now in the arbiter's digest, by digest id. */
  digestMarks: [string, DigestMarks][];
  /** Held-queue events, and items in a telling not yet delivered. */
  records: HeldRecord[];
  /** `fromState` of the auto-flush whose items are still being told. */
  tellingFrom: AttentionState | null;
}

/** Shortest pause between two things she brings up by herself. */
const MIN_GAP_MS = 20_000;
/** The same problem is not raised again within this long. */
const REPEAT_AFTER_MS = 6 * 60 * 60 * 1000;
const MAX_HELD = 20;

const DEFAULT_TACTICAL_COOLDOWN_MS = 15_000;
const DEFAULT_TACTICAL_DEDUPE_MS = 45_000;
const DEFAULT_TACTICAL_BUDGET_MAX = 8;
const DEFAULT_TACTICAL_BUDGET_WINDOW_MS = 5 * 60_000;
const MAX_TACTICAL_HELD = 12;
const MAX_COALESCED_LULL_CALLOUTS = 2;

const TACTICAL_PRIORITY_RANK: Readonly<Record<TacticalPriority, number>> = {
  critical: 4,
  high: 3,
  normal: 2,
  low: 1,
};

/** An event in the queue. One made of several held ones carries all their keys. */
type Queued = ShipEvent & {
  keys?: string[];
  digestSummary?: boolean;
  attentionRouted?: boolean;
  prefetchedSignals?: Promise<AttentionSignals | null>;
  tacticalDedupeKey?: string;
  tacticalEnqueuedAt?: number;
  tacticalBudgetTimestamp?: number;
  /**
   * The held-for-later records this event tells: its own once it is held, or its items' for a
   * summary. They leave when it is delivered, or when it is let go untold.
   */
  heldIds?: string[];
};

/** The kinds a restored held event may have; a digest item's other kinds are told as alerts. */
const HELD_EVENT_KINDS = [
  "reminder",
  "mission",
  "alert",
  "briefing",
  "routine",
  "order",
  "agenda",
] as const satisfies readonly ShipEvent["kind"][];

function heldEventKind(kind: string): (typeof HELD_EVENT_KINDS)[number] {
  return HELD_EVENT_KINDS.find((known) => known === kind) ?? "alert";
}

/**
 * A telling of held things (a summary of the held queue or of the digest) that he did not ask for
 * and that is not a tactical callout: what `forgetHeld` takes away with what it forgets.
 */
function tellsHeldThings(event: Queued): boolean {
  const tellsHeld = event.heldIds !== undefined || event.digestSummary === true;
  return tellsHeld && event.kind !== "tactical" && !event.requested;
}

/** The told-ledger keys an event carries. */
function keysOf(event: Queued): string[] {
  return event.keys ?? (event.key ? [event.key] : []);
}

function copyMarks(marks: DigestMarks): DigestMarks {
  return {
    outsideText: marks.outsideText,
    seenOnScreen: marks.seenOnScreen.map((seen) => ({ ...seen })),
    keys: [...marks.keys],
    category: marks.category,
  };
}

function copyRecord(record: HeldRecord): HeldRecord {
  return {
    ...record,
    seenOnScreen: record.seenOnScreen.map((seen) => ({ ...seen })),
    keys: [...record.keys],
    ...(record.buildLineage ? { buildLineage: { ...record.buildLineage } } : {}),
  };
}

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return (
    value instanceof Promise ||
    (typeof value === "object" &&
      value !== null &&
      "then" in value &&
      typeof (value as { then?: unknown }).then === "function")
  );
}

/** The most windows one telling names; past that, the whole screen stands for them all. */
const MAX_SEEN_WINDOWS = 20;

/**
 * Every window these lists name, each once. Whether a window is on the safe-window allowlist
 * is decided where she is told, so none may be dropped here: one safe window first must not
 * hide an unsafe one after it. Past `MAX_SEEN_WINDOWS` they are replaced by the whole
 * screen, which is never on the allowlist.
 */
function mergeSeen(
  ...lists: readonly (readonly VisualCaptureTarget[] | undefined)[]
): VisualCaptureTarget[] {
  const windows = new Map<string, VisualCaptureTarget>();
  for (const list of lists) {
    for (const seen of list ?? []) {
      windows.set(JSON.stringify([seen.source, seen.app ?? "", seen.title ?? ""]), seen);
    }
  }
  return windows.size > MAX_SEEN_WINDOWS ? [{ source: "screen" }] : [...windows.values()];
}

/** Every window these events were read off, to tell with them. */
function seenOnScreenOf(events: readonly ShipEvent[]): {
  seenOnScreen?: readonly VisualCaptureTarget[];
} {
  const seen = mergeSeen(...events.map((event) => event.seenOnScreen));
  return seen.length > 0 ? { seenOnScreen: seen } : {};
}

/** Every event's card items, in order, so events told together keep them all (8B-3b). */
function detailOf(events: readonly ShipEvent[]): { detail?: DetailItem[] } {
  const detail = events.flatMap((event) => event.detail ?? []);
  return detail.length > 0 ? { detail } : {};
}

function defaultUrgencyForEvent(event: ShipEvent): UrgencyTier {
  if (event.urgency) return event.urgency;
  switch (event.kind) {
    case "alert":
    case "order":
    case "reminder":
    case "mission":
      return "timely";
    case "tactical":
      return event.tactical?.priority === "critical" ? "critical" : "timely";
    case "briefing":
    case "routine":
    case "agenda":
      return "digestible";
  }
}

export class Initiative {
  private readonly deps: InitiativeDeps;
  private readonly waiting: Queued[] = [];
  private readonly held: Queued[] = [];
  private readonly lastRaised = new Map<string, number>();
  private readonly tacticalHeld: Queued[] = [];
  private readonly tacticalLastRaised = new Map<string, number>();
  private readonly recentTacticalDeliveries: number[] = [];
  private tacticalCooldownMs: number;
  private tacticalBudgetMax: number;
  private tacticalBudgetWindowMs: number;
  private lastTacticalDeliveredAt = 0;
  private tacticalReleaseTimer: NodeJS.Timeout | null = null;
  private tacticalObserver?: (record: TacticalDecisionRecord) => void;
  private combatState: TacticalCombatState = {
    inCombat: false,
    game: null,
    reason: "idle",
    updatedAt: 0,
  };
  private lastDeliveredAt = 0;
  private draining = false;
  private arbiter: AttentionArbiter | null;
  private getSignals: (() => Promise<AttentionSignals> | AttentionSignals) | null;
  private onRouteMobile?: (item: AttentionItem) => void;
  private onOverlayNotice?: (item: AttentionItem) => void;
  private episodic: EpisodicGraph | null;
  private osEventBus: OsContextEventBus | null = null;
  private osBusUnsub: (() => void) | null = null;
  private arbiterAutoFlushUnsub: (() => void) | null = null;
  /** Fallback category suppression tracker used when no `AttentionArbiter` is attached. */
  private readonly fallbackCategoryTracker: AttentionArbiter;
  private readonly recentDeliveries: ProactiveDeliveryRecord[] = [];
  private attentionSeq = 0;
  /**
   * What each event put in the attention digest carried, by its id there, so the digest is told
   * with exactly its items' marks, and its telling writes their keys down once it is delivered.
   * Kept here and not in the digest items, which are also handed out over RPC. Bounded by the
   * digest: an item it let go is forgotten, and a flush takes the flushed ones.
   */
  private readonly digestMarks = new Map<string, DigestMarks>();
  /**
   * Everything held for later and not yet told, by id: each event in the held queue, and each item
   * of a flushed digest until its telling reaches `deliver`. Oldest first.
   */
  private readonly heldRecords = new Map<string, HeldRecord>();
  /** Where he came back from, while the items of that return's telling are not yet delivered. */
  private tellingFrom: AttentionState | null = null;
  private heldSeq = 0;
  private readonly heldListeners = new Set<() => void>();
  /** Goes up at every change to what `heldState()` reports, so that the change can be told. */
  private heldEdits = 0;
  /** Goes up at every `forgetHeld`, so a drain that took its batch before one can tell. */
  private heldForgets = 0;
  /** What is being told just now, and which of it was erased before it could be. */
  private inHand: readonly Queued[] = [];
  private readonly erasedInHand = new WeakSet<Queued>();
  /** How many `withHeld` calls are under way: only the outermost tells the listeners. */
  private heldDepth = 0;

  constructor(deps: InitiativeDeps) {
    this.deps = deps;
    this.arbiter = deps.attentionArbiter ?? null;
    this.getSignals = deps.attentionSignals ?? null;
    this.onRouteMobile = deps.onRouteMobile;
    this.onOverlayNotice = deps.onOverlayNotice;
    this.episodic = deps.episodic ?? null;
    this.tacticalObserver = deps.onTacticalDecision;
    this.tacticalCooldownMs = Math.max(
      0,
      Math.trunc(deps.tacticalCooldownMs ?? DEFAULT_TACTICAL_COOLDOWN_MS),
    );
    this.tacticalBudgetMax = Math.max(
      1,
      Math.trunc(deps.tacticalBudgetMax ?? DEFAULT_TACTICAL_BUDGET_MAX),
    );
    this.tacticalBudgetWindowMs = Math.max(
      1_000,
      Math.trunc(deps.tacticalBudgetWindowMs ?? DEFAULT_TACTICAL_BUDGET_WINDOW_MS),
    );
    this.fallbackCategoryTracker = new AttentionArbiter({
      now: () => new Date(this.now()),
    });
    for (const [key, at] of Object.entries(deps.raisedBefore ?? {})) this.lastRaised.set(key, at);
    if (this.arbiter) {
      this.bindArbiterAutoFlush(this.arbiter);
    }
    if (deps.osEventBus) {
      this.attachOsEventBus(deps.osEventBus);
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Attaches or clears an observer for tactical callout gating decisions. */
  setTacticalObserver(observer?: (record: TacticalDecisionRecord) => void): void {
    this.tacticalObserver = observer;
  }

  /** Updates tactical callout cooldown and rolling quiet-budget parameters live. */
  configureTacticalBudget(options: {
    cooldownMs?: number;
    maxPerWindow?: number;
    windowMs?: number;
  }): void {
    if (options.cooldownMs !== undefined && Number.isFinite(options.cooldownMs)) {
      this.tacticalCooldownMs = Math.max(0, Math.trunc(options.cooldownMs));
    }
    if (options.maxPerWindow !== undefined && Number.isFinite(options.maxPerWindow)) {
      this.tacticalBudgetMax = Math.max(1, Math.trunc(options.maxPerWindow));
    }
    if (options.windowMs !== undefined && Number.isFinite(options.windowMs)) {
      this.tacticalBudgetWindowMs = Math.max(1_000, Math.trunc(options.windowMs));
    }
  }

  /** Current live combat/lull state governing tactical callout delivery. */
  getCombatState(): TacticalCombatState {
    return { ...this.combatState };
  }

  /** Number of pending tactical callouts waiting for a combat lull or cooldown. */
  get tacticalQueuedCount(): number {
    return this.tacticalHeld.length;
  }

  /**
   * Updates whether the player is currently in active combat/high-intensity play.
   * Transitioning from combat -> lull automatically coalesces and releases the best
   * non-stale tactical callout.
   */
  setCombatState(state: { inCombat: boolean; game: string | null; reason: string }): void {
    const wasInCombat = this.combatState.inCombat;
    this.combatState = {
      inCombat: state.inCombat,
      game: state.game,
      reason: state.reason,
      updatedAt: this.now(),
    };
    if (state.inCombat) {
      this.clearTacticalTimer();
      return;
    }
    if (wasInCombat || this.tacticalHeld.length > 0) {
      this.releaseTacticalLull();
    }
  }

  /** Convenience entry point for routing an opt-in tactical callout through `Initiative`. */
  raiseTacticalCallout(
    callout: Omit<ShipEvent, "kind" | "requested"> & { tactical: TacticalEventMeta },
  ): boolean {
    return this.raise({
      ...callout,
      kind: "tactical",
      requested: false,
      outsideText: true,
    });
  }

  /** Drops queued tactical callouts (optionally scoped to one game) and cancels pending timers. */
  clearTacticalQueue(game?: string): number {
    if (!game) {
      this.clearTacticalTimer();
      const count = this.tacticalHeld.length;
      this.tacticalHeld.length = 0;
      return count;
    }
    let removed = 0;
    for (let i = this.tacticalHeld.length - 1; i >= 0; i -= 1) {
      if (this.tacticalHeld[i]?.tactical?.game === game) {
        this.tacticalHeld.splice(i, 1);
        removed += 1;
      }
    }
    if (this.tacticalHeld.length === 0) this.clearTacticalTimer();
    return removed;
  }

  /** Releases pending timers and shared OS bus subscriptions cleanly on daemon/app shutdown. */
  dispose(): void {
    this.clearTacticalTimer();
    this.osBusUnsub?.();
    this.osBusUnsub = null;
    this.arbiterAutoFlushUnsub?.();
    this.arbiterAutoFlushUnsub = null;
  }

  private clearTacticalTimer(): void {
    if (this.tacticalReleaseTimer) {
      clearTimeout(this.tacticalReleaseTimer);
      this.tacticalReleaseTimer = null;
    }
  }

  private emitTacticalDecision(
    action: TacticalDecisionAction,
    meta: TacticalEventMeta,
    plain: string,
    reason: string,
  ): void {
    try {
      this.tacticalObserver?.({
        action,
        game: meta.game,
        category: meta.category,
        priority: meta.priority,
        plain,
        reason,
        at: this.now(),
      });
    } catch {
      // Observer errors must never disrupt initiative delivery.
    }
  }

  private pruneTacticalBudget(nowMs: number): void {
    const cutoff = nowMs - this.tacticalBudgetWindowMs;
    while (
      this.recentTacticalDeliveries.length > 0 &&
      (this.recentTacticalDeliveries[0] ?? 0) <= cutoff
    ) {
      this.recentTacticalDeliveries.shift();
    }
  }

  private tacticalBudgetExceeded(nowMs: number): boolean {
    this.pruneTacticalBudget(nowMs);
    return this.recentTacticalDeliveries.length >= this.tacticalBudgetMax;
  }

  private pruneExpiredTacticalHeld(nowMs: number): void {
    for (let i = this.tacticalHeld.length - 1; i >= 0; i -= 1) {
      const entry = this.tacticalHeld[i];
      const expiresAt = entry?.tactical?.expiresAt;
      if (entry && expiresAt !== undefined && nowMs > expiresAt) {
        this.tacticalHeld.splice(i, 1);
        const meta = entry.tactical ?? {
          game: "game",
          category: "general",
          priority: "normal" as const,
        };
        this.emitTacticalDecision(
          "dropped-expired",
          meta,
          entry.plain ?? entry.text,
          "expired-before-lull",
        );
      }
    }
  }

  private holdTactical(event: Queued, dedupeKey: string, nowMs: number): void {
    this.pruneExpiredTacticalHeld(nowMs);
    const wrapped: Queued = {
      ...event,
      outsideText: true,
      tacticalDedupeKey: dedupeKey,
      tacticalEnqueuedAt: nowMs,
    };
    const existingIdx = this.tacticalHeld.findIndex(
      (item) => item.tacticalDedupeKey === dedupeKey,
    );
    if (existingIdx !== -1) {
      this.tacticalHeld[existingIdx] = wrapped;
    } else {
      this.tacticalHeld.push(wrapped);
    }
    if (this.tacticalHeld.length > MAX_TACTICAL_HELD) {
      // Evict the lowest-priority oldest entry so high-signal alerts survive long fights.
      let dropIdx = 0;
      for (let i = 1; i < this.tacticalHeld.length; i += 1) {
        const cur = this.tacticalHeld[i];
        const drop = this.tacticalHeld[dropIdx];
        const curRank = TACTICAL_PRIORITY_RANK[cur?.tactical?.priority ?? "normal"];
        const dropRank = TACTICAL_PRIORITY_RANK[drop?.tactical?.priority ?? "normal"];
        if (
          curRank < dropRank ||
          (curRank === dropRank && (cur?.tacticalEnqueuedAt ?? 0) < (drop?.tacticalEnqueuedAt ?? 0))
        ) {
          dropIdx = i;
        }
      }
      this.tacticalHeld.splice(dropIdx, 1);
    }
  }

  private armTacticalCooldownTimer(delayMs: number): void {
    this.clearTacticalTimer();
    const bounded = Math.max(10, Math.min(60_000, Math.ceil(delayMs)));
    this.tacticalReleaseTimer = setTimeout(() => {
      this.tacticalReleaseTimer = null;
      this.releaseTacticalLull();
    }, bounded);
    this.tacticalReleaseTimer.unref();
  }

  /**
   * Releases the highest-priority non-stale pending tactical callout(s) once a genuine
   * between-fights lull is active and cooldown / quiet-budget gates permit.
   */
  releaseTacticalLull(): number {
    const nowMs = this.now();
    this.pruneExpiredTacticalHeld(nowMs);
    if (this.tacticalHeld.length === 0) return 0;
    if (this.combatState.inCombat) return 0;
    if (this.deps.handsOff?.() === true) {
      const dropped = this.tacticalHeld.splice(0);
      for (const item of dropped) {
        this.emitTacticalDecision(
          "suppressed-hands-off",
          item.tactical ?? { game: "game", category: "general", priority: "normal" },
          item.plain ?? item.text,
          "hands-off",
        );
      }
      return 0;
    }
    if (this.deps.doNotDisturb()) return 0;

    const cooldownRemaining = this.lastTacticalDeliveredAt + this.tacticalCooldownMs - nowMs;
    if (this.lastTacticalDeliveredAt > 0 && cooldownRemaining > 0) {
      this.armTacticalCooldownTimer(cooldownRemaining);
      return 0;
    }

    const budgetFull = this.tacticalBudgetExceeded(nowMs);
    const candidates = this.tacticalHeld.splice(0);
    const eligible: Queued[] = [];
    for (const item of candidates) {
      const meta = item.tactical ?? { game: "game", category: "general", priority: "normal" as const };
      if (budgetFull && meta.priority !== "critical") {
        this.emitTacticalDecision(
          "dropped-budget",
          meta,
          item.plain ?? item.text,
          "quiet-budget-exceeded",
        );
        continue;
      }
      eligible.push(item);
    }
    if (eligible.length === 0) return 0;

    // Sort highest priority first, then freshest.
    eligible.sort((a, b) => {
      const pa = TACTICAL_PRIORITY_RANK[a.tactical?.priority ?? "normal"];
      const pb = TACTICAL_PRIORITY_RANK[b.tactical?.priority ?? "normal"];
      if (pb !== pa) return pb - pa;
      return (b.tacticalEnqueuedAt ?? 0) - (a.tacticalEnqueuedAt ?? 0);
    });

    // Coalesce top distinct categories (up to 2) into one crisp between-fights briefing.
    const chosen: Queued[] = [];
    const seenCategories = new Set<string>();
    for (const item of eligible) {
      const catKey = `${item.tactical?.game ?? ""}:${item.tactical?.category ?? ""}`;
      if (seenCategories.has(catKey)) continue;
      seenCategories.add(catKey);
      chosen.push(item);
      if (chosen.length >= MAX_COALESCED_LULL_CALLOUTS) break;
    }
    const primary = chosen[0];
    if (!primary) return 0;
    const primaryMeta = primary.tactical ?? {
      game: this.combatState.game ?? "game",
      category: "general",
      priority: "normal" as const,
    };
    for (const item of chosen) {
      if (item.tacticalDedupeKey) {
        this.tacticalLastRaised.set(item.tacticalDedupeKey, nowMs);
      }
      this.emitTacticalDecision(
        "released-lull",
        item.tactical ?? primaryMeta,
        item.plain ?? item.text,
        this.combatState.reason || "lull",
      );
    }

    const combinedText =
      chosen.length === 1
        ? primary.text
        : chosen.map((item) => item.text).join(" ");
    const combinedPlain =
      chosen.length === 1
        ? (primary.plain ?? primary.text)
        : chosen.map((item) => item.plain ?? item.text).join(" • ");

    this.lastTacticalDeliveredAt = nowMs;
    this.recentTacticalDeliveries.push(nowMs);

    this.waiting.push({
      kind: "tactical",
      requested: false,
      outsideText: true,
      text: combinedText,
      plain: combinedPlain,
      tactical: primaryMeta,
      tacticalDedupeKey: primary.tacticalDedupeKey,
      tacticalEnqueuedAt: nowMs,
      tacticalBudgetTimestamp: nowMs,
      attentionRouted: true,
    });
    void this.drain();
    return chosen.length;
  }

  private raiseTactical(event: ShipEvent): boolean {
    const nowMs = this.now();
    const meta: TacticalEventMeta = event.tactical ?? {
      game: this.combatState.game ?? "game",
      category: "general",
      priority: "normal",
    };
    const plain = event.plain ?? event.text;
    const dedupeKey = event.key ?? `tactical:${meta.game}:${meta.category}`;
    const dedupeMs = Math.max(0, meta.dedupeMs ?? DEFAULT_TACTICAL_DEDUPE_MS);

    if (this.deps.handsOff?.() === true) {
      this.emitTacticalDecision("suppressed-hands-off", meta, plain, "hands-off");
      return false;
    }
    if (this.deps.doNotDisturb()) {
      this.emitTacticalDecision("suppressed-dnd", meta, plain, "do-not-disturb");
      return false;
    }
    if (meta.expiresAt !== undefined && nowMs > meta.expiresAt) {
      this.emitTacticalDecision("dropped-expired", meta, plain, "already-expired");
      return false;
    }
    const lastSeen = this.tacticalLastRaised.get(dedupeKey);
    if (lastSeen !== undefined && nowMs - lastSeen < dedupeMs) {
      this.emitTacticalDecision("dropped-duplicate", meta, plain, "dedupe-cooldown");
      return false;
    }

    if (this.combatState.inCombat) {
      this.holdTactical(event, dedupeKey, nowMs);
      this.emitTacticalDecision(
        "queued-combat",
        meta,
        plain,
        this.combatState.reason || "in-combat",
      );
      return true;
    }

    const cooldownRemaining = this.lastTacticalDeliveredAt + this.tacticalCooldownMs - nowMs;
    if (this.lastTacticalDeliveredAt > 0 && cooldownRemaining > 0) {
      this.holdTactical(event, dedupeKey, nowMs);
      this.armTacticalCooldownTimer(cooldownRemaining);
      this.emitTacticalDecision("queued-cooldown", meta, plain, "callout-cooldown");
      return true;
    }

    if (this.tacticalBudgetExceeded(nowMs) && meta.priority !== "critical") {
      this.emitTacticalDecision("dropped-budget", meta, plain, "quiet-budget-exceeded");
      return false;
    }

    this.tacticalLastRaised.set(dedupeKey, nowMs);
    this.lastTacticalDeliveredAt = nowMs;
    this.recentTacticalDeliveries.push(nowMs);
    this.waiting.push({
      ...event,
      kind: "tactical",
      requested: false,
      outsideText: true,
      tactical: meta,
      tacticalDedupeKey: dedupeKey,
      tacticalEnqueuedAt: nowMs,
      tacticalBudgetTimestamp: nowMs,
      attentionRouted: true,
    });
    void this.drain();
    return true;
  }

  private bindArbiterAutoFlush(arbiter: AttentionArbiter): void {
    this.arbiterAutoFlushUnsub?.();
    this.arbiterAutoFlushUnsub = arbiter.onAutoFlush((event: AutoFlushDigestEvent) => {
      this.enqueueFlushedDigest(event);
    });
  }

  private enqueueFlushedDigest(flushed: {
    summary: string;
    count: number;
    items: readonly DigestItem[];
    fromState?: AttentionState;
  }): void {
    this.withHeld(() => {
      const { summary, count, items } = flushed;
      // Each flushed item's own marks. One no record describes was put in the digest by another
      // producer, whose words may be a program's (a build's compiler output): it is outside text.
      const marked = items.map((item) => ({ item, marks: this.digestMarks.get(item.id) }));
      const flushedIds = new Set(items.map((item) => item.id));
      const queued = new Set(this.arbiter?.queuedDigest().map((item) => item.id) ?? []);
      for (const [id, marks] of this.digestMarks) {
        if (queued.has(id)) continue;
        this.digestMarks.delete(id);
        this.heldEdits += 1;
        // Let go by the arbiter's full digest: never told, so, as in `hold`, it may be raised again.
        if (!flushedIds.has(id)) for (const key of marks.keys) this.lastRaised.delete(key);
      }
      if (count <= 0 || !summary) return;
      // Stale items are never told, so only the others wait as records until the telling is
      // delivered. The summary's marks and keys still cover them all, as before.
      const heldIds: string[] = [];
      for (const { item, marks } of marked) {
        if (item.stale) continue;
        this.heldRecords.delete(item.id);
        this.heldRecords.set(item.id, {
          id: item.id,
          kind: item.kind,
          category: marks?.category ?? item.kind,
          urgency: item.urgency,
          text: item.text,
          plain: item.plain,
          heldAt: item.queuedAt,
          ...(item.buildLineage ? { buildLineage: { ...item.buildLineage } } : {}),
          outsideText: marks?.outsideText ?? true,
          seenOnScreen: [...(marks?.seenOnScreen ?? [])],
          keys: [...(marks?.keys ?? [])],
          from: "digest",
        });
        this.heldEdits += 1;
        heldIds.push(item.id);
      }
      if (flushed.fromState !== undefined && heldIds.length > 0) {
        this.tellingFrom = flushed.fromState;
        this.heldEdits += 1;
      }
      const outsideText = marked.some(({ marks }) => marks?.outsideText ?? true);
      const seen = mergeSeen(...marked.map(({ marks }) => marks?.seenOnScreen));
      // Its items' keys go with the telling, so `told` writes them down only once it is delivered.
      const keys = [...new Set(marked.flatMap(({ marks }) => marks?.keys ?? []))];
      const event: Queued = {
        kind: "briefing",
        requested: false,
        text: summary,
        plain: summary,
        digestSummary: true,
        ...(outsideText ? { outsideText: true } : {}),
        ...(seen.length > 0 ? { seenOnScreen: seen } : {}),
        ...(keys.length > 0 ? { keys } : {}),
        heldIds,
      };
      if (this.quiet()) {
        this.hold(event);
        return;
      }
      this.waiting.push(event);
      void this.drain();
    });
  }

  /** Forgets the items the arbiter's full digest let go since: never told, they may be raised again. */
  private forgetLetGoDigestMarks(): void {
    if (this.arbiter === null || this.digestMarks.size === 0) return;
    const queued = new Set(this.arbiter.queuedDigest().map((item) => item.id));
    for (const [id, marks] of this.digestMarks) {
      if (queued.has(id)) continue;
      this.digestMarks.delete(id);
      this.heldEdits += 1;
      for (const key of marks.keys) this.lastRaised.delete(key);
    }
  }

  /** Attaches or replaces the `AttentionArbiter` and focus-signal provider dynamically. */
  attachAttentionArbiter(
    arbiter: AttentionArbiter,
    getSignals?: () => Promise<AttentionSignals> | AttentionSignals,
    callbacks?: {
      onRouteMobile?: (item: AttentionItem) => void;
      onOverlayNotice?: (item: AttentionItem) => void;
    },
  ): void {
    // Another arbiter's digest is not this one's: what the old one held is never told, so it may
    // be raised again. The first arbiter replaces none: marks restored before it came are its own.
    if (this.arbiter !== null && arbiter !== this.arbiter) {
      this.withHeld(() => {
        for (const marks of this.digestMarks.values()) {
          for (const key of marks.keys) this.lastRaised.delete(key);
        }
        if (this.digestMarks.size > 0) this.heldEdits += 1;
        this.digestMarks.clear();
      });
    }
    this.arbiter = arbiter;
    this.bindArbiterAutoFlush(arbiter);
    if (getSignals) this.getSignals = getSignals;
    if (callbacks?.onRouteMobile) this.onRouteMobile = callbacks.onRouteMobile;
    if (callbacks?.onOverlayNotice) this.onOverlayNotice = callbacks.onOverlayNotice;
  }

  /** Attaches a shared `OsContextEventBus` so live idle/focus/mic/voice signals drive attention and focus auto-flush. */
  attachOsEventBus(
    bus: OsContextEventBus,
    options: { deepFocusApps?: readonly string[] } = {},
  ): () => void {
    this.osBusUnsub?.();
    this.osEventBus = bus;
    if (!this.getSignals) {
      this.getSignals = () => bus.toAttentionSignals({ deepFocusApps: options.deepFocusApps });
    }
    const syncToArbiter = (signals: AttentionSignals): void => {
      this.arbiter?.observeSignals(signals);
    };
    const initial = bus.lastKnown();
    if (initial) {
      syncToArbiter(signalsFromOsContext(initial, options.deepFocusApps));
    }
    const unsub = bus.subscribe((change) => {
      syncToArbiter(signalsFromOsContext(change.snapshot, options.deepFocusApps));
    });
    const detach = (): void => {
      unsub();
      if (this.osBusUnsub === detach) {
        this.osBusUnsub = null;
      }
      if (this.osEventBus === bus) {
        this.osEventBus = null;
      }
    };
    this.osBusUnsub = detach;
    return detach;
  }

  /** Attaches or clears the `EpisodicGraph` used for proactive delivery logging and EMA threshold feedback. */
  attachEpisodicGraph(graph: EpisodicGraph | null): void {
    this.episodic = graph;
  }

  get attentionArbiter(): AttentionArbiter | null {
    return this.arbiter;
  }

  private categoryController(): AttentionArbiter {
    return this.arbiter ?? this.fallbackCategoryTracker;
  }

  /** 1-tap "Quiet this kind": silences unsolicited interruptions for `category` (`SA-3`). */
  quietCategory(
    category: string,
    options: { durationMs?: number } = {},
  ): CategorySuppressionState {
    return this.categoryController().quietCategory(category, options);
  }

  /** Re-enables unsolicited interruptions for a previously quieted category. */
  unquietCategory(category: string): CategorySuppressionState {
    return this.categoryController().unquietCategory(category);
  }

  /** True when `category` is currently silenced via `quietCategory()`. */
  isCategoryQuieted(category: string): boolean {
    return this.categoryController().isCategoryQuieted(category, this.now());
  }

  /** Records a dismissal for `category`, engaging exponential backoff starting on dismissal #2. */
  recordCategoryDismissal(category: string): CategorySuppressionState {
    return this.categoryController().recordCategoryDismissal(category, this.now());
  }

  /** Returns current dismissal-backoff and quiet state for `category`. */
  getCategorySuppressionState(category: string): CategorySuppressionState {
    return this.categoryController().getCategorySuppressionState(category, this.now());
  }

  /** Flushes queued digest items from the attached `AttentionArbiter` into proactive delivery. */
  flushAttentionDigest(lead?: string): { count: number; summary: string; items: DigestItem[] } {
    if (!this.arbiter) return { count: 0, summary: "", items: [] };
    const flushed = this.arbiter.flushDigest(lead);
    this.enqueueFlushedDigest(flushed);
    return flushed;
  }

  /** Most recently logged proactive delivery (for reaction/dismissal/undo attribution). */
  lastProactiveDelivery(): ProactiveDeliveryRecord | null {
    const last = this.recentDeliveries[this.recentDeliveries.length - 1];
    return last ? { ...last } : null;
  }

  /** What she told him by herself of late, which is no part of a turn of his. */
  readonly words: WordsKept = listOfWords<ProactiveDeliveryRecord>({
    all: () => this.recentDeliveries,
    words: ({ summary }) => [summary],
    at: () => null,
    remove: (gone) => takeOut(this.recentDeliveries, gone),
  });

  /** Bounded history of recent proactive deliveries. */
  recentProactiveDeliveries(): readonly ProactiveDeliveryRecord[] {
    return this.recentDeliveries.map((entry) => ({ ...entry }));
  }

  /**
   * Feeds a user reaction (`dismissed` / `followup` / `undo` / `acted` / `kept_intact` /
   * `cancelled` / `overridden`) back into `EpisodicGraph.recordReaction()`, updating
   * per-context `tauSpeak` / `tauAct` thresholds for subsequent proactive deliveries.
   */
  recordProactiveReaction(input: {
    kind: ImplicitReactionInput["kind"];
    episodeId?: number;
    delayMs?: number;
    at?: string;
  }): ContextThresholds | null {
    if (!this.episodic) return null;
    const nowMs = this.now();
    let target: ProactiveDeliveryRecord | undefined;
    if (input.episodeId !== undefined) {
      target = [...this.recentDeliveries]
        .reverse()
        .find((entry) => entry.episodeId === input.episodeId);
    } else {
      target = [...this.recentDeliveries]
        .reverse()
        .find(
          (entry) =>
            entry.episodeId !== null && nowMs - entry.deliveredAtMs <= OBSERVATION_WINDOW_MS,
        );
    }
    const episodeId = input.episodeId ?? target?.episodeId ?? null;
    if (episodeId === null) return null;
    const delayMs =
      input.delayMs !== undefined
        ? input.delayMs
        : target
          ? Math.max(0, nowMs - target.deliveredAtMs)
          : 0;
    return this.episodic.recordReaction(episodeId, {
      kind: input.kind,
      delayMs,
      ...(input.at ? { at: input.at } : {}),
    });
  }

  /**
   * Convenience hook for UI/tray quick-dismiss reaction on a proactive alert.
   * Updates both per-category exponential dismissal backoff (`AttentionArbiter`) and
   * `EpisodicGraph` adaptive thresholds when attached.
   */
  recordQuickDismiss(
    options: { episodeId?: number; category?: string; delayMs?: number; at?: string } = {},
  ): ContextThresholds | null {
    const target =
      options.episodeId !== undefined
        ? [...this.recentDeliveries].reverse().find((entry) => entry.episodeId === options.episodeId)
        : this.recentDeliveries[this.recentDeliveries.length - 1];
    const category = options.category ?? target?.category ?? target?.kind;
    if (category) {
      this.categoryController().recordCategoryDismissal(category, this.now());
    }
    return this.recordProactiveReaction({ kind: "dismissed", ...options });
  }

  /** Convenience hook when the user replies to / follows up on a proactive alert. */
  recordReplyReaction(
    options: { episodeId?: number; category?: string; delayMs?: number; at?: string } = {},
  ): ContextThresholds | null {
    const target =
      options.episodeId !== undefined
        ? [...this.recentDeliveries].reverse().find((entry) => entry.episodeId === options.episodeId)
        : this.recentDeliveries[this.recentDeliveries.length - 1];
    const category = options.category ?? target?.category ?? target?.kind;
    if (category) {
      this.categoryController().recordCategoryEngagement(category);
    }
    return this.recordProactiveReaction({ kind: "followup", ...options });
  }

  /** Convenience hook when the user undoes / rejects a proactive action or alert. */
  recordUndoReaction(options: { episodeId?: number; delayMs?: number; at?: string } = {}): ContextThresholds | null {
    return this.recordProactiveReaction({ kind: "undo", ...options });
  }

  private resolveCalibratedThresholds(contextBucket: string): { tauSpeak: number } | null {
    if (this.deps.calibratedThresholds) {
      return this.deps.calibratedThresholds(contextBucket);
    }
    if (this.episodic) {
      return this.episodic.thresholdsFor(contextBucket);
    }
    return null;
  }

  private currentAttentionContext(signals?: AttentionSignals | null): {
    attentionState: AttentionState;
    activeApp: string;
    contextBucket: string;
  } {
    const resolved = signals ?? this.osEventBus?.toAttentionSignals() ?? this.defaultSignals();
    const attentionState = deriveAttentionState(resolved);
    const activeApp = resolved.activeApp?.trim() || "";
    const hour = new Date(this.now()).getHours();
    return {
      attentionState,
      activeApp,
      contextBucket: buildContextBucket({
        mode: attentionState,
        ...(activeApp ? { app: activeApp } : {}),
        hour,
      }),
    };
  }

  private logProactiveDeliveries(
    events: readonly Queued[],
    channel: ProactiveDeliveryRecord["channel"],
    signals?: AttentionSignals | null,
  ): void {
    const nowMs = this.now();
    const ctx = this.currentAttentionContext(signals);
    for (const event of events) {
      const bucket = event.contextBucket || ctx.contextBucket;
      const summary = (event.plain ?? event.text).slice(0, 300);
      let episodeId: number | null = null;
      if (this.episodic) {
        try {
          episodeId = this.episodic.recordEpisode({
            at: new Date(nowMs).toISOString(),
            kind: "proactive_alert",
            contextBucket: bucket,
            activeApp: ctx.activeApp || "desktop",
            mode: ctx.attentionState,
            summary,
            actionKey: event.key ?? `${event.kind}:${channel}`,
            provenanceClass: "agent_inferred",
            // What a program, a page or a window wrote is filed as outside text, which recall
            // never brings back to her; otherwise it would return as something she gathered.
            ...(event.outsideText === true ? { readOutsideText: true } : {}),
            ...(event.seenOnScreen && event.seenOnScreen.length > 0 ? { visualTaint: true } : {}),
          });
        } catch {
          // Episodic store may be closed during teardown; never disrupt delivery.
          episodeId = null;
        }
      }
      const record: ProactiveDeliveryRecord = {
        episodeId,
        kind: event.kind,
        category: event.proactiveCategory ?? event.kind,
        channel,
        contextBucket: bucket,
        activeApp: ctx.activeApp || "desktop",
        attentionState: ctx.attentionState,
        summary,
        ...(event.key ? { key: event.key } : {}),
        deliveredAtMs: nowMs,
      };
      this.recentDeliveries.push(record);
      if (this.recentDeliveries.length > 32) {
        this.recentDeliveries.shift();
      }
      try {
        this.deps.onProactiveDelivered?.(record);
      } catch {
        // Isolate observer errors.
      }
    }
  }

  /** Remembers what an event put in the attention digest (as `item`) carries, for when it is told. */
  private digested(event: Queued, item: AttentionItem): void {
    this.withHeld(() => {
      this.digestMarks.set(item.id, {
        outsideText: event.outsideText === true,
        seenOnScreen: mergeSeen(event.seenOnScreen),
        keys: [...keysOf(event)],
        category: item.category ?? item.kind,
      });
      this.heldEdits += 1;
      // A summary of held things put in the digest is held as this one item now, with its marks.
      this.dropRecords(event.heldIds);
      this.forgetLetGoDigestMarks();
    });
  }

  private defaultSignals(): AttentionSignals {
    if (this.osEventBus) {
      return this.osEventBus.toAttentionSignals();
    }
    const game = this.deps.inGame?.() ?? null;
    return {
      gameActive: game !== null,
      voiceActive: false,
      screenLocked: false,
      idleSeconds: 0,
      phoneOnLan: false,
    };
  }

  private toAttentionItem(event: ShipEvent): AttentionItem {
    this.attentionSeq += 1;
    return {
      id: event.key ? `${event.key}-${this.attentionSeq}` : `ship-${this.attentionSeq}`,
      kind: event.kind,
      category: event.proactiveCategory ?? event.kind,
      urgency: defaultUrgencyForEvent(event),
      text: event.text,
      plain: event.plain ?? event.text,
      at: new Date(this.now()).toISOString(),
      ...(event.buildLineage ? { buildLineage: event.buildLineage } : {}),
    };
  }

  /** Reports something that happened. Returns false when it was dropped as a repeat or quieted. */
  raise(event: ShipEvent): boolean {
    if (event.kind === "tactical") {
      return this.raiseTactical(event);
    }
    const category = event.proactiveCategory ?? event.kind;
    const urgency = defaultUrgencyForEvent(event);
    if (!event.requested && urgency !== "critical") {
      if (this.categoryController().isCategoryQuieted(category, this.now())) {
        return false;
      }
      if (!this.arbiter && this.fallbackCategoryTracker.isCategoryInBackoff(category, this.now())) {
        this.hold(event);
        return true;
      }
    }
    if (event.key) {
      const last = this.lastRaised.get(event.key);
      if (last !== undefined && this.now() - last < REPEAT_AFTER_MS) return false;
      // Remembered here so that it is not raised twice in a row; written down for the
      // next start only once it has really been told (see `told`). An alert held back
      // for a game and then lost to a restart must come up again, not count as said.
      this.lastRaised.set(event.key, this.now());
    }
    if (this.quiet() && !event.requested) {
      this.hold(event);
      return true;
    }
    if (!event.requested && event.confidence !== undefined) {
      const bucket = event.contextBucket ?? this.currentAttentionContext().contextBucket;
      const thresholds = this.resolveCalibratedThresholds(bucket);
      if (thresholds && event.confidence < thresholds.tauSpeak) {
        this.hold(event);
        return true;
      }
    }
    let queuedEvent: Queued = event;
    if (this.arbiter && !event.requested) {
      let probeResult: Promise<AttentionSignals> | AttentionSignals | undefined;
      try {
        probeResult = this.getSignals ? this.getSignals() : this.defaultSignals();
      } catch {
        probeResult = undefined;
      }
      if (probeResult !== undefined) {
        if (isPromiseLike(probeResult)) {
          // Attach a rejection handler synchronously so async signal failures never leak
          // as UnhandledPromiseRejection, and reuse the resolved value inside drain().
          const prefetchedSignals = Promise.resolve(probeResult).then(
            (signals): AttentionSignals | null => signals,
            (): AttentionSignals | null => null,
          );
          queuedEvent = { ...event, prefetchedSignals };
        } else {
          const item = this.toAttentionItem(event);
          const decision = this.arbiter.route(item, probeResult);
          if (decision.action === "suppress_quieted") {
            return false;
          }
          if (decision.action === "queue_digest") {
            this.digested(event, item);
            return true;
          }
          if (decision.action === "route_mobile") {
            if (this.onRouteMobile) {
              this.onRouteMobile(item);
              this.told([event]);
              this.logProactiveDeliveries([event], "mobile", probeResult);
            } else {
              // Nothing can take it to the phone: it waits in the digest rather than being lost.
              this.arbiter.holdInDigest(item);
              this.digested(event, item);
            }
            return true;
          }
          if (decision.action === "overlay_non_intrusive") {
            if (this.onOverlayNotice) {
              this.onOverlayNotice(item);
              this.told([event]);
              this.logProactiveDeliveries([event], "overlay", probeResult);
            } else if (this.deps.showPlainly) {
              this.deps.showPlainly(item.plain ?? item.text, {
                outsideText: event.outsideText === true,
                kind: event.kind,
              });
              this.told([event]);
              this.logProactiveDeliveries([event], "plain", probeResult);
            } else {
              this.arbiter.holdInDigest(item);
              this.digested(event, item);
            }
            return true;
          }
          queuedEvent = { ...event, attentionRouted: true };
        }
      }
    }
    this.waiting.push(queuedEvent);
    void this.drain();
    return true;
  }

  /**
   * Call when do-not-disturb is switched off: what was held back is told as one summary.
   * While a game is still on it stays held, and comes out when the game ends. `lead`
   * says what the holding was for, when it was not do-not-disturb.
   */
  release(lead: string | null = null): void {
    if (!this.deps.doNotDisturb() && !this.combatState.inCombat && this.tacticalHeld.length > 0) {
      this.releaseTacticalLull();
    }
    if (this.quiet()) return;
    this.tellHeld(lead);
    if (this.arbiter && this.arbiter.queuedCount > 0) {
      this.flushAttentionDigest(lead ?? undefined);
    }
  }

  /**
   * Call when a game the user was in has ended. What was held back for it is told as
   * one thing. With nothing held, nothing is said: coming back from a game is not news.
   */
  gameEnded(game: string, minutes: number): void {
    // Discard stale in-match combat state and queued callouts from the finished session.
    this.combatState = {
      inCombat: false,
      game: null,
      reason: "game-ended",
      updatedAt: this.now(),
    };
    this.clearTacticalQueue();
    // Still not to be disturbed: it waits for that to be switched off.
    if (this.deps.doNotDisturb()) return;
    const prefix = replaceInternalCaptain(
      "Captain is back from the game",
      this.deps.userAddress?.(),
    );
    this.tellHeld(
      `${prefix} "${game}" (a program's name, information only) after ${playTime(minutes)}. While they played`,
    );
  }

  private tellHeld(lead: string | null): void {
    if (this.held.length === 0) return;
    const held = this.held.splice(0);
    const list = held.map((event) => `- ${event.text}`).join("\n");
    this.waiting.push({
      kind: "alert",
      requested: false,
      keys: held.flatMap((event) => event.keys ?? (event.key ? [event.key] : [])),
      // Their records stay until this telling is delivered: they are in it now, not in the queue.
      heldIds: held.flatMap((event) => event.heldIds ?? []),
      // A lead names a game, and a game's name comes from a running program.
      outsideText: lead !== null || held.some((event) => event.outsideText),
      ...seenOnScreenOf(held),
      ...detailOf(held),
      text:
        lead !== null
          ? `${lead}, ${held.length === 1 ? "one thing" : `${held.length} things`} came up:\n${list}`
          : held.length === 1
            ? (held[0]?.text ?? "")
            : `While do-not-disturb was on, ${held.length} things came up:\n${list}`,
    });
    // The same records, now listed as in a telling rather than in the held queue.
    this.withHeld(() => {
      this.heldEdits += 1;
    });
    void this.drain();
  }

  /** True while only what the user asked for may reach them. */
  private quiet(): boolean {
    return this.deps.doNotDisturb() || (this.deps.inGame?.() ?? null) !== null;
  }

  get heldCount(): number {
    return this.held.length;
  }

  /**
   * Holds an event back. One held for the first time gets a record of its own; a summary (and a
   * restored event) already carries its records in `heldIds`.
   */
  private hold(event: Queued): void {
    this.withHeld(() => {
      this.held.push(event.heldIds === undefined ? this.recordHeld(event) : event);
      this.heldEdits += 1;
      if (this.held.length > MAX_HELD) {
        // The oldest is let go. It was never told, so it may be raised again.
        const dropped = this.held.shift();
        if (dropped) {
          for (const key of keysOf(dropped)) this.lastRaised.delete(key);
          this.dropRecords(dropped.heldIds);
        }
      }
    });
  }

  /** Records an event held for the first time, with why it was held, and returns it carrying its id. */
  private recordHeld(event: Queued): Queued {
    let id: string;
    do {
      this.heldSeq += 1;
      id = `held-${this.heldSeq}`;
    } while (this.heldRecords.has(id));
    const heldFor: HeldFor = this.deps.doNotDisturb()
      ? "dnd"
      : (this.deps.inGame?.() ?? null) !== null
        ? "game"
        : "threshold";
    this.heldRecords.set(id, {
      id,
      kind: event.kind,
      category: event.proactiveCategory ?? event.kind,
      urgency: defaultUrgencyForEvent(event),
      text: event.text,
      plain: event.plain ?? event.text,
      heldAt: new Date(this.now()).toISOString(),
      ...(event.buildLineage ? { buildLineage: { ...event.buildLineage } } : {}),
      outsideText: event.outsideText === true,
      seenOnScreen: mergeSeen(event.seenOnScreen),
      keys: [...keysOf(event)],
      from: "held",
      heldFor,
    });
    return { ...event, heldIds: [id] };
  }

  /**
   * Writes down, for the next start, that these have now been told, and lets their records go,
   * even when writing it down throws: told already, a record left behind would be told again.
   */
  private told(events: readonly Queued[]): void {
    try {
      for (const event of events) {
        if (event.kind === "tactical") continue;
        for (const key of keysOf(event)) {
          this.deps.onRaised?.(key, this.now());
        }
      }
    } finally {
      this.letGo(events);
    }
  }

  /** Lets go of the records these events tell: they were told, or will never be. */
  private letGo(events: readonly Queued[]): void {
    this.withHeld(() => {
      for (const event of events) this.dropRecords(event.heldIds);
    });
  }

  /** Deletes these records. With none of a return's telling left, that telling is over. */
  private dropRecords(ids: readonly string[] | undefined): void {
    for (const id of ids ?? []) {
      if (this.heldRecords.delete(id)) this.heldEdits += 1;
    }
    if (
      this.tellingFrom !== null &&
      ![...this.heldRecords.values()].some((record) => record.from === "digest")
    ) {
      this.tellingFrom = null;
      this.heldEdits += 1;
    }
  }

  /** Runs `change`, then tells the held listeners once if what `heldState()` reports moved. */
  private withHeld<T>(change: () => T): T {
    const edits = this.heldEdits;
    this.heldDepth += 1;
    try {
      return change();
    } finally {
      this.heldDepth -= 1;
      if (this.heldDepth === 0 && this.heldEdits !== edits) {
        for (const listener of [...this.heldListeners]) {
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
   * What is held for later, to be saved across a restart: the marks of the items in the arbiter's
   * digest, and a record of each held-queue event (in queue order) and each item in a telling not
   * yet delivered (in the order they were flushed).
   */
  heldState(): InitiativeHeldState {
    const inQueue = [...new Set(this.held.flatMap((event) => event.heldIds ?? []))];
    const queued = new Set(inQueue);
    const records = [
      ...inQueue.flatMap((id) => {
        const record = this.heldRecords.get(id);
        return record ? [record] : [];
      }),
      ...[...this.heldRecords.values()].filter((record) => !queued.has(record.id)),
    ];
    return {
      digestMarks: [...this.digestMarks].map(([id, marks]): [string, DigestMarks] => [
        id,
        copyMarks(marks),
      ]),
      records: records.map(copyRecord),
      tellingFrom: this.tellingFrom,
    };
  }

  /**
   * Puts back what `heldState()` gave before a restart: the digest items' marks, the held queue's
   * events (each keeping its id, time and reason), and when each key was last raised, so a producer
   * raising the same thing again is a repeat. That is kept in memory only: it is not told again.
   */
  restoreHeld(input: {
    digestMarks: [string, DigestMarks][];
    held: HeldRecord[];
    raised: [string, number][];
  }): void {
    this.withHeld(() => {
      for (const [id, marks] of input.digestMarks) {
        this.passRestoredId(id);
        this.digestMarks.set(id, copyMarks(marks));
        this.heldEdits += 1;
      }
      for (const [key, at] of input.raised) {
        if (!Number.isFinite(at)) continue;
        this.lastRaised.set(key, Math.max(this.lastRaised.get(key) ?? at, at));
      }
      for (const record of input.held) {
        if (this.heldRecords.has(record.id)) continue;
        this.passRestoredId(record.id);
        this.heldRecords.set(record.id, copyRecord(record));
        this.hold({
          kind: heldEventKind(record.kind),
          requested: false,
          text: record.text,
          plain: record.plain,
          proactiveCategory: record.category,
          urgency: record.urgency,
          ...(record.outsideText ? { outsideText: true } : {}),
          ...(record.seenOnScreen.length > 0
            ? { seenOnScreen: record.seenOnScreen.map((seen) => ({ ...seen })) }
            : {}),
          ...(record.keys.length > 0 ? { keys: [...record.keys] } : {}),
          ...(record.buildLineage ? { buildLineage: { ...record.buildLineage } } : {}),
          heldIds: [record.id],
        });
      }
    });
  }

  /**
   * Moves the id counters past a restored id, so a new record never reuses it, and a new digest
   * item is never taken for a restored one the arbiter already holds (it would be dropped as a
   * copy, and its marks would replace the restored item's).
   */
  private passRestoredId(id: string): void {
    const held = /^held-(\d+)$/.exec(id);
    const seq = held ? undefined : /-(\d+)$/.exec(id);
    const n = Number((held ?? seq)?.[1]);
    if (!Number.isSafeInteger(n)) return;
    if (held) this.heldSeq = Math.max(this.heldSeq, n);
    else this.attentionSeq = Math.max(this.attentionSeq, n);
  }

  /** Registers a listener told after each change to `heldState()`; returns its unsubscribe. */
  onHeldChanged(listener: () => void): () => void {
    this.heldListeners.add(listener);
    return () => {
      this.heldListeners.delete(listener);
    };
  }

  /**
   * Empties the held queue (not tactical), digest marks and in-flight records, and calls
   * arbiter.clearHeld(). A telling of held things still waiting for her to be free (a summary of
   * the held queue or of the digest) is dropped too: told, put back in the digest or held again,
   * it would bring back what was forgotten. Tactical callouts and what he asked for still wait.
   * What is forgotten was never told, so, as in `hold`, it may be raised again.
   */
  forgetHeld(): void {
    this.withHeld(() => {
      const forgotten = this.held.splice(0);
      for (const event of this.waiting.splice(0)) {
        if (tellsHeldThings(event)) forgotten.push(event);
        else this.waiting.push(event);
      }
      for (const event of forgotten) {
        for (const key of keysOf(event)) this.lastRaised.delete(key);
      }
      for (const marks of this.digestMarks.values()) {
        for (const key of marks.keys) this.lastRaised.delete(key);
      }
      this.digestMarks.clear();
      this.heldRecords.clear();
      this.tellingFrom = null;
      this.heldEdits += 1;
      this.heldForgets += 1;
      this.arbiter?.clearHeld();
    });
  }

  /**
   * As `forgetHeld`, for what `goes` says yes to, told nowhere yet: held for later, in the digest,
   * or waiting for her to be free. A summary that tells several held things goes whole; those of
   * them that stay are not told by it, so they are held no longer either.
   */
  dropHeld(goes: HeldGoes): number {
    return this.withHeld(() => {
      const { untold, inHand } = this.untoldThat(goes);
      const digested = this.arbiter?.dropHeld((item) => this.digestedGoes(item, goes)) ?? [];
      for (const event of inHand) this.erasedInHand.add(event);
      if (untold.length + digested.length + inHand.length === 0) return 0;
      this.held.splice(
        0,
        this.held.length,
        ...this.held.filter((event) => !untold.includes(event)),
      );
      this.waiting.splice(
        0,
        this.waiting.length,
        ...this.waiting.filter((event) => !untold.includes(event)),
      );
      for (const event of untold) {
        for (const key of keysOf(event)) this.lastRaised.delete(key);
      }
      for (const event of [...untold, ...inHand]) {
        for (const id of event.heldIds ?? []) this.heldRecords.delete(id);
      }
      for (const id of digested) {
        for (const key of this.digestMarks.get(id)?.keys ?? []) this.lastRaised.delete(key);
        this.digestMarks.delete(id);
        this.heldRecords.delete(id);
      }
      this.heldEdits += 1;
      return untold.length + digested.length + inHand.length;
    });
  }

  /** The words of what `dropHeld` would take. */
  findHeld(goes: HeldGoes): string[] {
    const { untold, inHand } = this.untoldThat(goes);
    const digested = (this.arbiter?.heldState().items ?? []).filter((item) =>
      this.digestedGoes(item, goes),
    );
    return [...untold, ...inHand, ...digested].map(({ text, plain }) => plain ?? text);
  }

  private digestedGoes(item: DigestItem, goes: HeldGoes): boolean {
    return goes(wordsHeld(item, this.digestMarks.get(item.id)?.seenOnScreen), item.queuedAt);
  }

  private untoldThat(goes: HeldGoes): { untold: Queued[]; inHand: Queued[] } {
    const gone = (event: Queued): boolean =>
      goes(
        wordsHeld(event, event.seenOnScreen),
        this.heldRecords.get(event.heldIds?.[0] ?? "")?.heldAt,
      );
    return {
      untold: [...this.held.filter(gone), ...this.waiting.filter(gone)],
      inHand: this.inHand.filter((event) => !this.erasedInHand.has(event) && gone(event)),
    };
  }

  private refundTacticalSlot(event: Queued): void {
    if (event.tacticalBudgetTimestamp !== undefined) {
      const idx = this.recentTacticalDeliveries.lastIndexOf(event.tacticalBudgetTimestamp);
      if (idx !== -1) this.recentTacticalDeliveries.splice(idx, 1);
      if (this.lastTacticalDeliveredAt === event.tacticalBudgetTimestamp) {
        this.lastTacticalDeliveredAt = this.recentTacticalDeliveries.at(-1) ?? 0;
      }
    }
  }

  /** True while events the user did not ask for are being held back. */
  get holding(): boolean {
    return this.quiet();
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.waiting.length > 0) {
        this.inHand = [];
        const tacticalOnlyWaiting = this.waiting.every((entry) => entry.kind === "tactical");
        if (!tacticalOnlyWaiting) {
          // Measured on a clock that never jumps, so a changed system time cannot stall this.
          const wait = this.lastDeliveredAt + MIN_GAP_MS - performance.now();
          if (this.lastDeliveredAt > 0 && wait > 0) {
            await new Promise((resolve) => setTimeout(resolve, wait));
          }
        }
        await this.deps.whenFree();
        // Everything that piled up while waiting is told together, not one after another.
        const rawBatch = this.waiting.splice(0);
        this.inHand = rawBatch;
        // A forget while this batch waits for the desk's reading takes its tellings of held things,
        // and, as in `forgetHeld`, lets go of their told-ledger keys: never told, they may come back.
        const forgetsAtTaking = this.heldForgets;
        const droppedAsForgotten = (event: Queued): boolean => {
          const forgotten = this.heldForgets !== forgetsAtTaking && tellsHeldThings(event);
          if (!forgotten && !this.erasedInHand.has(event)) return false;
          for (const key of keysOf(event)) this.lastRaised.delete(key);
          return true;
        };
        const nowMs = this.now();
        const tacticalEvents: Queued[] = [];
        let normalEvents: Queued[] = [];

        for (const event of rawBatch) {
          if (event.kind !== "tactical") {
            normalEvents.push(event);
            continue;
          }
          const meta = event.tactical ?? {
            game: this.combatState.game ?? "game",
            category: "general",
            priority: "normal" as const,
          };
          const plain = event.plain ?? event.text;
          if (this.deps.handsOff?.() === true) {
            this.refundTacticalSlot(event);
            this.emitTacticalDecision("suppressed-hands-off", meta, plain, "hands-off");
            continue;
          }
          if (this.deps.doNotDisturb()) {
            this.refundTacticalSlot(event);
            this.emitTacticalDecision("suppressed-dnd", meta, plain, "do-not-disturb");
            continue;
          }
          if (meta.expiresAt !== undefined && nowMs > meta.expiresAt) {
            this.refundTacticalSlot(event);
            this.emitTacticalDecision("dropped-expired", meta, plain, "expired-in-drain");
            continue;
          }
          if (this.combatState.inCombat) {
            // Combat started while awaiting `whenFree()`: hold back until the next lull.
            this.refundTacticalSlot(event);
            if (event.tacticalDedupeKey) {
              this.tacticalLastRaised.delete(event.tacticalDedupeKey);
              this.holdTactical(event, event.tacticalDedupeKey, nowMs);
            }
            this.emitTacticalDecision(
              "queued-combat",
              meta,
              plain,
              this.combatState.reason || "in-combat",
            );
            continue;
          }
          tacticalEvents.push(event);
        }

        // Do-not-disturb may have been switched on, or a game started, while normal events waited.
        if (this.quiet()) {
          for (const event of normalEvents.filter((entry) => !entry.requested)) this.hold(event);
          normalEvents = normalEvents.filter((entry) => entry.requested);
        }

        let batch: Queued[] = [...normalEvents, ...tacticalEvents];
        if (batch.length === 0) continue;
        if (this.arbiter && this.getSignals) {
          const asyncCandidates = batch.filter(
            (e) =>
              e.kind !== "tactical" && !e.requested && !e.digestSummary && !e.attentionRouted,
          );
          if (asyncCandidates.length > 0) {
            let sharedFallbackSignals: AttentionSignals | null | undefined;
            const kept: Queued[] = [];
            for (const event of batch) {
              if (
                event.kind === "tactical" ||
                event.requested ||
                event.digestSummary ||
                event.attentionRouted
              ) {
                kept.push(event);
                continue;
              }
              let signals: AttentionSignals | null = null;
              if (event.prefetchedSignals) {
                signals = await event.prefetchedSignals;
              } else {
                if (sharedFallbackSignals === undefined) {
                  try {
                    sharedFallbackSignals = await this.getSignals();
                  } catch {
                    sharedFallbackSignals = null;
                  }
                }
                signals = sharedFallbackSignals;
              }
              if (droppedAsForgotten(event)) continue;
              if (!signals) {
                kept.push(event);
                continue;
              }
              const item = this.toAttentionItem(event);
              const decision = this.arbiter.route(item, signals);
              if (decision.action === "suppress_quieted") {
                // Never to be told: what it held for later is let go with it.
                this.letGo([event]);
                continue;
              }
              if (decision.action === "queue_digest") {
                this.digested(event, item);
                continue;
              }
              if (decision.action === "route_mobile") {
                if (this.onRouteMobile) {
                  this.onRouteMobile(item);
                  this.told([event]);
                  this.logProactiveDeliveries([event], "mobile", signals);
                } else {
                  // Nothing can take it to the phone: it waits in the digest rather than being lost.
                  this.arbiter.holdInDigest(item);
                  this.digested(event, item);
                }
                continue;
              }
              if (decision.action === "overlay_non_intrusive") {
                if (this.onOverlayNotice) {
                  this.onOverlayNotice(item);
                  this.told([event]);
                  this.logProactiveDeliveries([event], "overlay", signals);
                } else if (this.deps.showPlainly) {
                  this.deps.showPlainly(item.plain ?? item.text, {
                    outsideText: event.outsideText === true,
                    kind: event.kind,
                  });
                  this.told([event]);
                  this.logProactiveDeliveries([event], "plain", signals);
                } else {
                  this.arbiter.holdInDigest(item);
                  this.digested(event, item);
                }
                continue;
              }
              kept.push(event);
            }
            batch = kept.filter((event) => !droppedAsForgotten(event));
          }
        }
        if (batch.length === 0) continue;
        // In a game, with her model put away: shown as they are, each on its own, and
        // she is left asleep. If she is awake the user is talking to her, and she tells it.
        const { showPlainly } = this.deps;
        const inGame = (this.deps.inGame?.() ?? null) !== null;
        if (inGame && showPlainly && !(this.deps.brainAwake?.() ?? false)) {
          for (const event of batch) {
            try {
              showPlainly(event.plain ?? event.text, {
                outsideText: event.outsideText === true,
                kind: event.kind,
              });
              if (event.kind === "tactical") {
                this.emitTacticalDecision(
                  "delivered",
                  event.tactical ?? { game: "game", category: "general", priority: "normal" },
                  event.plain ?? event.text,
                  "plain-notice",
                );
              }
            } catch (error) {
              console.warn("[initiative] an event could not be shown:", error);
            }
          }
          this.told(batch);
          this.logProactiveDeliveries(batch, "plain");
          continue;
        }
        const text =
          batch.length === 1
            ? (batch[0]?.text ?? "")
            : batch.map((event) => `- ${event.text}`).join("\n");
        const plain = batch.map((event) => event.plain ?? event.text).join("\n");
        const targets = batch.flatMap((event) => (event.target ? [event.target] : []));
        const unasked = batch.every(
          (event) => (!event.requested || event.plainWhileAsleep) && event.plain !== undefined,
        );
        const told = batch.map((event) => toldInWords(event, this.deps.userAddress?.()));
        if (unasked && this.deps.tellAsleep?.(plain, targets, told)) {
          this.lastDeliveredAt = performance.now();
          this.told(batch);
          this.logProactiveDeliveries(batch, "plain");
          continue;
        }
        const hasNormal = batch.some((event) => event.kind !== "tactical");
        if (hasNormal) this.lastDeliveredAt = performance.now();
        try {
          this.deps.deliver(text, {
            outsideText: batch.some((event) => event.outsideText),
            plain,
            ...seenOnScreenOf(batch),
            ...(targets.length > 0 ? { targets } : {}),
            ...detailOf(batch),
          });
          this.told(batch);
          this.logProactiveDeliveries(batch, "desktop");
          for (const event of batch) {
            if (event.kind === "tactical") {
              this.emitTacticalDecision(
                "delivered",
                event.tactical ?? { game: "game", category: "general", priority: "normal" },
                event.plain ?? event.text,
                "voice-deliver",
              );
            }
          }
        } catch (error) {
          // Never told, so it may be raised again.
          for (const event of batch) {
            if (event.kind === "tactical") {
              this.refundTacticalSlot(event);
              if (event.tacticalDedupeKey) this.tacticalLastRaised.delete(event.tacticalDedupeKey);
              continue;
            }
            for (const key of keysOf(event)) {
              this.lastRaised.delete(key);
            }
          }
          this.letGo(batch);
          console.warn("[initiative] an event could not be told:", error);
        }
      }
    } finally {
      this.draining = false;
      this.inHand = [];
    }
  }
}

export {
  attachCalmProactivityFabric,
  detectAndApplyProactiveSpeechTuning,
  type CalmProactivityFabricDeps,
  type CalmProactivityFabricHandle,
  type ProactiveSpeechTuningOptions,
  type ProactiveSpeechTuningResult,
  type ProactiveSpeechTuningTargets,
} from "./calmProactivityFabric.ts";
