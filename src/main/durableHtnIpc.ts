import { ipcMain } from "electron";
import type { ConfigStore } from "../core/config.ts";
import type { AttachedDaemonClient } from "../daemon/attachedClient.ts";
import type { DurableHtnController } from "../daemon/handlers/durableHtnHandlers.ts";
import {
  DURABLE_HTN_IPC_CHANNELS,
  type DurableHtnActionResult,
  type DurableHtnCreateMissionRequest,
  type DurableHtnLookaheadPreviewRequest,
  type DurableHtnRecordOutcomeRequest,
  type DurableHtnResolveApprovalRequest,
  type DurableHtnSnapshotView,
} from "../shared/v83DurableHtnIpc.ts";

/**
 * Main-process IPC controller for Roadmap v8 Phase `v8.3` Track 1 Mission Control
 * *Durable HTN Missions & Lookahead* (`src/main/durableHtnIpc.ts`).
 *
 * Security invariants:
 * - Every `ipcMain.handle` validates `isAuthorizedSender(event)` (Workbench / Mission Control window).
 * - Every mutating / probe handler enforces `assertDataUnlocked(...)` fail-closed.
 * - The read-only snapshot is redacted whenever the encrypted vault or screen is locked.
 */

export { DURABLE_HTN_IPC_CHANNELS };

export interface DurableHtnIpcDeps {
  readonly config: ConfigStore;
  readonly durableHtn?: () => DurableHtnController | null;
  readonly attachedClient?: () => AttachedDaemonClient | null;
  readonly isLocked?: () => boolean;
  readonly assertDataUnlocked?: (actionLabel: string) => void;
  readonly isAuthorizedSender: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => boolean;
}

export interface DurableHtnIpcController {
  registerIpc(): void;
  getSnapshot(): Promise<DurableHtnSnapshotView>;
}

function redact(snap: DurableHtnSnapshotView): DurableHtnSnapshotView {
  return {
    ...snap,
    vaultLocked: true,
    storage: {
      ...snap.storage,
      missionCount: 0,
      totalSideEffectsLogged: 0,
      totalIdempotencyKeys: 0,
    },
    missions: [],
    lastLookaheadPreview: null,
    lastSelfTestSummary: null,
    lastUpdatedAtMs: Date.now(),
  };
}

function fallbackSnapshot(config: ConfigStore, locked: boolean): DurableHtnSnapshotView {
  return {
    vaultLocked: locked,
    handsOff: config.value.handsOff === true,
    storage: {
      sealedFile: "durable-htn-missions.enc",
      persisted: false,
      sealedBytes: 0,
      missionCount: 0,
      totalSideEffectsLogged: 0,
      totalIdempotencyKeys: 0,
    },
    missions: [],
    lookaheadCalibration: {
      rollingBrierScore: null,
      sampleCount: 0,
      windowSize: 50,
      threshold: 0.25,
      pruningAutoDisabled: false,
      disableReason: null,
      calibrationConfidence: 0.78,
    },
    lastLookaheadPreview: null,
    lastSelfTestSummary: null,
    lastUpdatedAtMs: Date.now(),
  };
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asId(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, 128) : "";
}

