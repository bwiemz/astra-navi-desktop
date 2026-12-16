import { describe, expect, it } from "vitest";
import {
  comparePresentMonGameMode,
  computeFrameTimeLows,
  parseNvidiaSmiTelemetryCsv,
  parsePresentMonCsv,
  summarizeNvidiaSmiSamples,
} from "../scripts/benchmark-hardware-telemetry.ts";

describe("Hardware telemetry and PresentMon 2.x frame-time benchmark harness", () => {
  it("parses nvidia-smi -lms 100 CSV lines and summarizes P-state distribution, power, VRAM, and clocks", () => {
    const csv = [
      "2026/12/16 09:00:00.100, P8, 11.20, 762, 1, 330",
      "2026/12/16 09:00:00.200, P8, 11.40, 762, 0, 330",
      "2026/12/16 09:00:00.300, P0, 145.80, 6420, 96, 2610",
      "2026/12/16 09:00:00.400, P0, 152.20, 6430, 98, 2640",
    ].join("\n");

    const samples = parseNvidiaSmiTelemetryCsv(csv);
    expect(samples).toHaveLength(4);
    const summary = summarizeNvidiaSmiSamples(samples, 100);
    expect(summary.sampleCount).toBe(4);
    expect(summary.pstateDistribution["P8"]).toEqual({ count: 2, pct: 50 });
    expect(summary.pstateDistribution["P0"]).toEqual({ count: 2, pct: 50 });
    expect(summary.powerW.min).toBe(11.2);
    expect(summary.powerW.peak).toBe(152.2);
    expect(summary.memoryUsedMiB.peak).toBe(6430);
    expect(summary.clocksSmMHz.peak).toBe(2640);
  });

  it("parses PresentMon 2.x CSV traces and computes exact FPS mean, 1% low, and 0.1% low", () => {
    const header =
      "\uFEFFApplication,ProcessID,SwapChainAddress,PresentRuntime,SyncInterval,PresentFlags,AllowsTearing,PresentMode,CPUStartTime,FrameTime,CPUBusy,GPUTime,Dropped";
    const rows: string[] = [header];
    // 980 fast frames at 8.0 ms (125 FPS), 18 slower frames at 12.5 ms (80 FPS), 2 spike frames at 20.0 ms (50 FPS)
    for (let i = 0; i < 980; i += 1) {
      rows.push(`"EldenRing.exe",4242,0x1,DXGI,0,0,1,Hardware: Independent Flip,${i * 0.008},8.0,4.2,7.1,0`);
    }
    for (let i = 0; i < 18; i += 1) {
      rows.push(`"EldenRing.exe",4242,0x1,DXGI,0,0,1,Hardware: Independent Flip,8.0,12.5,5.1,11.2,0`);
    }
    for (let i = 0; i < 2; i += 1) {
      rows.push(`"EldenRing.exe",4242,0x1,DXGI,0,0,1,Hardware: Independent Flip,9.0,20.0,6.0,18.5,0`);
    }

    const parsed = parsePresentMonCsv(rows.join("\r\n"));
    expect(parsed).toHaveLength(1000);
    expect(parsed[0]?.application).toBe("EldenRing.exe");
    expect(parsed[0]?.presentRuntime).toBe("DXGI");

    const lows = computeFrameTimeLows(parsed.map((r) => r.frameTimeMs));
    expect(lows.frameCount).toBe(1000);
    // Slowest 1% (10 frames): 8 at 12.5 ms + 2 at 20.0 ms -> mean = 14.0 ms -> 1000/14 = 71.43 FPS
    expect(lows.fps1PctLow).toBeCloseTo(71.43, 2);
    // Slowest 0.1% (1 frame): 20.0 ms -> 50.00 FPS
    expect(lows.fps01PctLow).toBeCloseTo(50.0, 2);
    expect(lows.fpsMean).toBeGreaterThan(120);
  });

  it("evaluates the Game Mode <= 2.0% FPS regression exit gate accurately", () => {
    const baseline = computeFrameTimeLows(Array.from({ length: 1000 }, (_, i) => (i < 990 ? 10.0 : 16.0)));
    const gameModeGood = computeFrameTimeLows(
      Array.from({ length: 1000 }, (_, i) => (i < 990 ? 10.05 : 16.1)),
    );
    const passGate = comparePresentMonGameMode(baseline, gameModeGood, 2.0);
    expect(passGate.passed).toBe(true);
    expect(passGate.maxRegressionPct).toBeLessThanOrEqual(2.0);

    const gameModeStutter = computeFrameTimeLows(
      Array.from({ length: 1000 }, (_, i) => (i < 990 ? 10.05 : 17.5)),
    );
    const failGate = comparePresentMonGameMode(baseline, gameModeStutter, 2.0);
    expect(failGate.passed).toBe(false);
    expect(failGate.fps1PctLowDropPct).toBeGreaterThan(2.0);
  });
});
