import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Shared monotonic hardware timing (`CLOCK_MONOTONIC_RAW` via `process.hrtime.bigint()`)
 * and distribution statistics helpers for the Phase v7.5 4-suite `bench/realtime-gauntlet/`.
 */

export interface LatencyDistribution {
  readonly count: number;
  readonly minMs: number;
  readonly meanMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
  readonly sigmaMs: number;
}

export function monotonicRawNs(): bigint {
  return process.hrtime.bigint();
}

export function nsToMs(ns: bigint): number {
  return Number(ns) / 1_000_000;
}

function percentileSorted(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx] ?? 0;
}

export function computeDistribution(samplesMs: readonly number[]): LatencyDistribution {
  if (samplesMs.length === 0) {
    return {
      count: 0,
      minMs: 0,
      meanMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      maxMs: 0,
      sigmaMs: 0,
    };
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const mean = sum / sorted.length;
  const variance =
    sorted.reduce((acc, v) => acc + (v - mean) * (v - mean), 0) / sorted.length;
  const round = (n: number): number => Number(n.toFixed(3));
  return {
    count: sorted.length,
    minMs: round(sorted[0] ?? 0),
    meanMs: round(mean),
    p50Ms: round(percentileSorted(sorted, 50)),
    p95Ms: round(percentileSorted(sorted, 95)),
    p99Ms: round(percentileSorted(sorted, 99)),
    maxMs: round(sorted[sorted.length - 1] ?? 0),
    sigmaMs: round(Math.sqrt(variance)),
  };
}

export function writeJsonArtifact(outPath: string, data: unknown): void {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}
