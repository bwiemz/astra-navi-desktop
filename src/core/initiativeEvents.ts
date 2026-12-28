/** The things she may bring up by herself: what they carry, how urgent they are, and what is kept of those held for later. */
import type { AttentionSignals, BuildLineage, UrgencyTier } from "./attention.ts";
import type { VisualCaptureTarget } from "./riskRules.ts";
import type { DetailItem } from "../shared/ipc.ts";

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
  /** When he asked for it in the talk (ms): the report goes with the message that asked. */
  askedAtMs?: number;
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

/** An event in the queue. One made of several held ones carries all their keys. */
export type Queued = ShipEvent & {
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

export function heldEventKind(kind: string): (typeof HELD_EVENT_KINDS)[number] {
  return HELD_EVENT_KINDS.find((known) => known === kind) ?? "alert";
}

/**
 * A telling of held things (a summary of the held queue or of the digest) that he did not ask for
 * and that is not a tactical callout: what `forgetHeld` takes away with what it forgets.
 */
export function tellsHeldThings(event: Queued): boolean {
  const tellsHeld = event.heldIds !== undefined || event.digestSummary === true;
  return tellsHeld && event.kind !== "tactical" && !event.requested;
}

/** The told-ledger keys an event carries. */
export function keysOf(event: Queued): string[] {
  return event.keys ?? (event.key ? [event.key] : []);
}

export function copyMarks(marks: DigestMarks): DigestMarks {
  return {
    outsideText: marks.outsideText,
    seenOnScreen: marks.seenOnScreen.map((seen) => ({ ...seen })),
    keys: [...marks.keys],
    category: marks.category,
  };
}

export function copyRecord(record: HeldRecord): HeldRecord {
  return {
    ...record,
    seenOnScreen: record.seenOnScreen.map((seen) => ({ ...seen })),
    keys: [...record.keys],
    ...(record.buildLineage ? { buildLineage: { ...record.buildLineage } } : {}),
  };
}

export function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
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
export function mergeSeen(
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
export function seenOnScreenOf(events: readonly ShipEvent[]): {
  seenOnScreen?: readonly VisualCaptureTarget[];
} {
  const seen = mergeSeen(...events.map((event) => event.seenOnScreen));
  return seen.length > 0 ? { seenOnScreen: seen } : {};
}

/** Every event's card items, in order, so events told together keep them all (8B-3b). */
export function detailOf(events: readonly ShipEvent[]): { detail?: DetailItem[] } {
  const detail = events.flatMap((event) => event.detail ?? []);
  return detail.length > 0 ? { detail } : {};
}

export function defaultUrgencyForEvent(event: ShipEvent): UrgencyTier {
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
