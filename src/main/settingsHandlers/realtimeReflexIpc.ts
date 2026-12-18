import { ipcMain } from "electron";
import type { ConfigStore } from "../../core/config.ts";
import type { GameWatch } from "../../core/gameWatch.ts";
import type { ResourceGovernor } from "../../core/resourceGovernor.ts";
import {
  createRealtimeReflexHandlers,
  type RealtimeReflexController,
} from "../../daemon/handlers/realtimeReflexHandlers.ts";
import type {
  RealtimeReflexActionResult,
  RealtimeReflexConfigureRequest,
  RealtimeReflexStatusView,
  RealtimeReflexUpdateParamsRequest,
  ReflexHudOverlayPayload,
} from "../../shared/v75RealtimeReflexIpc.ts";

/**
 * Main-process IPC handlers for Phase v7.5 Track 2 Settings surface & Stage HUD Overlay:
 *   `Settings -> Real-Time Reflex & Input`
 *
 * Security invariants:
 * - Every `ipcMain.handle` enforces `assertSettingsWindow(event)` (except the Stage HUD fail-safe
 *   E-Stop channel `reflex:hud-estop`, which explicitly accepts either the Stage or Settings window).
 * - Every mutating configuration handler (`configure`, `updateParams`, `clearEstop`) enforces
 *   `assertDataUnlocked(...)`.
 * - Fail-safe **Emergency Reflex E-Stop** (`estop` / `reflex:hud-estop`) is ALWAYS permitted even
 *   while the encrypted vault is locked!
 * - Vault-lock redaction: `status` strips active app names, PIDs, and process details whenever
 *   `isDataLocked()` is true.
 */
export const REALTIME_REFLEX_IPC_CHANNELS = {
  status: "settings:realtime-reflex-status",
  configure: "settings:realtime-reflex-configure",
  updateParams: "settings:realtime-reflex-update-params",
  estop: "settings:realtime-reflex-estop",
  clearEstop: "settings:realtime-reflex-clear-estop",
  hudPush: "reflex:hud-telemetry",
  hudEstop: "reflex:hud-estop",
} as const;

export interface RealtimeReflexIpcDeps {
  readonly config: ConfigStore;
  readonly assertSettingsWindow: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => void;
  readonly assertTrustedWindow?: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => void;
  readonly assertDataUnlocked: (actionLabel: string) => void;
  readonly isDataLocked?: () => boolean;
  readonly resourceGovernor?: () => ResourceGovernor | null;
  readonly gameWatch?: () => GameWatch | null;
  readonly sendToMainWindow?: (channel: string, payload: ReflexHudOverlayPayload) => void;
  readonly attachedClient?: () => {
    call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  } | null;
  readonly fallbackController?: RealtimeReflexController;
}

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

