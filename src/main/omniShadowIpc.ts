import { ipcMain } from "electron";
import { FAST_WEIGHT_SHADOW_SEALED_FILE } from "../core/fastWeightShadowState.ts";
import type { AttachedDaemonClient } from "../daemon/attachedClient.ts";
import type { OmniShadowController } from "../daemon/handlers/omniShadowHandlers.ts";
import {
  OMNI_SHADOW_IPC_CHANNELS,
  type OmniShadowActionResult,
  type OmniShadowEngineProfileId,
  type OmniShadowSnapshotView,
} from "../shared/v92OmniShadowIpc.ts";

/**
 * Main-process IPC controller for Roadmap v9 Phase `v9.2` Track 1 Workbench
 * *Omni & Shadow-State* (`src/main/omniShadowIpc.ts`).
 *
 * Security invariants:
 * - Every `ipcMain.handle` validates `isAuthorizedSender(event)` (Workbench window only).
 * - Every mutating handler enforces `assertDataUnlocked(...)` fail-closed.
 * - Read-only snapshot is fail-closed redacted whenever the encrypted vault or screen is locked.
 */

export { OMNI_SHADOW_IPC_CHANNELS };

export interface OmniShadowIpcDeps {
  readonly omniShadow?: () => OmniShadowController | null;
  readonly attachedClient?: () => AttachedDaemonClient | null;
  readonly isLocked?: () => boolean;
  readonly assertDataUnlocked?: (actionLabel: string) => void;
  readonly isAuthorizedSender: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => boolean;
}

export interface OmniShadowIpcController {
  registerIpc(): void;
  getSnapshot(): Promise<OmniShadowSnapshotView>;
}

function redact(snap: OmniShadowSnapshotView): OmniShadowSnapshotView {
  return {
    ...snap,
    vaultLocked: true,
    omni: {
      ...snap.omni,
      activeBarrierTurnId: null,
      activeWatermarkId: null,
      recentEvents: [],
    },
    shadowState: {
      ...snap.shadowState,
      baseSha256: null,
      stateEpoch: 0,
      erasureEpoch: 0,
      activeShadowTurnCount: 0,
      activeShadowTurnIds: [],
      totalShadowTurnsIsolated: 0,
      totalTrustedCommits: 0,
      totalRollbacks: 0,
      totalTaintAutoRollbacks: 0,
      totalMutatedBytesDiscarded: 0,
      totalSurvivingPoisonedBytes: 0,
      lastRollbackByteIdentical: null,
      lastZeroizedAtMs: null,
      lastZeroizedBytes: 0,
      rollbackHistory: [],
    },
    lastSelfTestSummary: null,
    lastUpdatedAtMs: Date.now(),
  };
}

function fallbackSnapshot(locked: boolean): OmniShadowSnapshotView {
  return {
    vaultLocked: locked,
    omni: {
      omniHeadMode: "thinker_talker_split_fallback",
      nativeDualHeadGraduated: false,
      fallbackReason:
        "Upstream llama.cpp/libmtmd separate GBNF text/control vs. acoustic sampling heads not detected on host; enforcing dual-head barriers on v8 Thinker-Talker split fallback.",
      activeBarrierState: "open",
      activeBarrierTurnId: null,
      activeWatermarkId: null,
      backchannelTargetMs: 200,
      hasSamples: false,
      backchannelCount: 0,
      backchannelP50Ms: null,
      backchannelP95Ms: null,
      lastBackchannelMs: null,
      toolBarriersOpenedCount: 0,
      policyWatermarksCommittedCount: 0,
      policyWatermarksDeniedCount: 0,
      prematureAudioBlockedCount: 0,
      prematureAudioLeakedCount: 0,
      ambientAudioTaintTaggedCount: 0,
      ambientToolEscalationsBlockedCount: 0,
      gbnfValidatedCount: 0,
      gbnfValidCount: 0,
      gbnfRejectedCount: 0,
      gbnfValidityRate: null,
      recentEvents: [],
    },
    shadowState: {
      sealedFile: FAST_WEIGHT_SHADOW_SEALED_FILE,
      persisted: false,
      sealedBytes: 0,
      tensorByteLength: 4_096,
      baseSha256: null,
      stateEpoch: 0,
      erasureEpoch: 0,
      activeShadowTurnCount: 0,
      activeShadowTurnIds: [],
      totalShadowTurnsIsolated: 0,
      totalTrustedCommits: 0,
      totalRollbacks: 0,
      totalTaintAutoRollbacks: 0,
      totalMutatedBytesDiscarded: 0,
      totalSurvivingPoisonedBytes: 0,
      lastRollbackByteIdentical: null,
      lastZeroizedAtMs: null,
      lastZeroizedBytes: 0,
      rollbackHistory: [],
    },
    engine: {
      requestedProfile: "speculative-ar-default",
      activeProfile: "speculative-ar-default",
      fallbackOccurred: false,
      fallbackCode: null,
      fallbackReason: null,
      nextGenProfiles: [
        {
          id: "mamba3-mimo-optin",
          label: "Mamba-3 MIMO SSM (opt-in)",
          selectable: false,
          active: false,
          reason: "Daemon unavailable.",
        },
        {
          id: "titans-shadow-optin",
          label: "Titans / TTT-E2E Shadow-State (opt-in)",
          selectable: false,
          active: false,
          reason: "Daemon unavailable.",
        },
        {
          id: "huginn-looped-optin",
          label: "Huginn Adaptive Looped Depth (opt-in)",
          selectable: false,
          active: false,
          reason: "Daemon unavailable.",
        },
      ],
    },
    lastSelfTestSummary: null,
    lastUpdatedAtMs: Date.now(),
  };
}

