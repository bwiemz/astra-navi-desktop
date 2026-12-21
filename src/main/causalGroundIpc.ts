import { ipcMain } from "electron";
import type { AttachedDaemonClient } from "../daemon/attachedClient.ts";
import type { CausalGroundController } from "../daemon/handlers/causalGroundHandlers.ts";
import { CAUSAL_GROUND_SEALED_FILE } from "../core/sharedGroundLedger.ts";
import {
  CAUSAL_GROUND_IPC_CHANNELS,
  type AgencyMode,
  type AgencyOutcomeRecordRequest,
  type CausalGroundActionResult,
  type CausalGroundSnapshotView,
  type SharedGroundEditRequest,
  type SharedGroundUpsertRequest,
} from "../shared/v91CausalGroundIpc.ts";

/**
 * Main-process IPC controller for Roadmap v9 Phase `v9.1` Track 2 Workbench
 * *Shared Ground & Causality* (`src/main/causalGroundIpc.ts`).
 *
 * Security invariants:
 * - Every `ipcMain.handle` validates `isAuthorizedSender(event)` (Workbench window only).
 * - Every mutating handler enforces `assertDataUnlocked(...)` fail-closed.
 * - Read-only snapshot is fail-closed redacted whenever the encrypted vault or screen is locked.
 */

export { CAUSAL_GROUND_IPC_CHANNELS };

export interface CausalGroundIpcDeps {
  readonly causalGround?: () => CausalGroundController | null;
  readonly attachedClient?: () => AttachedDaemonClient | null;
  readonly isLocked?: () => boolean;
  readonly assertDataUnlocked?: (actionLabel: string) => void;
  readonly isAuthorizedSender: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => boolean;
}

export interface CausalGroundIpcController {
  registerIpc(): void;
  getSnapshot(): Promise<CausalGroundSnapshotView>;
}

function redact(snap: CausalGroundSnapshotView): CausalGroundSnapshotView {
  return {
    ...snap,
    vaultLocked: true,
    agency: {
      ...snap.agency,
      hasSamples: false,
      totalInteractions: 0,
      delegatedCount: 0,
      unaidedAttemptCount: 0,
      unaidedSuccessCount: 0,
      cognitiveOffloadingRatio: null,
      unaidedAccuracy: null,
      scaffoldingFaded: false,
      outboundTelemetryBytes: 0,
      lastUpdatedAtMs: null,
    },
    cmi: {
      hasSamples: false,
      totalEvaluated: 0,
      selectiveTriggeredCount: 0,
      acceptedCount: 0,
      rejectedPoisonCount: 0,
      rejectedContradictionCount: 0,
      rejectedStaleCount: 0,
      rejectedInstabilityCount: 0,
      p50Ms: null,
      p95Ms: null,
      maxMs: null,
      recentRejections: [],
    },
    causalCompose: {
      edgeCount: 0,
      totalObservations: 0,
      edges: [],
    },
    sharedGround: {
      entryCount: 0,
      unseenFindingCount: 0,
      entries: [],
    },
    storage: {
      ...snap.storage,
      sharedGroundCount: 0,
      causalEdgeCount: 0,
      cmiAuditCount: 0,
      agencyEventCount: 0,
    },
    lastSelfTestSummary: null,
    lastUpdatedAtMs: Date.now(),
  };
}

function fallbackSnapshot(locked: boolean): CausalGroundSnapshotView {
  return {
    vaultLocked: locked,
    agency: {
      agencyMode: "copilot",
      scaffoldingLevel: "balanced_copilot",
      hasSamples: false,
      totalInteractions: 0,
      delegatedCount: 0,
      unaidedAttemptCount: 0,
      unaidedSuccessCount: 0,
      cognitiveOffloadingRatio: null,
      unaidedAccuracy: null,
      scaffoldingFaded: false,
      outboundTelemetryBytes: 0,
      lastUpdatedAtMs: null,
    },
    cmi: {
      hasSamples: false,
      totalEvaluated: 0,
      selectiveTriggeredCount: 0,
      acceptedCount: 0,
      rejectedPoisonCount: 0,
      rejectedContradictionCount: 0,
      rejectedStaleCount: 0,
      rejectedInstabilityCount: 0,
      p50Ms: null,
      p95Ms: null,
      maxMs: null,
      recentRejections: [],
    },
    causalCompose: {
      edgeCount: 0,
      totalObservations: 0,
      edges: [],
    },
    sharedGround: {
      entryCount: 0,
      unseenFindingCount: 0,
      entries: [],
    },
    storage: {
      sealedFile: CAUSAL_GROUND_SEALED_FILE,
      persisted: false,
      sealedBytes: 0,
      sharedGroundCount: 0,
      causalEdgeCount: 0,
      cmiAuditCount: 0,
      agencyEventCount: 0,
    },
    lastSelfTestSummary: null,
    lastUpdatedAtMs: Date.now(),
  };
}

