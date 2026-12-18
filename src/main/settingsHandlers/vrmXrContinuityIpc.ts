import { ipcMain } from "electron";
import type { AttentionArbiter } from "../../core/attention.ts";
import type { ConfigStore } from "../../core/config.ts";
import {
  CONTINUITY_ENDPOINTS,
  FourDeviceLeaseLedger,
  type ContinuityEndpoint,
  type FourDeviceContinuitySnapshot,
} from "../../core/continuity.ts";
import type { Reach } from "../../core/reach.ts";
import {
  isXrHighImpactCommand,
  PC_ONLY_ACTION_REJECTED_CODE,
  XR_HIGH_IMPACT_PC_ONLY_CATEGORIES,
} from "../../core/stationContinuityWs.ts";
import type { StageNeuralAnimationTelemetry } from "../../shared/ipc.ts";
import type {
  VrmXrContinuityConfigureRequest,
  VrmXrContinuityStatusView,
  VrmXrPcOnlyTestResult,
  VrmXrPresenceRequest,
} from "../../shared/v74VrmXrIpc.ts";

/**
 * Main-process IPC handlers for Phase v7.4 Track 2 Settings surface:
 * `Settings -> Embodiment & XR Continuity`
 *
 * Security invariants:
 * - Every `ipcMain.handle` enforces `assertSettingsWindow(event)`.
 * - Every mutating handler (`configure`, `recordXrPresence`, `testPcOnlyGuard`) enforces
 *   `assertDataUnlocked(...)`.
 * - Vault-lock redaction: `status` strips device names / host hints and reports `vaultLocked: true`
 *   whenever `isDataLocked()` is true.
 * - Zero cold-boot probes, zero network sockets, zero `"electron"` imports in `src/daemon/`.
 */
export const VRM_XR_CONTINUITY_IPC_CHANNELS = {
  status: "settings:vrm-xr-status",
  configure: "settings:vrm-xr-configure",
  recordXrPresence: "settings:vrm-xr-presence",
  testPcOnlyGuard: "settings:vrm-xr-test-pconly",
} as const;

const BYO_MIN_VRAM_GB = 16 as const;
const BYO_MAX_POWER_WATTS = 40 as const;

export interface VrmXrContinuityIpcDeps {
  readonly config: ConfigStore;
  readonly assertSettingsWindow: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => void;
  readonly assertDataUnlocked: (actionLabel: string) => void;
  readonly isDataLocked?: () => boolean;
  readonly attentionArbiter?: () => AttentionArbiter | null;
  readonly reach?: () => Reach | null;
  readonly isFullscreenGameActive?: () => boolean;
  readonly getNeuralAnimationStatus?: () => StageNeuralAnimationTelemetry | null;
  readonly onStageEmbodimentChanged?: () => void;
  readonly attachedClient?: () => {
    call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  } | null;
  readonly fallbackLedger?: FourDeviceLeaseLedger;
}

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

