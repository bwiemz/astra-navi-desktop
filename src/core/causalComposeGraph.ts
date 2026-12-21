import { createHash } from "node:crypto";
import { basename } from "node:path";
import type {
  CausalComposeEdgeView,
  CausalComposeProvenance,
} from "../shared/v91CausalGroundIpc.ts";

/**
 * Roadmap v9 Phase `v9.1` Track 2 — Empirical `CausalCompose` Tool-Effect Graph & CoW Patch Ranker
 * (`src/core/causalComposeGraph.ts`).
 *
 * Inspired by `CausalCompose` (arXiv:2610.00012) and `Meta CWM` (arXiv:2510.02387):
 * - Learns and persists provenance-tagged `do(action) -> effect` causal edges directly from
 *   real executed tool traces (`Brain`) and real `DurableHtnEngine` mission steps.
 * - Advises subsequent mission plans (`goalMissionDecomposer` / `DurableHtnEngine`) with
 *   empirical downstream impacts (e.g. `edit(Cargo.toml)` -> `build_cache_invalidation`,
 *   `edit(package.json)` -> `dependency_reinstall`, `edit(schema)` -> `typecheck_impact`).
 * - Ranks CoW `build_fix` patch candidates by causal blast radius and learned verification
 *   confidence while strictly enforcing that deterministic CoW test exit-code `0` remains mandatory.
 */

export interface ToolExecutionObservation {
  readonly toolName: string;
  readonly targetPaths?: readonly string[];
  readonly command?: string;
  readonly succeeded: boolean;
  readonly exitCode?: number | null;
  readonly latencyMs?: number;
  readonly outputExcerpt?: string;
  readonly provenance: CausalComposeProvenance;
  readonly sourceEventId: string;
  readonly observedAtMs?: number;
  readonly explicitEffects?: readonly string[];
}

export interface CausalPlanAdvisory {
  readonly actionKey: string;
  readonly predictedEffect: string;
  readonly confidence: number;
  readonly observationCount: number;
  readonly provenance: CausalComposeProvenance;
  readonly recommendedCheck: string;
}

export interface CowPatchCandidateInput {
  readonly candidateId: string;
  readonly title?: string;
  readonly changedFiles: readonly string[];
  readonly diffLines?: number;
  readonly testReceipt: {
    readonly exitCode: number | null;
    readonly passed: boolean;
    readonly durationMs?: number;
  };
  /** Optional quantized CWM-class speculative execution score in `[0, 1]`. */
  readonly speculativeExecutionScore?: number;
}

export interface RankedCowPatchCandidate {
  readonly candidateId: string;
  readonly eligibleForApply: boolean;
  readonly rejectionReason: string | null;
  readonly causalScore: number;
  readonly predictedEffects: readonly string[];
  readonly blastRadiusPenalty: number;
  readonly deterministicTestPassed: boolean;
}

export interface CausalComposePersistenceSink {
  upsertCausalEdge(edge: CausalComposeEdgeView): void;
}

const EFFECT_BLAST_PENALTY: Readonly<Record<string, number>> = {
  build_cache_invalidation: 0.22,
  dependency_reinstall: 0.28,
  typecheck_impact: 0.14,
  lockfile_drift: 0.25,
  test_regression: 0.45,
  build_failure: 0.5,
  config_reload_required: 0.12,
  clean_verification: -0.1,
  scoped_unit_pass: -0.12,
};

const EFFECT_RECOMMENDED_CHECK: Readonly<Record<string, string>> = {
  build_cache_invalidation: "Run clean/incremental native build verification (cargo check / test).",
  dependency_reinstall: "Reconcile lockfile and run dependency install / integrity verification.",
  typecheck_impact: "Run full TypeScript typecheck across dependent IPC and core modules.",
  lockfile_drift: "Verify deterministic lockfile diff before applying patch.",
  test_regression: "Execute targeted regression suite inside CoW sandbox before promotion.",
  build_failure: "Inspect compiler diagnostics and validate fix in isolated CoW worktree.",
  config_reload_required: "Reload config schema validation and verify default invariants.",
  clean_verification: "Keep verification receipt attached to mission checkpoint.",
  scoped_unit_pass: "Fast-path verified scoped unit test check.",
};

function round4(n: number): number {
  return Number(n.toFixed(4));
}

