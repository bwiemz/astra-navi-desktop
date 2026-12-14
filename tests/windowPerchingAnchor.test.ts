/**
 * RB67: on KDE Plasma Wayland her window's new size lands a frame or more after it is asked for.
 * A move sent with the resize lands first, at the old size, and her body flashes 150–160 px to the
 * side (live check run 3). On a bridge that anchors in the compositor, the perch script keeps her
 * corner inside KWin when the size lands, so the controller tells it the corner first and sends no
 * move until KWin reports where the new size put her.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KwinPerchActiveWindow, KwinPerchEvent } from "../src/main/kwin.ts";
import { WindowPerchController, type PerchBridgeLike } from "../src/main/windowPerching.ts";
import type { PerchDisplay, PerchRect } from "../src/shared/windowPerching.ts";
import type { StageAnchor } from "../src/shared/workPresence.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const SCREEN: PerchDisplay = {
  id: "DP-1",
  workArea: { x: 0, y: 0, width: 1600, height: 900 },
  bounds: { x: 0, y: 0, width: 1600, height: 900 },
  scaleFactor: 1,
  primary: true,
};
const HOME: PerchRect = { x: 1296, y: 462, width: 280, height: 430 };
/** A spot near the top of the screen, where her balloon opens below her (run 3's KCalc spot). */
const SPOT: PerchRect = { x: 840, y: 104, width: 280, height: 430 };
/** SPOT grown to 440x820 about its top-right, then clamped into the 900 px tall screen. */
const SPOT_GROWN: PerchRect = { x: 680, y: 80, width: 440, height: 820 };

const OPEN_GATE = {
  windowVisible: true,
  windowMode: "floating",
  handsOff: false,
  gameActive: false,
  screenLocked: false,
} as const;

interface FakeBridge extends PerchBridgeLike {
  running: boolean;
}

interface Harness {
  controller: WindowPerchController;
  /** Every command the bridge was given, in order: "anchor top", "move 680,80", "stop". */
  log: string[];
  /** The commands given since `mark`. */
  since(mark: number): string[];
  /** What main's `resizeWindow` does on KDE Wayland: the anchor first, then the new size. */
  resize(width: number, height: number, anchor: StageAnchor): void;
  /** A compositor event saying where her window is. */
  report(rect: PerchRect, type?: KwinPerchEvent["type"], active?: KwinPerchActiveWindow): void;
  /**
   * Makes her clock read `ms` behind the timers' clock. In Node a timer can run when `Date.now()`
   * has moved a millisecond less than its delay (libuv truncates its own clock).
   */
  setClockLag(ms: number): void;
}

function makeHarness(options: { anchors: boolean }): Harness {
  const log: string[] = [];
  let clockLagMs = 0;
  const controller = new WindowPerchController({
    backend: "kwin-wayland",
    getLayout: async () => null,
    getDisplays: () => [SCREEN],
    getCursorPoint: () => null,
    // Electron's bounds on Wayland: the size only, at (0, 0).
    getStageBounds: () => ({ x: 0, y: 0, width: 280, height: 430 }),
    setStageBounds: () => undefined,
    ownPid: 9999,
    now: () => Date.now() - clockLagMs,
    kwin: {
      appId: "astra-navi-desktop",
      title: "Astra Navi",
      scriptDir: "/nonexistent",
      createBridge: () => {
        const bridge: FakeBridge = {
          running: false,
          start: async () => {
            bridge.running = true;
            return true;
          },
          sendMove: (x, y) => log.push(`move ${x},${y}`),
          sendRestore: (x, y) => log.push(`restore ${x},${y}`),
          stop: async () => {
            bridge.running = false;
            log.push("stop");
          },
          ...(options.anchors
            ? { sendAnchor: (edge: StageAnchor) => log.push(`anchor ${edge}`) }
            : {}),
        };
        return bridge;
      },
    },
  });
  return {
    controller,
    log,
    since: (mark) => log.slice(mark),
    resize: (width, height, anchor) => {
      controller.beforeStageResize(anchor);
      controller.notifyStageSize({ width, height }, anchor);
    },
    report: (rect, type = "companion", active) => {
      controller.handleKwinEvent({
        type,
        companionRect: { ...rect },
        userDragging: false,
        cursor: null,
        displays: [SCREEN],
        desktopSize: { width: 1600, height: 900 },
        ...(active ? { active } : {}),
      });
    },
    setClockLag: (ms) => {
      clockLagMs = ms;
    },
  };
}

function moveOf(entry: string | undefined): { x: number; y: number } | null {
  const m = /^(?:move|restore) (-?\d+),(-?\d+)$/.exec(entry ?? "");
  return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
}