export function createDurableHtnIpc(deps: DurableHtnIpcDeps): DurableHtnIpcController {
  let registered = false;
  const locked = (): boolean => deps.isLocked?.() === true;

  const getSnapshot = async (): Promise<DurableHtnSnapshotView> => {
    const ctrl = deps.durableHtn?.();
    if (ctrl) {
      const snap = await ctrl.getSnapshot();
      return locked() ? redact(snap) : snap;
    }
    const attached = deps.attachedClient?.();
    if (attached) {
      const snap = await attached.call<DurableHtnSnapshotView>("durableHtn.snapshot", {});
      return locked() ? redact(snap) : snap;
    }
    return fallbackSnapshot(deps.config, locked());
  };

  const mutate = async (
    label: string,
    rpc: string,
    params: Record<string, unknown>,
    local: (ctrl: DurableHtnController) => Promise<DurableHtnActionResult>,
  ): Promise<DurableHtnActionResult> => {
    deps.assertDataUnlocked?.(label);
    const ctrl = deps.durableHtn?.();
    const res = ctrl
      ? await local(ctrl)
      : deps.attachedClient?.()
        ? await (deps.attachedClient() as AttachedDaemonClient).call<DurableHtnActionResult>(
            rpc,
            params,
          )
        : {
            ok: false,
            code: "DAEMON_UNAVAILABLE",
            message: "Durable HTN controller is unavailable.",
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

    ipcMain.handle(DURABLE_HTN_IPC_CHANNELS.snapshot, (event) => {
      assertAuthorized(event);
      return getSnapshot();
    });
    ipcMain.handle(DURABLE_HTN_IPC_CHANNELS.createMission, (event, raw: unknown) => {
      assertAuthorized(event);
      const req = asObject(raw) as DurableHtnCreateMissionRequest;
      return mutate("creating a signed durable HTN mission", "durableHtn.createMission", req as Record<string, unknown>, (c) =>
        c.createMission(req),
      );
    });
    ipcMain.handle(DURABLE_HTN_IPC_CHANNELS.stepMission, (event, rawMissionId: unknown) => {
      assertAuthorized(event);
      const missionId = asId(rawMissionId);
      return mutate("stepping a durable HTN mission", "durableHtn.stepMission", { missionId }, (c) =>
        c.stepMission(missionId),
      );
    });
    ipcMain.handle(DURABLE_HTN_IPC_CHANNELS.resolveApproval, async (event, raw: unknown) => {
      assertAuthorized(event);
      deps.assertDataUnlocked?.("resolving an irreversibility suspend gate");
      const obj = asObject(raw);
      const rawDecision = obj["decision"];
      if (rawDecision !== "approve" && rawDecision !== "reject") {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: "decision must be 'approve' or 'reject'.",
          snapshot: await getSnapshot(),
        } satisfies DurableHtnActionResult;
      }
      const req: DurableHtnResolveApprovalRequest = {
        missionId: asId(obj["missionId"]),
        nodeId: asId(obj["nodeId"]),
        decision: rawDecision,
      };
      return mutate("resolving an irreversibility suspend gate", "durableHtn.resolveApproval", req as unknown as Record<string, unknown>, (c) =>
        c.resolveApproval(req),
      );
    });
    ipcMain.handle(DURABLE_HTN_IPC_CHANNELS.reconcileMission, (event, rawMissionId: unknown) => {
      assertAuthorized(event);
      const missionId = asId(rawMissionId);
      return mutate("reconciling mission CoW ground truth", "durableHtn.reconcileMission", { missionId }, (c) =>
        c.reconcileMission(missionId),
      );
    });
    ipcMain.handle(DURABLE_HTN_IPC_CHANNELS.runLookaheadPreview, (event, raw: unknown) => {
      assertAuthorized(event);
      const req = asObject(raw) as DurableHtnLookaheadPreviewRequest;
      return mutate("running WebDreamer advisory lookahead", "durableHtn.runLookaheadPreview", req as Record<string, unknown>, (c) =>
        c.runLookaheadPreview(req),
      );
    });
    ipcMain.handle(DURABLE_HTN_IPC_CHANNELS.recordLookaheadOutcome, (event, raw: unknown) => {
      assertAuthorized(event);
      const obj = asObject(raw);
      const req: DurableHtnRecordOutcomeRequest = {
        predictionId: asId(obj["predictionId"]) || undefined,
        predictedHazardProbability:
          typeof obj["predictedHazardProbability"] === "number"
            ? obj["predictedHazardProbability"]
            : 0.5,
        actualAdverseOutcome: obj["actualAdverseOutcome"] === true,
      };
      return mutate("recording lookahead calibration outcome", "durableHtn.recordLookaheadOutcome", req as unknown as Record<string, unknown>, (c) =>
        c.recordLookaheadOutcome(req),
      );
    });
    ipcMain.handle(DURABLE_HTN_IPC_CHANNELS.resetLookaheadCalibration, (event) => {
      assertAuthorized(event);
      return mutate("resetting lookahead Brier calibration", "durableHtn.resetLookaheadCalibration", {}, (c) =>
        c.resetLookaheadCalibration(),
      );
    });
    ipcMain.handle(DURABLE_HTN_IPC_CHANNELS.runChaosSelfTest, (event) => {
      assertAuthorized(event);
      return mutate("running the durable HTN self-test", "durableHtn.runChaosSelfTest", {}, (c) =>
        c.runChaosSelfTest(),
      );
    });
  };

  return { registerIpc, getSnapshot };
}