function stableEdgeId(actionKey: string, effectKey: string): string {
  const hash = createHash("sha256")
    .update(`${actionKey}\u0000${effectKey}`, "utf8")
    .digest("hex")
    .slice(0, 14);
  return `ce-${hash}`;
}

/**
 * Maps a concrete file path + verb into a privacy-safe, repo-portable canonical `do(action)` key
 * (never retaining user home directory paths).
 */
export function canonicalizeEditActionForPath(filePath: string): string {
  const clean = filePath.replace(/\\/g, "/").trim();
  const base = basename(clean).toLowerCase();
  const lower = clean.toLowerCase();

  if (base === "cargo.toml" || base === "cargo.lock") return `edit(${basename(clean)})`;
  if (base === "package.json" || base === "package-lock.json") return `edit(${basename(clean)})`;
  if (
    base.includes("schema") ||
    base.endsWith(".sql") ||
    lower.includes("src/shared/") ||
    base.endsWith(".d.ts")
  ) {
    return "edit(schema)";
  }
  if (base.endsWith(".rs")) return "edit(rust_source)";
  if (base.endsWith(".ts") || base.endsWith(".tsx")) {
    if (lower.includes("src/renderer/")) return "edit(renderer_ui)";
    if (lower.includes("src/preload/")) return "edit(preload_bridge)";
    if (lower.includes("src/daemon/")) return "edit(daemon_handler)";
    if (lower.includes("src/main/")) return "edit(main_ipc)";
    return "edit(ts_source)";
  }
  if (base.endsWith(".json") || base.endsWith(".toml") || base.endsWith(".yaml") || base.endsWith(".yml")) {
    return "edit(config_manifest)";
  }
  return `edit(${base || "file"})`;
}

/**
 * Derives canonical `do(action) -> effect` pairs from a real executed tool call or HTN step.
 */
export function inferObservedToolEffects(
  obs: ToolExecutionObservation,
): readonly { readonly actionKey: string; readonly effectKey: string }[] {
  const pairs: { readonly actionKey: string; readonly effectKey: string }[] = [];
  const seen = new Set<string>();
  const push = (actionKey: string, effectKey: string): void => {
    const a = actionKey.trim().slice(0, 96);
    const e = effectKey.trim().slice(0, 96);
    if (!a || !e) return;
    const key = `${a}=>${e}`;
    if (seen.has(key)) return;
    seen.add(key);
    pairs.push({ actionKey: a, effectKey: e });
  };

  const toolLower = obs.toolName.trim().toLowerCase();
  const excerpt = (obs.outputExcerpt ?? "").toLowerCase();
  const cmdLower = (obs.command ?? "").toLowerCase();
  const paths = obs.targetPaths ?? [];

  for (const p of paths) {
    const actionKey = canonicalizeEditActionForPath(p);
    const base = basename(p.replace(/\\/g, "/")).toLowerCase();
    const pLower = p.replace(/\\/g, "/").toLowerCase();

    if (base === "cargo.toml" || base === "cargo.lock") {
      push(actionKey, "build_cache_invalidation");
    } else if (base === "package.json" || base === "package-lock.json") {
      push(actionKey, "dependency_reinstall");
      if (base === "package-lock.json" || excerpt.includes("lockfile")) {
        push(actionKey, "lockfile_drift");
      }
    } else if (
      base.includes("schema") ||
      base.endsWith(".sql") ||
      pLower.includes("src/shared/") ||
      base.endsWith(".d.ts")
    ) {
      push(actionKey, "typecheck_impact");
    } else if (base.endsWith(".rs")) {
      push(actionKey, obs.succeeded ? "scoped_unit_pass" : "build_failure");
    } else if (base.endsWith(".ts") || base.endsWith(".tsx")) {
      push(actionKey, obs.succeeded ? "typecheck_impact" : "build_failure");
    } else if (base.endsWith(".json") || base.endsWith(".toml") || base.endsWith(".yml")) {
      push(actionKey, "config_reload_required");
    }

    for (const explicit of obs.explicitEffects ?? []) {
      push(actionKey, explicit);
    }
  }

  if (paths.length === 0) {
    let actionKey = `tool(${toolLower || "unknown"})`;
    if (cmdLower.includes("typecheck") || cmdLower.includes("tsc")) {
      actionKey = "run(typecheck)";
    } else if (cmdLower.includes("vitest") || cmdLower.includes("npm test") || cmdLower.includes("cargo test")) {
      actionKey = "run(test_suite)";
    } else if (cmdLower.includes("cargo build") || cmdLower.includes("npm run build")) {
      actionKey = "run(build)";
    } else if (cmdLower.includes("npm ci") || cmdLower.includes("npm install")) {
      actionKey = "run(dependency_install)";
    }

    if (obs.explicitEffects && obs.explicitEffects.length > 0) {
      for (const explicit of obs.explicitEffects) {
        push(actionKey, explicit);
      }
    } else if (obs.succeeded && (obs.exitCode === undefined || obs.exitCode === null || obs.exitCode === 0)) {
      push(actionKey, actionKey === "run(test_suite)" ? "scoped_unit_pass" : "clean_verification");
    } else {
      push(actionKey, actionKey === "run(test_suite)" ? "test_regression" : "build_failure");
    }
  }

  return pairs;
}

