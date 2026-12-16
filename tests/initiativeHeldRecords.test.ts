import { afterEach, describe, expect, it, vi } from "vitest";
import { AttentionArbiter, type AttentionSignals } from "../src/core/attention.ts";
import { Initiative, type HeldRecord, type InitiativeDeps } from "../src/core/initiative.ts";
import type { VisualCaptureTarget } from "../src/core/riskRules.ts";

const IDLE: AttentionSignals = {
  gameActive: false,
  voiceActive: false,
  screenLocked: false,
  idleSeconds: 0,
  phoneOnLan: false,
};
const IN_MEETING: AttentionSignals = { ...IDLE, inMeeting: true };
const NOW_MS = Date.parse("2026-12-15T10:00:00.000Z");

interface Gate {
  promise: Promise<void>;
  open(): void;
}

function gate(): Gate {
  let open = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/**
 * A real arbiter and an Initiative with a `deliver` spy, a `whenFree` gate and switches for
 * do-not-disturb, a game and the meeting the signals report.
 */
function rig(options: { maxDigest?: number; focusFlushDelayMs?: number; attach?: boolean } = {}) {
  const arbiter = new AttentionArbiter({
    ...(options.maxDigest !== undefined ? { maxDigest: options.maxDigest } : {}),
    ...(options.focusFlushDelayMs !== undefined
      ? { focusFlushDelayMs: options.focusFlushDelayMs }
      : {}),
  });
  const state = {
    dnd: false,
    game: null as string | null,
    inMeeting: true,
    deliverThrows: false,
  };
  let busy: Gate | null = null;
  const raised: string[] = [];
  const deliver = vi.fn<InitiativeDeps["deliver"]>(() => {
    if (state.deliverThrows) throw new Error("the voice is down");
  });
  const initiative = new Initiative({
    deliver,
    whenFree: () => busy?.promise ?? Promise.resolve(),
    doNotDisturb: () => state.dnd,
    inGame: () => state.game,
    onRaised: (key) => raised.push(key),
    calibratedThresholds: () => ({ tauSpeak: 0.5 }),
    now: () => NOW_MS,
  });
  if (options.attach !== false) {
    initiative.attachAttentionArbiter(arbiter, () => (state.inMeeting ? IN_MEETING : IDLE));
  }
  return {
    arbiter,
    initiative,
    deliver,
    raised,
    state,
    /** Holds the drain at `whenFree` until `free()`. */
    busy(): void {
      busy = gate();
    },
    free(): void {
      const held = busy;
      busy = null;
      held?.open();
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Initiative's held-for-later records (G44)", () => {
  it("a let-go item no longer marks the summary", async () => {
    const r = rig({ maxDigest: 1 });
    r.initiative.raise({
      kind: "alert",
      requested: false,
      outsideText: true,
      key: "page",
      text: "A web page says the build is broken.",
    });
    r.initiative.raise({
      kind: "briefing",
      requested: false,
      key: "calendar",
      text: "The day's calendar.",
    });
    expect(r.arbiter.queuedCount).toBe(1);

    r.state.inMeeting = false;
    r.initiative.flushAttentionDigest("While you were away:");
    await vi.waitFor(() => expect(r.deliver).toHaveBeenCalledTimes(1));
    expect(r.deliver.mock.calls[0]?.[1].outsideText).toBe(false);
    // Never told, so it is not written down as told.
    expect(r.raised).toEqual(["calendar"]);
  });

  it("a summary's marks are the union of its items' marks", async () => {
    const r = rig();
    const seen: VisualCaptureTarget = { source: "front_window", app: "kdialog", title: "Update" };
    r.initiative.raise({
      kind: "alert",
      requested: false,
      outsideText: true,
      text: "A program wrote this.",
    });
    r.initiative.raise({
      kind: "alert",
      requested: false,
      seenOnScreen: [seen],
      text: "Read off a dialog.",
    });
    r.state.inMeeting = false;
    r.initiative.flushAttentionDigest("While you were away:");
    await vi.waitFor(() => expect(r.deliver).toHaveBeenCalledTimes(1));
    expect(r.deliver.mock.calls[0]?.[1]).toMatchObject({ outsideText: true, seenOnScreen: [seen] });
  });

  it("an item no record describes counts as outside text", async () => {
    const r = rig();
    r.arbiter.holdInDigest({
      id: "watch-1",
      kind: "build_result",
      urgency: "digestible",
      text: "app.ts:3 broken import",
    });
    r.state.inMeeting = false;
    r.initiative.flushAttentionDigest();
    await vi.waitFor(() => expect(r.deliver).toHaveBeenCalledTimes(1));
    expect(r.deliver.mock.calls[0]?.[1].outsideText).toBe(true);
  });

  it("an item stays in heldState().records until its telling reaches deliver", async () => {
    const r = rig({ focusFlushDelayMs: 0 });
    r.initiative.raise({
      kind: "alert",
      requested: false,
      key: "disk",
      text: "The disk is nearly full.",
    });
    const [queued] = r.arbiter.queuedDigest();
    if (!queued) throw new Error("the alert was not put in the digest");
    const changes = vi.fn();
    r.initiative.onHeldChanged(changes);

    // He comes back from the meeting: the return flush hands the summary over while a reply is
    // still being written.
    r.busy();
    r.state.inMeeting = false;
    r.arbiter.observeSignals(IDLE);
    await vi.waitFor(() => expect(r.initiative.heldState().records).toHaveLength(1));
    const telling = r.initiative.heldState();
    expect(telling.records[0]).toEqual({
      id: queued.id,
      kind: "alert",
      category: "alert",
      urgency: "timely",
      text: "The disk is nearly full.",
      plain: "The disk is nearly full.",
      heldAt: queued.queuedAt,
      outsideText: false,
      seenOnScreen: [],
      keys: ["disk"],
      from: "digest",
    } satisfies HeldRecord);
    expect(telling.digestMarks).toEqual([]);
    expect(telling.tellingFrom).toBe("deep_focus");
    expect(r.deliver).not.toHaveBeenCalled();
    expect(r.raised).toEqual([]);

    changes.mockClear();
    r.free();
    await vi.waitFor(() => expect(r.deliver).toHaveBeenCalledTimes(1));
    expect(r.initiative.heldState()).toEqual({ digestMarks: [], records: [], tellingFrom: null });
    expect(r.raised).toEqual(["disk"]);
    expect(changes).toHaveBeenCalled();
  });

  it("deliver throwing lets the items go and the key may be raised again", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const r = rig();
    r.state.deliverThrows = true;
    const text = "The disk is nearly full.";
    r.initiative.raise({ kind: "alert", requested: false, key: "disk", text });
    r.state.inMeeting = false;
    r.initiative.flushAttentionDigest("While you were away:");
    await vi.waitFor(() => expect(r.deliver).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    expect(r.initiative.heldState().records).toEqual([]);
    expect(r.raised).toEqual([]);
    // The log names no item's words.
    expect(JSON.stringify(warn.mock.calls.map((call) => call.map(String)))).not.toContain(text);

    r.state.inMeeting = true;
    expect(r.initiative.raise({ kind: "alert", requested: false, key: "disk", text })).toBe(true);
    expect(r.arbiter.queuedCount).toBe(1);
  });

  it("hold records why: dnd, game, threshold", () => {
    const r = rig();
    r.state.dnd = true;
    r.initiative.raise({ kind: "alert", requested: false, key: "disk", text: "Disk nearly full." });
    r.state.dnd = false;
    r.state.game = "Elden Ring";
    r.initiative.raise({ kind: "routine", requested: false, text: "The backup finished." });
    r.state.game = null;
    r.initiative.raise({
      kind: "briefing",
      requested: false,
      confidence: 0.1,
      proactiveCategory: "hunch",
      text: "A hunch about the build.",
    });

    expect(r.initiative.heldCount).toBe(3);
    const { records } = r.initiative.heldState();
    expect(records.map((record) => [record.id, record.from, record.heldFor])).toEqual([
      ["held-1", "held", "dnd"],
      ["held-2", "held", "game"],
      ["held-3", "held", "threshold"],
    ]);
    expect(records[0]).toEqual({
      id: "held-1",
      kind: "alert",
      category: "alert",
      urgency: "timely",
      text: "Disk nearly full.",
      plain: "Disk nearly full.",
      heldAt: new Date(NOW_MS).toISOString(),
      outsideText: false,
      seenOnScreen: [],
      keys: ["disk"],
      from: "held",
      heldFor: "dnd",
    } satisfies HeldRecord);
    expect(records[2]).toMatchObject({
      kind: "briefing",
      category: "hunch",
      urgency: "digestible",
    });
  });

  it("a summary held for do-not-disturb keeps its items' records", async () => {
    const r = rig();
    r.initiative.raise({ kind: "alert", requested: false, key: "a", text: "First thing." });
    r.initiative.raise({ kind: "alert", requested: false, key: "b", text: "Second thing." });
    const ids = r.arbiter.queuedDigest().map((item) => item.id);
    expect(ids).toHaveLength(2);

    r.busy();
    r.state.inMeeting = false;
    r.initiative.flushAttentionDigest("While you were away:");
    // Do-not-disturb goes on before the drain takes the flushed summary.
    r.state.dnd = true;
    r.free();
    await vi.waitFor(() => expect(r.initiative.heldCount).toBe(1));
    expect(r.deliver).not.toHaveBeenCalled();
    const { records } = r.initiative.heldState();
    expect(records.map((record) => [record.id, record.from])).toEqual([
      [ids[0], "digest"],
      [ids[1], "digest"],
    ]);

    // Told when do-not-disturb goes off, and only then let go.
    r.state.dnd = false;
    r.initiative.release();
    await vi.waitFor(() => expect(r.deliver).toHaveBeenCalledTimes(1));
    expect(r.initiative.heldState().records).toEqual([]);
    expect(r.raised).toEqual(["a", "b"]);
  });

  it("a restored key makes a re-raise a repeat", () => {
    const r = rig();
    r.initiative.restoreHeld({ digestMarks: [], held: [], raised: [["k", NOW_MS - 3_600_000]] });
    expect(
      r.initiative.raise({ kind: "alert", requested: false, key: "k", text: "Disk nearly full." }),
    ).toBe(false);
    // Kept in memory only: it is not written down again.
    expect(r.raised).toEqual([]);
    // An older restored time never moves a newer one back.
    expect(
      r.initiative.raise({ kind: "alert", requested: false, key: "j", text: "Fan is loud." }),
    ).toBe(true);
    r.initiative.restoreHeld({
      digestMarks: [],
      held: [],
      raised: [["j", NOW_MS - 7 * 3_600_000]],
    });
    expect(
      r.initiative.raise({ kind: "alert", requested: false, key: "j", text: "Fan is loud." }),
    ).toBe(false);
  });

  it("marks restored before the first arbiter is attached are kept", async () => {
    const r = rig({ attach: false });
    const marks = { outsideText: false, seenOnScreen: [], keys: ["standup"], category: "agenda" };
    r.initiative.restoreHeld({
      digestMarks: [["agenda-7", marks]],
      held: [],
      raised: [["standup", NOW_MS - 60_000]],
    });
    r.arbiter.restoreHeld({
      baseline: null,
      returnFrom: null,
      lineages: [],
      items: [
        {
          id: "agenda-7",
          kind: "agenda",
          urgency: "digestible",
          text: "Stand-up at ten.",
          plain: "Stand-up at ten.",
          queuedAt: new Date(NOW_MS - 60_000).toISOString(),
        },
      ],
    });
    r.initiative.attachAttentionArbiter(r.arbiter, () => IN_MEETING);
    expect(r.initiative.heldState().digestMarks).toEqual([["agenda-7", marks]]);

    r.initiative.flushAttentionDigest();
    await vi.waitFor(() => expect(r.deliver).toHaveBeenCalledTimes(1));
    // Its own mark, not the "no record" one, decides it.
    expect(r.deliver.mock.calls[0]?.[1].outsideText).toBe(false);
    expect(r.raised).toEqual(["standup"]);
  });

  it("restored held records keep their id, time and reason, and a new one never reuses the id", async () => {
    const r = rig();
    const restored: HeldRecord = {
      id: "held-4",
      kind: "alert",
      category: "alert",
      urgency: "timely",
      text: "Disk nearly full.",
      plain: "Disk nearly full.",
      heldAt: new Date(NOW_MS - 3_600_000).toISOString(),
      outsideText: true,
      seenOnScreen: [],
      keys: ["disk"],
      from: "held",
      heldFor: "dnd",
    };
    r.state.dnd = true;
    r.initiative.restoreHeld({ digestMarks: [], held: [restored], raised: [] });
    r.initiative.raise({ kind: "routine", requested: false, text: "The backup finished." });
    expect(r.initiative.heldCount).toBe(2);
    const { records } = r.initiative.heldState();
    expect(records[0]).toEqual(restored);
    expect(records[1]).toMatchObject({ id: "held-5", heldFor: "dnd" });

    r.state.dnd = false;
    r.state.inMeeting = false;
    r.initiative.release();
    await vi.waitFor(() => expect(r.deliver).toHaveBeenCalledTimes(1));
    expect(r.deliver.mock.calls[0]?.[1].outsideText).toBe(true);
    expect(r.initiative.heldState().records).toEqual([]);
    expect(r.raised).toEqual(["disk"]);
  });

  it("forgetHeld empties the held queue, the marks and the records and clears the arbiter", async () => {
    const r = rig();
    // In a telling not yet delivered.
    r.initiative.raise({ kind: "alert", requested: false, key: "a", text: "First thing." });
    r.busy();
    r.state.inMeeting = false;
    r.initiative.flushAttentionDigest();
    // In the digest.
    r.state.inMeeting = true;
    r.initiative.raise({ kind: "alert", requested: false, key: "b", text: "Second thing." });
    // In the held queue.
    r.state.dnd = true;
    r.initiative.raise({ kind: "alert", requested: false, key: "c", text: "Third thing." });

    const before = r.initiative.heldState();
    expect(before.records.map((record) => record.from)).toEqual(["held", "digest"]);
    expect(before.digestMarks).toHaveLength(1);
    expect(r.arbiter.queuedCount).toBe(1);

    // What he asked for waits beside the summary on its way.
    r.initiative.raise({ kind: "briefing", requested: true, text: "The answer he asked for." });

    const changes = vi.fn();
    r.initiative.onHeldChanged(() => {
      throw new Error("a listener that fails");
    });
    r.initiative.onHeldChanged(changes);
    r.initiative.forgetHeld();
    expect(r.initiative.heldState()).toEqual({ digestMarks: [], records: [], tellingFrom: null });
    expect(r.initiative.heldCount).toBe(0);
    expect(r.arbiter.queuedCount).toBe(0);
    expect(changes).toHaveBeenCalledTimes(1);

    // The summary on its way is forgotten with the rest: nothing of it is told or kept. What he
    // asked for is still told.
    r.state.dnd = false;
    r.free();
    await vi.waitFor(() => expect(r.deliver).toHaveBeenCalledTimes(1));
    expect(r.deliver.mock.calls[0]?.[0]).toBe("The answer he asked for.");
    expect(r.initiative.heldState().records).toEqual([]);
    expect(r.initiative.heldCount).toBe(0);
    expect(r.arbiter.queuedCount).toBe(0);
    // Never told, so its key may be raised again.
    expect(r.initiative.raise({ kind: "alert", requested: false, key: "a", text: "First." })).toBe(
      true,
    );
  });
});

describe("Initiative's held records leave when memory lets the item go (G44 §3)", () => {
  it("the held queue's overflow lets the oldest record go, and its key may be raised again", () => {
    const r = rig();
    r.state.dnd = true;
    // The held queue keeps 20 (MAX_HELD); the 21st pushes the oldest out.
    for (let n = 1; n <= 21; n += 1) {
      r.initiative.raise({ kind: "alert", requested: false, key: `k${n}`, text: `Thing ${n}.` });
    }
    expect(r.initiative.heldCount).toBe(20);
    const ids = r.initiative.heldState().records.map((record) => record.id);
    expect(ids).toHaveLength(20);
    expect(ids).not.toContain("held-1");
    expect(ids[0]).toBe("held-2");
    expect(ids.at(-1)).toBe("held-21");
    // Never told: raised again, it is held again rather than dropped as a repeat.
    expect(
      r.initiative.raise({ kind: "alert", requested: false, key: "k1", text: "Thing 1." }),
    ).toBe(true);
    expect(r.initiative.heldState().records.map((record) => record.text)).toContain("Thing 1.");
  });

  it("a telling of held things that is quieted lets their records go", async () => {
    const r = rig();
    r.state.dnd = true;
    r.initiative.raise({ kind: "alert", requested: false, key: "disk", text: "Disk nearly full." });
    expect(r.initiative.heldState().records).toHaveLength(1);
    // He quiets alerts while it is held; the telling is then suppressed, never told.
    r.initiative.quietCategory("alert", { durationMs: 3_600_000 });
    r.state.dnd = false;
    r.initiative.release();
    await vi.waitFor(() => expect(r.initiative.heldState().records).toEqual([]));
    expect(r.initiative.heldCount).toBe(0);
    expect(r.arbiter.queuedCount).toBe(0);
    expect(r.deliver).not.toHaveBeenCalled();
    expect(r.raised).toEqual([]);
  });

  it("a summary of held things put in the digest is held as that one item, and their records go", async () => {
    const r = rig();
    const seen: VisualCaptureTarget = { source: "front_window", app: "kdialog", title: "Update" };
    r.state.dnd = true;
    r.initiative.raise({ kind: "alert", requested: false, key: "a", text: "First thing." });
    r.initiative.raise({
      kind: "alert",
      requested: false,
      key: "b",
      outsideText: true,
      seenOnScreen: [seen],
      text: "Second thing.",
    });
    expect(r.initiative.heldState().records).toHaveLength(2);
    // Do-not-disturb goes off while he is in a meeting: the summary waits in the digest.
    r.state.dnd = false;
    r.initiative.release();
    await vi.waitFor(() => expect(r.arbiter.queuedCount).toBe(1));
    const state = r.initiative.heldState();
    expect(state.records).toEqual([]);
    const [queued] = r.arbiter.queuedDigest();
    expect(state.digestMarks).toEqual([
      [
        queued?.id,
        { outsideText: true, seenOnScreen: [seen], keys: ["a", "b"], category: "alert" },
      ],
    ]);
    expect(r.deliver).not.toHaveBeenCalled();
  });

  it("forgetHeld leaves tactical callouts alone", async () => {
    const r = rig();
    r.initiative.raise({ kind: "alert", requested: false, key: "a", text: "First thing." });
    // A digest summary and a tactical callout wait for her to be free.
    r.busy();
    r.state.inMeeting = false;
    r.initiative.flushAttentionDigest();
    expect(
      r.initiative.raise({ kind: "tactical", requested: false, text: "Enemy on the left." }),
    ).toBe(true);
    r.initiative.forgetHeld();
    r.free();
    await vi.waitFor(() => expect(r.deliver).toHaveBeenCalledTimes(1));
    expect(r.deliver.mock.calls[0]?.[0]).toBe("Enemy on the left.");
    expect(r.initiative.heldState().records).toEqual([]);
  });

  it("a restored id moves the item counter past it, so a new item never takes its id", async () => {
    const r = rig();
    const marks = { outsideText: false, seenOnScreen: [], keys: ["standup"], category: "agenda" };
    r.arbiter.restoreHeld({
      baseline: null,
      returnFrom: null,
      lineages: [],
      items: [
        {
          id: "ship-1",
          kind: "agenda",
          urgency: "digestible",
          text: "Stand-up at ten.",
          plain: "Stand-up at ten.",
          queuedAt: new Date(NOW_MS - 60_000).toISOString(),
        },
      ],
    });
    r.initiative.restoreHeld({ digestMarks: [["ship-1", marks]], held: [], raised: [] });
    // A new keyless item would be "ship-1" too without the bump, and taken for the restored one.
    r.initiative.raise({
      kind: "alert",
      requested: false,
      outsideText: true,
      text: "A page said so.",
    });
    expect(r.arbiter.queuedDigest().map((item) => item.id)).toEqual(["ship-1", "ship-2"]);
    expect(new Map(r.initiative.heldState().digestMarks).get("ship-1")).toEqual(marks);

    r.state.inMeeting = false;
    r.initiative.flushAttentionDigest();
    await vi.waitFor(() => expect(r.deliver).toHaveBeenCalledTimes(1));
    expect(r.deliver.mock.calls[0]?.[0]).toContain("Stand-up at ten.");
    expect(r.deliver.mock.calls[0]?.[0]).toContain("A page said so.");
  });
});
