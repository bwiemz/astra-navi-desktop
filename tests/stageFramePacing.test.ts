/**
 * Phase 7c (G28): average-rate frame pacing for the avatar stage.
 *
 * Strict pacing draws only after a full `1000 / fps` ms since the last frame, so on a display whose
 * refresh is not a multiple of the target every frame slips to the next whole refresh (48 FPS at
 * 144 Hz under the 60 cap) and a refresh that lands a hair early is refused outright. Average
 * pacing carries the fraction forward, takes a refresh within 2 ms of the due time, and skips
 * after a stall instead of bursting. Strict stays the default and the power-saving fallback.
 *
 * Every test drives the limiter with an injected clock: simulated vsync timestamps.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  StrictFrameRateLimiter,
  type StageFramePacing,
  type StagePace,
} from "../src/renderer/src/spatialStage.ts";
import { createHeadlessStage, restoreGlobals } from "./helpers/headlessStage.ts";

// The real Stage under Babylon's NullEngine, as the other headless stage tests run it.
vi.mock("@babylonjs/core/Engines/engine", async () => {
  const { NullEngine } = await import("@babylonjs/core/Engines/nullEngine");
  return { Engine: NullEngine };
});
vi.mock("babylon-mmd/esm/Loader/sdefInjector", () => ({
  SdefInjector: { OverrideEngineCreateEffect: () => undefined },
}));
vi.mock("babylon-mmd/esm/Runtime/Optimized/mmdWasmInstance", () => ({
  GetMmdWasmInstance: () => Promise.reject(new Error("headless test: skip bullet wasm")),
}));

type LimiterOptions = ConstructorParameters<typeof StrictFrameRateLimiter>[0];

const REFRESH_HZ = [60, 120, 144, 165, 200, 240] as const;

/** Deterministic noise in [0, 1). */
function noise(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** The timestamps at which the limiter drew, over `seconds` of vsyncs at `hz`, jittered by ±`jitterMs`. */
function drawTimes(
  limiter: StrictFrameRateLimiter,
  hz: number,
  pace: StagePace,
  opts: { seconds?: number; jitterMs?: number; skip?: (t: number) => boolean } = {},
): number[] {
  const { seconds = 10, jitterMs = 0, skip } = opts;
  const period = 1000 / hz;
  const rand = noise(hz * 7 + 1);
  const drawn: number[] = [];
  for (let i = 0; i < hz * seconds; i++) {
    const t = i * period + (jitterMs > 0 ? (rand() - 0.5) * 2 * jitterMs : 0);
    if (skip?.(t)) continue;
    if (limiter.shouldRender(t, pace)) drawn.push(t);
  }
  return drawn;
}

function averageFps(times: readonly number[]): number {
  const first = times[0] ?? 0;
  const last = times[times.length - 1] ?? 0;
  return (times.length - 1) / ((last - first) / 1000);
}

/** The most frames drawn in any 1 s window that starts at a drawn frame. */
function maxInOneSecond(times: readonly number[]): number {
  let best = 0;
  let end = 0;
  for (let start = 0; start < times.length; start++) {
    while (end < times.length && (times[end] ?? 0) < (times[start] ?? 0) + 1000) end++;
    best = Math.max(best, end - start);
  }
  return best;
}

function limiter(pacing: StageFramePacing, opts: LimiterOptions = {}): StrictFrameRateLimiter {
  return new StrictFrameRateLimiter({ cap: 60, ...opts, pacing });
}

describe("strict pacing is unchanged (the default)", () => {
  it("is the default pacing", () => {
    expect(new StrictFrameRateLimiter().getPacing()).toBe("strict");
    expect(new StrictFrameRateLimiter({ cap: 60 }).activePacing()).toBe("strict");
  });

  // Today's strict numbers, measured before 7c. They stay as they are (G28 Q3).
  it.each([
    [60, 0, 60],
    [120, 0, 60],
    [144, 0, 48],
    [165, 0, 55],
    [200, 0, 50],
    [240, 0, 60],
    [60, 0.5, 38.3],
    [240, 0.5, 52.6],
  ] as const)(
    "at %d Hz with ±%d ms jitter it still draws %d frames a second",
    (hz, jitter, fps) => {
      const times = drawTimes(new StrictFrameRateLimiter({ cap: 60 }), hz, "lively", {
        jitterMs: jitter,
      });
      expect(averageFps(times)).toBeCloseTo(fps, 1);
    },
  );
});

describe("average pacing reaches the target on any refresh rate", () => {
  for (const jitterMs of [0, 0.5, 1.5]) {
    it.each(REFRESH_HZ)(
      `cap 60 at %d Hz with ±${jitterMs} ms jitter: 60 a second, never over 61 in any second`,
      (hz) => {
        const times = drawTimes(limiter("average"), hz, "lively", { jitterMs });
        expect(averageFps(times)).toBeGreaterThan(59.5);
        expect(averageFps(times)).toBeLessThan(60.5);
        expect(maxInOneSecond(times)).toBeLessThanOrEqual(61);
      },
    );
  }

  it.each([120, 144, 165, 200, 240])(
    "the 120 opt-in reaches 120 a second at %d Hz, never over 121 in any second",
    (hz) => {
      const times = drawTimes(
        limiter("average", { highRefresh120Hz: true, vramTier: "16gb" }),
        hz,
        "lively",
        { jitterMs: 0.5 },
      );
      expect(averageFps(times)).toBeGreaterThan(119.5);
      expect(averageFps(times)).toBeLessThan(120.5);
      expect(maxInOneSecond(times)).toBeLessThanOrEqual(121);
    },
  );

  it("on a display slower than the target it draws every refresh and never more", () => {
    const times = drawTimes(
      limiter("average", { highRefresh120Hz: true, vramTier: "16gb" }),
      60,
      "lively",
    );
    expect(averageFps(times)).toBeCloseTo(60, 1);
  });

  it("draws at most one frame per refresh even when called twice with one timestamp", () => {
    const lim = limiter("average");
    expect(lim.shouldRender(0, "lively")).toBe(true);
    expect(lim.shouldRender(16.7, "lively")).toBe(true);
    expect(lim.shouldRender(16.7, "lively")).toBe(false);
  });

  it("does not draw twice for one timestamp after a frame late by nearly a whole interval", () => {
    // Due at 16.7, drawn at 31.5: the next due time (33.3) is within the slack of now.
    const lim = limiter("average");
    expect(lim.shouldRender(0, "lively")).toBe(true);
    expect(lim.shouldRender(31.5, "lively")).toBe(true);
    expect(lim.shouldRender(31.5, "lively")).toBe(false);
    // Nor for a timestamp that went backwards.
    expect(lim.shouldRender(31.4, "lively")).toBe(false);
    expect(lim.shouldRender(50, "lively")).toBe(true);
  });

  it("skips after a stall instead of bursting: the 60 a second rate right after it", () => {
    const stalled = (t: number): boolean => t > 1000 && t < 1250;
    const times = drawTimes(limiter("average"), 144, "lively", { seconds: 3, skip: stalled });
    const after = times.filter((t) => t >= 1250);
    expect(after.filter((t) => t < 1350)).toHaveLength(6);
    const gaps = after.slice(1, 6).map((t, i) => t - (after[i] ?? 0));
    expect(Math.min(...gaps)).toBeGreaterThan(13);
  });

  it("starts counting again from the last frame when the pace changes", () => {
    const lim = limiter("average");
    const period = 1000 / 144;
    let lastLively = 0;
    for (let i = 0; i <= 144; i++) {
      if (lim.shouldRender(i * period, "lively")) lastLively = i * period;
    }
    // Idle is 20 a second: the next frame is due 50 ms after the last lively one, not at once.
    const idle: number[] = [];
    for (let i = 145; i < 144 * 3; i++) {
      if (lim.shouldRender(i * period, "idle")) idle.push(i * period);
    }
    expect((idle[0] ?? 0) - lastLively).toBeGreaterThanOrEqual(50 - 2);
    expect(averageFps(idle)).toBeCloseTo(20, 0);
  });
});

describe("the power-saving fallback and the clamps", () => {
  it("paces strictly while low power is on, and average again once it is off", () => {
    const lim = limiter("average");
    expect(lim.activePacing()).toBe("average");
    lim.setLowPower(true);
    expect(lim.activePacing()).toBe("strict");
    expect(averageFps(drawTimes(lim, 144, "lively"))).toBeCloseTo(28.8, 1);
    lim.setLowPower(false);
    expect(lim.activePacing()).toBe("average");
    expect(lim.getPacing()).toBe("average");
  });

  it("paces strictly on battery", () => {
    const lim = limiter("average");
    lim.setBatteryPower(true);
    expect(lim.activePacing()).toBe("strict");
    expect(averageFps(drawTimes(lim, 144, "lively"))).toBeCloseTo(48, 1);
  });

  it("switching low power, battery or the VRAM clamp mid-run never bursts", () => {
    const lim = limiter("average", { highRefresh120Hz: true, vramTier: "16gb" });
    const period = 1000 / 144;
    const drawn: number[] = [];
    for (let i = 0; i < 144 * 8; i++) {
      const t = i * period;
      if (i === 144) lim.setLowPower(true);
      if (i === 144 * 2) lim.setLowPower(false);
      if (i === 144 * 3) lim.setBatteryPower(true);
      if (i === 144 * 4) lim.setBatteryPower(false);
      if (i === 144 * 5) lim.setVramTier("8gb");
      if (i === 144 * 6) lim.setVramTier("16gb");
      if (lim.shouldRender(t, "lively")) drawn.push(t);
    }
    // Each second runs at its own rate, and no switch lets frames bunch up at its edge.
    const segments = [
      { from: 0, to: 1000, fps: 120 },
      { from: 1000, to: 2000, fps: 30 }, // low power: strict, its 30 a second
      { from: 2000, to: 3000, fps: 120 },
      { from: 3000, to: 4000, fps: 60 }, // battery: strict, capped to 60
      { from: 4000, to: 5000, fps: 120 },
      { from: 5000, to: 6000, fps: 60 }, // 8 GB VRAM: capped to 60
      { from: 6000, to: 8000, fps: 120 },
    ];
    for (const { from, to, fps } of segments) {
      const inside = drawn.filter((t) => t >= from && t < to);
      expect(inside.length, `${from}-${to} ms`).toBeLessThanOrEqual((fps * (to - from)) / 1000 + 1);
      const before = drawn.filter((t) => t < from).at(-1);
      if (before !== undefined && inside[0] !== undefined) {
        expect(inside[0] - before, `first gap at ${from} ms`).toBeGreaterThanOrEqual(
          1000 / fps - 2.01,
        );
      }
    }
  });

  it("a cap of 30 is a cap of 30 in average pacing too", () => {
    const times = drawTimes(limiter("average", { cap: 30 }), 165, "lively", { jitterMs: 0.5 });
    expect(averageFps(times)).toBeCloseTo(30, 0);
    expect(maxInOneSecond(times)).toBeLessThanOrEqual(31);
  });
});

describe("msUntilNextFrame: when the stage should wake", () => {
  it("is 0 before the first frame", () => {
    expect(limiter("average").msUntilNextFrame(0, "idle")).toBe(0);
    expect(limiter("strict").msUntilNextFrame(0, "idle")).toBe(0);
  });

  it("counts to the due time, less the 2 ms the average pacer allows", () => {
    const lim = limiter("average");
    lim.shouldRender(100, "idle");
    expect(lim.msUntilNextFrame(100, "idle")).toBeCloseTo(48, 6);
    expect(lim.msUntilNextFrame(140, "idle")).toBeCloseTo(8, 6);
    expect(lim.msUntilNextFrame(149, "idle")).toBe(0);
  });

  it("in strict pacing counts the full interval from the last frame", () => {
    const lim = limiter("strict");
    lim.shouldRender(100, "idle");
    expect(lim.msUntilNextFrame(110, "idle")).toBeCloseTo(40, 6);
    expect(lim.msUntilNextFrame(160, "idle")).toBe(0);
  });

  it("follows a pace change: idle's interval, from the last frame", () => {
    const lim = limiter("average");
    lim.shouldRender(0, "lively");
    expect(lim.msUntilNextFrame(5, "idle")).toBeCloseTo(43, 6);
  });

  it("setPacing switches modes and keeps the last frame time", () => {
    const lim = limiter("strict");
    lim.shouldRender(0, "lively");
    expect(lim.setPacing("average")).toBe("average");
    expect(lim.shouldRender(10, "lively")).toBe(false);
    expect(lim.shouldRender(15, "lively")).toBe(true);
    lim.reset();
    expect(lim.renderedFrames).toBe(0);
    expect(lim.shouldRender(15, "lively")).toBe(true);
  });
});

/** The stage's own loop state, reached the way other stage tests reach it. */
interface LoopInternals {
  fpsLimiter: StrictFrameRateLimiter;
  frameRequest: number;
  paceTimer: ReturnType<typeof setTimeout> | null;
  livelyUntil: number;
  thinking: boolean;
  gpuYieldedTo2D: boolean;
  scheduleImmediateTick(): void;
  setFullFrameRate(on: boolean): void;
  dispose(): void;
}

/**
 * Runs the real stage loop for `seconds` against a simulated display: each requestAnimationFrame
 * is answered at the next vsync after it was asked for, and fake timers run the stage's sleep
 * timer. Returns the frames the limiter let through, per second.
 */
async function stageLoopFps(
  hz: number,
  setup: (stage: LoopInternals) => void,
  seconds = 6,
): Promise<number> {
  const { stage: made } = await createHeadlessStage();
  const stage = made as unknown as LoopInternals;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"], now: 0 });
  const period = 1000 / hz;
  // The virtual clock: the fake timers' own time, so a timer's frame request is stamped when it fired.
  const clock = (): number => performance.now();
  let pending: { cb: (t: number) => void; askedAt: number } | null = null;
  // A request made inside a frame callback is answered at the next vsync, as in a browser.
  let inFrameAt = Number.NEGATIVE_INFINITY;
  // The loop keeps at most one frame request or timer at a time; a second request while one is
  // pending would be a leak, so it is counted and fails the run.
  let overlapping = 0;
  (globalThis as Record<string, unknown>)["requestAnimationFrame"] = (cb: (t: number) => void) => {
    if (pending !== null) overlapping += 1;
    pending = { cb, askedAt: Math.max(clock(), inFrameAt) };
    return 1;
  };
  try {
    if (stage.paceTimer !== null) clearTimeout(stage.paceTimer);
    stage.paceTimer = null;
    stage.frameRequest = 0;
    setup(stage);
    const drawn: number[] = [];
    const limiterShould = stage.fpsLimiter.shouldRender.bind(stage.fpsLimiter);
    stage.fpsLimiter.shouldRender = (t, pace) => {
      const ok = limiterShould(t, pace);
      if (ok) drawn.push(t);
      return ok;
    };
    stage.scheduleImmediateTick();
    // Each frame request is answered at the next vsync; between them the fake timers run.
    let guard = 0;
    while (clock() < seconds * 1000 && guard++ < 1_000_000) {
      const request = pending as { cb: (t: number) => void; askedAt: number } | null;
      if (request === null) {
        vi.advanceTimersByTime(0.25);
        continue;
      }
      // Index the vsyncs: dividing a vsync time by the period can land a hair under its index.
      const vsync = (Math.floor(request.askedAt / period + 1e-6) + 1) * period;
      vi.advanceTimersByTime(Math.max(0, vsync - clock()));
      pending = null;
      inFrameAt = vsync;
      request.cb(vsync);
      inFrameAt = Number.NEGATIVE_INFINITY;
    }
    // Skip the first second: the loop settles into its pace.
    expect(overlapping, "frame requests made while one was pending").toBe(0);
    const steady = drawn.filter((t) => t >= 1000);
    return averageFps(steady);
  } finally {
    vi.useRealTimers();
    stage.dispose();
    // Each run makes its own headless stage, so put the real globals back before the next one.
    restoreGlobals();
  }
}

describe("the real stage loop (headless stage, simulated display, fake timers)", () => {
  afterEach(() => restoreGlobals());

  const idle = (smooth: boolean) => (stage: LoopInternals) => {
    stage.setFullFrameRate(smooth);
    stage.livelyUntil = Number.NEGATIVE_INFINITY;
    // Thinking keeps the idle loop from settling to 0 Hz.
    stage.thinking = true;
  };
  const lively2d = (smooth: boolean) => (stage: LoopInternals) => {
    stage.setFullFrameRate(smooth);
    stage.livelyUntil = Number.POSITIVE_INFINITY;
    stage.thinking = true;
    stage.gpuYieldedTo2D = true;
  };

  it("setFullFrameRate switches the limiter between strict and average", async () => {
    const { stage: made } = await createHeadlessStage();
    const stage = made as unknown as LoopInternals;
    try {
      expect(stage.fpsLimiter.getPacing()).toBe("strict");
      stage.setFullFrameRate(true);
      expect(stage.fpsLimiter.getPacing()).toBe("average");
      stage.setFullFrameRate(false);
      expect(stage.fpsLimiter.getPacing()).toBe("strict");
    } finally {
      stage.dispose();
    }
  });

  it.each([144, 165])(
    "idle at %d Hz: strict keeps today's loss, average reaches 20",
    async (hz) => {
      expect(await stageLoopFps(hz, idle(false))).toBeLessThan(15);
      expect(await stageLoopFps(hz, idle(true))).toBeCloseTo(20, 0);
    },
  );

  // Strict draws 36 at 144 Hz and 55 at 165. Average needs the due-time timer too: with strict's
  // fixed delay it still drew 55 at 165 Hz.
  it.each([144, 165])(
    "the 2D path at %d Hz: strict keeps today's loss, average reaches 60",
    async (hz) => {
      expect(await stageLoopFps(hz, lively2d(false))).toBeLessThan(57);
      expect(await stageLoopFps(hz, lively2d(true))).toBeCloseTo(60, 0);
    },
  );

  it.each([60, 120, 200, 240])("idle at %d Hz is 20 either way", async (hz) => {
    expect(await stageLoopFps(hz, idle(false))).toBeCloseTo(20, 0);
    expect(await stageLoopFps(hz, idle(true))).toBeCloseTo(20, 0);
  });
});
