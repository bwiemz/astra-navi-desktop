import { afterEach, describe, expect, it, vi } from "vitest";
import { FastFollowUps } from "../src/core/fastFollowUps.ts";

const BINDING = {
  timerId: "t1",
  label: "pasta",
  action: "set" as const,
  durationMs: 600_000,
  unit: "m" as const,
};

function make(): { clock: { now: number }; memory: FastFollowUps } {
  const clock = { now: 1_700_000_000_000 };
  return { clock, memory: new FastFollowUps({ now: () => clock.now }) };
}

describe("FastFollowUps", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("a binding reads back until 60 s and not after", () => {
    const { clock, memory } = make();
    memory.bind(BINDING);
    clock.now += 59_000;
    expect(memory.binding()?.timerId).toBe("t1");
    clock.now += 2_000;
    expect(memory.binding()).toBeNull();
    expect(memory.isLive()).toBe(false);
  });

  it("a question replaces a binding and the other way round", () => {
    const { memory } = make();
    memory.bind(BINDING);
    memory.ask({
      kind: "timer",
      command: { kind: "cancel" },
      candidateIds: ["a", "b"],
      spokenCount: 2,
    });
    expect(memory.binding()).toBeNull();
    expect(memory.question()?.kind).toBe("timer");
    memory.bind(BINDING);
    expect(memory.question()).toBeNull();
    expect(memory.binding()?.timerId).toBe("t1");
  });

  it("a binding is renewed by binding again", () => {
    const { clock, memory } = make();
    memory.bind(BINDING);
    clock.now += 50_000;
    memory.bind(BINDING);
    clock.now += 50_000;
    expect(memory.isLive()).toBe(true);
    expect(memory.binding()?.at).toBe(clock.now - 50_000);
  });

  it("an expired question reads as null and is dropped", () => {
    const { clock, memory } = make();
    memory.ask({
      kind: "watch",
      candidates: [{ id: "w1", name: "Build", type: "build" }],
      spokenCount: 1,
    });
    expect(memory.isLive()).toBe(true);
    clock.now += 60_001;
    expect(memory.question()).toBeNull();
    expect(memory.isLive()).toBe(false);
  });

  it("clear drops both", () => {
    const { memory } = make();
    memory.bind(BINDING);
    memory.clear();
    expect(memory.binding()).toBeNull();
    memory.ask({
      kind: "timer",
      command: { kind: "status" },
      candidateIds: ["a"],
      spokenCount: 1,
    });
    memory.clear();
    expect(memory.question()).toBeNull();
    expect(memory.isLive()).toBe(false);
  });

  it("the memory starts no timers", () => {
    const spy = vi.spyOn(globalThis, "setTimeout");
    const { clock, memory } = make();
    memory.bind(BINDING);
    memory.binding();
    memory.ask({ kind: "timer", command: { kind: "cancel" }, candidateIds: [], spokenCount: 0 });
    memory.question();
    clock.now += 61_000;
    memory.isLive();
    memory.clear();
    expect(spy).not.toHaveBeenCalled();
  });
});
