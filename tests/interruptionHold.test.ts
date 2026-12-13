import { getEventListeners } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  createInterruptionHold,
  HOLD_CALLED_LIMIT_MS,
  HOLD_CAP_MS,
  HOLD_IDLE_LIMIT_MS,
} from "../src/core/interruptionHold.ts";
import type { HoldEnd } from "../src/shared/ipc.ts";
import { fakeHoldTimers } from "./helpers/fakeHoldTimers.ts";

function make() {
  const timers = fakeHoldTimers();
  const hold = createInterruptionHold(timers);
  const calls: Array<[HoldEnd, number]> = [];
  hold.onSettled((end, ms) => calls.push([end, ms]));
  return { timers, hold, calls };
}

describe("interruptionHold", () => {
  it("pins the limits", () => {
    expect([HOLD_IDLE_LIMIT_MS, HOLD_CALLED_LIMIT_MS, HOLD_CAP_MS]).toEqual([
      3_000, 10_000, 45_000,
    ]);
  });

  it("the words and the limit landing in the same tick give exactly one outcome", () => {
    const a = make();
    a.hold.setListener("idle");
    a.timers.advance(2_999);
    expect(a.hold.settle("words")).toBe(true);
    a.timers.advance(1);
    expect(a.calls).toEqual([["words", 2_999]]);
    expect(a.timers.active()).toBe(0);

    const b = make();
    b.hold.setListener("idle");
    b.timers.advance(2_999);
    b.timers.advance(1);
    expect(b.hold.settle("words")).toBe(false);
    expect(b.calls).toEqual([["limit", 3_000]]);
    expect(b.timers.active()).toBe(0);
  });

  it("the first settle wins", () => {
    const { hold, calls } = make();
    expect(hold.settle("edit")).toBe(true);
    expect(hold.settle("aborted")).toBe(false);
    expect(calls).toEqual([["edit", 0]]);
    const late: Array<[HoldEnd, number]> = [];
    hold.onSettled((e, ms) => late.push([e, ms]));
    expect(late).toEqual([["edit", 0]]);
    expect(hold.isHeld()).toBe(false);
  });

  it("wait resolves on settle or on abort and leaves no listener behind", async () => {
    const { hold } = make();
    const s1 = new AbortController();
    const w1 = hold.wait(s1.signal);
    expect(hold.pendingWaits()).toBe(1);
    expect(getEventListeners(s1.signal, "abort")).toHaveLength(1);
    hold.settle("words");
    await w1;
    expect(getEventListeners(s1.signal, "abort")).toHaveLength(0);
    expect(hold.pendingWaits()).toBe(0);

    const { hold: h2 } = make();
    const s2 = new AbortController();
    const w2 = h2.wait(s2.signal);
    s2.abort();
    await w2;
    expect(getEventListeners(s2.signal, "abort")).toHaveLength(0);
    expect(h2.pendingWaits()).toBe(0);
    expect(h2.isHeld()).toBe(true);

    const { hold: h3 } = make();
    const s3 = new AbortController();
    s3.abort();
    await h3.wait(s3.signal);
    expect(getEventListeners(s3.signal, "abort")).toHaveLength(0);
    expect(h3.pendingWaits()).toBe(0);

    h3.settle("edit");
    await h3.wait();
    expect(h3.pendingWaits()).toBe(0);
  });

  it("a hold starts busy", () => {
    const { hold, timers, calls } = make();
    expect(hold.listenerState()).toBe("busy");
    expect(hold.isHeld()).toBe(true);
    timers.advance(44_999);
    expect(calls).toEqual([]);
    expect(timers.active()).toBe(1);
  });

  it("the fallback limit needs 3 s of unbroken idle, and busy resets it", () => {
    const a = make();
    a.hold.setListener("idle");
    a.timers.advance(2_999);
    a.hold.setListener("busy");
    a.hold.setListener("idle");
    a.timers.advance(2_999);
    expect(a.hold.isHeld()).toBe(true);
    a.timers.advance(1);
    expect(a.calls[0]?.[0]).toBe("limit");

    const b = make();
    b.hold.setListener("idle");
    b.timers.advance(2_000);
    b.hold.setListener("idle");
    b.timers.advance(999);
    expect(b.hold.isHeld()).toBe(true);
    b.timers.advance(1);
    expect(b.calls).toEqual([["limit", 3_000]]);
  });

  it("called uses the called limit", () => {
    const a = make();
    a.hold.setListener("called");
    a.timers.advance(9_999);
    expect(a.hold.isHeld()).toBe(true);
    a.timers.advance(1);
    expect(a.calls).toEqual([["limit", 10_000]]);

    const b = make();
    b.hold.setListener("called");
    b.hold.setListener("idle");
    b.timers.advance(2_999);
    expect(b.hold.isHeld()).toBe(true);
    b.timers.advance(1);
    expect(b.calls).toEqual([["limit", 3_000]]);
  });

  it("called, then idle, counts the idle limit from the idle", () => {
    const { hold, timers, calls } = make();
    hold.setListener("called");
    timers.advance(5_000);
    hold.setListener("idle");
    timers.advance(2_999);
    expect(hold.isHeld()).toBe(true);
    timers.advance(1);
    expect(calls).toEqual([["limit", 8_000]]);
  });

  it("timers due together fire in creation order, at their due time", () => {
    const t = fakeHoldTimers();
    const seen: Array<[string, number]> = [];
    t.setTimer(() => seen.push(["a", t.now()]), 100);
    t.setTimer(() => seen.push(["b", t.now()]), 100);
    t.advance(250);
    expect(seen).toEqual([
      ["a", 100],
      ["b", 100],
    ]);
    expect(t.now()).toBe(250);
    expect(t.active()).toBe(0);
  });

  it("the cap runs regardless", () => {
    const { hold, timers, calls } = make();
    timers.advance(44_999);
    expect(hold.isHeld()).toBe(true);
    timers.advance(1);
    expect(calls).toEqual([["cap", 45_000]]);
  });

  it("a listener that throws is logged, and the settle and the listeners after it still run", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const { hold, timers } = make();
      const failure = new Error("the window is gone");
      const later: HoldEnd[] = [];
      hold.onSettled(() => {
        throw failure;
      });
      hold.onSettled((end) => later.push(end));

      expect(hold.settle("aborted")).toBe(true);

      expect(later).toEqual(["aborted"]);
      expect(hold.isHeld()).toBe(false);
      expect(timers.active()).toBe(0);
      expect(logged).toHaveBeenCalledWith("[hold] settle listener failed:", failure);
    } finally {
      logged.mockRestore();
    }
  });

  it("a timer given as undefined keeps its default", () => {
    const t = fakeHoldTimers();
    const hold = createInterruptionHold({
      now: undefined,
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
    });
    const calls: number[] = [];
    hold.onSettled((_end, ms) => calls.push(ms));

    expect(hold.settle("words")).toBe(true);

    expect(calls).toHaveLength(1);
    expect(Number.isFinite(calls[0])).toBe(true);
    expect(t.active()).toBe(0);
  });

  it("settling clears every timer, and setListener after it changes nothing", () => {
    const { hold, timers } = make();
    hold.setListener("called");
    hold.settle("no-words");
    expect(timers.active()).toBe(0);
    hold.setListener("idle");
    expect(hold.listenerState()).toBe("called");
    expect(timers.active()).toBe(0);
  });
});
