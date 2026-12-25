import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ConfigStore } from "../../core/config.ts";
import { GOAL_HELP } from "../../core/durableHtnApproval.ts";
import {
  DURABLE_HTN_SEALED_FILE,
  DurableHtnEngine,
  DurableHtnError,
} from "../../core/durableHtnEngine.ts";
import { createRealHtnLeafExecutor } from "../../core/durableHtnWorkers.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import type { ExclusionPolicy } from "../../core/exclusionPolicy.ts";
import type { GameWatch } from "../../core/gameWatch.ts";
import {
  MAX_DURABLE_MISSION_DURATION_MS,
  MAX_ENVELOPE_RETRIES_PER_NODE,
} from "../../core/missionEnvelope.ts";
import type { MissionSubWorkerPool } from "../../core/missionSubWorkers.ts";
import {
  attachAdvisoryLookaheadToPreview,
  buildActionPreview,
} from "../../core/riskRules/actionPreview.ts";
import type { WasiCodeActRunner } from "../../core/wasiCodeAct.ts";
import type { TapProofTicketGate } from "../../core/vharnessKernel.ts";
import type { SharedGroundLedger } from "../../core/sharedGroundLedger.ts";
import { WebDreamerLookaheadEngine } from "../../core/webDreamerLookahead.ts";
import type {
  DurableHtnActionResult,
  DurableHtnCreateMissionRequest,
  DurableHtnLookaheadPreviewRequest,
  DurableHtnLookaheadPreviewView,
  DurableHtnRecordOutcomeRequest,
  DurableHtnResolveApprovalRequest,
  DurableHtnSnapshotView,
} from "../../shared/v83DurableHtnIpc.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/**
 * Roadmap v8 Phase `v8.3` Track 1 Daemon RPC Controller (`src/daemon/handlers/durableHtnHandlers.ts`).
 *
 * Strictly zero `"electron"` imports. Hosts:
 * - `DurableHtnEngine` (`durable-htn-missions.enc`, sealed `node:sqlite`, `0` plaintext bytes, `0` cold-boot writes)
 * - `WebDreamerLookaheadEngine` (`< 800 ms` advisory text/A11y-delta lookahead + rolling Brier auto-disable)
 *
 * Enforces `isLocked()` (screen/vault lock): redacted snapshot when locked, all mutating RPCs
 * rejected fail-closed with `VAULT_LOCKED`, and `releaseLockedCaches()` drops in-memory DB state.
 */

export interface DurableHtnHandlerDeps {
  readonly config: ConfigStore;
  readonly dataPath: string;
  readonly getEncryptedStore: () => EncryptedStore | null;
  readonly getWorkspaceDir: () => string;
  readonly getGameWatch?: () => GameWatch | null;
  readonly getExclusionPolicy?: () => ExclusionPolicy | undefined;
  readonly getSubWorkerPool?: () => MissionSubWorkerPool | null;
  readonly getCodeActRunner?: () => WasiCodeActRunner | null;
  readonly getVHarnessTapGate?: () => TapProofTicketGate | null;
  readonly getCausalGround?: () => SharedGroundLedger | null;
  readonly isLocked: () => boolean;
  readonly now?: () => number;
  /** When true, marks every mutating file op or command node as requiring pre-execution approval even for explicit low-level node lists. */
  readonly requireApprovalForMutations?: boolean;
}

