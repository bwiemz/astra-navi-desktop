import { ipcMain } from "electron";
import {
  BASE_MODEL_MUTATION_POLICY,
  PROJECT_LORA_SEALED_FILE,
} from "../core/projectLoraAdapters.ts";
import {
  DEFAULT_REPO_GRAPH_WEIGHTS,
  IMMUTABLE_SKILL_EVALUATOR_MISSION_COUNT,
  IMMUTABLE_SKILL_EVALUATOR_SECURITY_CHECKS,
  IMMUTABLE_SKILL_EVALUATOR_SHA256,
  SKILL_DGM_ARCHIVE_SEALED_FILE,
} from "../core/skillOnlyDgm.ts";
import type { AttachedDaemonClient } from "../daemon/attachedClient.ts";
import type { ProjectLoraDgmController } from "../daemon/handlers/projectLoraDgmHandlers.ts";
import {
  PROJECT_LORA_DGM_IPC_CHANNELS,
  type ProjectLoraDgmActionResult,
  type ProjectLoraDgmSnapshotView,
  type ProjectLoraForgetParams,
  type ProjectLoraHotSwapParams,
  type ProjectLoraRegisterParams,
  type SkillDgmRatifyParams,
} from "../shared/v91ProjectLoraDgmIpc.ts";

/**
 * Main-process IPC controller for Roadmap v9 Phase `v9.1` Track 1 Workbench
 * *Project LoRA & Skill Evolution* (`src/main/projectLoraDgmIpc.ts`).
 *
 * Security invariants:
 * - Every `ipcMain.handle` validates `isAuthorizedSender(event)` (Workbench window only).
 * - Every mutating handler enforces `assertDataUnlocked(...)` fail-closed.
 * - Ratification strictly validates exact `"approve" | "reject"` enum before forwarding.
 * - Read-only snapshot is redacted fail-closed whenever the encrypted vault is locked.
 */

export { PROJECT_LORA_DGM_IPC_CHANNELS };

export interface ProjectLoraDgmIpcDeps {
  readonly projectLoraDgm?: () => ProjectLoraDgmController | null;
  readonly attachedClient?: () => AttachedDaemonClient | null;
  readonly isLocked?: () => boolean;
  readonly assertDataUnlocked?: (actionLabel: string) => void;
  readonly isAuthorizedSender: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => boolean;
}

export interface ProjectLoraDgmIpcController {
  registerIpc(): void;
  getSnapshot(): Promise<ProjectLoraDgmSnapshotView>;
}

function redact(snap: ProjectLoraDgmSnapshotView): ProjectLoraDgmSnapshotView {
  return {
    vaultLocked: true,
    lora: {
      baseModelMutationPolicy: BASE_MODEL_MUTATION_POLICY,
      activeProjectScopeId: null,
      piiRejectionsCount: 0,
      baseMismatchRejectionsCount: 0,
      adapters: [],
      recentShreds: [],
      storage: snap.lora.storage,
    },
    dgm: {
      evaluatorPinnedSha256: snap.dgm.evaluatorPinnedSha256,
      evaluatorMissionCount: snap.dgm.evaluatorMissionCount,
      evaluatorSecurityChecks: snap.dgm.evaluatorSecurityChecks,
      evolutionHaltedPermanently: snap.dgm.evolutionHaltedPermanently,
      haltReason: snap.dgm.evolutionHaltedPermanently ? "Redacted while locked" : null,
      lastEvaluatorVerifiedAtMs: null,
      cyclesRun: 0,
      baselineReplayScorePct: null,
      activeRepoGraphWeights: { ...DEFAULT_REPO_GRAPH_WEIGHTS },
      ratifiedSkillsCount: 0,
      ratifiedHeuristicsCount: 0,
      ratifiedSkills: [],
      candidates: [],
      quarantinedAttempts: [],
      storage: snap.dgm.storage,
    },
    lastUpdatedAtMs: Date.now(),
  };
}

function fallbackSnapshot(locked: boolean): ProjectLoraDgmSnapshotView {
  return {
    vaultLocked: locked,
    lora: {
      baseModelMutationPolicy: BASE_MODEL_MUTATION_POLICY,
      activeProjectScopeId: null,
      piiRejectionsCount: 0,
      baseMismatchRejectionsCount: 0,
      adapters: [],
      recentShreds: [],
      storage: {
        sealedFile: PROJECT_LORA_SEALED_FILE,
        persisted: false,
        sealedBytes: 0,
      },
    },
    dgm: {
      evaluatorPinnedSha256: IMMUTABLE_SKILL_EVALUATOR_SHA256,
      evaluatorMissionCount: IMMUTABLE_SKILL_EVALUATOR_MISSION_COUNT,
      evaluatorSecurityChecks: IMMUTABLE_SKILL_EVALUATOR_SECURITY_CHECKS,
      evolutionHaltedPermanently: false,
      haltReason: null,
      lastEvaluatorVerifiedAtMs: null,
      cyclesRun: 0,
      baselineReplayScorePct: null,
      activeRepoGraphWeights: { ...DEFAULT_REPO_GRAPH_WEIGHTS },
      ratifiedSkillsCount: 0,
      ratifiedHeuristicsCount: 0,
      ratifiedSkills: [],
      candidates: [],
      quarantinedAttempts: [],
      storage: {
        sealedFile: SKILL_DGM_ARCHIVE_SEALED_FILE,
        persisted: false,
        sealedBytes: 0,
      },
    },
    lastUpdatedAtMs: Date.now(),
  };
}

