import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { writeFileDurably } from "./durableFile.ts";
import { withoutSecrets } from "./secrets.ts";

/**
 * Horizon-3 Zero-Regret Seam 1: Predictive World-Model Adapter & Secret-Scrubbed
 * Action Trajectory Logging (`(preA11yDigest, actionAst, postDelta, reversible)`).
 *
 * Wired directly into `src/core/dryRun.ts` (`CausalDryRunner`) so CoW shell & GUI dry-runs
 * log structured, secret-scrubbed transition tuples today and can drop in a local learned
 * state-transition / V-JEPA world model tomorrow without rewriting the planner or dry-runner.
 */

export type WorldModelActionKind =
  | "shell"
  | "gui"
  | "dom"
  | "a11y"
  | "mcp"
  | "webmcp"
  | "external_api";

export type WorldModelTier = "tier1_cow" | "tier2_structured_predictor";

export interface ActionAstSummary {
  kind: WorldModelActionKind;
  operation: string;
  target: string;
  argKeys: string[];
  stepCount: number;
}

export interface Tier1CoWAuthorityVerdict {
  tier: "tier1_cow";
  executed: boolean;
  ok: boolean;
  safe: boolean;
  destructive: boolean;
  reversible: boolean;
  riskScore: number;
  abortedReason?: string;
  filesAdded?: number;
  filesModified?: number;
  filesRemoved?: number;
  summary: string;
}

export interface PostDeltaSummary {
  ok: boolean;
  filesAdded: number;
  filesModified: number;
  filesRemoved: number;
  affectedPaths: string[];
  postConditionsPassed: number;
  postConditionsTotal: number;
  summary: string;
}

/**
 * Secret-scrubbed state-transition tuple logged from dry-run and closed-loop `ActionTransaction`
 * execution: `(preA11yDigest, actionAst, postDelta, reversible)`.
 */
export type ActionPerturbationKind =
  | "expected_reached"
  | "no_op"
  | "unexpected_modal"
  | "focus_stolen_or_moved";

export interface TrajectoryCowRollbackSummary {
  backend: "git_worktree" | "btrfs" | "apfs" | "vss" | "copy";
  verifiedByteIdentical: boolean;
  filesRestored: number;
  filesRemoved: number;
  treeSha256: string;
}

export interface ActionTrajectoryRecord {
  schemaVersion: 1;
  id: string;
  recordedAt: string;
  /** SHA-256 digest over pre-action workspace/a11y tree state (never raw sensitive tree text). */
  preA11yDigest: string;
  actionAst: ActionAstSummary;
  postDelta: PostDeltaSummary;
  /** True when all observed effects can be undone cleanly without external irreversible side effects. */
  reversible: boolean;
  /** Optional prediction delta against a `PredictiveWorldModelAdapter`, when attached. */
  predictedOutcomeMatch?: boolean;
  /** Optional Phase v7.2 closed-loop perturbation classification on GUI/hybrid divergence. */
  perturbation?: ActionPerturbationKind;
  /** Optional Phase v7.2 transactional CoW rollback receipt when divergence triggered restoration. */
  cowRollback?: TrajectoryCowRollbackSummary;
}

export interface WorldModelPredictionInput {
  preA11yDigest: string;
  actionAst: ActionAstSummary;
  targetDir: string;
}

export interface WorldModelPrediction {
  adapterId: string;
  expectedSuccessProbability: number;
  predictedReversible: boolean;
  predictedRiskScore: number;
  predictedFileChanges: number;
  rationale: string;
}

/**
 * Horizon-3 zero-regret adapter seam for local learned desktop/UI world models (V-JEPA /
 * OS-World transition models). Default implementation uses deterministic structural heuristics
 * so zero GPU VRAM is consumed until a local world model is explicitly plugged in.
 */
export interface PredictiveWorldModelAdapter {
  readonly id: string;
  predictTransition(
    input: WorldModelPredictionInput,
  ): Promise<WorldModelPrediction> | WorldModelPrediction;
  observeOutcome?(record: ActionTrajectoryRecord): Promise<void> | void;
}

const IRREVERSIBLE_OP_RE = /\b(?:rm\s+-rf|mkfs|wipefs|dd\b|shred|drop\s+table|format|send|publish|deploy|delete_vault)\b/i;

/** Computes a deterministic SHA-256 digest over pre-action a11y / filesystem state metadata. */
export function computePreA11yDigest(preState: unknown): string {
  const scrubbed = withoutSecrets(
    typeof preState === "string" ? preState : JSON.stringify(preState ?? {}),
  );
  return createHash("sha256").update(scrubbed, "utf8").digest("hex");
}

