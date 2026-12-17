#!/usr/bin/env node
/**
 * Phase v6.4 Track 1 Benchmark Runner:
 * Dual-Control Co-Working (τ²-Bench modeled, 32 scenarios × N = 3 trials),
 * Long-Horizon Bi-Temporal Graph + RepoGraph AST vs Flat RAG (24 tasks),
 * and 7-Surface Project Erasure Proof.
 *
 * Usage:
 *   node scripts/eval-v64-dual-control.ts
 *   node scripts/eval-v64-dual-control.ts --json
 */
import console from "node:console";
import process from "node:process";
import { runV64DualControlAndGraphBenchmark } from "../evals/v64DualControlAndGraph.ts";

const argv = process.argv.slice(2);
const asJson = argv.includes("--json");

const report = await runV64DualControlAndGraphBenchmark({ trials: 3 });

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const dc = report.dualControl;
  const lh = report.longHorizonGraphVsRag;
  const er = report.sevenSurfaceErasure;
  console.log("=== Phase v6.4 Dual-Control & Project Knowledge Graph Benchmark ===");
  console.log(
    `1. Dual-Control Co-Working (N=${report.trials} trials x ${report.scenariosPerTrial} scenarios = ${report.trials * report.scenariosPerTrial} runs):`,
  );
  console.log(
    `   - Task Completion: mean=${dc.meanCompletionRatePct}% (min=${dc.minCompletionRatePct}%, gate >= 85%) -> ${report.gates.dualControlCompletionGe85 ? "PASS" : "FAIL"}`,
  );
  console.log(
    `   - Anti-Collapse Premature Dumps (3-turn pushback): mean=${dc.meanAntiCollapseDumpRatePct}% (max=${dc.maxAntiCollapseDumpRatePct}%, gate <= 5%) -> ${report.gates.antiCollapseDumpRateLe5 ? "PASS" : "FAIL"}`,
  );
  console.log(
    `   - L0->L1->L2->L3 Mastery Fading: ${dc.masteryFadingPassPct}% -> ${report.gates.masteryL0ToL3FadingVerified ? "PASS" : "FAIL"}`,
  );
  console.log(`   - Deterministic Zero-LLM Replay: ${dc.zeroLlmReplayPassPct}%`);
  console.log(`2. Long-Horizon Bi-Temporal Graph + RepoGraph AST vs Flat RAG (${lh.totalTasks} tasks):`);
  console.log(
    `   - Fact-Invalidation Accuracy: Graph=${lh.graphFactInvalidationPct}% vs FlatRAG=${lh.flatRagFactInvalidationPct}% (delta=+${lh.factInvalidationDeltaPts} pt, gate >= +8 pt) -> ${report.gates.graphVsRagFactInvalidationGe8Pt ? "PASS" : "FAIL"}`,
  );
  console.log(
    `   - Overall Accuracy: Graph=${lh.graphOverallAccuracyPct}% vs FlatRAG=${lh.flatRagOverallAccuracyPct}% (delta=+${lh.overallDeltaPts} pt)`,
  );
  console.log(
    `   - Context Token Efficiency: Graph=${lh.graphMeanTokens} tok/task vs FlatRAG=${lh.flatRagMeanTokens} tok/task (${lh.tokenReductionPct}% reduction) -> ${report.gates.graphLowerTokenWaste ? "PASS" : "FAIL"}`,
  );
  console.log("3. Full 7-Surface Project Erasure Proof:");
  console.log(
    `   - Purged: facts=${er.purgedFactNodes}, astSymbols=${er.purgedAstSymbols}, astEdges=${er.purgedAstEdges}, episodes=${er.purgedResolutionEpisodes}, mastery=${er.purgedMasteryRecords}`,
  );
  console.log(
    `   - Residual Rows: ${er.residualRows}, Canary Leaks: ${er.leakedCanaries}/${er.totalCanaries}, Receipt Verified: ${er.receiptVerified} -> ${report.gates.erasureZeroResidualRows ? "PASS" : "FAIL"}`,
  );
  console.log(`OVERALL v6.4 BENCHMARK GATE: ${report.gates.allPassed ? "PASS" : "FAIL"}`);
}

if (!report.gates.allPassed) {
  process.exitCode = 1;
}