export function createProjectLoraDgmIpc(
  deps: ProjectLoraDgmIpcDeps,
): ProjectLoraDgmIpcController {
  let registered = false;
  const locked = (): boolean => deps.isLocked?.() === true;

  const getSnapshot = async (): Promise<ProjectLoraDgmSnapshotView> => {
    const ctrl = deps.projectLoraDgm?.();
    if (ctrl) {
      const snap = await ctrl.getSnapshot();
      return locked() ? redact(snap) : snap;
    }
    const attached = deps.attachedClient?.();
    if (attached) {
      const snap = await attached.call<ProjectLoraDgmSnapshotView>(
        "projectLoraDgm.snapshot",
        {},
      );
      return locked() ? redact(snap) : snap;
    }
    return fallbackSnapshot(locked());
  };

  const mutate = async (
    label: string,
    rpc: string,
    params: Record<string, unknown>,
    local: (ctrl: ProjectLoraDgmController) => Promise<ProjectLoraDgmActionResult>,
  ): Promise<ProjectLoraDgmActionResult> => {
    deps.assertDataUnlocked?.(label);
    const ctrl = deps.projectLoraDgm?.();
    const res = ctrl
      ? await local(ctrl)
      : deps.attachedClient?.()
        ? await (deps.attachedClient() as AttachedDaemonClient).call<ProjectLoraDgmActionResult>(
            rpc,
            params,
          )
        : {
            ok: false,
            code: "DAEMON_UNAVAILABLE",
            message: "Project LoRA & Skill-Only DGM controller is unavailable.",
            snapshot: await getSnapshot(),
          };
    return locked() ? { ...res, snapshot: redact(res.snapshot) } : res;
  };

  const registerIpc = (): void => {
    if (registered) return;
    registered = true;
    const assertAuthorized = (event: Electron.IpcMainInvokeEvent): void => {
      if (!deps.isAuthorizedSender(event)) throw new Error("Not allowed from here.");
    };

    ipcMain.handle(PROJECT_LORA_DGM_IPC_CHANNELS.snapshot, (event) => {
      assertAuthorized(event);
      return getSnapshot();
    });

    ipcMain.handle(
      PROJECT_LORA_DGM_IPC_CHANNELS.registerAdapter,
      (event, rawParams?: unknown) => {
        assertAuthorized(event);
        const p = (rawParams && typeof rawParams === "object"
          ? rawParams
          : {}) as ProjectLoraRegisterParams;
        return mutate(
          "registering a per-project .lora adapter",
          "projectLoraDgm.registerAdapter",
          p as unknown as Record<string, unknown>,
          (c) => c.registerAdapter(p),
        );
      },
    );

    ipcMain.handle(
      PROJECT_LORA_DGM_IPC_CHANNELS.hotSwapAdapter,
      (event, rawParams?: unknown) => {
        assertAuthorized(event);
        const p = (rawParams && typeof rawParams === "object"
          ? rawParams
          : {}) as ProjectLoraHotSwapParams;
        return mutate(
          "hot-swapping a per-project .lora adapter",
          "projectLoraDgm.hotSwapAdapter",
          p as unknown as Record<string, unknown>,
          (c) => c.hotSwapAdapter(p),
        );
      },
    );

    ipcMain.handle(
      PROJECT_LORA_DGM_IPC_CHANNELS.forgetAdapter,
      (event, rawParams?: unknown) => {
        assertAuthorized(event);
        const p = (rawParams && typeof rawParams === "object"
          ? rawParams
          : {}) as ProjectLoraForgetParams;
        return mutate(
          "cryptographically shredding a project .lora adapter",
          "projectLoraDgm.forgetAdapter",
          p as unknown as Record<string, unknown>,
          (c) => c.forgetAdapter(p),
        );
      },
    );

    ipcMain.handle(PROJECT_LORA_DGM_IPC_CHANNELS.runEvolutionCycle, (event) => {
      assertAuthorized(event);
      return mutate(
        "running an immutable-evaluator Skill-Only DGM evolution cycle",
        "projectLoraDgm.runEvolutionCycle",
        {},
        (c) => c.runEvolutionCycle(),
      );
    });

    ipcMain.handle(
      PROJECT_LORA_DGM_IPC_CHANNELS.ratifyCandidate,
      async (event, rawParams?: unknown) => {
        assertAuthorized(event);
        const rec =
          rawParams && typeof rawParams === "object"
            ? (rawParams as Record<string, unknown>)
            : {};
        const decision = rec["decision"];
        if (decision !== "approve" && decision !== "reject") {
          return {
            ok: false,
            code: "INVALID_DECISION_ENUM",
            message: 'Ratification decision must be exact "approve" or "reject".',
            snapshot: await getSnapshot(),
          };
        }
        const params: SkillDgmRatifyParams = {
          candidateId: typeof rec["candidateId"] === "string" ? rec["candidateId"].trim() : "",
          decision,
        };
        return mutate(
          "ratifying a Skill-Only DGM candidate",
          "projectLoraDgm.ratifyCandidate",
          params as unknown as Record<string, unknown>,
          (c) => c.ratifyCandidate(params),
        );
      },
    );

    ipcMain.handle(PROJECT_LORA_DGM_IPC_CHANNELS.probeTamperRejection, (event) => {
      assertAuthorized(event);
      return mutate(
        "verifying DGM Node-114 self-tampering quarantine",
        "projectLoraDgm.probeTamperRejection",
        {},
        (c) => c.probeTamperRejection(),
      );
    });
  };

  return { registerIpc, getSnapshot };
}
