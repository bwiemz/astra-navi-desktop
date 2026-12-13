import type { HoldTimers } from "../../src/core/interruptionHold.ts";

interface FakeTimer {
  id: number;
  due: number;
  fn: () => void;
}

/** Deterministic timers and clock for the interruption hold. No real timers. */
export function fakeHoldTimers(start = 0): HoldTimers & {
  advance(ms: number): void;
  active(): number;
} {
  let time = start;
  let nextId = 1;
  const timers = new Map<number, FakeTimer>();
  return {
    now: () => time,
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { id, due: time + ms, fn });
      return id;
    },
    clearTimer(handle) {
      timers.delete(handle as number);
    },
    advance(ms) {
      const target = time + ms;
      for (;;) {
        let next: FakeTimer | undefined;
        for (const t of timers.values()) {
          if (t.due > target) continue;
          if (!next || t.due < next.due || (t.due === next.due && t.id < next.id)) next = t;
        }
        if (!next) break;
        timers.delete(next.id);
        time = Math.max(time, next.due);
        next.fn();
      }
      time = target;
    },
    active: () => timers.size,
  };
}
