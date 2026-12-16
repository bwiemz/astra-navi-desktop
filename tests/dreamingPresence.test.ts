import { describe, expect, it } from "vitest";
import { probeDreamingWindow, type DreamingProbeDeps } from "../src/core/dreamingProbe.ts";
import { desktopIdle, type DesktopIdle } from "../src/core/idleCheck.ts";
import { canRunMemoryDreaming } from "../src/core/memoryDreamer.ts";

const NOW = Date.parse("2026-12-04T03:00:00.000Z");
const MINUTE = 60_000;

/** Every machine reading the probe takes, fixed: no desktop, GPU or power command is run. */
function deps(overrides: Partial<DreamingProbeDeps>): DreamingProbeDeps {
  return {
    enabled: true,
    yieldToGames: true,
    gameActive: false,
    conversationActive: false,
    lastTurnEndedAtMs: 0,
    minIdleMinutes: 20,
    nowMs: () => NOW,
    isOnAcPowerFn: async () => true,
    readGpuTempFn: async () => 40,
    readGpuVramFn: async () => ({ freeBytes: 12e9, totalBytes: 16e9, busyPercent: 2 }),
    ...overrides,
  };
}

const idle = (reading: DesktopIdle) => async (): Promise<DesktopIdle> => reading;

describe("dreaming treats the user as present unless it can tell they are away", () => {
  it("with no idle signal and no chat since start, the user is present", async () => {
    const state = await probeDreamingWindow(deps({ sessionIdleMsFn: async () => null }));
    expect(state.userAway).toBe(false);
    const gate = canRunMemoryDreaming(state);
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toMatch(/can't tell whether you're away/);
  });

  it("with no idle signal, a real chat that ended long enough ago is the fallback", async () => {
    const recent = await probeDreamingWindow(
      deps({ sessionIdleMsFn: async () => null, lastTurnEndedAtMs: NOW - 5 * MINUTE }),
    );
    expect(recent.userAway).toBe(false);
    expect(canRunMemoryDreaming(recent).reason).toMatch(/20 minutes after your last chat/);

    const longAgo = await probeDreamingWindow(
      deps({ sessionIdleMsFn: async () => null, lastTurnEndedAtMs: NOW - 40 * MINUTE }),
    );
    expect(longAgo.userAway).toBe(true);
    expect(longAgo.idleSignal).toBe("last-chat");
    expect(canRunMemoryDreaming(longAgo).allowed).toBe(true);
  });

  it("where the screen lock is the only signal (KDE Plasma on Wayland), an unlocked screen is presence", async () => {
    const unlocked = await probeDreamingWindow(
      deps({
        desktopIdleFn: idle({ idleMs: 0, signal: "screen-lock" }),
        // A chat long ago does not count: the desktop can say more than that.
        lastTurnEndedAtMs: NOW - 120 * MINUTE,
      }),
    );
    expect(unlocked.userAway).toBe(false);
    expect(canRunMemoryDreaming(unlocked).reason).toMatch(/locked for 20 minutes/);

    const lockedBriefly = await probeDreamingWindow(
      deps({ desktopIdleFn: idle({ idleMs: 5 * MINUTE, signal: "screen-lock" }) }),
    );
    expect(lockedBriefly.userAway).toBe(false);

    const lockedLong = await probeDreamingWindow(
      deps({ desktopIdleFn: idle({ idleMs: 40 * MINUTE, signal: "screen-lock" }) }),
    );
    expect(lockedLong.userAway).toBe(true);
    expect(canRunMemoryDreaming(lockedLong).allowed).toBe(true);
  });

  it("reported desktop idle time still decides when the desktop gives it", async () => {
    const busy = await probeDreamingWindow(
      deps({ desktopIdleFn: idle({ idleMs: 2 * MINUTE, signal: "desktop" }) }),
    );
    expect(busy.userAway).toBe(false);
    const away = await probeDreamingWindow(
      deps({ desktopIdleFn: idle({ idleMs: 45 * MINUTE, signal: "desktop" }) }),
    );
    expect(away.userAway).toBe(true);
    expect(canRunMemoryDreaming(away).allowed).toBe(true);
  });
});

describe("desktopIdle reads the screen lock where idle time is not reported", () => {
  /** Answers the way KDE Plasma 6 on Wayland does: no idle time, but the lock state. */
  function kdeWayland(locked: boolean, lockedSeconds: number) {
    return async (command: string, args: readonly string[]): Promise<string> => {
      const method = args[args.indexOf("--method") + 1] ?? "";
      if (command === "xprintidle") throw Object.assign(new Error("not found"), { code: "ENOENT" });
      if (method.endsWith("GetSessionIdleTime")) {
        throw new Error(
          "GDBus.Error:org.freedesktop.DBus.Error.NotSupported: GetSessionIdleTime is not supported on this platform",
        );
      }
      if (method.endsWith("GetActiveTime")) return `(uint32 ${lockedSeconds},)\n`;
      if (method.endsWith("GetActive")) return `(${locked},)\n`;
      throw new Error(`unexpected ${command} ${args.join(" ")}`);
    };
  }

  it("locked for 40 minutes reads as 40 minutes idle; unlocked as present", async () => {
    expect(await desktopIdle(kdeWayland(true, 2400))).toEqual({
      idleMs: 2_400_000,
      signal: "screen-lock",
      locked: true,
    });
    expect(await desktopIdle(kdeWayland(false, 0))).toEqual({
      idleMs: 0,
      signal: "screen-lock",
      locked: false,
    });
  });

  it("reported idle time wins, and nothing readable is unknown", async () => {
    const x11 = async (command: string): Promise<string> => {
      if (command === "gdbus") throw new Error("no session bus");
      return "125000\n";
    };
    expect(await desktopIdle(x11)).toEqual({ idleMs: 125_000, signal: "desktop" });
    const nothing = async (): Promise<string> => {
      throw new Error("unavailable");
    };
    expect(await desktopIdle(nothing)).toEqual({ idleMs: null, signal: "none" });
  });
});