export function createOmniShadowIpc(deps: OmniShadowIpcDeps): OmniShadowIpcController {
  let registered = false;
  const locked = (): boolean => deps.isLocked?.() === true;

  const getSnapshot = async (): Promise<OmniShadowSnapshotView> => {
    const ctrl = deps.omniShadow?.();
    if (ctrl) {
      const snap = await ctrl.getSnapshot();
      return locked() ? redact(snap) : snap;
    }
    const attached = deps.attachedClient?.();
    if (attached) {
      const snap = await attached.call<OmniShadowSnapshotView>("omniShadow.snapshot", {});
      return locked() ? redact(snap) : snap;
    }
    return fallbackSnapshot(locked());
  };

  const mutate = async (
    label: string,
    rpc: string,
    params: Record<string, unknown>,
    local: (ctrl: OmniShadowController) => Promise<OmniShadowActionResult>,
  ): Promise<OmniShadowActionResult> => {
    deps.assertDataUnlocked?.(label);
    const ctrl = deps.omniShadow?.();
    const res = ctrl
      ? await local(ctrl)
      : deps.attachedClient?.()
        ? await (deps.attachedClient() as AttachedDaemonClient).call<OmniShadowActionResult>(
            rpc,
            params,
          )
        : {
            ok: false,
            code: "DAEMON_UNAVAILABLE",
            message: "Omni & Shadow-State controller is unavailable.",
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

    ipcMain.handle(OMNI_SHADOW_IPC_CHANNELS.snapshot, (event) => {
      assertAuthorized(event);
      return getSnapshot();
    });
    ipcMain.handle(OMNI_SHADOW_IPC_CHANNELS.rollbackShadow, (event, reason?: string) => {
      assertAuthorized(event);
      const safeReason = typeof reason === "string" ? reason.trim().slice(0, 240) : undefined;
      return mutate(
        "rolling back fast-weight shadow state",
        "omniShadow.rollbackShadow",
        safeReason ? { reason: safeReason } : {},
        (c) => c.rollbackShadow(safeReason),
      );
    });
    ipcMain.handle(OMNI_SHADOW_IPC_CHANNELS.zeroizeState, (event, reason?: string) => {
      assertAuthorized(event);
      const safeReason = typeof reason === "string" ? reason.trim().slice(0, 240) : undefined;
      return mutate(
        "zeroizing fast-weight shadow state",
        "omniShadow.zeroizeState",
        safeReason ? { reason: safeReason } : {},
        (c) => c.zeroizeState(safeReason),
      );
    });
    ipcMain.handle(
      OMNI_SHADOW_IPC_CHANNELS.selectEngineProfile,
      (event, profile: OmniShadowEngineProfileId) => {
        assertAuthorized(event);
        return mutate(
          "changing the execution engine profile",
          "omniShadow.selectEngineProfile",
          { profile },
          (c) => c.selectEngineProfile(profile),
        );
      },
    );
    ipcMain.handle(OMNI_SHADOW_IPC_CHANNELS.runSelfTest, (event) => {
      assertAuthorized(event);
      return mutate(
        "running the Dual-Head Omni & Fast-Weight Shadow-State self-check",
        "omniShadow.runSelfTest",
        {},
        (c) => c.runSelfTest(),
      );
    });
  };

  return { registerIpc, getSnapshot };
}