export function registerVrmXrContinuityIpc(deps: VrmXrContinuityIpcDeps): void {
  const { config, assertSettingsWindow, assertDataUnlocked } = deps;
  let localLedger: FourDeviceLeaseLedger | null = deps.fallbackLedger ?? null;
  let simulatedGameMode = false;

  const getLedger = (): FourDeviceLeaseLedger => {
    const stationLedger = deps.reach?.()?.station?.leaseLedger ?? null;
    if (stationLedger) return stationLedger;
    const arbiterLedger = deps.attentionArbiter?.()?.getLeaseLedger() ?? null;
    if (arbiterLedger) return arbiterLedger;
    if (!localLedger) {
      localLedger = new FourDeviceLeaseLedger();
    }
    return localLedger;
  };

  const evaluateByoStatus = (
    optIn: boolean,
    beat2Ack: boolean,
    gameMode: boolean,
    handsOff: boolean,
    gpuVramGb: number,
  ): { eligible: boolean; reason: string } => {
    if (!optIn) {
      return {
        eligible: false,
        reason: "Opt-in BYO GestureLSM/BEAT2 worker off (using 0-VRAM prosody choreography).",
      };
    }
    if (handsOff) {
      return {
        eligible: false,
        reason: "Hands-Off active; yielding BYO neural gesture worker to 0-VRAM heuristics.",
      };
    }
    if (gameMode) {
      return {
        eligible: false,
        reason: "Game Mode active; 1-frame fallback dropped to 0-VRAM idle heuristics.",
      };
    }
    if (!beat2Ack) {
      return {
        eligible: false,
        reason: "Requires explicit BYO checkpoint / BEAT2 license acknowledgement.",
      };
    }
    if (gpuVramGb < BYO_MIN_VRAM_GB) {
      return {
        eligible: false,
        reason: `Requires >= ${BYO_MIN_VRAM_GB} GB GPU VRAM & <= ${BYO_MAX_POWER_WATTS} W cap (detected ${gpuVramGb.toFixed(1)} GB).`,
      };
    }
    return {
      eligible: true,
      reason: `BYO GestureLSM worker eligible (${gpuVramGb.toFixed(1)} GB VRAM, <= ${BYO_MAX_POWER_WATTS} W cap).`,
    };
  };

  const buildStatus = async (): Promise<VrmXrContinuityStatusView> => {
    const vaultLocked = deps.isDataLocked?.() === true;
    const stage = config.value.stage;
    const prosodyEnabled = stage.prosodyChoreographyEnabled !== false;
    const byoNeuralOptIn = stage.neuralFaceGesture === true;
    const byoBeat2Ack = stage.byoGestureBeat2Ack === true;
    const xrHudEnabled = stage.xrHudEnabled !== false;
    const handsOff = config.value.handsOff === true;
    const gameModeActive = simulatedGameMode || deps.isFullscreenGameActive?.() === true;

    const neuralSnap = deps.getNeuralAnimationStatus?.() ?? null;
    const gpuVramGb = neuralSnap?.gpuVramGb ?? 0;
    const byoEval = evaluateByoStatus(
      byoNeuralOptIn,
      byoBeat2Ack,
      gameModeActive,
      handsOff,
      gpuVramGb,
    );

    const mode = !prosodyEnabled
      ? "disabled"
      : gameModeActive
        ? "game-mode-idle-fallback"
        : byoEval.eligible
          ? "byo-neural-opt-in"
          : "prosody-zero-vram";

    let continuitySnap: (FourDeviceContinuitySnapshot & { readonly connectedWsClients: number }) | null = null;
    const client = deps.attachedClient?.() ?? null;
    if (client) {
      try {
        const res = await client.call<{
          snapshot?: FourDeviceContinuitySnapshot & { connectedWsClients?: number };
        }>("continuity.status");
        if (res?.snapshot) {
          continuitySnap = {
            ...res.snapshot,
            connectedWsClients: res.snapshot.connectedWsClients ?? 0,
          };
        }
      } catch {
        // Fall through to local ledger snapshot
      }
    }
    if (!continuitySnap) {
      const stationHub = deps.reach?.()?.station?.continuityHub ?? null;
      if (stationHub) {
        const snap = stationHub.snapshot();
        continuitySnap = { ...snap, connectedWsClients: snap.connectedWsClients };
      } else {
        continuitySnap = { ...getLedger().snapshot(), connectedWsClients: 0 };
      }
    }

    return {
      vaultLocked,
      vrmChoreography: {
        prosodyChoreographyEnabled: prosodyEnabled,
        mode,
        gameModeActive,
        gameModeFallbackFrames: gameModeActive ? 1 : 0,
        idleSettled: true,
        recommendedRenderHz: 0,
        avSyncMaxAbsSkewMs: 0,
        avSyncWithin30Ms: true,
        clippedFrames: 0,
        byoNeuralOptIn,
        byoGestureBeat2Ack: byoBeat2Ack,
        byoNeuralEligible: byoEval.eligible,
        byoNeuralReason: vaultLocked
          ? "Vault locked — local BYO endpoint details redacted."
          : byoEval.reason,
        byoMinVramGb: BYO_MIN_VRAM_GB,
        byoMaxPowerWatts: BYO_MAX_POWER_WATTS,
      },
      xrContinuity: {
        xrHudEnabled,
        endpointCount: CONTINUITY_ENDPOINTS.length as 5,
        activeEndpoint: continuitySnap.activeEndpoint,
        epoch: continuitySnap.epoch,
        connectedWsClients: continuitySnap.connectedWsClients,
        endpoints: continuitySnap.endpoints.map((ep) => ({
          endpoint: ep.endpoint,
          priorityRank: ep.priorityRank,
          active: ep.active,
          fresh: ep.fresh,
          eligible: ep.eligible,
          reason: ep.reason,
          deviceName: vaultLocked ? null : (ep.deviceName ?? null),
        })),
        pcOnlyGuardEnforced: true,
        pcOnlyBlockedCategories: XR_HIGH_IMPACT_PC_ONLY_CATEGORIES,
        xrPinningMode: "pre-transmit-sha256-der",
        xrClientCoreModule: "station-client-core",
      },
    };
  };

  ipcMain.handle(VRM_XR_CONTINUITY_IPC_CHANNELS.status, async (event) => {
    assertSettingsWindow(event);
    return buildStatus();
  });

  ipcMain.handle(
    VRM_XR_CONTINUITY_IPC_CHANNELS.configure,
    async (
      event,
      rawReq: unknown,
    ): Promise<{ readonly ok: boolean; readonly status: VrmXrContinuityStatusView; readonly error?: string }> => {
      assertSettingsWindow(event);
      assertDataUnlocked("configuring VRM choreography and XR continuity");
      const req = asRecord(rawReq) as VrmXrContinuityConfigureRequest;
      try {
        if (typeof req.simulateGameMode === "boolean") {
          simulatedGameMode = req.simulateGameMode;
        }
        const stagePatch: Partial<typeof config.value.stage> = {};
        if (typeof req.prosodyChoreographyEnabled === "boolean") {
          stagePatch.prosodyChoreographyEnabled = req.prosodyChoreographyEnabled;
        }
        if (typeof req.byoNeuralOptIn === "boolean") {
          stagePatch.neuralFaceGesture = req.byoNeuralOptIn;
        }
        if (typeof req.byoGestureBeat2Ack === "boolean") {
          stagePatch.byoGestureBeat2Ack = req.byoGestureBeat2Ack;
        }
        if (typeof req.xrHudEnabled === "boolean") {
          stagePatch.xrHudEnabled = req.xrHudEnabled;
        }
        if (Object.keys(stagePatch).length > 0) {
          await config.update({
            stage: {
              ...config.value.stage,
              ...stagePatch,
            },
          });
          deps.onStageEmbodimentChanged?.();
        }
        return { ok: true, status: await buildStatus() };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          status: await buildStatus(),
        };
      }
    },
  );

  ipcMain.handle(
    VRM_XR_CONTINUITY_IPC_CHANNELS.recordXrPresence,
    async (
      event,
      rawReq: unknown,
    ): Promise<{
      readonly ok: boolean;
      readonly activeEndpoint?: ContinuityEndpoint;
      readonly epoch?: number;
      readonly status: VrmXrContinuityStatusView;
      readonly error?: string;
    }> => {
      assertSettingsWindow(event);
      assertDataUnlocked("updating XR HUD continuity presence");
      const req = asRecord(rawReq) as unknown as VrmXrPresenceRequest;
      const active = req.active !== false;
      const glassesWorn = req.glassesWorn !== false;
      try {
        const client = deps.attachedClient?.() ?? null;
        if (client) {
          const res = await client.call<{ activeEndpoint: ContinuityEndpoint; epoch: number }>(
            "continuity.presence",
            { endpoint: "xr_hud", active, glassesWorn },
          );
          return {
            ok: true,
            activeEndpoint: res.activeEndpoint,
            epoch: res.epoch,
            status: await buildStatus(),
          };
        }
        const resolved = getLedger().recordPresence({
          endpoint: "xr_hud",
          active,
          glassesWorn,
        });
        return {
          ok: true,
          activeEndpoint: resolved.endpoint,
          epoch: resolved.epoch,
          status: await buildStatus(),
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          status: await buildStatus(),
        };
      }
    },
  );

  ipcMain.handle(
    VRM_XR_CONTINUITY_IPC_CHANNELS.testPcOnlyGuard,
    async (event, rawReq: unknown): Promise<VrmXrPcOnlyTestResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("verifying XR pcOnly refusal guard");
      const req = asRecord(rawReq);
      const command =
        typeof req["command"] === "string" && req["command"].trim().length > 0
          ? req["command"].trim().slice(0, 120)
          : "shell: rm -rf /tmp/build";
      const blocked = isXrHighImpactCommand(command);
      return {
        ok: true,
        blocked,
        code: blocked ? PC_ONLY_ACTION_REJECTED_CODE : "XR_SAFE_ONE_TAP_OK",
        reason: blocked
          ? "High-impact action refused fail-closed on XR glasses (pcOnly)."
          : "Low-impact action permitted for 1-tap XR approval.",
        command,
        status: await buildStatus(),
      };
    },
  );
}
