import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AttentionArbiter,
  lineageKey,
  type ArbiterHeldState,
  type AttentionItem,
  type AttentionSignals,
  type AutoFlushDigestEvent,
  type BuildLineage,
  type DigestItem,
} from "../src/core/attention.ts";
import { GameWatch } from "../src/core/gameWatch.ts";
import type { DesktopIdle } from "../src/core/idleCheck.ts";
import { OsContextEventBus } from "../src/core/osEventBus.ts";

const known = { gameKnown: true, lockKnown: true } as const;
const IDLE: AttentionSignals = {
  gameActive: false,
  voiceActive: false,
  screenLocked: false,
  idleSeconds: 0,
  phoneOnLan: false,
};
const AWAY: AttentionSignals = { ...IDLE, screenLocked: true };
const GAMING: AttentionSignals = { ...IDLE, gameActive: true };

const LINEAGE: BuildLineage = {
  workspace: "/home/user/app",
  branch: "main",
  target: "app",
  run: "run-1",
  outcome: "failed",
  sequence: 3,
};

const desktopIdleOnly = (): Promise<DesktopIdle> =>
  Promise.resolve({ idleMs: 0, signal: "desktop" });

function digestible(id: string, text: string, buildLineage?: BuildLineage): AttentionItem {
  return {
    id,
    kind: buildLineage ? "build_result" : "agenda",
    urgency: "digestible",
    text,
    ...(buildLineage ? { buildLineage } : {}),
  };
}

function restored(id: string, text = `Update ${id}.`): Omit<DigestItem, "stale"> {
  return {
    id,
    kind: "agenda",
    urgency: "digestible",
    text,
    plain: text,
    queuedAt: "2026-12-15T09:00:00.000Z",
  };
}

function held(
  items: Omit<DigestItem, "stale">[],
  rest: Partial<Omit<ArbiterHeldState, "items">> = {},
): Parameters<AttentionArbiter["restoreHeld"]>[0] {
  return { baseline: null, returnFrom: null, lineages: [], ...rest, items };
}

function arbiterWithEvents(): { arbiter: AttentionArbiter; events: AutoFlushDigestEvent[] } {
  const arbiter = new AttentionArbiter({ focusFlushDelayMs: 15_000 });
  const events: AutoFlushDigestEvent[] = [];
  arbiter.onAutoFlush((event) => events.push(event));
  return { arbiter, events };
}