function movesIn(entries: readonly string[]): Array<{ x: number; y: number }> {
  return entries.map(moveOf).filter((m): m is { x: number; y: number } => m !== null);
}

/** Travel-only: send her to `spot` from HOME on the KWin bridge and let her settle there. */
async function settleAt(h: Harness, spot: PerchRect): Promise<void> {
  h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
  expect(h.controller.visit(spot)).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  h.report(HOME);
  await vi.advanceTimersByTimeAsync(4000);
  expect(h.controller.getTelemetry().stageRect).toEqual(spot);
}

describe("RB67: her window's resize is anchored inside KWin, not chased with a move", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("tells the compositor her corner before anything moves, and only when it changes", async () => {
    const h = makeHarness({ anchors: true });
    await settleAt(h, SPOT);
    const mark = h.log.length;

    h.resize(440, 820, "top");
    expect(h.since(mark)).toEqual(["anchor top"]);
    // The same corner again is not sent again.
    h.controller.beforeStageResize("top");
    expect(h.since(mark)).toEqual(["anchor top"]);

    h.report(SPOT_GROWN);
    await vi.advanceTimersByTimeAsync(2000);
    // KWin already put her where she belongs: nothing to move.
    expect(h.since(mark)).toEqual(["anchor top"]);
    expect(h.controller.getTelemetry().stageRect).toEqual(SPOT_GROWN);

    // The fold back to compact keeps the same corner: no anchor, and she is back exactly at SPOT.
    h.resize(280, 430, "top");
    h.report(SPOT);
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.since(mark)).toEqual(["anchor top"]);
    expect(h.controller.getTelemetry().stageRect).toEqual(SPOT);

    h.controller.beforeStageResize("bottom");
    expect(h.since(mark)).toEqual(["anchor top", "anchor bottom"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("forgets the corner it sent once the bridge stops, as a new script starts afresh", async () => {
    const h = makeHarness({ anchors: true });
    await settleAt(h, SPOT);
    h.controller.beforeStageResize("bottom");
    h.controller.endVisit();
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.log.at(-1)).toBe("stop");

    h.controller.visit(SPOT);
    await vi.advanceTimersByTimeAsync(0);
    h.report(HOME);
    const mark = h.log.length;
    h.controller.beforeStageResize("bottom");
    expect(h.since(mark)).toEqual(["anchor bottom"]);
    await h.controller.dispose();
  });

  it("sends no move for the resize until KWin reports the new size, then flies on from the reported rect", async () => {
    const h = makeHarness({ anchors: true });
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    h.controller.visit(SPOT);
    await vi.advanceTimersByTimeAsync(0);
    h.report(HOME);
    await vi.advanceTimersByTimeAsync(16 * 3);
    const before = moveOf(h.log.at(-1));
    if (!before) throw new Error(`expected a move mid-flight, got ${h.log.at(-1)}`);
    expect(Math.hypot(before.x - SPOT.x, before.y - SPOT.y)).toBeGreaterThan(200);
    const mark = h.log.length;

    h.resize(440, 820, "top");
    // A report from before the new size landed does not end the wait.
    h.report({ ...before, width: 280, height: 430 }, "cursor");
    await vi.advanceTimersByTimeAsync(16 * 6);
    expect(h.since(mark)).toEqual(["anchor top"]);

    // KWin kept her top-right; this one sits 24 px lower than the controller's own guess would.
    const reported: PerchRect = {
      x: before.x + 280 - 440,
      y: before.y + 24,
      width: 440,
      height: 820,
    };
    h.report(reported);
    await vi.advanceTimersByTimeAsync(16);
    const after = movesIn(h.since(mark));
    const first = after[0];
    if (!first) throw new Error("expected the flight to go on after the report");
    // One frame on from where KWin put her, toward the spot: never back to the guess first.
    expect(first.x).toBeLessThanOrEqual(reported.x);
    expect(first.y).toBeLessThanOrEqual(reported.y);
    expect(first.y).toBeGreaterThan(before.y);
    expect(Math.hypot(first.x - reported.x, first.y - reported.y)).toBeLessThan(24);

    await vi.advanceTimersByTimeAsync(4000);
    expect(h.controller.getTelemetry().stageRect).toEqual(SPOT_GROWN);
    expect(movesIn(h.since(mark)).at(-1)).toEqual({ x: SPOT_GROWN.x, y: SPOT_GROWN.y });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for the last size asked for when a second resize comes before any report", async () => {
    const h = makeHarness({ anchors: true });
    await settleAt(h, SPOT);
    const mark = h.log.length;
    h.resize(440, 820, "top");
    h.resize(280, 430, "top");
    // The grown size landing on its way is not the size waited for.
    h.report(SPOT_GROWN);
    await vi.advanceTimersByTimeAsync(100);
    expect(movesIn(h.since(mark))).toEqual([]);
    h.report(SPOT);
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.since(mark)).toEqual(["anchor top"]);
    expect(h.controller.getTelemetry().stageRect).toEqual(SPOT);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("falls back to placing her itself 250 ms after the resize when KWin never reports", async () => {
    const h = makeHarness({ anchors: true });
    await settleAt(h, SPOT);
    const mark = h.log.length;

    h.resize(440, 820, "top");
    await vi.advanceTimersByTimeAsync(249);
    expect(h.since(mark)).toEqual(["anchor top"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.since(mark)).toEqual(["anchor top", `move ${SPOT_GROWN.x},${SPOT_GROWN.y}`]);

    // A late report moves nothing more.
    h.report(SPOT_GROWN);
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.since(mark)).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the fallback timer ends the wait even when it runs before her clock reaches the deadline", async () => {
    const h = makeHarness({ anchors: true });
    await settleAt(h, SPOT);
    const mark = h.log.length;

    h.resize(440, 820, "top");
    // The timer runs when her clock has moved only 249 ms.
    h.setClockLag(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(h.since(mark)).toEqual(["anchor top", `move ${SPOT_GROWN.x},${SPOT_GROWN.y}`]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a fallback timer that runs early never leaves her frozen mid-flight", async () => {
    const h = makeHarness({ anchors: true });
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    h.controller.visit(SPOT);
    await vi.advanceTimersByTimeAsync(0);
    h.report(HOME);
    await vi.advanceTimersByTimeAsync(16 * 3);
    const mark = h.log.length;

    h.resize(440, 820, "top");
    h.setClockLag(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(movesIn(h.since(mark))).toHaveLength(1);
    // No KWin event comes: the flight still goes on to the spot.
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.controller.getTelemetry().stageRect).toEqual(SPOT_GROWN);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a bridge that cannot anchor still gets its move with the resize, as before", async () => {
    const h = makeHarness({ anchors: false });
    await settleAt(h, SPOT);
    const mark = h.log.length;
    h.resize(440, 820, "top");
    expect(h.since(mark)).toEqual([`move ${SPOT_GROWN.x},${SPOT_GROWN.y}`]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.since(mark)).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("with perching on, she still snaps to the perch's target once the report comes", async () => {
    const work: KwinPerchActiveWindow = {
      id: "{work}",
      app: "org.kde.kwrite",
      title: "notes",
      privateInKwin: false,
      pid: 4242,
      fullScreen: false,
      minimized: false,
      maximized: false,
      dialog: false,
      normalWindow: true,
      displayId: "DP-1",
      rect: { x: 300, y: 500, width: 900, height: 360 },
    };
    const perchAndGrow = async (
      anchors: boolean,
    ): Promise<{ h: Harness; mark: number; perched: PerchRect }> => {
      const h = makeHarness({ anchors });
      h.controller.syncGate({ ...OPEN_GATE, enabled: true, travel: true });
      await vi.advanceTimersByTimeAsync(0);
      h.report(HOME, "companion", work);
      await vi.advanceTimersByTimeAsync(3000);
      const perched = h.controller.getTelemetry().stageRect;
      if (!perched) throw new Error("expected her perched on the work window");
      expect(h.controller.getStatus().state).toBe("perched");
      const mark = h.log.length;
      h.resize(440, 820, "bottom");
      return { h, mark, perched };
    };

    // Today's behaviour on a bridge that cannot anchor: the snapped target, sent at once.
    const plain = await perchAndGrow(false);
    const target = moveOf(plain.h.since(plain.mark)[0]);
    if (!target) throw new Error("expected the snapped target move");
    await plain.h.controller.dispose();

    const anchoring = await perchAndGrow(true);
    const { h, mark, perched } = anchoring;
    expect(h.since(mark)).toEqual(["anchor bottom"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(h.since(mark)).toEqual(["anchor bottom"]);

    // KWin kept her bottom-right, clamped at the top; 12 px off the perch's target, so the snap
    // shows.
    h.report({
      x: perched.x + 280 - 440 + 12,
      y: Math.max(SCREEN.workArea.y, perched.y + 430 - 820),
      width: 440,
      height: 820,
    });
    expect(h.since(mark)).toEqual(["anchor bottom", `move ${target.x},${target.y}`]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(movesIn(h.since(mark))).toEqual([target]);
    expect(h.controller.getTelemetry().stageRect).toEqual({ ...target, width: 440, height: 820 });
    await h.controller.dispose();
  });
});