interface MutableCausalEdge {
  edgeId: string;
  actionKey: string;
  effectKey: string;
  provenance: CausalComposeProvenance;
  sourceEventId: string;
  observationCount: number;
  successCount: number;
  failureCount: number;
  confidence: number;
  avgLatencyMs: number;
  lastObservedAtMs: number;
}

/**
 * Empirical `CausalCompose` Tool-Effect Graph learned from real executed tool/mission runs.
 */
export class CausalComposeGraph {
  private readonly edges = new Map<string, MutableCausalEdge>();
  private persistenceSink: CausalComposePersistenceSink | null;

  constructor(options: { persistenceSink?: CausalComposePersistenceSink | null } = {}) {
    this.persistenceSink = options.persistenceSink ?? null;
  }

  setPersistenceSink(sink: CausalComposePersistenceSink | null): void {
    this.persistenceSink = sink;
  }

  hydrateEdges(saved: readonly CausalComposeEdgeView[]): void {
    this.edges.clear();
    for (const edge of saved) {
      this.edges.set(edge.edgeId, { ...edge });
    }
  }

  /**
   * Merges persisted disk edges into in-memory state without clobbering edges observed
   * synchronously before lazy hydration finished.
   */
  mergeHydratedEdges(saved: readonly CausalComposeEdgeView[]): void {
    for (const edge of saved) {
      const live = this.edges.get(edge.edgeId);
      if (!live) {
        this.edges.set(edge.edgeId, { ...edge });
        continue;
      }
      // If the live in-memory edge already came from a newer/distinct event than disk,
      // combine observation counts cleanly instead of discarding the live observation.
      if (
        live.sourceEventId !== edge.sourceEventId ||
        live.lastObservedAtMs > edge.lastObservedAtMs
      ) {
        const combinedObs = edge.observationCount + live.observationCount;
        const combinedSuccess = edge.successCount + live.successCount;
        const combinedFailure = edge.failureCount + live.failureCount;
        const combinedAvgLat = round4(
          (edge.avgLatencyMs * edge.observationCount + live.avgLatencyMs * live.observationCount) /
            Math.max(1, combinedObs),
        );
        this.edges.set(edge.edgeId, {
          ...live,
          observationCount: combinedObs,
          successCount: combinedSuccess,
          failureCount: combinedFailure,
          confidence: round4((combinedObs + 1) / (combinedObs + 2)),
          avgLatencyMs: combinedAvgLat,
          lastObservedAtMs: Math.max(edge.lastObservedAtMs, live.lastObservedAtMs),
        });
      } else if (edge.observationCount > live.observationCount) {
        this.edges.set(edge.edgeId, { ...edge });
      }
    }
  }

  getEdgeById(edgeId: string): CausalComposeEdgeView | null {
    const found = this.edges.get(edgeId);
    return found ? { ...found } : null;
  }

  clear(): void {
    this.edges.clear();
  }

