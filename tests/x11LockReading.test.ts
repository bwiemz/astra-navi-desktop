import { describe, expect, it } from "vitest";
import { detectFocusContext } from "../src/core/attention.ts";
import { desktopIdle, type DesktopIdle, type IdleCommandRunner } from "../src/core/idleCheck.ts";
import { OsContextEventBus } from "../src/core/osEventBus.ts";

/**
 * GNOME and KDE on X11 report idle time, and the screen saver there also answers whether the
 * lock screen is up. Her reading stopped at the idle time and never asked about the lock, so on
 * those desktops a lock went unseen and a pushed "unlocked" (a wake) was taken at its word.
 */

interface Asked {
  method: string;
  timeoutMs: number | undefined;
}

/** Answers as an X11 desktop does: idle time, and the lock state when asked. */
function x11Desktop(
  answer: { idleMs?: number; xprintidle?: number; active: string | Error },
  asked: Asked[] = [],
): IdleCommandRunner {
  return async (command, args, options) => {
    const method = args[args.indexOf("--method") + 1] ?? command;
    asked.push({ method, timeoutMs: options?.timeoutMs });
    if (command === "xprintidle") {
      if (answer.xprintidle === undefined) throw new Error("not installed");
      return `${answer.xprintidle}\n`;
    }
    if (method.endsWith("GetSessionIdleTime")) {
      if (answer.idleMs === undefined) throw new Error("NotSupported");
      return `(uint32 ${answer.idleMs},)\n`;
    }
    if (method.endsWith(".GetActive")) {
      if (answer.active instanceof Error) throw answer.active;
      return answer.active;
    }
    throw new Error(`unexpected ${command} ${args.join(" ")}`);
  };
}

describe("desktopIdle asks about the lock where the desktop reports idle time", () => {
  it("reads the lock screen as up, and keeps the idle time", async () => {
    expect(await desktopIdle(x11Desktop({ idleMs: 5000, active: "(true,)\n" }))).toEqual({
      idleMs: 5000,
      signal: "desktop",
      locked: true,
    });
  });

  it("reads the lock screen as down", async () => {
    expect(await desktopIdle(x11Desktop({ idleMs: 5000, active: "(false,)\n" }))).toEqual({
      idleMs: 5000,
      signal: "desktop",
      locked: false,
    });
  });

  it("asks it with a short limit of its own", async () => {
    const asked: Asked[] = [];
    await desktopIdle(x11Desktop({ idleMs: 5000, active: "(false,)\n" }, asked));
    expect(asked.find((call) => call.method.endsWith(".GetActive"))?.timeoutMs).toBe(1000);
  });

  it("asks it where xprintidle gave the idle time too", async () => {
    expect(await desktopIdle(x11Desktop({ xprintidle: 7000, active: "(true,)\n" }))).toEqual({
      idleMs: 7000,
      signal: "desktop",
      locked: true,
    });
  });

  it("no answer leaves the lock unknown, never unlocked", async () => {
    for (const active of [new Error("ServiceUnknown"), "garbled\n", "(uint32 3,)\n"]) {
      const idle = await desktopIdle(x11Desktop({ idleMs: 5000, active }));
      expect(idle).toEqual({ idleMs: 5000, signal: "desktop" });
      expect("locked" in idle).toBe(false);
    }
  });
});

const IDLE_AT_DESK: DesktopIdle = { idleMs: 1000, signal: "desktop" };

describe("the OS bus takes a lock read alongside the idle time", () => {
  it("is locked when the screen saver says so", async () => {
    const bus = new OsContextEventBus({
      desktopIdleFn: async () => ({ ...IDLE_AT_DESK, locked: true }),
    });
    expect((await bus.pollOnce({ forceEmit: true })).screenLocked).toBe(true);
  });

  it("a pushed unlocked (a wake) does not unlock while the screen saver says locked", async () => {
    const bus = new OsContextEventBus({
      desktopIdleFn: async () => ({ ...IDLE_AT_DESK, locked: true }),
    });
    await bus.pollOnce({ forceEmit: true });
    bus.setScreenLocked(true);
    expect(bus.setScreenLocked(false).screenLocked).toBe(true);
    expect((await bus.pollOnce({ forceEmit: true })).screenLocked).toBe(true);
  });

  it("a poll whose lock question goes unanswered keeps a lock read just before", async () => {
    let clock = 1_000_000;
    const readings: DesktopIdle[] = [{ ...IDLE_AT_DESK, locked: true }, IDLE_AT_DESK];
    const bus = new OsContextEventBus({
      now: () => clock,
      desktopIdleFn: async () => readings.shift() ?? IDLE_AT_DESK,
    });
    expect((await bus.pollOnce({ forceEmit: true })).screenLocked).toBe(true);
    // The screen saver is slow to answer once: the lock it read 3 s ago still holds.
    clock += 3_000;
    expect((await bus.pollOnce({ forceEmit: true })).screenLocked).toBe(true);
    // Unanswered for longer than that, it is not kept for ever: a service gone for good would
    // otherwise leave her locked.
    clock += 15_000;
    expect((await bus.pollOnce({ forceEmit: true })).screenLocked).toBe(false);
  });

  it("is unlocked when it says unlocked, and when it was never read", async () => {
    for (const idle of [{ ...IDLE_AT_DESK, locked: false }, IDLE_AT_DESK]) {
      const bus = new OsContextEventBus({ desktopIdleFn: async () => idle });
      expect((await bus.pollOnce({ forceEmit: true })).screenLocked).toBe(false);
    }
  });
});

describe("the focus reading takes a lock read alongside the idle time", () => {
  it("is away from the desk when the screen saver says locked, though idle time is short", async () => {
    const context = await detectFocusContext({
      desktopIdleFn: async () => ({ ...IDLE_AT_DESK, locked: true }),
    });
    expect(context.screenLocked).toBe(true);
  });
});
