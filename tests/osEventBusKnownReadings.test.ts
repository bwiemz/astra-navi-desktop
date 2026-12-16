import { describe, expect, it } from "vitest";
import { signalsFromOsContext } from "../src/core/attention.ts";
import {
  OsContextEventBus,
  type OsContextChangeEvent,
  type OsContextEventBusOptions,
} from "../src/core/osEventBus.ts";
import type { PlatformAdapter } from "../src/core/platform/adapter.ts";

const noIdle = (): Promise<{ idleMs: number; signal: "none" }> =>
  Promise.resolve({ idleMs: 0, signal: "none" });

function adapterWith(detect: () => Promise<string | null>): PlatformAdapter {
  return {
    windowManager: { layout: () => Promise.resolve({ width: 1, height: 1, windows: [] }) },
    gameDetector: { activeFullscreenGame: detect },
    audioLoopback: { listStreams: () => Promise.resolve([]) },
  } as unknown as PlatformAdapter;
}

function busWith(options: OsContextEventBusOptions = {}): OsContextEventBus {
  return new OsContextEventBus({ desktopIdleFn: noIdle, ...options });
}

describe("known readings on the OS bus", () => {
  it("a game detector that throws gives gameKnown false; one that answers null gives true", async () => {
    let answer: () => Promise<string | null> = () => Promise.reject(new Error("no card"));
    const bus = busWith({ adapter: adapterWith(() => answer()) });
    expect((await bus.pollOnce({ forceEmit: true })).gameKnown).toBe(false);
    answer = () => Promise.resolve(null);
    expect((await bus.pollOnce({ forceEmit: true })).gameKnown).toBe(true);
  });

  it("with inGame set, inGameKnown decides, and inGame alone counts as known", async () => {
    let known = false;
    const bus = busWith({ inGame: () => null, inGameKnown: () => known });
    expect((await bus.pollOnce({ forceEmit: true })).gameKnown).toBe(false);
    known = true;
    expect((await bus.pollOnce({ forceEmit: true })).gameKnown).toBe(true);
    const alone = busWith({ inGame: () => null });
    expect((await alone.pollOnce({ forceEmit: true })).gameKnown).toBe(true);
  });

  it("a lock push, a lock-probe answer and a screen-lock idle reading each give lockKnown true", async () => {
    expect(busWith().setScreenLocked(false).lockKnown).toBe(true);
    const probed = busWith({ isScreenLocked: () => false });
    expect((await probed.pollOnce({ forceEmit: true })).lockKnown).toBe(true);
    const idle = busWith({
      desktopIdleFn: () => Promise.resolve({ idleMs: 0, signal: "screen-lock" }),
    });
    expect((await idle.pollOnce({ forceEmit: true })).lockKnown).toBe(true);
  });

  it("an idle time from the desktop alone leaves lockKnown false", async () => {
    const bus = busWith({
      desktopIdleFn: () => Promise.resolve({ idleMs: 1000, signal: "desktop" }),
    });
    expect((await bus.pollOnce({ forceEmit: true })).lockKnown).toBe(false);
  });

  it("setGameState gives gameKnown true", () => {
    const bus = busWith();
    expect(bus.setGameState(null).gameKnown).toBe(true);
    expect(busWith().setGameState("Some Game").gameKnown).toBe(true);
  });

  it("knowledge changing alone is a change subscribers hear", async () => {
    let answer: () => Promise<string | null> = () => Promise.reject(new Error("no card"));
    const bus = busWith({ adapter: adapterWith(() => answer()) });
    const events: OsContextChangeEvent[] = [];
    bus.subscribe((event) => events.push(event));
    await bus.pollOnce({ forceEmit: true });
    answer = () => Promise.resolve(null);
    await bus.pollOnce();
    const last = events[events.length - 1];
    expect(last?.changedFields).toContain("gameKnown");
  });

  it("toAttentionSignals and signalsFromOsContext carry both", async () => {
    const bus = busWith({ isScreenLocked: () => false });
    const snap = await bus.pollOnce({ forceEmit: true });
    expect(snap.gameKnown && snap.lockKnown).toBe(true);
    for (const signals of [bus.toAttentionSignals(), signalsFromOsContext(snap)]) {
      expect(signals.gameKnown).toBe(snap.gameKnown);
      expect(signals.lockKnown).toBe(snap.lockKnown);
    }
  });
});