  /**
   * Records an empirical `do(actionKey) -> effectKey` observation and updates Laplace-smoothed
   * causal posterior confidence.
   */
  recordCausalEdge(input: {
    readonly actionKey: string;
    readonly effectKey: string;
    readonly succeeded: boolean;
    readonly latencyMs?: number;
    readonly provenance: CausalComposeProvenance;
    readonly sourceEventId: string;
    readonly observedAtMs?: number;
  }): CausalComposeEdgeView {
    const actionKey = input.actionKey.trim().slice(0, 96);
    const effectKey = input.effectKey.trim().slice(0, 96);
    const edgeId = stableEdgeId(actionKey, effectKey);
    const nowMs = input.observedAtMs ?? Date.now();
    const lat = Math.max(0, Number.isFinite(input.latencyMs ?? 0) ? (input.latencyMs ?? 0) : 0);

    const existing = this.edges.get(edgeId);
    if (existing) {
      const nextCount = existing.observationCount + 1;
      const nextSuccess = existing.successCount + (input.succeeded ? 1 : 0);
      const nextFailure = existing.failureCount + (input.succeeded ? 0 : 1);
      // Empirical occurrence confidence increases monotonically with repeated real observations
      // using Laplace smoothing: (count + 1) / (count + 2), weighted slightly by provenance.
      const nextConfidence = round4((nextCount + 1) / (nextCount + 2));
      const nextAvgLat = round4(
        (existing.avgLatencyMs * existing.observationCount + lat) / nextCount,
      );
      existing.observationCount = nextCount;
      existing.successCount = nextSuccess;
      existing.failureCount = nextFailure;
      existing.confidence = nextConfidence;
      existing.avgLatencyMs = nextAvgLat;
      existing.lastObservedAtMs = nowMs;
      existing.sourceEventId = input.sourceEventId.trim().slice(0, 120) || existing.sourceEventId;
      existing.provenance = input.provenance;
      const view: CausalComposeEdgeView = { ...existing };
      this.persistenceSink?.upsertCausalEdge(view);
      return view;
    }

    const created: MutableCausalEdge = {
      edgeId,
      actionKey,
      effectKey,
      provenance: input.provenance,
      sourceEventId: input.sourceEventId.trim().slice(0, 120) || "obs-unknown",
      observationCount: 1,
      successCount: input.succeeded ? 1 : 0,
      failureCount: input.succeeded ? 0 : 1,
      confidence: round4(2 / 3),
      avgLatencyMs: round4(lat),
      lastObservedAtMs: nowMs,
    };
    this.edges.set(edgeId, created);
    const view: CausalComposeEdgeView = { ...created };
    this.persistenceSink?.upsertCausalEdge(view);
    return view;
  }

  /** Observes a real executed tool call or HTN leaf outcome and learns all derived edges. */
  observeToolExecution(obs: ToolExecutionObservation): readonly CausalComposeEdgeView[] {
    const pairs = inferObservedToolEffects(obs);
    const updated: CausalComposeEdgeView[] = [];
    for (const pair of pairs) {
      updated.push(
        this.recordCausalEdge({
          actionKey: pair.actionKey,
          effectKey: pair.effectKey,
          succeeded: obs.succeeded,
          latencyMs: obs.latencyMs,
          provenance: obs.provenance,
          sourceEventId: obs.sourceEventId,
          observedAtMs: obs.observedAtMs,
        }),
      );
    }
    return updated;
  }

  listEdges(limit = 64): readonly CausalComposeEdgeView[] {
    return [...this.edges.values()]
      .sort(
        (a, b) =>
          b.observationCount - a.observationCount ||
          b.confidence - a.confidence ||
          b.lastObservedAtMs - a.lastObservedAtMs,
      )
      .slice(0, Math.max(1, limit))
      .map((e) => ({ ...e }));
  }

  getEdgesForAction(actionKey: string): readonly CausalComposeEdgeView[] {
    const needle = actionKey.trim().toLowerCase();
    return [...this.edges.values()]
      .filter((e) => e.actionKey.toLowerCase() === needle)
      .sort((a, b) => b.confidence - a.confidence || b.observationCount - a.observationCount)
      .map((e) => ({ ...e }));
  }

  totalObservations(): number {
    let sum = 0;
    for (const e of this.edges.values()) sum += e.observationCount;
    return sum;
  }