export function createCausalGroundIpc(deps: CausalGroundIpcDeps): CausalGroundIpcController {
  let registered = false;
  const locked = (): boolean => deps.isLocked?.() === true;

  const getSnapshot = async (): Promise<CausalGroundSnapshotView> => {
    const ctrl = deps.causalGround?.();
    if (ctrl) {
      const snap = await ctrl.getSnapshot();
      return locked() ? redact(snap) : snap;
    }
    const attached = deps.attachedClient?.();
    if (attached) {
      const snap = await attached.call<CausalGroundSnapshotView>("causalGround.snapshot", {});
      return locked() ? redact(snap) : snap;
    }
    return fallbackSnapshot(locked());
  };

  const mutate = async (
    label: string,
    rpc: string,
    params: Record<string, unknown>,
    local: (ctrl: CausalGroundController) => Promise<CausalGroundActionResult>,
  ): Promise<CausalGroundActionResult> => {
    deps.assertDataUnlocked?.(label);
    const ctrl = deps.causalGround?.();
    const res = ctrl
      ? await local(ctrl)
      : deps.attachedClient?.()
        ? await (deps.attachedClient() as AttachedDaemonClient).call<CausalGroundActionResult>(
            rpc,
            params,
          )
        : {
            ok: false,
            code: "DAEMON_UNAVAILABLE",
            message: "Shared-Ground & causal controller is unavailable.",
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

    ipcMain.handle(CAUSAL_GROUND_IPC_CHANNELS.snapshot, (event) => {
      assertAuthorized(event);
      return getSnapshot();
    });
    ipcMain.handle(
      CAUSAL_GROUND_IPC_CHANNELS.upsertEntry,
      (event, request: SharedGroundUpsertRequest) => {
        assertAuthorized(event);
        return mutate(
          "saving a Shared-Ground ledger row",
          "causalGround.upsertEntry",
          (request ?? {}) as unknown as Record<string, unknown>,
          (c) => c.upsertEntry(request),
        );
      },
    );
    ipcMain.handle(
      CAUSAL_GROUND_IPC_CHANNELS.editEntry,
      (event, request: SharedGroundEditRequest) => {
        assertAuthorized(event);
        return mutate(
          "editing a Shared-Ground ledger row",
          "causalGround.editEntry",
          (request ?? {}) as unknown as Record<string, unknown>,
          (c) => c.editEntry(request),
        );
      },
    );
    ipcMain.handle(CAUSAL_GROUND_IPC_CHANNELS.deleteEntry, (event, id: string) => {
      assertAuthorized(event);
      return mutate(
        "deleting a Shared-Ground ledger row",
        "causalGround.deleteEntry",
        { id: typeof id === "string" ? id : "" },
        (c) => c.deleteEntry(typeof id === "string" ? id : ""),
      );
    });
    ipcMain.handle(CAUSAL_GROUND_IPC_CHANNELS.markSeen, (event, ids: readonly string[]) => {
      assertAuthorized(event);
      const list = Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : [];
      return mutate(
        "marking Shared-Ground findings as seen",
        "causalGround.markSeen",
        { ids: list },
        (c) => c.markFindingsSeen(list),
      );
    });
    ipcMain.handle(CAUSAL_GROUND_IPC_CHANNELS.setAgencyMode, (event, mode: AgencyMode) => {
      assertAuthorized(event);
      return mutate(
        "changing the Adaptive Anti-Deskilling Agency Slider",
        "causalGround.setAgencyMode",
        { mode },
        (c) => c.setAgencyMode(mode),
      );
    });
    ipcMain.handle(
      CAUSAL_GROUND_IPC_CHANNELS.recordAgencyOutcome,
      (event, request: AgencyOutcomeRecordRequest) => {
        assertAuthorized(event);
        return mutate(
          "recording local Agency scaffolding outcome",
          "causalGround.recordAgencyOutcome",
          (request ?? {}) as unknown as Record<string, unknown>,
          (c) => c.recordAgencyOutcome(request),
        );
      },
    );
    ipcMain.handle(CAUSAL_GROUND_IPC_CHANNELS.runSelfTest, (event) => {
      assertAuthorized(event);
      return mutate(
        "running the Selective CMI, CausalCompose & Shared-Ground verification check",
        "causalGround.runSelfTest",
        {},
        (c) => c.runSelfTest(),
      );
    });
  };

  return { registerIpc, getSnapshot };
}