/** Builds a strictly secret-scrubbed `(preA11yDigest, actionAst, postDelta, reversible)` tuple. */
export function buildScrubbedTrajectoryRecord(input: {
  preState: unknown;
  actionAst: ActionAstSummary;
  postDelta: PostDeltaSummary;
  reversible?: boolean;
  predictedOutcomeMatch?: boolean;
  perturbation?: ActionPerturbationKind;
  cowRollback?: TrajectoryCowRollbackSummary;
  now?: () => Date;
}): ActionTrajectoryRecord {
  const nowIso = (input.now ?? (() => new Date()))().toISOString();
  const safeOp = withoutSecrets(input.actionAst.operation).slice(0, 240);
  const safeTarget = withoutSecrets(input.actionAst.target).slice(0, 240);
  const safePaths = input.postDelta.affectedPaths
    .slice(0, 64)
    .map((p) => withoutSecrets(p).slice(0, 240));
  const safeSummary = withoutSecrets(input.postDelta.summary).slice(0, 400);

  const inferredReversible =
    input.reversible !== undefined
      ? input.reversible
      : !IRREVERSIBLE_OP_RE.test(safeOp) && input.postDelta.filesRemoved === 0;

  return {
    schemaVersion: 1,
    id: `traj-${randomUUID().slice(0, 12)}`,
    recordedAt: nowIso,
    preA11yDigest: computePreA11yDigest(input.preState),
    actionAst: {
      kind: input.actionAst.kind,
      operation: safeOp,
      target: safeTarget,
      argKeys: [...new Set(input.actionAst.argKeys.slice(0, 32).map((k) => k.slice(0, 64)))],
      stepCount: Math.max(0, Math.trunc(input.actionAst.stepCount)),
    },
    postDelta: {
      ok: input.postDelta.ok,
      filesAdded: Math.max(0, Math.trunc(input.postDelta.filesAdded)),
      filesModified: Math.max(0, Math.trunc(input.postDelta.filesModified)),
      filesRemoved: Math.max(0, Math.trunc(input.postDelta.filesRemoved)),
      affectedPaths: safePaths,
      postConditionsPassed: Math.max(0, Math.trunc(input.postDelta.postConditionsPassed)),
      postConditionsTotal: Math.max(0, Math.trunc(input.postDelta.postConditionsTotal)),
      summary: safeSummary,
    },
    reversible: inferredReversible,
    ...(input.predictedOutcomeMatch !== undefined
      ? { predictedOutcomeMatch: input.predictedOutcomeMatch }
      : {}),
    ...(input.perturbation ? { perturbation: input.perturbation } : {}),
    ...(input.cowRollback ? { cowRollback: input.cowRollback } : {}),
  };
}

/**
 * Default zero-VRAM deterministic `PredictiveWorldModelAdapter`: predicts reversibility and
 * risk heuristically from `actionAst` and tracks observed empirical accuracy over dry-run logs.
 */
export class DeterministicCoWWorldModelAdapter implements PredictiveWorldModelAdapter {
  readonly id = "deterministic-cow-world-model";
  private readonly history: ActionTrajectoryRecord[] = [];
  private readonly maxHistory: number;

  constructor(options: { maxHistory?: number } = {}) {
    this.maxHistory = Math.max(16, options.maxHistory ?? 256);
  }

  predictTransition(input: WorldModelPredictionInput): WorldModelPrediction {
    const destructive = IRREVERSIBLE_OP_RE.test(input.actionAst.operation);
    const multiStepPenalty = Math.min(0.25, Math.max(0, input.actionAst.stepCount - 1) * 0.04);
    const predictedRiskScore = Number(
      Math.min(0.98, (destructive ? 0.8 : 0.15) + multiStepPenalty).toFixed(4),
    );
    return {
      adapterId: this.id,
      expectedSuccessProbability: Number(Math.max(0.1, 1 - predictedRiskScore).toFixed(4)),
      predictedReversible: !destructive,
      predictedRiskScore,
      predictedFileChanges: Math.max(1, input.actionAst.stepCount),
      rationale: destructive
        ? "Action AST matches destructive/irreversible pattern; CoW dry-run strongly required."
        : `Deterministic CoW prediction (${input.actionAst.kind}, ${input.actionAst.stepCount} step(s)).`,
    };
  }

  observeOutcome(record: ActionTrajectoryRecord): void {
    this.history.push(record);
    while (this.history.length > this.maxHistory) {
      this.history.shift();
    }
  }

  recentHistory(): readonly ActionTrajectoryRecord[] {
    return this.history;
  }
}

/**
 * Durable secret-scrubbed trajectory store persisted atomically via `writeFileDurably`
 * (bounded ring buffer so disk usage stays capped).
 */
export class ActionTrajectoryLogStore {
  private readonly filePath: string | null;
  private readonly maxRecords: number;
  private records: ActionTrajectoryRecord[] = [];
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: { filePath?: string | null; maxRecords?: number } = {}) {
    this.filePath = options.filePath ?? null;
    this.maxRecords = Math.max(16, Math.min(2_000, options.maxRecords ?? 500));
  }

  async load(): Promise<readonly ActionTrajectoryRecord[]> {
    if (!this.filePath) return this.records;
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        this.records = parsed.slice(-this.maxRecords) as ActionTrajectoryRecord[];
      }
    } catch {
      this.records = [];
    }
    return this.records;
  }

  async append(record: ActionTrajectoryRecord): Promise<void> {
    this.records.push(record);
    while (this.records.length > this.maxRecords) {
      this.records.shift();
    }
    if (!this.filePath) return;
    const target = this.filePath;
    const payload = `${JSON.stringify(this.records, null, 2)}\n`;
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dirname(target), { recursive: true });
        await writeFileDurably(target, payload);
      });
    await this.writeChain;
  }

  list(): readonly ActionTrajectoryRecord[] {
    return this.records;
  }
}