  /**
   * Produces empirical causal advisories for a planned mission / file list so `DurableHtnEngine`
   * and `goalMissionDecomposer` anticipate downstream build, dependency, or typecheck impacts.
   */
  advisePlanForPaths(targetPaths: readonly string[]): readonly CausalPlanAdvisory[] {
    const advisories: CausalPlanAdvisory[] = [];
    const seen = new Set<string>();
    for (const p of targetPaths) {
      const actionKey = canonicalizeEditActionForPath(p);
      for (const edge of this.getEdgesForAction(actionKey)) {
        const key = `${edge.actionKey}=>${edge.effectKey}`;
        if (seen.has(key)) continue;
        seen.add(key);
        advisories.push({
          actionKey: edge.actionKey,
          predictedEffect: edge.effectKey,
          confidence: edge.confidence,
          observationCount: edge.observationCount,
          provenance: edge.provenance,
          recommendedCheck:
            EFFECT_RECOMMENDED_CHECK[edge.effectKey] ??
            `Verify downstream effect "${edge.effectKey}" in isolated CoW sandbox.`,
        });
      }
    }
    return advisories.sort((a, b) => b.confidence - a.confidence);
  }

  /**
   * Ranks isolated CoW `build_fix` patch candidates using learned `CausalCompose` edges and
   * optional speculative execution scores.
   *
   * HARD SAFETY INVARIANT: Deterministic CoW test `exitCode === 0 && passed === true` is
   * MANDATORY. Any candidate failing deterministic CoW tests is ALWAYS marked
   * `eligibleForApply: false` and ranked strictly below passing candidates.
   */
  rankCowBuildFixCandidates(
    candidates: readonly CowPatchCandidateInput[],
  ): readonly RankedCowPatchCandidate[] {
    const ranked: RankedCowPatchCandidate[] = candidates.map((cand) => {
      const deterministicTestPassed =
        cand.testReceipt.passed === true && cand.testReceipt.exitCode === 0;

      const predictedEffects: string[] = [];
      let blastRadiusPenalty = 0;
      let learnedReliabilityBonus = 0;

      for (const file of cand.changedFiles) {
        const actionKey = canonicalizeEditActionForPath(file);
        const edges = this.getEdgesForAction(actionKey);
        if (edges.length === 0) {
          // Small baseline penalty per unprofiled file touched
          blastRadiusPenalty += 0.04;
        } else {
          for (const edge of edges) {
            if (!predictedEffects.includes(edge.effectKey)) {
              predictedEffects.push(edge.effectKey);
            }
            const effectPen = EFFECT_BLAST_PENALTY[edge.effectKey] ?? 0.08;
            blastRadiusPenalty += effectPen * edge.confidence;
            const successRate =
              edge.observationCount > 0 ? edge.successCount / edge.observationCount : 0.5;
            learnedReliabilityBonus += (successRate - 0.5) * 0.12;
          }
        }
      }

      const diffPenalty = Math.min(0.25, Math.max(0, (cand.diffLines ?? 0) / 1_000));
      const specBonus =
        typeof cand.speculativeExecutionScore === "number" &&
        Number.isFinite(cand.speculativeExecutionScore)
          ? Math.max(0, Math.min(1, cand.speculativeExecutionScore)) * 0.15
          : 0;

      if (!deterministicTestPassed) {
        return {
          candidateId: cand.candidateId,
          eligibleForApply: false,
          rejectionReason: `DETERMINISTIC_COW_TEST_REQUIRED (exitCode=${String(cand.testReceipt.exitCode)})`,
          causalScore: round4(Math.max(0, 0.15 - Math.max(0, blastRadiusPenalty) * 0.1)),
          predictedEffects,
          blastRadiusPenalty: round4(Math.max(0, blastRadiusPenalty)),
          deterministicTestPassed: false,
        };
      }

      const rawScore =
        0.8 - Math.max(0, blastRadiusPenalty) - diffPenalty + learnedReliabilityBonus + specBonus;
      return {
        candidateId: cand.candidateId,
        eligibleForApply: true,
        rejectionReason: null,
        causalScore: round4(Math.max(0.01, Math.min(1, rawScore))),
        predictedEffects,
        blastRadiusPenalty: round4(Math.max(0, blastRadiusPenalty)),
        deterministicTestPassed: true,
      };
    });

    return ranked.sort((a, b) => {
      if (a.eligibleForApply !== b.eligibleForApply) {
        return a.eligibleForApply ? -1 : 1;
      }
      return b.causalScore - a.causalScore;
    });
  }
}