export function registerRealtimeReflexIpc(deps: RealtimeReflexIpcDeps): void {
  const { config, assertSettingsWindow, assertDataUnlocked } = deps;
  const localController: RealtimeReflexController =
    deps.fallbackController ??
    createRealtimeReflexHandlers({
      config,
      isLocked: () => deps.isDataLocked?.() === true,
      getResourceGovernor: () => deps.resourceGovernor?.() ?? null,
      getGameWatch: () => deps.gameWatch?.() ?? null,
      onHudPayloadChanged: (payload) => {
        deps.sendToMainWindow?.(REALTIME_REFLEX_IPC_CHANNELS.hudPush, payload);
      },
    });

  const pushHudFromStatus = (st: RealtimeReflexStatusView): void => {
    deps.sendToMainWindow?.(REALTIME_REFLEX_IPC_CHANNELS.hudPush, {
      visible: st.hudOverlayEnabled,
      estopActive: st.estopActive,
      antiCheatHidLocked: st.antiCheatHidLocked,
      intentLeaseActive: st.intentLease.active,
      intentTargetApp: st.intentLease.targetApp,
      s0CadenceHz: st.telemetry.s0CadenceHz,
      s1CadenceHz: st.telemetry.s1CadenceHz,
      p2aP50Ms: st.telemetry.p2aP50Ms,
      p2aP95Ms: st.telemetry.p2aP95Ms,
      p2aP99Ms: st.telemetry.p2aP99Ms,
      waylandTakeoverTier: st.waylandTakeoverTier,
    });
  };

  const fetchStatus = async (): Promise<RealtimeReflexStatusView> => {
    const client = deps.attachedClient?.() ?? null;
    if (client) {
      try {
        const res = await client.call<RealtimeReflexStatusView>("realtimeReflex.status");
        if (res && typeof res === "object") {
          return res;
        }
      } catch {
        // Fall through to local controller
      }
    }
    return localController.getStatus();
  };

  const runEstop = async (reason?: string): Promise<RealtimeReflexActionResult> => {
    const safeReason =
      typeof reason === "string" && reason.trim().length > 0
        ? reason.trim().slice(0, 120)
        : "owner_emergency_reflex_estop";
    const client = deps.attachedClient?.() ?? null;
    if (client) {
      try {
        const res = await client.call<RealtimeReflexActionResult>("realtimeReflex.estop", {
          reason: safeReason,
        });
        if (res?.status) {
          pushHudFromStatus(res.status);
          return res;
        }
      } catch {
        // Always engage local fail-safe latch even if daemon RPC is momentarily unreachable!
      }
    }
    const localRes = await localController.triggerEstop(safeReason);
    pushHudFromStatus(localRes.status);
    return localRes;
  };

  ipcMain.handle(REALTIME_REFLEX_IPC_CHANNELS.status, async (event) => {
    assertSettingsWindow(event);
    const st = await fetchStatus();
    pushHudFromStatus(st);
    return st;
  });

  ipcMain.handle(
    REALTIME_REFLEX_IPC_CHANNELS.configure,
    async (event, rawReq: unknown): Promise<RealtimeReflexActionResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("configuring Real-Time Reflex & Input settings");
      const req = asRecord(rawReq) as RealtimeReflexConfigureRequest;
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          const res = await client.call<RealtimeReflexActionResult>(
            "realtimeReflex.configure",
            req as Record<string, unknown>,
          );
          if (res?.status) {
            pushHudFromStatus(res.status);
            return res;
          }
        } catch {
          // Fall through to local controller
        }
      }
      const res = await localController.configure(req);
      pushHudFromStatus(res.status);
      return res;
    },
  );

  ipcMain.handle(
    REALTIME_REFLEX_IPC_CHANNELS.updateParams,
    async (event, rawReq: unknown): Promise<RealtimeReflexActionResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("updating Real-Time Reflex tunable parameters");
      const req = asRecord(rawReq) as RealtimeReflexUpdateParamsRequest;
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          const res = await client.call<RealtimeReflexActionResult>(
            "realtimeReflex.updateParams",
            req as Record<string, unknown>,
          );
          if (res?.status) {
            pushHudFromStatus(res.status);
            return res;
          }
        } catch {
          // Fall through to local controller
        }
      }
      const res = await localController.updateParams(req);
      pushHudFromStatus(res.status);
      return res;
    },
  );

  // Fail-safe Emergency Reflex E-Stop: intentionally omits `assertDataUnlocked` so the owner
  // can halt real-time reflexes even while the encrypted vault is locked!
  ipcMain.handle(
    REALTIME_REFLEX_IPC_CHANNELS.estop,
    async (event, rawReason?: unknown): Promise<RealtimeReflexActionResult> => {
      assertSettingsWindow(event);
      return runEstop(typeof rawReason === "string" ? rawReason : undefined);
    },
  );

  ipcMain.handle(
    REALTIME_REFLEX_IPC_CHANNELS.clearEstop,
    async (event): Promise<RealtimeReflexActionResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("clearing Emergency Reflex E-Stop");
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          const res = await client.call<RealtimeReflexActionResult>("realtimeReflex.clearEstop");
          if (res?.status) {
            pushHudFromStatus(res.status);
            return res;
          }
        } catch {
          // Fall through to local controller
        }
      }
      const res = await localController.clearEstop();
      pushHudFromStatus(res.status);
      return res;
    },
  );

  // Stage HUD fail-safe Emergency E-Stop shortcut (safe even while vault is locked;
  // rejects untrusted external frames via assertTrustedWindow when supplied).
  ipcMain.handle(
    REALTIME_REFLEX_IPC_CHANNELS.hudEstop,
    async (event, rawReason?: unknown): Promise<RealtimeReflexActionResult> => {
      deps.assertTrustedWindow?.(event);
      return runEstop(typeof rawReason === "string" ? rawReason : "stage_hud_reflex_estop");
    },
  );
}
