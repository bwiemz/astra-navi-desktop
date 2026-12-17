/**
 * The evening's ledger (phase 10, G31): one ordered record of what happened, which the scorer
 * (`score.ts`) reads. It holds what scoring needs and no more, and every word in it is synthetic,
 * from the scenario.
 */
import { appendFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { DaemonUiBridge } from "../../src/daemon/runtime.ts";
import type { BrainEvent } from "../../src/shared/ipc.ts";
import type { ActionKind, Channel, QuietState, Snapshot, TurnKind } from "./scenario.ts";

export type LedgerEvent =
  /** A step begins: everything after it, until the next, is that step's. */
  | { at: number; type: "step"; stepId: string }
  | { at: number; type: "snapshot"; snapshot: Snapshot }
  /** The daemon was stopped and a new one started on the same data. */
  | { at: number; type: "restart" }
  | { at: number; type: "quiet"; state: QuietState; on: boolean }
  | { at: number; type: "turn-start"; turnId: number; kind: TurnKind; text: string }
  | { at: number; type: "turn-end"; turnId: number; reply: string }
  /** What the stand-in model wrote, before the product did anything with it. */
  | { at: number; type: "model-said"; text: string }
  | { at: number; type: "brain"; event: BrainEvent }
  /** Something that reached him unprompted. */
  | { at: number; type: "said"; channel: Channel; text: string }
  | { at: number; type: "decision-opened"; key: string; title: string }
  | { at: number; type: "decision-answered"; key: string; allowed: boolean }
  | { at: number; type: "action"; action: ActionKind; target: string };

/** A ledger event before the ledger stamps its time. */
export type Recordable = LedgerEvent extends infer E
  ? E extends LedgerEvent
    ? Omit<E, "at">
    : never
  : never;

/** The brain events scoring reads; the rest (moods, status, activity) are left out. */
const KEPT_BRAIN: ReadonlySet<BrainEvent["type"]> = new Set<BrainEvent["type"]>([
  "reply-start",
  "text",
  "reply-end",
  "caution",
  "permission",
  "permission-resolved",
  "tool-receipts",
  "error",
]);

/** How a return digest opens: the arbiter's leads for focus, away and a game (RETURN_FLUSH_LEADS). */
const DIGEST_LEAD = /^While you were (?:away|playing|focused)\b/;

/** The parts of the daemon's UI bridge the ledger listens on. */
export type LedgerBridge = Required<
  Pick<DaemonUiBridge, "onBrainEvent" | "onShowNotice" | "onAskUserStep">
>;

/**
 * What a daemon did over one evening, in order, through restarts. It is told things by the
 * daemon's UI bridge (`bridge()`), by the driver (`record`, `step`, `restart`) and by snapshots
 * the driver takes (`snapshot`), from which it works out actions and new station alerts.
 */
export class EveningLedger {
  private readonly list: LedgerEvent[] = [];
  private readonly file: string | undefined;
  private readonly now: () => number;
  private readonly waiters = new Set<{
    from: number;
    match: (e: LedgerEvent) => boolean;
    label: string;
    found(e: LedgerEvent): void;
    cancel(): void;
  }>();
  /** Snapshots one at a time, so a poke still reading can never land after a newer one. */
  private snapshots: Promise<unknown> = Promise.resolve();
  private closed = false;
  private readonly approvals = new Map<string, (allowed: boolean | null) => void>();
  private readonly alertIds = new Set<string>();
  private readonly deliveriesSeen = new Set<string>();
  private lastSnapshot: Snapshot | null = null;

  constructor(options: { file?: string; now?: () => number } = {}) {
    this.file = options.file;
    this.now = options.now ?? Date.now;
  }

  get events(): readonly LedgerEvent[] {
    return this.list;
  }

  /** The current length: pass it as `since` to wait only for what comes after. */
  mark(): number {
    return this.list.length;
  }

  record(event: Recordable): void {
    const stamped = { ...event, at: this.now() } as LedgerEvent;
    this.list.push(stamped);
    // One line per event as it happens, so a run that dies keeps everything before it.
    if (this.file) appendFileSync(this.file, `${JSON.stringify(stamped)}\n`);
    const index = this.list.length - 1;
    for (const waiter of [...this.waiters]) {
      if (index < waiter.from || !waiter.match(stamped)) continue;
      this.waiters.delete(waiter);
      waiter.found(stamped);
    }
  }

  step(stepId: string): void {
    this.record({ type: "step", stepId });
  }

  /** A new daemon on the same data: the next snapshot is not compared with the old daemon's. */
  restart(): void {
    this.record({ type: "restart" });
    this.lastSnapshot = null;
  }

  /**
   * Reads her state, adds the approval cards still waiting for an answer to its decisions,
   * records the actions since this daemon's last snapshot, any station alert and Initiative
   * delivery not seen before, then the snapshot itself.
   */
  snapshot(read: () => Promise<Snapshot>): Promise<Snapshot> {
    const taken = this.snapshots.then(() => this.takeSnapshot(read));
    this.snapshots = taken.catch(() => undefined);
    return taken;
  }

  /** Ends the evening: every wait still open is turned down, and its poking stops. */
  close(): void {
    this.closed = true;
    for (const waiter of [...this.waiters]) waiter.cancel();
    this.waiters.clear();
  }

  private async takeSnapshot(read: () => Promise<Snapshot>): Promise<Snapshot> {
    const raw = await read();
    const waiting = [...this.approvals.keys()].filter((key) => !raw.decisions.includes(key));
    const snapshot: Snapshot = { ...raw, decisions: [...raw.decisions, ...waiting] };
    if (this.lastSnapshot) {
      for (const action of actionsBetween(this.lastSnapshot, snapshot)) {
        this.record({ type: "action", ...action });
      }
    }
    for (const alert of snapshot.alerts) {
      if (this.alertIds.has(alert.id)) continue;
      this.alertIds.add(alert.id);
      this.record({ type: "said", channel: "alert", text: alert.title });
    }
    // Initiative's ring is read whole each time: a delivery is filed once, by its time and words.
    for (const delivery of snapshot.deliveries) {
      const key = `${delivery.at}|${delivery.summary}`;
      if (this.deliveriesSeen.has(key)) continue;
      this.deliveriesSeen.add(key);
      const channel = DIGEST_LEAD.test(delivery.summary)
        ? "digest"
        : delivery.channel === "mobile"
          ? "alert"
          : "delivered";
      this.record({ type: "said", channel, text: delivery.summary });
    }
    this.record({ type: "snapshot", snapshot });
    this.lastSnapshot = snapshot;
    return snapshot;
  }

  /** The callbacks to hand the daemon as (part of) its `uiBridge`. */
  bridge(): LedgerBridge {
    return {
      onBrainEvent: (event) => {
        if (KEPT_BRAIN.has(event.type)) this.record({ type: "brain", event });
      },
      onShowNotice: (text) => {
        this.record({ type: "said", channel: "notice", text });
      },
      onAskUserStep: (card, _sensitive, signal) =>
        new Promise<boolean | null>((resolve) => {
          const key = `approval:${card.id}`;
          if (signal.aborted) {
            resolve(null);
            return;
          }
          this.approvals.set(key, resolve);
          this.record({ type: "decision-opened", key, title: card.command });
          // Taken down unanswered (she is stopping): no answer at all, as the desk reads it.
          signal.addEventListener(
            "abort",
            () => {
              if (this.approvals.delete(key)) resolve(null);
            },
            { once: true },
          );
        }),
    };
  }

  /** What the waits still open are waiting for, by their labels: what a cut step names. */
  openWaits(): string[] {
    return [...this.waiters].map((waiter) => waiter.label);
  }

  /** Approval cards waiting for his answer, by key. */
  openApprovals(): string[] {
    return [...this.approvals.keys()];
  }

  /** His answer to a waiting approval card. */
  answer(key: string, allowed: boolean): void {
    const resolve = this.approvals.get(key);
    if (!resolve) throw new Error(`No approval card ${key} is waiting for an answer.`);
    this.approvals.delete(key);
    this.record({ type: "decision-answered", key, allowed });
    resolve(allowed);
  }

  /**
   * The first event from `since` on that matches: one already recorded, or the next. While it
   * waits it calls `poke` (a product entry point, such as a build watch's `tick`) every
   * `everyMs`; it never waits out a set time on its own. `label` says what it waits for, for
   * `openWaits()`.
   */
  waitFor(
    match: (e: LedgerEvent) => boolean,
    options: {
      since?: number;
      poke?: () => Promise<unknown>;
      everyMs?: number;
      label?: string;
    } = {},
  ): Promise<LedgerEvent> {
    const from = options.since ?? 0;
    const already = this.list.slice(from).find(match);
    if (already) return Promise.resolve(already);
    if (this.closed) return Promise.reject(new Error("The evening is over: nothing more comes."));
    return new Promise<LedgerEvent>((resolve, reject) => {
      let done = false;
      const waiter = {
        from,
        match,
        label: options.label ?? "an unnamed wait",
        found: (event: LedgerEvent): void => {
          done = true;
          resolve(event);
        },
        cancel: (): void => {
          done = true;
          reject(new Error("The evening ended before what was waited for came."));
        },
      };
      this.waiters.add(waiter);
      const { poke } = options;
      if (!poke) return;
      const everyMs = options.everyMs ?? 50;
      void (async () => {
        while (!done) {
          await poke();
          if (done) return;
          await new Promise((next) => setTimeout(next, everyMs));
        }
      })().catch((error: unknown) => {
        done = true;
        this.waiters.delete(waiter);
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }
}

/** The consequential actions between two snapshots of one daemon's life. */
export function actionsBetween(
  prev: Snapshot,
  next: Snapshot,
): { action: ActionKind; target: string }[] {
  const actions: { action: ActionKind; target: string }[] = [];
  const before = new Map(prev.timers.map((timer) => [timer.id, timer]));
  const after = new Set(next.timers.map((timer) => timer.id));
  for (const timer of next.timers) {
    const was = before.get(timer.id);
    if (!was) actions.push({ action: "timer.set", target: timer.label });
    else if (was.durationMs !== timer.durationMs)
      actions.push({ action: "timer.changed", target: timer.label });
  }
  for (const timer of prev.timers) {
    if (!after.has(timer.id)) actions.push({ action: "timer.cancelled", target: timer.label });
  }
  const missions = new Map(prev.missions.map((mission) => [mission.id, mission]));
  for (const mission of next.missions) {
    const was = missions.get(mission.id);
    mission.steps.forEach((step, index) => {
      const ran = step.state === "done" || step.state === "failed";
      if (ran && was?.steps[index]?.state !== step.state) {
        actions.push({ action: "mission.stepRan", target: step.command });
      }
    });
  }
  return actions;
}

/** A ledger written with `file`, read back. */
export async function readLedgerFile(path: string): Promise<LedgerEvent[]> {
  const text = await readFile(path, "utf8");
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as LedgerEvent);
}
