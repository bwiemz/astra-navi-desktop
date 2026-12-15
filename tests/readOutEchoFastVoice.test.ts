import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FastFollowUps } from "../src/core/fastFollowUps.ts";
import {
  actsOverReadOut,
  FastVoiceTimerManager,
  tryHandleFastVoiceCommand,
  type FastVoiceAudioFrame,
  type FastVoiceCommandContext,
  type ParsedFastVoiceCommand,
} from "../src/core/fastVoiceCommands.ts";

const START = 1_700_000_000_000;
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

async function rig() {
  const dir = await mkdtemp(join(tmpdir(), "astra-read-out-echo-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const clock = { now: START };
  const timers = new FastVoiceTimerManager({
    file: join(dir, "voice-timers.json"),
    now: () => clock.now,
  });
  await timers.start();
  cleanups.push(async () => timers.stop());
  const followUps = new FastFollowUps({ now: () => clock.now });
  const frames: FastVoiceAudioFrame[] = [];
  const setHandsOff = vi.fn();
  const base: FastVoiceCommandContext = {
    timers,
    followUps,
    setHandsOff,
    onAudioFrame: (frame) => frames.push(frame),
  };
  const say = (words: string, extra: FastVoiceCommandContext = {}) =>
    tryHandleFastVoiceCommand(words, { ...base, ...extra });
  return { timers, clock, followUps, frames, setHandsOff, say };
}

describe("actsOverReadOut", () => {
  const set = { kind: "timer", subcommand: "set", durationMs: 60_000, label: "timer" } as const;

  it("is true for the commands that make her do less or only read", () => {
    const yes: (ParsedFastVoiceCommand | string)[] = [
      { kind: "stop" },
      { kind: "mute", muted: true, target: "mic" },
      { kind: "hands_off", enabled: true },
      { kind: "timer", subcommand: "status", labelQuery: null },
      { kind: "timer", subcommand: "clarify", reason: "unclear_correction" },
      { kind: "task_status", variant: "status" },
      { kind: "watch", subcommand: "list" },
      "voice.mute",
      "coach.nextStep",
    ] as never;
    for (const cmd of yes) expect(actsOverReadOut(cmd), JSON.stringify(cmd)).toBe(true);
  });

  it("is false for everything that starts, changes or undoes something", () => {
    const no: (ParsedFastVoiceCommand | string)[] = [
      { kind: "mute", muted: false, target: "mic" },
      { kind: "hands_off", enabled: false },
      set,
      { kind: "timer", subcommand: "set_many", timers: [] },
      { kind: "timer", subcommand: "replace", durationMs: 60_000, labelQuery: null },
      { kind: "timer", subcommand: "cancel", labelQuery: null },
      { kind: "undo" },
      { kind: "app_launch", query: "firefox" },
      { kind: "watch", subcommand: "cancel", target: null },
      "coach.start",
    ] as never;
    for (const cmd of no) expect(actsOverReadOut(cmd), JSON.stringify(cmd)).toBe(false);
  });
});

describe("tryHandleFastVoiceCommand over a read-out", () => {
  it("does not resume hands", async () => {
    const { say, setHandsOff, frames } = await rig();
    const res = await say("resume hands", { overReadOut: true });
    expect(res).toEqual({ matched: false });
    expect(setHandsOff).not.toHaveBeenCalled();
    expect(frames).toEqual([]);
    // Control: the same words act without the flag.
    expect((await say("resume hands")).matched).toBe(true);
    expect(setHandsOff).toHaveBeenCalledWith(false);
  });

  it("does not set a timer", async () => {
    const { say, timers, frames } = await rig();
    expect(await say("set a 5 minute timer", { overReadOut: true })).toEqual({ matched: false });
    expect(timers.listActive()).toEqual([]);
    expect(frames).toEqual([]);
    expect((await say("set a 5 minute timer")).matched).toBe(true);
    expect(timers.listActive()).toHaveLength(1);
  });

  it("still stops, as it does without the flag", async () => {
    const { say } = await rig();
    const stopSpeaking = vi.fn();
    const over = await say("stop", { overReadOut: true, stopSpeaking });
    const plain = await say("stop", { stopSpeaking });
    expect(over.matched).toBe(true);
    expect(plain.matched).toBe(true);
    expect(stopSpeaking).toHaveBeenCalledTimes(2);
  });

  it("does not read a bound timer's follow-up, and keeps the binding", async () => {
    const { say, timers, clock, followUps } = await rig();
    await say("set a 10 minute timer for pasta");
    const pasta = timers.listActive()[0];
    if (!pasta) throw new Error("the timer was not set");
    const bound = followUps.binding();
    expect(bound).not.toBeNull();
    clock.now += 10_000;
    const before = timers.remainingMsOf(pasta);

    const over = await say("make that fourteen", { overReadOut: true });
    expect(over).toEqual({ matched: false });
    expect(timers.listActive()).toEqual([pasta]);
    expect(timers.remainingMsOf(pasta)).toBe(before);
    expect(followUps.binding()).toEqual(bound);

    // Control: without the flag the same words re-time it.
    const plain = await say("make that fourteen");
    expect(plain.matched).toBe(true);
    const retimed = timers.listActive()[0];
    if (!retimed) throw new Error("the timer is gone");
    expect(timers.remainingMsOf(retimed)).toBeGreaterThan(before);
  });

  it("does not answer an open question, and leaves it open", async () => {
    const { say, timers, followUps } = await rig();
    await say("set a 10 minute timer for pasta");
    await say("set a 20 minute timer for tea");
    const asked = await say("cancel the timer");
    expect(asked.matched).toBe(true);
    const question = followUps.question();
    expect(question).not.toBeNull();
    const before = timers.listActive();

    const over = await say("the first one", { overReadOut: true });
    expect(over).toEqual({ matched: false });
    expect(timers.listActive()).toEqual(before);
    expect(followUps.question()).toEqual(question);

    // Control: without the flag the answer cancels the first timer.
    const plain = await say("the first one");
    expect(plain.matched).toBe(true);
    expect(timers.listActive()).toHaveLength(1);
    expect(followUps.question()).toBeNull();
  });
});