describe("what the arbiter holds survives a restart (G44)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("heldState round-trips into a fresh arbiter", () => {
    const before = new AttentionArbiter({ focusFlushDelayMs: 15_000 });
    before.route(digestible("build-1", "The app build failed.", LINEAGE), AWAY);
    before.route(digestible("agenda-1", "Standup moved to 10."), AWAY);
    const state = before.heldState();
    expect(state.baseline).toBe("away_from_desk");
    expect(state.lineages).toHaveLength(1);

    const after = new AttentionArbiter({ focusFlushDelayMs: 15_000 });
    expect(after.restoreHeld(state)).toEqual(["build-1", "agenda-1"]);
    expect(after.queuedDigest()).toEqual(before.queuedDigest());
    expect(after.heldState()).toEqual(state);

    // Initiative gives every event a fresh id: the same result sent again is not news.
    const resend = after.route(
      digestible("build-1-again", "The app build failed, sent again.", LINEAGE),
      AWAY,
    );
    expect(resend.suppressedReason).toBe("stale_result");
    const { summary } = after.flushDigest();
    expect(summary).not.toContain("sent again");
    expect(summary).toContain("- The app build failed.");
    expect(summary).toContain("- Standup moved to 10.");
  });

  it("restoreHeld keeps a baseline and newer lineages already known, and returns the ids still queued", () => {
    const arbiter = new AttentionArbiter({ focusFlushDelayMs: 15_000, maxDigest: 2 });
    arbiter.observeSignals({ ...AWAY, ...known });
    arbiter.noteBuildResult({ ...LINEAGE, sequence: 5 }, "build-5");
    const key = lineageKey(LINEAGE) ?? "";
    expect(key).not.toBe("");

    const kept = arbiter.restoreHeld({
      baseline: "deep_focus",
      returnFrom: null,
      lineages: [[key, { sequence: 3, outcome: "failed", id: "build-3" }]],
      items: [restored("r1"), restored("r2"), restored("r3"), restored("r2")],
    });
    expect(kept).toEqual(["r2", "r3"]);
    expect(arbiter.heldState().baseline).toBe("away_from_desk");
    expect(arbiter.heldState().lineages).toEqual([
      [key, { sequence: 5, outcome: "failed", id: "build-5" }],
    ]);

    // Live items push the restored ones out of the digest, and the gate lets go of them.
    arbiter.route(digestible("live-1", "Live one."), AWAY);
    arbiter.route(digestible("live-2", "Live two."), AWAY);
    expect(arbiter.observeSignals(IDLE).autoFlushScheduled).toBe(true);
  });

  it("restoring never flushes and never arms", () => {
    const { arbiter, events } = arbiterWithEvents();
    const kept = arbiter.restoreHeld(
      held([restored("r1")], { baseline: "idle_at_desk", returnFrom: "away_from_desk" }),
    );
    expect(kept).toEqual(["r1"]);
    expect(arbiter.hasPendingAutoFlush()).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(events).toHaveLength(0);
    expect(arbiter.queuedCount).toBe(1);
  });

  it("a restored baseline makes the next known idle a return", () => {
    const { arbiter, events } = arbiterWithEvents();
    arbiter.restoreHeld(
      held([restored("r1", "The app build failed.")], { baseline: "away_from_desk" }),
    );
    expect(arbiter.observeSignals({ ...IDLE, ...known }).autoFlushScheduled).toBe(true);
    vi.advanceTimersByTime(14_999);
    expect(events).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(events).toHaveLength(1);
    expect(events[0]?.fromState).toBe("away_from_desk");
    expect(events[0]?.summary.startsWith("While you were away: ")).toBe(true);
    expect(events[0]?.summary).toContain("- The app build failed.");
  });

  it("a restored returnFrom tells 15 s after the first known idle", () => {
    const { arbiter, events } = arbiterWithEvents();
    arbiter.restoreHeld(
      held([restored("r1")], { baseline: "idle_at_desk", returnFrom: "away_from_desk" }),
    );
    expect(arbiter.observeSignals({ ...IDLE, ...known }).autoFlushScheduled).toBe(true);
    vi.advanceTimersByTime(15_000);
    expect(events).toHaveLength(1);
    expect(events[0]?.fromState).toBe("away_from_desk");
    expect(events[0]?.summary.startsWith("While you were away: ")).toBe(true);
  });

  it("an idle observation without known readings arms nothing and cancels an armed flush", () => {
    const { arbiter, events } = arbiterWithEvents();
    arbiter.restoreHeld(held([restored("r1")], { baseline: "away_from_desk" }));

    const unknownGame = arbiter.observeSignals({ ...IDLE, gameKnown: false, lockKnown: true });
    expect(unknownGame.autoFlushScheduled).toBe(false);
    expect(arbiter.hasPendingAutoFlush()).toBe(false);
    expect(arbiter.currentState()).toBe("idle_at_desk");
    expect(arbiter.heldState().baseline).toBe("away_from_desk");

    expect(arbiter.observeSignals({ ...IDLE, ...known }).autoFlushScheduled).toBe(true);
    vi.advanceTimersByTime(5_000);
    // Readings missing altogether are not known either.
    expect(arbiter.observeSignals(IDLE).autoFlushScheduled).toBe(false);
    expect(arbiter.hasPendingAutoFlush()).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(events).toHaveLength(0);

    expect(arbiter.observeSignals({ ...IDLE, ...known }).autoFlushScheduled).toBe(true);
    vi.advanceTimersByTime(15_000);
    expect(events).toHaveLength(1);
    expect(events[0]?.fromState).toBe("away_from_desk");
  });

  it("a flush armed before a restore waits for a known reading", () => {
    const { arbiter, events } = arbiterWithEvents();
    arbiter.route(digestible("live-1", "Live one."), AWAY);
    expect(arbiter.observeSignals(IDLE).autoFlushScheduled).toBe(true);
    arbiter.restoreHeld(held([restored("r1")]));
    vi.advanceTimersByTime(15_000);
    expect(events).toHaveLength(0);
    expect(arbiter.heldState().returnFrom).toBe("away_from_desk");

    expect(arbiter.observeSignals({ ...IDLE, ...known }).autoFlushScheduled).toBe(true);
    vi.advanceTimersByTime(15_000);
    expect(events).toHaveLength(1);
    expect(events[0]?.count).toBe(2);
  });

  it("without restored items an unknown idle flushes as today", () => {
    const { arbiter, events } = arbiterWithEvents();
    arbiter.observeSignals(AWAY);
    arbiter.route(digestible("live-1", "Live one."), AWAY);
    const idle = arbiter.observeSignals({ ...IDLE, gameKnown: false, lockKnown: false });
    expect(idle.autoFlushScheduled).toBe(true);
    vi.advanceTimersByTime(15_000);
    expect(events).toHaveLength(1);
    expect(events[0]?.fromState).toBe("away_from_desk");
  });

  it("restored ids leave the gate once flushed", () => {
    const { arbiter, events } = arbiterWithEvents();
    arbiter.restoreHeld(held([restored("r1")], { baseline: "away_from_desk" }));
    arbiter.observeSignals({ ...IDLE, ...known });
    vi.advanceTimersByTime(15_000);
    expect(events).toHaveLength(1);

    arbiter.observeSignals(AWAY);
    arbiter.route(digestible("live-1", "Live one."), AWAY);
    expect(arbiter.observeSignals(IDLE).autoFlushScheduled).toBe(true);
    vi.advanceTimersByTime(15_000);
    expect(events).toHaveLength(2);
    expect(events[1]?.items.map((item) => item.id)).toEqual(["live-1"]);
  });

  it("a game still running at start: a known gaming observation waits, the known idle after the game tells 'While you were playing:'", () => {
    const { arbiter, events } = arbiterWithEvents();
    arbiter.restoreHeld(held([restored("g1", "Your download finished.")]));
    arbiter.armReturn("conversational");
    expect(arbiter.heldState().returnFrom).toBeNull();
    arbiter.armReturn("gaming");
    expect(arbiter.heldState().returnFrom).toBe("gaming");
    expect(arbiter.hasPendingAutoFlush()).toBe(false);

    expect(arbiter.observeSignals({ ...GAMING, ...known }).autoFlushScheduled).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(events).toHaveLength(0);

    expect(arbiter.observeSignals({ ...IDLE, ...known }).autoFlushScheduled).toBe(true);
    vi.advanceTimersByTime(15_000);
    expect(events).toHaveLength(1);
    expect(events[0]?.fromState).toBe("gaming");
    expect(events[0]?.summary.startsWith("While you were playing: ")).toBe(true);
  });

  it("an unknown lock state keeps restored items waiting; a lock or unlock push frees them", async () => {
    const bus = new OsContextEventBus({ desktopIdleFn: desktopIdleOnly });
    const { arbiter, events } = arbiterWithEvents();
    arbiter.restoreHeld(held([restored("r1")], { baseline: "away_from_desk" }));
    arbiter.attachOsEventBus(bus);

    for (let poll = 0; poll < 10; poll += 1) {
      await bus.pollOnce({ forceEmit: true });
      expect(arbiter.currentState()).toBe("idle_at_desk");
      expect(arbiter.hasPendingAutoFlush()).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(events).toHaveLength(0);

    bus.setScreenLocked(true);
    expect(arbiter.currentState()).toBe("away_from_desk");
    bus.setScreenLocked(false);
    expect(arbiter.hasPendingAutoFlush()).toBe(true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(events).toHaveLength(1);
    expect(events[0]?.fromState).toBe("away_from_desk");
    arbiter.dispose();
  });

  // Next-side adaptation for #258 (X11 lock read alongside the idle time) × G44: a lock the
  // screen saver answers on a poll is a known lock, without a push or a lock probe.
  it("a polled X11 lock keeps restored items waiting; a polled unlock frees them", async () => {
    let reading: DesktopIdle = { idleMs: 1000, signal: "desktop", locked: true };
    const bus = new OsContextEventBus({ desktopIdleFn: () => Promise.resolve(reading) });
    const { arbiter, events } = arbiterWithEvents();
    arbiter.restoreHeld(held([restored("r1")], { baseline: "away_from_desk" }));
    arbiter.attachOsEventBus(bus);

    const locked = await bus.pollOnce({ forceEmit: true });
    expect(locked.lockKnown).toBe(true);
    expect(arbiter.currentState()).toBe("away_from_desk");
    expect(arbiter.hasPendingAutoFlush()).toBe(false);

    reading = { idleMs: 0, signal: "desktop", locked: false };
    const unlocked = await bus.pollOnce({ forceEmit: true });
    expect(unlocked.lockKnown).toBe(true);
    expect(arbiter.currentState()).toBe("idle_at_desk");
    expect(arbiter.hasPendingAutoFlush()).toBe(true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(events).toHaveLength(1);
    expect(events[0]?.fromState).toBe("away_from_desk");
    arbiter.dispose();
  });

  it("an unanswered poll keeps restored items waiting, inside the 15 s lock hold and after it", async () => {
    let clock = 1_000_000;
    const readings: DesktopIdle[] = [
      { idleMs: 1000, signal: "desktop", locked: true },
      { idleMs: 1000, signal: "desktop" },
      { idleMs: 1000, signal: "desktop" },
      { idleMs: 0, signal: "desktop", locked: false },
    ];
    const bus = new OsContextEventBus({
      now: () => clock,
      desktopIdleFn: () => Promise.resolve(readings.shift() ?? { idleMs: 0, signal: "desktop" }),
    });
    const { arbiter, events } = arbiterWithEvents();
    arbiter.restoreHeld(held([restored("r1")], { baseline: "away_from_desk" }));
    arbiter.attachOsEventBus(bus);

    await bus.pollOnce({ forceEmit: true });
    expect(arbiter.currentState()).toBe("away_from_desk");

    // The screen saver is slow once, 3 s later: the lock read just before still holds, but the
    // poll itself does not know the lock.
    clock += 3_000;
    const held3s = await bus.pollOnce({ forceEmit: true });
    expect(held3s.screenLocked).toBe(true);
    expect(held3s.lockKnown).toBe(false);
    expect(arbiter.currentState()).toBe("away_from_desk");
    expect(arbiter.hasPendingAutoFlush()).toBe(false);

    // Still unanswered past the hold: the lock is let go, but an unknown unlock is no return.
    clock += 15_000;
    const pastHold = await bus.pollOnce({ forceEmit: true });
    expect(pastHold.screenLocked).toBe(false);
    expect(pastHold.lockKnown).toBe(false);
    expect(arbiter.currentState()).toBe("idle_at_desk");
    expect(arbiter.hasPendingAutoFlush()).toBe(false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(events).toHaveLength(0);

    // An answered unlock frees them.
    clock += 1_000;
    await bus.pollOnce({ forceEmit: true });
    expect(arbiter.hasPendingAutoFlush()).toBe(true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(events).toHaveLength(1);
    expect(events[0]?.fromState).toBe("away_from_desk");
    arbiter.dispose();
  });

  it("a failing, then slow, game detector at start keeps a restored gaming return waiting", async () => {
    const dir = await mkdtemp(join(tmpdir(), "held-restore-games-"));
    try {
      let looks = 0;
      let answerSlowLook: (game: string | null) => void = () => undefined;
      const games = new GameWatch({
        file: join(dir, "games.json"),
        look: () => {
          looks += 1;
          if (looks === 1) return Promise.reject(new Error("the card did not answer"));
          return new Promise<string | null>((resolve) => {
            answerSlowLook = resolve;
          });
        },
      });
      const bus = new OsContextEventBus({
        desktopIdleFn: desktopIdleOnly,
        inGame: () => games.current()?.game ?? null,
        inGameKnown: () => games.answered(),
      });
      const { arbiter, events } = arbiterWithEvents();
      arbiter.restoreHeld(held([restored("g1", "Your download finished.")]));
      arbiter.armReturn("gaming");
      arbiter.attachOsEventBus(bus);
      bus.setScreenLocked(false);

      await games.look();
      expect(games.answered()).toBe(false);
      const slowLook = games.look();
      for (let poll = 0; poll < 6; poll += 1) {
        await bus.pollOnce({ forceEmit: true });
        expect(arbiter.currentState()).toBe("idle_at_desk");
        expect(arbiter.hasPendingAutoFlush()).toBe(false);
        await vi.advanceTimersByTimeAsync(10_000);
      }
      expect(events).toHaveLength(0);

      answerSlowLook(null);
      await slowLook;
      expect(games.answered()).toBe(true);
      await bus.pollOnce({ forceEmit: true });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(events).toHaveLength(1);
      expect(events[0]?.fromState).toBe("gaming");
      expect(events[0]?.summary.startsWith("While you were playing: ")).toBe(true);
      arbiter.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("clearHeld empties the digest and the pending return and cancels the timer", () => {
    const { arbiter, events } = arbiterWithEvents();
    const key = lineageKey(LINEAGE) ?? "";
    arbiter.restoreHeld(
      held([restored("r1")], {
        baseline: "idle_at_desk",
        returnFrom: "away_from_desk",
        lineages: [[key, { sequence: 3, outcome: "failed", id: "build-3" }]],
      }),
    );
    expect(arbiter.observeSignals({ ...IDLE, ...known }).autoFlushScheduled).toBe(true);

    arbiter.clearHeld();
    expect(arbiter.hasPendingAutoFlush()).toBe(false);
    expect(arbiter.queuedCount).toBe(0);
    expect(arbiter.heldState()).toMatchObject({ returnFrom: null, items: [] });
    expect(arbiter.heldState().lineages).toHaveLength(1);
    vi.advanceTimersByTime(60_000);
    expect(events).toHaveLength(0);

    // The restored ids went too: a live item flushes on an unknown idle, as today.
    arbiter.observeSignals(AWAY);
    arbiter.route(digestible("live-1", "Live one."), AWAY);
    expect(arbiter.observeSignals(IDLE).autoFlushScheduled).toBe(true);
  });

  it("onHeldChanged fires on queue, flush, a baseline change, restore and clearHeld", () => {
    const arbiter = new AttentionArbiter({ focusFlushDelayMs: 15_000 });
    let changes = 0;
    arbiter.onHeldChanged(() => {
      throw new Error("a broken listener");
    });
    const stop = arbiter.onHeldChanged(() => {
      changes += 1;
    });

    arbiter.observeSignals({ ...AWAY, ...known });
    expect(changes).toBe(1);
    arbiter.observeSignals({ ...AWAY, ...known });
    expect(changes).toBe(1);

    arbiter.route(digestible("q1", "Standup moved."), AWAY);
    expect(changes).toBe(2);
    arbiter.noteBuildResult(LINEAGE, "build-3");
    expect(changes).toBe(3);

    arbiter.observeSignals({ ...IDLE, ...known });
    expect(changes).toBe(4);
    arbiter.observeSignals({ ...IDLE, ...known });
    expect(changes).toBe(4);
    vi.advanceTimersByTime(15_000);
    expect(changes).toBe(5);
    expect(arbiter.queuedCount).toBe(0);

    arbiter.restoreHeld(held([restored("r1")]));
    expect(changes).toBe(6);
    arbiter.flushDigest();
    expect(changes).toBe(7);
    arbiter.restoreHeld(held([restored("r2")], { returnFrom: "away_from_desk" }));
    expect(changes).toBe(8);
    arbiter.clearHeld();
    expect(changes).toBe(9);
    arbiter.clearHeld();
    expect(changes).toBe(9);

    stop();
    arbiter.restoreHeld(held([restored("r3")]));
    expect(changes).toBe(9);
  });
});
