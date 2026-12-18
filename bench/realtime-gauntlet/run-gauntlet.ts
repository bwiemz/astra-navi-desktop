#!/usr/bin/env node
/**
 * Phase v7.5 Unified 4-Suite Glass-to-Glass Real-Time Responsiveness Gauntlet Runner
 * (`bench/realtime-gauntlet/run-gauntlet.ts`).
 *
 * Usage:
 *   npx tsx bench/realtime-gauntlet/run-gauntlet.ts --out-dir /tmp/v7-5-gpu-eval
 *   npx tsx bench/realtime-gauntlet/run-gauntlet.ts --suite 2 --out-dir /tmp/v7-5-gpu-eval
 *   npx tsx bench/realtime-gauntlet/run-gauntlet.ts --no-live-gpu
 */
import console from "node:console";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { writeJsonArtifact } from "./metrics.ts";
import { runSuite1P2aProbe, type P2aProbeSuiteResult } from "./suite1_p2a_probe.ts";
import { runSuite2SurferBench60, type SurferBench60Result } from "./suite2_surferbench60.ts";
import {
  runSuite3DesktopReflexBench,
  type DesktopReflexBenchResult,
} from "./suite3_desktop_reflex.ts";
import {
  runSuite4AntiCheatZeroTouchBench,
  type AntiCheatZeroTouchResult,
} from "./suite4_anticheat_zerotouch.ts";

export interface FullRealtimeGauntletReport {
  readonly phase: "v7.5";
  readonly generatedAt: string;
  readonly ok: boolean;
  readonly suite1?: P2aProbeSuiteResult;
  readonly suite2?: SurferBench60Result;
  readonly suite3?: DesktopReflexBenchResult;
  readonly suite4?: AntiCheatZeroTouchResult;
}

export async function runRealtimeGauntlet(options: {
  suite?: "all" | "1" | "2" | "3" | "4";
  outDir?: string;
  runLiveGpu?: boolean;
  trials?: number;
  vlmTrials?: number;
  seeds?: number;
} = {}): Promise<FullRealtimeGauntletReport> {
  const which = options.suite ?? "all";
  const outDir = options.outDir;

  let suite1: P2aProbeSuiteResult | undefined;
  let suite2: SurferBench60Result | undefined;
  let suite3: DesktopReflexBenchResult | undefined;
  let suite4: AntiCheatZeroTouchResult | undefined;

  if (which === "all" || which === "1") {
    suite1 = await runSuite1P2aProbe({
      trials: options.trials ?? 500,
      vlmTrials: options.vlmTrials ?? 60,
      runLiveVlm: options.runLiveGpu !== false,
    });
    if (outDir) writeJsonArtifact(join(outDir, "suite1-p2a-probe.json"), suite1);
  }

  if (which === "all" || which === "2") {
    suite2 = runSuite2SurferBench60({ seeds: options.seeds ?? 20 });
    if (outDir) writeJsonArtifact(join(outDir, "suite2-surferbench60.json"), suite2);
  }

  if (which === "all" || which === "3") {
    suite3 = runSuite3DesktopReflexBench();
    if (outDir) writeJsonArtifact(join(outDir, "suite3-desktop-reflex.json"), suite3);
  }

  if (which === "all" || which === "4") {
    suite4 = await runSuite4AntiCheatZeroTouchBench();
    if (outDir) writeJsonArtifact(join(outDir, "suite4-anticheat-zerotouch.json"), suite4);
  }

  const results = [suite1, suite2, suite3, suite4].filter((x): x is NonNullable<typeof x> => x !== undefined);
  const report: FullRealtimeGauntletReport = {
    phase: "v7.5",
    generatedAt: new Date().toISOString(),
    ok: results.length > 0 && results.every((r) => r.ok),
    ...(suite1 ? { suite1 } : {}),
    ...(suite2 ? { suite2 } : {}),
    ...(suite3 ? { suite3 } : {}),
    ...(suite4 ? { suite4 } : {}),
  };

  if (outDir) {
    writeJsonArtifact(join(outDir, "realtime-gauntlet-summary.json"), report);
  }
  return report;
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const argv = process.argv.slice(2);
  let suite: "all" | "1" | "2" | "3" | "4" = "all";
  let outDir: string | undefined;
  let runLiveGpu = !argv.includes("--no-live-gpu");
  let trials = 500;
  let vlmTrials = 60;
  let seeds = 20;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--suite" && next) {
      if (next === "all" || next === "1" || next === "2" || next === "3" || next === "4") {
        suite = next;
      }
      i += 1;
    } else if (arg === "--out-dir" && next) {
      outDir = next;
      i += 1;
    } else if (arg === "--trials" && next) {
      trials = Math.max(20, Number.parseInt(next, 10) || 500);
      i += 1;
    } else if (arg === "--vlm-trials" && next) {
      vlmTrials = Math.max(10, Number.parseInt(next, 10) || 60);
      i += 1;
    } else if (arg === "--seeds" && next) {
      seeds = Math.max(1, Number.parseInt(next, 10) || 20);
      i += 1;
    } else if (arg === "--live-gpu") {
      runLiveGpu = true;
    }
  }

  const report = await runRealtimeGauntlet({
    suite,
    outDir,
    runLiveGpu,
    trials,
    vlmTrials,
    seeds,
  });
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}
