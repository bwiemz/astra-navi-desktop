import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FastFollowUps, isTimerEditShape } from "../src/core/fastFollowUps.ts";
import { FastVoiceTimerManager, readTimeValue } from "../src/core/fastVoiceCommands.ts";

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
      labels: ["pasta", "tea"],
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
      labels: ["pasta"],
      spokenCount: 1,
    });
    memory.clear();
    expect(memory.question()).toBeNull();
    expect(memory.isLive()).toBe(false);
  });

  it("dropping a question leaves a binding as it is", () => {
    const { memory } = make();
    memory.bind(BINDING);
    memory.dropQuestion();
    expect(memory.binding()?.timerId).toBe("t1");
    memory.ask({
      kind: "watch",
      candidates: [{ id: "w1", name: "Orbit", type: "build" }],
      spokenCount: 1,
    });
    memory.dropQuestion();
    expect(memory.isLive()).toBe(false);
  });

  it("the memory starts no timers", () => {
    const spy = vi.spyOn(globalThis, "setTimeout");
    const { clock, memory } = make();
    memory.bind(BINDING);
    memory.binding();
    memory.ask({
      kind: "timer",
      command: { kind: "cancel" },
      candidateIds: [],
      labels: [],
      spokenCount: 0,
    });
    memory.question();
    clock.now += 61_000;
    memory.isLive();
    memory.clear();
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("isTimerEditShape", () => {
  it("is a timer edit, with no timer bound: a marker and a time, or a time instead", () => {
    expect(isTimerEditShape("make that fifteen")).toBe(true);
    expect(isTimerEditShape("um, make it 20 minutes")).toBe(true);
    expect(isTimerEditShape("25 minutes instead")).toBe(true);
  });

  it("is no edit: a bare number, a pause, an answer to someone else, or a full command", () => {
    expect(isTimerEditShape("fifteen")).toBe(false);
    expect(isTimerEditShape("actually, one sec")).toBe(false);
    expect(isTimerEditShape("no one")).toBe(false);
    expect(isTimerEditShape("make that pasta")).toBe(false);
    expect(isTimerEditShape("set a timer for 5 minutes")).toBe(false);
  });
});

describe("readTimeValue", () => {
  const TEN_MINUTES = { ms: 600_000, unit: "m" as const };

  it("reads a time as said, a bare number in the reference's unit, and N more", () => {
    expect(readTimeValue("15 minutes")).toEqual({ ms: 900_000, unit: "m", more: false });
    expect(readTimeValue("90 seconds", TEN_MINUTES)).toEqual({
      ms: 90_000,
      unit: "s",
      more: false,
    });
    // Mixed: not a whole number of the unit it was said in, so no unit for a bare number.
    expect(readTimeValue("a minute and a half")).toEqual({ ms: 90_000, unit: null, more: false });
    expect(readTimeValue("an hour and twenty minutes")).toEqual({
      ms: 80 * 60_000,
      unit: null,
      more: false,
    });
    expect(readTimeValue("fifteen", TEN_MINUTES)).toEqual({ ms: 900_000, unit: "m", more: false });
    expect(readTimeValue("15", TEN_MINUTES)).toEqual({ ms: 900_000, unit: "m", more: false });
    expect(readTimeValue("five more", TEN_MINUTES)).toEqual({ ms: 300_000, unit: "m", more: true });
    expect(readTimeValue("5 more minutes")).toEqual({ ms: 300_000, unit: "m", more: true });
  });

  it("is unclear for a bare number it cannot place", () => {
    expect(readTimeValue("fifteen")).toEqual({ unclear: true });
    expect(readTimeValue("900", TEN_MINUTES)).toEqual({ unclear: true });
    expect(readTimeValue("fifteen", { ms: 90_000, unit: null })).toEqual({ unclear: true });
  });

  it("is null for anything but a pure time value", () => {
    for (const text of ["", "shorter", "three paragraphs", "cancel it", "the pasta one", "a"]) {
      expect(readTimeValue(text, TEN_MINUTES), text).toBeNull();
    }
  });
});

describe("FastFollowUps.read", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  async function rig(): Promise<{
    clock: { now: number };
    memory: FastFollowUps;
    timers: FastVoiceTimerManager;
    id: string;
  }> {
    const dir = await mkdtemp(join(tmpdir(), "astra-follow-ups-"));
    dirs.push(dir);
    const clock = { now: 1_700_000_000_000 };
    const timers = new FastVoiceTimerManager({
      file: join(dir, "voice-timers.json"),
      now: () => clock.now,
    });
    const { id } = timers.setTimer(600_000, "pasta");
    timers.stop();
    await timers.flush();
    const memory = new FastFollowUps({ now: () => clock.now });
    return { clock, memory, timers, id };
  }

  it("reads nothing with nothing held, or without the timers", async () => {
    const { memory, timers, id } = await rig();
    expect(memory.read("make that fifteen", timers)).toBeNull();
    memory.bind({ ...BINDING, timerId: id });
    expect(memory.read("make that fifteen", null)).toBeNull();
  });

  it("reads a bare edit as a change to the bound timer by id, and changes nothing", async () => {
    const { clock, memory, timers, id } = await rig();
    memory.bind({ ...BINDING, timerId: id });
    const held = memory.binding();
    clock.now += 1_000;
    const reading = memory.read("make that fifteen", timers);
    expect(reading?.parsed).toEqual({
      kind: "timer",
      subcommand: "replace",
      durationMs: 900_000,
      labelQuery: "pasta",
    });
    expect(reading?.plan).toEqual({
      action: "replace",
      timerId: id,
      label: "pasta",
      durationMs: 900_000,
    });
    expect(memory.binding()).toEqual(held);
    expect(timers.listActive()[0]?.durationMs).toBe(600_000);
  });

  it("never reads a hold-on idiom as a new length", async () => {
    const { memory, timers, id } = await rig();
    memory.bind({ ...BINDING, timerId: id });
    for (const words of [
      "actually, one second",
      "actually one sec",
      "no, a sec",
      "no, one minute",
      "actually, a minute",
      "make it a second",
      "um, no, 1 minute",
      "no, a moment",
      // A bare one, or one more, behind only "no" or "actually" is how people answer each other.
      "No one.",
      "Actually, one.",
      "no, one more",
      "um, no, 1",
      "actually, 1 more",
    ]) {
      expect(memory.read(words, timers), words).toBeNull();
    }
    const binds: readonly (readonly [string, number])[] = [
      ["make that one minute", 60_000],
      ["change it to a minute", 60_000],
      ["a minute instead", 60_000],
      ["actually, two minutes", 120_000],
      ["no, 20", 1_200_000],
      ["make that one", 60_000],
    ];
    for (const [words, durationMs] of binds) {
      expect(memory.read(words, timers)?.plan, words).toEqual({
        action: "replace",
        timerId: id,
        label: "pasta",
        durationMs,
      });
    }
    expect(memory.read("make it one more", timers)?.plan).toEqual({
      action: "extend",
      timerId: id,
      label: "pasta",
      addMs: 60_000,
      remainingMs: 660_000,
    });
  });

  it("reads an answer to her question by id, and changes nothing", async () => {
    const { clock, memory, timers, id } = await rig();
    const tea = timers.setTimer(1_200_000, "tea");
    timers.stop();
    await timers.flush();
    memory.ask({
      kind: "timer",
      command: { kind: "replace", durationMs: 900_000, unit: "m" },
      candidateIds: [id, tea.id],
      labels: ["pasta", "tea"],
      spokenCount: 2,
    });
    const held = memory.question();
    clock.now += 1_000;
    for (const words of ["the tea one", "Tea.", "um, the second one please", "the last timer"]) {
      const reading = memory.read(words, timers);
      expect(reading?.parsed, words).toEqual({
        kind: "timer",
        subcommand: "replace",
        durationMs: 900_000,
        labelQuery: "tea",
      });
      expect(reading?.plan, words).toEqual({
        action: "replace",
        timerId: tea.id,
        label: "tea",
        durationMs: 900_000,
      });
      expect(reading?.unit, words).toBe("m");
    }
    // Not an answer, and nothing it reads is acted on: the question stays for the handler.
    for (const words of ["tea please and pasta", "the third one", "both", "steak"]) {
      expect(memory.read(words, timers), words).toBeNull();
    }
    expect(memory.question()).toEqual(held);
    expect(timers.listActive().map((t) => t.durationMs)).toEqual([600_000, 1_200_000]);
  });

  it("never reads words past the parser's 180 characters", async () => {
    const { memory, timers, id } = await rig();
    memory.bind({ ...BINDING, timerId: id });
    expect(memory.read(`${"um, ".repeat(10)}make that fifteen`, timers)).not.toBeNull();
    expect(memory.read(`${"um, ".repeat(46)}make that fifteen`, timers)).toBeNull();
  });
});