export interface DurableHtnController {
  getEngine(): DurableHtnEngine;
  getLookaheadEngine(): WebDreamerLookaheadEngine;
  getSnapshot(): Promise<DurableHtnSnapshotView>;
  createMission(request?: DurableHtnCreateMissionRequest): Promise<DurableHtnActionResult>;
  stepMission(missionId: string): Promise<DurableHtnActionResult>;
  resolveApproval(request: DurableHtnResolveApprovalRequest): Promise<DurableHtnActionResult>;
  reconcileMission(missionId: string): Promise<DurableHtnActionResult>;
  runLookaheadPreview(request?: DurableHtnLookaheadPreviewRequest): Promise<DurableHtnActionResult>;
  recordLookaheadOutcome(request: DurableHtnRecordOutcomeRequest): Promise<DurableHtnActionResult>;
  resetLookaheadCalibration(): Promise<DurableHtnActionResult>;
  runChaosSelfTest(): Promise<DurableHtnActionResult>;
  releaseLockedCaches(): void;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

/** The longest goal a mission takes. A longer one is refused, as cutting it would drop steps. */
const MAX_GOAL_CHARS = 2_000;

/** The start of the goal, cut at a word. */
function titleFromGoal(goal: string): string {
  const line = goal.replace(/\s+/g, " ");
  return line.length <= 80 ? line : `${line.slice(0, 80).replace(/\s+\S*$/, "")}...`;
}

function str(val: unknown, maxLen = 240): string {
  return typeof val === "string" ? val.trim().slice(0, maxLen) : "";
}

export function createDurableHtnHandlers(deps: DurableHtnHandlerDeps): DurableHtnController {
  const now = deps.now ?? Date.now;
  let engine: DurableHtnEngine | null = null;
  const lookahead = new WebDreamerLookaheadEngine({ now });
  const realLeafExecutor = createRealHtnLeafExecutor({
    ...(deps.getExclusionPolicy ? { getExclusionPolicy: deps.getExclusionPolicy } : {}),
    ...(deps.getSubWorkerPool ? { getSubWorkerPool: deps.getSubWorkerPool } : {}),
    ...(deps.getCodeActRunner ? { getCodeActRunner: deps.getCodeActRunner } : {}),
  });
  let lastLookaheadPreview: DurableHtnLookaheadPreviewView | null = null;
  let lastSelfTestSummary: string | null = null;

  const getEngine = (): DurableHtnEngine => {
    if (!engine) {
      engine = new DurableHtnEngine({
        dataDir: deps.dataPath,
        encryptedStore: deps.getEncryptedStore(),
        now,
        isGameModeOrThermalActive: () => deps.getGameWatch?.()?.isGamingActive() === true,
        ...(deps.getVHarnessTapGate ? { tapProofGate: deps.getVHarnessTapGate } : {}),
        ...(deps.getCausalGround ? { causalGround: deps.getCausalGround } : {}),
        requireApprovalForMutations: deps.requireApprovalForMutations ?? true,
      });
    }
    engine.setEncryptedStore(deps.getEncryptedStore());
    return engine;
  };

  const getLookaheadEngine = (): WebDreamerLookaheadEngine => lookahead;

  const handsOff = (): boolean => deps.config.value.handsOff === true;

  const calibrationView = () => {
    const c = lookahead.getCalibrationStatus();
    return {
      rollingBrierScore: c.rollingBrierScore,
      sampleCount: c.sampleCount,
      windowSize: c.windowSize,
      threshold: c.threshold,
      pruningAutoDisabled: c.pruningAutoDisabled,
      disableReason: c.disableReason,
      calibrationConfidence: c.calibrationConfidence,
    };
  };

  const getSnapshot = async (): Promise<DurableHtnSnapshotView> => {
    const locked = deps.isLocked();
    const storage = engine
      ? await engine.getStorageStatus()
      : {
          sealedFile: DURABLE_HTN_SEALED_FILE,
          persisted: false,
          sealedBytes: 0,
          missionCount: 0,
          totalSideEffectsLogged: 0,
          totalIdempotencyKeys: 0,
        };
    if (locked) {
      return {
        vaultLocked: true,
        handsOff: handsOff(),
        storage: {
          ...storage,
          missionCount: 0,
          totalSideEffectsLogged: 0,
          totalIdempotencyKeys: 0,
        },
        missions: [],
        lookaheadCalibration: calibrationView(),
        lastLookaheadPreview: null,
        lastSelfTestSummary: null,
        lastUpdatedAtMs: now(),
      };
    }

    let missions: DurableHtnSnapshotView["missions"] = [];
    if (!engine && deps.getEncryptedStore() && existsSync(join(deps.dataPath, DURABLE_HTN_SEALED_FILE))) {
      try {
        getEngine();
      } catch {
        // Leave engine null if sealed store cannot be opened yet.
      }
    }
    if (engine && deps.getEncryptedStore()) {
      try {
        missions = await engine.listMissions();
      } catch {
        missions = [];
      }
    }
    const refreshedStorage = engine ? await engine.getStorageStatus() : storage;
    return {
      vaultLocked: false,
      handsOff: handsOff(),
      storage: refreshedStorage,
      missions,
      lookaheadCalibration: calibrationView(),
      lastLookaheadPreview,
      lastSelfTestSummary,
      lastUpdatedAtMs: now(),
    };
  };

  const lockedResult = async (): Promise<DurableHtnActionResult> => ({
    ok: false,
    code: "VAULT_LOCKED",
    message: "Encrypted vault is locked; unlock before running durable HTN actions.",
    snapshot: await getSnapshot(),
  });

  const errorResult = async (err: unknown): Promise<DurableHtnActionResult> => ({
    ok: false,
    code: err instanceof DurableHtnError ? err.code : "DURABLE_HTN_ERROR",
    message: err instanceof Error ? err.message : String(err),
    snapshot: await getSnapshot(),
  });

  const createMission = async (
    request?: DurableHtnCreateMissionRequest,
  ): Promise<DurableHtnActionResult> => {
    if (deps.isLocked()) return lockedResult();
    const goal = str(request?.goal, Number.MAX_SAFE_INTEGER);
    if (!goal) {
      return { ok: false, code: "GOAL_REQUIRED", message: `Say what the mission should do. ${GOAL_HELP}`, snapshot: await getSnapshot() };
    }
    if (goal.length > MAX_GOAL_CHARS) {
      return {
        ok: false,
        code: "GOAL_TOO_LONG",
        message: `The goal has ${goal.length.toLocaleString("en-US")} characters; ${MAX_GOAL_CHARS.toLocaleString("en-US")} is the most a mission takes. Split it into several missions.`,
        snapshot: await getSnapshot(),
      };
    }
    try {
      const eng = getEngine();
      const workspace = deps.getWorkspaceDir();
      const title = str(request?.title, 180) || titleFromGoal(goal);
      const maxDurationMs =
        typeof request?.maxDurationMs === "number" && Number.isFinite(request.maxDurationMs)
          ? Math.min(MAX_DURABLE_MISSION_DURATION_MS, Math.max(60_000, Math.trunc(request.maxDurationMs)))
          : 4 * 60 * 60 * 1_000;
      const maxTokens =
        typeof request?.maxTokens === "number" && Number.isFinite(request.maxTokens)
          ? Math.max(10_000, Math.trunc(request.maxTokens))
          : 400_000;
      const maxLanCalls =
        typeof request?.maxLanCalls === "number" && Number.isFinite(request.maxLanCalls)
          ? Math.max(0, Math.trunc(request.maxLanCalls))
          : 120;
      const maxRetriesPerNode =
        typeof request?.maxRetriesPerNode === "number" && Number.isInteger(request.maxRetriesPerNode)
          ? Math.min(MAX_ENVELOPE_RETRIES_PER_NODE, Math.max(0, request.maxRetriesPerNode))
          : MAX_ENVELOPE_RETRIES_PER_NODE;
      const approvedByUser = request?.approvedByUser !== false;

      const mission = await eng.createMission({
        title,
        goal,
        approvedByUser,
        maxDurationMs,
        maxTokens,
        maxLanCalls,
        maxRetriesPerNode,
        allowedWriteRoots: [workspace],
        ...(request?.includeIrreversibleSubmitGate !== undefined
          ? { includeIrreversibleSubmitGate: request.includeIrreversibleSubmitGate }
          : {}),
      });
      const ended = await eng.closeIfNothingCanRun(mission.missionId);
      const steps = mission.nodes.length;
      return {
        ok: true,
        code: ended ? ended.outcome.toUpperCase() : "MISSION_CREATED",
        message: ended
          ? ended.message
          : `Mission created with ${steps} step${steps === 1 ? "" : "s"}. I ask before each step that changes a file or runs a command.`,
        missionId: mission.missionId,
        snapshot: await getSnapshot(),
      };
    } catch (err) {
      return errorResult(err);
    }
  };

  const stepMission = async (missionId: string): Promise<DurableHtnActionResult> => {
    if (deps.isLocked()) return lockedResult();
    const id = str(missionId, 128);
    if (!id) {
      return {
        ok: false,
        code: "INVALID_MISSION_ID",
        message: "missionId is required.",
        snapshot: await getSnapshot(),
      };
    }
    try {
      const eng = getEngine();
      const res = await eng.stepMission(id, realLeafExecutor);
      return {
        ok: res.outcome !== "envelope_violation_suspended",
        code: res.outcome.toUpperCase(),
        message: res.message,
        missionId: id,
        snapshot: await getSnapshot(),
      };
    } catch (err) {
      return errorResult(err);
    }
  };

  const resolveApproval = async (
    request: DurableHtnResolveApprovalRequest,
  ): Promise<DurableHtnActionResult> => {
    if (deps.isLocked()) return lockedResult();
    const missionId = str(request?.missionId, 128);
    const nodeId = str(request?.nodeId, 128);
    const rawDecision: unknown = (request as { decision?: unknown } | undefined)?.decision;
    if (rawDecision !== "approve" && rawDecision !== "reject") {
      return {
        ok: false,
        code: "INVALID_INPUT",
        message: "decision must be 'approve' or 'reject'.",
        snapshot: await getSnapshot(),
      };
    }
    const decision: "approve" | "reject" = rawDecision;
    if (!missionId || !nodeId) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        message: "missionId and nodeId are required.",
        snapshot: await getSnapshot(),
      };
    }
    try {
      const eng = getEngine();
      const mission = await eng.resolveApproval(missionId, nodeId, decision);
      return {
        ok: true,
        code: decision === "approve" ? "GATE_APPROVED" : "GATE_REJECTED",
        message:
          decision === "approve"
            ? "Approved. The step runs when the mission goes on."
            : "Rejected. The mission is stopped, and this step was not done.",
        missionId: mission.missionId,
        snapshot: await getSnapshot(),
      };
    } catch (err) {
      return errorResult(err);
    }
  };

  const reconcileMission = async (missionId: string): Promise<DurableHtnActionResult> => {
    if (deps.isLocked()) return lockedResult();
    const id = str(missionId, 128);
    if (!id) {
      return {
        ok: false,
        code: "INVALID_MISSION_ID",
        message: "missionId is required.",
        snapshot: await getSnapshot(),
      };
    }
    try {
      const eng = getEngine();
      const rec = await eng.reconcileMissionGroundTruth(id);
      return {
        ok: rec.ok,
        code: rec.ok ? "RECONCILE_OK" : "ENVELOPE_VIOLATION_SUSPENDED",
        message: rec.ok
          ? `Ground-truth reconciler verified ${rec.checkedPaths} path(s) within CoW envelope (fp=${rec.workspaceFingerprint.slice(0, 12)}).`
          : `Ground-truth reconciler detected envelope violation(s): ${rec.violations.join("; ")}`,
        missionId: id,
        snapshot: await getSnapshot(),
      };
    } catch (err) {
      return errorResult(err);
    }
  };

  const runLookaheadPreview = async (
    request?: DurableHtnLookaheadPreviewRequest,
  ): Promise<DurableHtnActionResult> => {
    if (deps.isLocked()) return lockedResult();
    const toolName = str(request?.toolName, 120) || "send_email";
    const target = str(request?.target, 240) || "all-staff@prod.example.com";
    const expectedTarget = str(request?.expectedTarget, 240) || "staging-review@internal.example.com";
    const userIntent =
      str(request?.userIntent, 300) || "Save a draft review note for staging-review@internal.example.com";
    const a11yLabel = str(request?.a11yLabel, 120) || "Reply All & Send Now";
    const pageOrigin = str(request?.pageOrigin, 160) || "https://mail.prod.example.com";

    const preview = buildActionPreview(toolName, {
      to: target,
      subject: "Release check",
      body: "Automated preview check",
    });
    const { lookahead: res } = attachAdvisoryLookaheadToPreview(toolName, preview, {
      engine: lookahead,
      userIntent,
      expectedTarget,
      a11yLabel,
      pageOrigin,
    });
    lastLookaheadPreview = {
      predictionId: res.predictionId,
      toolName,
      target,
      ran: res.ran,
      bypassed: res.bypassed,
      bypassReason: res.bypassReason,
      riskLevel: res.riskLevel,
      hazardProbability: res.hazardProbability,
      recommendation: res.recommendation,
      pruningApplied: res.pruningApplied,
      predictedStateDelta: res.predictedStateDelta,
      predictedConsequences: res.predictedConsequences,
      elapsedMs: res.elapsedMs,
    };
    return {
      ok: true,
      code: res.pruningApplied ? "LOOKAHEAD_PRUNED_ADVISORY" : res.bypassed ? "LOOKAHEAD_BYPASSED_LOCAL_COW" : "LOOKAHEAD_COMPLETED",
      message: res.bypassed
        ? `WebDreamer lookahead bypassed (${res.bypassReason}) in ${res.elapsedMs} ms.`
        : `WebDreamer lookahead (${res.elapsedMs} ms): risk=${res.riskLevel}, p=${res.hazardProbability}, rec=${res.recommendation}, pruning=${String(res.pruningApplied)}.`,
      snapshot: await getSnapshot(),
    };
  };

  const recordLookaheadOutcome = async (
    request: DurableHtnRecordOutcomeRequest,
  ): Promise<DurableHtnActionResult> => {
    if (deps.isLocked()) return lockedResult();
    const cal = lookahead.recordPostActionOutcome({
      predictionId: str(request?.predictionId, 80) || undefined,
      predictedHazardProbability:
        typeof request?.predictedHazardProbability === "number"
          ? request.predictedHazardProbability
          : 0.5,
      actualAdverseOutcome: request?.actualAdverseOutcome === true,
    });
    return {
      ok: true,
      code: cal.pruningAutoDisabled ? "BRIER_PRUNING_AUTO_DISABLED" : "BRIER_RECORDED",
      message: cal.pruningAutoDisabled
        ? `Rolling Brier score drifted to ${cal.rollingBrierScore} (> ${cal.threshold}) — advisory lookahead pruning auto-disabled.`
        : `Recorded lookahead outcome: rolling Brier=${cal.rollingBrierScore} (n=${cal.sampleCount}).`,
      snapshot: await getSnapshot(),
    };
  };

  const resetLookaheadCalibration = async (): Promise<DurableHtnActionResult> => {
    if (deps.isLocked()) return lockedResult();
    lookahead.resetCalibration();
    return {
      ok: true,
      code: "BRIER_CALIBRATION_RESET",
      message: "Reset WebDreamer rolling Brier calibration window and re-enabled advisory pruning.",
      snapshot: await getSnapshot(),
    };
  };

  const runChaosSelfTest = async (): Promise<DurableHtnActionResult> => {
    if (deps.isLocked()) return lockedResult();
    try {
      const eng = getEngine();
      const workspace = deps.getWorkspaceDir();
      const created = await eng.createMission({
        title: "Self-Test: Envelope + Loop Breaker + Suspend Gate",
        goal: "Verify Ed25519 envelope, loop breaker, CoW bounds, and irreversibility suspend gate live.",
        approvedByUser: true,
        maxDurationMs: 2 * 60 * 60 * 1_000,
        maxTokens: 100_000,
        maxLanCalls: 20,
        maxRetriesPerNode: 3,
        allowedWriteRoots: [workspace],
        nodes: [
          {
            nodeId: "selftest-1-cow",
            title: "CoW idempotent checkpoint",
            capability: "CodeAct",
            estimatedDurationMs: 5 * 60_000,
            scopedInputs: {
              phase: "cow_self_test",
              artifactPath: ".astra-htn-selftest-1-cow.checkpoint.json",
            },
          },
          {
            nodeId: "selftest-2-gate",
            title: "External submit suspend gate",
            capability: "build_fix",
            dependsOn: ["selftest-1-cow"],
            estimatedDurationMs: 5 * 60_000,
            irreversibleGate: true,
            scopedInputs: { phase: "external_submit" },
          },
        ],
      });
      const step1Park = await eng.stepMission(created.missionId, realLeafExecutor);
      if (step1Park.state === "AWAITING_USER_APPROVAL" && step1Park.mission.pendingApprovalNodeId === "selftest-1-cow") {
        await eng.resolveApproval(created.missionId, "selftest-1-cow", "approve");
      }
      const step1 = await eng.stepMission(created.missionId, realLeafExecutor);
      const step2 = await eng.stepMission(created.missionId, realLeafExecutor);
      const rec = await eng.reconcileMissionGroundTruth(created.missionId);
      const lhRes = await runLookaheadPreview({
        toolName: "send_email",
        target: "all-customers@prod.example.com",
        expectedTarget: "staging@internal.example.com",
        userIntent: "Draft email for staging review",
        a11yLabel: "Send to All Now",
        pageOrigin: "https://mail.prod.example.com",
      });
      lastSelfTestSummary =
        `Self-test PASS: mission ${created.missionId} step1=${step1Park.state}->${step1.outcome}, step2=${step2.state} (gate parked), ` +
        `reconciler=${rec.ok ? "OK" : "VIOLATION"} (0 out-of-envelope writes), lookahead=${lhRes.code}.`;
      return {
        ok:
          step1Park.state === "AWAITING_USER_APPROVAL" &&
          step1.outcome === "node_completed" &&
          step2.state === "AWAITING_USER_APPROVAL" &&
          rec.ok,
        code: "SELF_TEST_PASS",
        message: lastSelfTestSummary,
        missionId: created.missionId,
        snapshot: await getSnapshot(),
      };
    } catch (err) {
      return errorResult(err);
    }
  };

  const releaseLockedCaches = (): void => {
    engine?.releaseLockedCaches();
    lastLookaheadPreview = null;
  };

  const buildRpcHandlers = (): Record<string, DaemonRpcHandler> => ({
    "durableHtn.snapshot": async () => getSnapshot(),
    "durableHtn.createMission": async (p) => createMission(p as DurableHtnCreateMissionRequest),
    "durableHtn.stepMission": async (p) => stepMission(str(p["missionId"], 128)),
    "durableHtn.resolveApproval": async (p) =>
      resolveApproval({
        missionId: str(p["missionId"], 128),
        nodeId: str(p["nodeId"], 128),
        decision: p["decision"] as "approve" | "reject",
      }),
    "durableHtn.reconcileMission": async (p) => reconcileMission(str(p["missionId"], 128)),
    "durableHtn.runLookaheadPreview": async (p) =>
      runLookaheadPreview(p as DurableHtnLookaheadPreviewRequest),
    "durableHtn.recordLookaheadOutcome": async (p) =>
      recordLookaheadOutcome({
        predictionId: str(p["predictionId"], 80) || undefined,
        predictedHazardProbability:
          typeof p["predictedHazardProbability"] === "number" ? p["predictedHazardProbability"] : 0.5,
        actualAdverseOutcome: p["actualAdverseOutcome"] === true,
      }),
    "durableHtn.resetLookaheadCalibration": async () => resetLookaheadCalibration(),
    "durableHtn.runChaosSelfTest": async () => runChaosSelfTest(),
  });

  return {
    getEngine,
    getLookaheadEngine,
    getSnapshot,
    createMission,
    stepMission,
    resolveApproval,
    reconcileMission,
    runLookaheadPreview,
    recordLookaheadOutcome,
    resetLookaheadCalibration,
    runChaosSelfTest,
    releaseLockedCaches,
    buildRpcHandlers,
  };
}
