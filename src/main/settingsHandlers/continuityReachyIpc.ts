import { randomBytes } from "node:crypto";
import { ipcMain } from "electron";
import type { AttentionArbiter } from "../../core/attention.ts";
import type { ConfigStore } from "../../core/config.ts";
import {
  FourDeviceLeaseLedger,
  isContinuityEndpoint,
  type ContinuityEndpoint,
  type FourDeviceContinuitySnapshot,
  type NotificationDismissalEvent,
  type NotificationLease,
} from "../../core/continuity.ts";
import type { Reach } from "../../core/reach.ts";
import {
  REACHY_DEFAULT_MAX_HEARTBEAT_GAP_MS,
  REACHY_HARD_MAX_JOINT_VEL_DEG_S,
  REACHY_HARD_MAX_LINEAR_VEL_MM_S,
  REACHY_MAX_TORQUE_RATIO,
  REACHY_MINI_ADAPTER_LICENSE,
  REACHY_NEUTRAL_POSE,
  REACHY_PROTOCOL_VERSION,
  ReachyMiniCompanionAdapter,
  normalizeReachyLimits,
  type PartialReachyMiniPose,
  type ReachyActuationResult,
  type ReachyEstopReceipt,
  type ReachyKinematicsLimits,
  type ReachyMiniTransportKind,
  type ReachyStatusSnapshot,
} from "../../core/reachyMiniAdapter.ts";
import { ReachyMiniSimulator } from "../../core/reachyMiniSimulator.ts";
import type { ReachyMiniController } from "../../daemon/handlers/reachyMiniHandlers.ts";
import type {
  ContinuityDismissRequest,
  ContinuityPresenceUpdateRequest,
  ContinuityReachyActionResult,
  ContinuityReachyStatusView,
  ContinuityTestAlertRequest,
  ReachyConnectRequest,
  ReachyGazeFollowRequest,
  ReachyLimitsRequest,
  ReachyPoseRequest,
  ReachyResetSafetyLatchRequest,
} from "../../shared/v63ContinuityReachyIpc.ts";

/**
 * Main-process IPC handlers for Phase v6.3 Track 2 mounted Settings surfaces:
 *   1. 4-Device Continuity Presence & Notification Lease Ledger (`desktop`/`phone`/`watch`/`room_voice_pe`)
 *   2. Embodiment (Reachy Mini 9-DoF): connection status, torque/pose clamps, live gaze-follow,
 *      and fail-safe Physical E-Stop.
 *
 * Security & Cold-Boot Invariants:
 *   - Every `ipcMain.handle` enforces `assertSettingsWindow(event)`.
 *   - Every mutating config / presence / connect / pose / gaze / torque / latch-reset handler
 *     enforces `assertDataUnlocked(...)`.
 *   - **FAIL-SAFE EXCEPTION:** `settings:reachy-estop` (Physical E-Stop) intentionally skips
 *     `assertDataUnlocked` so the user can ALWAYS halt physical motors immediately even while
 *     the vault is locked!
 *   - Strictly zero cold-boot USB probes, zero network sockets, zero disk writes (`CLM-60`).
 */

export const CONTINUITY_REACHY_IPC_CHANNELS = {
  status: "settings:continuity-reachy-status",
  recordPresence: "settings:continuity-record-presence",
  dispatchTestAlert: "settings:continuity-dispatch-test-alert",
  dismissNotification: "settings:continuity-dismiss-notification",
  reachyConnect: "settings:reachy-connect",
  reachyDisconnect: "settings:reachy-disconnect",
  reachySetPose: "settings:reachy-set-pose",
  reachySetGazeFollow: "settings:reachy-set-gaze-follow",
  reachySetLimits: "settings:reachy-set-limits",
  reachyResetSafetyLatch: "settings:reachy-reset-safety-latch",
  reachyEstop: "settings:reachy-estop",
} as const;

export interface ContinuityReachyIpcDeps {
  readonly config: Pick<ConfigStore, "value">;
  readonly assertSettingsWindow: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => void;
  readonly assertDataUnlocked: (actionLabel: string) => void;
  readonly attentionArbiter?: () => AttentionArbiter | null;
  readonly reach?: () => Reach | null;
  readonly reachyMini?: () => ReachyMiniController | null;
  readonly attachedClient?: () => {
    call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  } | null;
  /** Optional injected ledger/adapter overrides for deterministic unit tests. */
  readonly fallbackLedger?: FourDeviceLeaseLedger;
  readonly fallbackAdapter?: ReachyMiniCompanionAdapter;
}

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function registerContinuityReachyIpc(deps: ContinuityReachyIpcDeps): void {
  const { assertSettingsWindow, assertDataUnlocked } = deps;

  let localLedger: FourDeviceLeaseLedger | null = deps.fallbackLedger ?? null;
  let localAdapter: ReachyMiniCompanionAdapter | null = deps.fallbackAdapter ?? null;
  let localSimulator: ReachyMiniSimulator | null = null;
  let gazeFollowEnabled = false;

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

  const getLocalReachyAdapter = (): ReachyMiniCompanionAdapter => {
    const daemonReachy = deps.reachyMini?.() ?? null;
    if (daemonReachy) return daemonReachy.getAdapter();
    if (!localAdapter) {
      localAdapter = new ReachyMiniCompanionAdapter({
        isHandsOff: () => deps.config.value.handsOff === true,
      });
    }
    return localAdapter;
  };

  const getDormantReachySnapshot = (): ReachyStatusSnapshot => {
    const handsOff = deps.config.value.handsOff === true;
    return {
      license: REACHY_MINI_ADAPTER_LICENSE,
      protocolVersion: REACHY_PROTOCOL_VERSION,
      configured: false,
      connected: false,
      transport: null,
      endpoint: null,
      actuationDisabled: false,
      estopLatched: false,
      estopPinAsserted: false,
      heartbeatFaultLatched: false,
      lastHeartbeatMs: null,
      maxHeartbeatGapMs: REACHY_DEFAULT_MAX_HEARTBEAT_GAP_MS,
      sleepPoseActive: false,
      sleepLocked: handsOff,
      privacyFlags: {
        gameModeActive: false,
        handsOff,
        privacyShutter: false,
        screenLocked: false,
      },
      cameraEnabled: false,
      activeRamCameraFrames: 0,
      totalCameraFramesCaptured: 0,
      totalCameraBytesZeroized: 0,
      limits: normalizeReachyLimits(),
      currentPose: { ...REACHY_NEUTRAL_POSE },
      motorFramesSent: 0,
      taintedBlocksCount: 0,
      estopCount: 0,
      lastEstopMs: null,
      watchdogFaultCount: 0,
    };
  };

  const readStatus = async (): Promise<ContinuityReachyStatusView> => {
    const client = deps.attachedClient?.() ?? null;
    let continuitySnap: (FourDeviceContinuitySnapshot & { readonly connectedWsClients: number }) | null = null;
    let reachySnap: ReachyStatusSnapshot | null = null;

    if (client) {
      const [contRes, reachyRes] = await Promise.allSettled([
        client.call<{ snapshot?: FourDeviceContinuitySnapshot & { connectedWsClients?: number } }>(
          "continuity.status",
        ),
        client.call<ReachyStatusSnapshot>("reachy.status"),
      ]);
      if (contRes.status === "fulfilled" && contRes.value?.snapshot) {
        continuitySnap = {
          ...contRes.value.snapshot,
          connectedWsClients: contRes.value.snapshot.connectedWsClients ?? 0,
        };
      }
      if (reachyRes.status === "fulfilled" && reachyRes.value) {
        reachySnap = reachyRes.value;
      }
    }

    if (!continuitySnap) {
      const stationHub = deps.reach?.()?.station?.continuityHub ?? null;
      if (stationHub) {
        const snap = stationHub.snapshot();
        continuitySnap = {
          ...snap,
          connectedWsClients: snap.connectedWsClients,
        };
      } else {
        continuitySnap = {
          ...getLedger().snapshot(),
          connectedWsClients: 0,
        };
      }
    }

    if (!reachySnap) {
      const daemonReachy = deps.reachyMini?.() ?? null;
      if (daemonReachy && daemonReachy.isActive()) {
        reachySnap = daemonReachy.getAdapter().getStatus();
      } else if (localAdapter) {
        reachySnap = localAdapter.getStatus();
      } else {
        reachySnap = getDormantReachySnapshot();
      }
    }

    return {
      continuity: continuitySnap,
      reachy: {
        ...reachySnap,
        gazeFollowEnabled,
      },
    };
  };

  // 1. Read-only, zero-USB, zero-network initial status (`CLM-60` clean).
  ipcMain.handle(CONTINUITY_REACHY_IPC_CHANNELS.status, async (event) => {
    assertSettingsWindow(event);
    return readStatus();
  });

  // 2. Record 4-device presence heartbeat (mutating -> assertDataUnlocked).
  ipcMain.handle(
    CONTINUITY_REACHY_IPC_CHANNELS.recordPresence,
    async (
      event,
      rawReq: unknown,
    ): Promise<
      ContinuityReachyActionResult<{ readonly activeEndpoint: ContinuityEndpoint; readonly epoch: number }>
    > => {
      assertSettingsWindow(event);
      assertDataUnlocked("updating 4-device continuity presence");
      const req = asRecord(rawReq) as unknown as ContinuityPresenceUpdateRequest;
      if (!isContinuityEndpoint(req.endpoint)) {
        return {
          ok: false,
          error: 'Endpoint must be "desktop", "phone", "watch", "room_voice_pe", or "xr_hud".',
          status: await readStatus(),
        };
      }
      try {
        const client = deps.attachedClient?.() ?? null;
        if (client) {
          const res = await client.call<{ activeEndpoint: ContinuityEndpoint; epoch: number }>(
            "continuity.presence",
            req as unknown as Record<string, unknown>,
          );
          return { ok: true, result: res, status: await readStatus() };
        }
        const resolved = getLedger().recordPresence({
          endpoint: req.endpoint,
          active: req.active !== false,
          ...(typeof req.unlocked === "boolean" ? { unlocked: req.unlocked } : {}),
          ...(typeof req.wristOn === "boolean" ? { wristOn: req.wristOn } : {}),
          ...(typeof req.glassesWorn === "boolean" ? { glassesWorn: req.glassesWorn } : {}),
          ...(typeof req.screenLocked === "boolean" ? { screenLocked: req.screenLocked } : {}),
          ...(typeof req.suspended === "boolean" ? { suspended: req.suspended } : {}),
          ...(typeof req.idleSeconds === "number" ? { idleSeconds: req.idleSeconds } : {}),
          ...(typeof req.roomId === "string" ? { roomId: req.roomId } : {}),
          ...(typeof req.satelliteId === "string" ? { satelliteId: req.satelliteId } : {}),
        });
        return {
          ok: true,
          result: { activeEndpoint: resolved.endpoint, epoch: resolved.epoch },
          status: await readStatus(),
        };
      } catch (err) {
        return { ok: false, error: errorText(err), status: await readStatus() };
      }
    },
  );

  // 3. Dispatch a local 4-device lease test alert (mutating -> assertDataUnlocked).
  ipcMain.handle(
    CONTINUITY_REACHY_IPC_CHANNELS.dispatchTestAlert,
    async (
      event,
      rawReq: unknown,
    ): Promise<
      ContinuityReachyActionResult<{
        readonly lease: NotificationLease | null;
        readonly delivered: boolean;
      }>
    > => {
      assertSettingsWindow(event);
      assertDataUnlocked("dispatching a 4-device continuity test alert");
      const req = asRecord(rawReq) as ContinuityTestAlertRequest;
      const notificationId =
        typeof req.notificationId === "string" && req.notificationId.trim()
          ? req.notificationId.trim().slice(0, 96)
          : `test_alert_${randomBytes(6).toString("base64url")}`;
      const urgency =
        req.urgency === "critical" || req.urgency === "timely" || req.urgency === "digestible"
          ? req.urgency
          : "timely";
      const category =
        typeof req.category === "string" && req.category.trim() ? req.category.trim() : "system";
      const title =
        typeof req.title === "string" && req.title.trim()
          ? req.title.trim()
          : "4-Device Continuity Lease Check";
      try {
        const client = deps.attachedClient?.() ?? null;
        if (client) {
          const res = await client.call<{
            ok: boolean;
            lease: NotificationLease | null;
            delivered: boolean;
            reason?: string;
          }>("continuity.issueLease", {
            notificationId,
            category,
            urgency,
            title,
            ...(typeof req.body === "string" ? { body: req.body } : {}),
          });
          return {
            ok: res.ok,
            result: { lease: res.lease ?? null, delivered: res.delivered === true },
            status: await readStatus(),
            ...(!res.ok ? { error: res.reason ?? "Failed to issue lease." } : {}),
          };
        }
        const issued = getLedger().issueLease({
          notificationId,
          category,
          urgency,
          title,
          ...(typeof req.body === "string" ? { body: req.body } : {}),
        });
        return {
          ok: issued.ok,
          result: { lease: issued.lease, delivered: issued.delivered },
          status: await readStatus(),
          ...(!issued.ok ? { error: issued.reason } : {}),
        };
      } catch (err) {
        return { ok: false, error: errorText(err), status: await readStatus() };
      }
    },
  );

  // 4. Cross-device dismissal revocation test (mutating -> assertDataUnlocked).
  ipcMain.handle(
    CONTINUITY_REACHY_IPC_CHANNELS.dismissNotification,
    async (
      event,
      rawReq: unknown,
    ): Promise<ContinuityReachyActionResult<NotificationDismissalEvent>> => {
      assertSettingsWindow(event);
      assertDataUnlocked("dismissing a cross-device notification");
      const req = asRecord(rawReq) as unknown as ContinuityDismissRequest;
      const notificationId =
        typeof req.notificationId === "string" ? req.notificationId.trim() : "";
      if (!notificationId || notificationId.length > 128) {
        return {
          ok: false,
          error: "Enter a notification ID to dismiss.",
          status: await readStatus(),
        };
      }
      const byEndpoint: ContinuityEndpoint = isContinuityEndpoint(req.byEndpoint)
        ? req.byEndpoint
        : "desktop";
      try {
        const client = deps.attachedClient?.() ?? null;
        if (client) {
          const res = await client.call<{ event: NotificationDismissalEvent }>(
            "continuity.dismiss",
            { notificationId, byEndpoint },
          );
          return { ok: true, result: res.event, status: await readStatus() };
        }
        const ev = getLedger().dismissNotification(notificationId, byEndpoint);
        return { ok: true, result: ev, status: await readStatus() };
      } catch (err) {
        return { ok: false, error: errorText(err), status: await readStatus() };
      }
    },
  );

  // 5. Connect Reachy Mini transport (`offline_sim` / `usb_serial` / `pinned_mtls_lan`) (mutating -> assertDataUnlocked).
  ipcMain.handle(
    CONTINUITY_REACHY_IPC_CHANNELS.reachyConnect,
    async (event, rawReq: unknown): Promise<ContinuityReachyActionResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("connecting Reachy Mini embodiment");
      const req = asRecord(rawReq) as unknown as ReachyConnectRequest;
      const transport = req.transport as ReachyMiniTransportKind;
      if (
        transport !== "offline_sim" &&
        transport !== "usb_serial" &&
        transport !== "pinned_mtls_lan"
      ) {
        return {
          ok: false,
          code: "REACHY_INVALID_TRANSPORT",
          error: 'Unsupported transport. Use "offline_sim", "usb_serial", or "pinned_mtls_lan".',
          status: await readStatus(),
        };
      }
      try {
        const client = deps.attachedClient?.() ?? null;
        if (client) {
          const res = await client.call<{ ok: boolean; code?: string; reason?: string }>(
            "reachy.connect",
            req as unknown as Record<string, unknown>,
          );
          return {
            ok: res.ok,
            ...(res.code ? { code: res.code } : {}),
            ...(!res.ok ? { error: res.reason ?? "Connect failed." } : {}),
            status: await readStatus(),
          };
        }

        const ctrl = getLocalReachyAdapter();
        const pre = ctrl.getStatus();
        if (pre.estopLatched || pre.estopPinAsserted) {
          return {
            ok: false,
            code: "REACHY_ESTOP_LATCHED",
            error: "Hardware E-Stop latch is active. Explicitly reset the safety latch first.",
            status: await readStatus(),
          };
        }

        if (transport === "offline_sim") {
          const sim = new ReachyMiniSimulator({
            limits: {
              maxTorqueRatio: REACHY_MAX_TORQUE_RATIO,
              maxJointVelDegPerSec: REACHY_HARD_MAX_JOINT_VEL_DEG_S,
              maxLinearVelMmPerSec: REACHY_HARD_MAX_LINEAR_VEL_MM_S,
            },
          });
          const res = await ctrl.connect({ transport: "offline_sim", simulator: sim });
          if (res.ok) {
            localSimulator?.dispose();
            localSimulator = sim;
          } else {
            sim.dispose();
          }
          return {
            ok: res.ok,
            ...(res.code ? { code: res.code } : {}),
            ...(!res.ok ? { error: res.reason } : {}),
            status: await readStatus(),
          };
        }

        if (transport === "usb_serial") {
          const res = await ctrl.connect({
            transport: "usb_serial",
            devicePath: typeof req.devicePath === "string" ? req.devicePath.trim() : "",
          });
          return {
            ok: res.ok,
            ...(res.code ? { code: res.code } : {}),
            ...(!res.ok ? { error: res.reason } : {}),
            status: await readStatus(),
          };
        }

        const res = await ctrl.connect({
          transport: "pinned_mtls_lan",
          host: typeof req.host === "string" ? req.host.trim() : "",
          port: typeof req.port === "number" ? req.port : 0,
          expectedServerCertSha256:
            typeof req.expectedServerCertSha256 === "string"
              ? req.expectedServerCertSha256.trim()
              : "",
          credentials: { clientCertPem: "", clientKeyPem: "" },
        });
        return {
          ok: res.ok,
          ...(res.code ? { code: res.code } : {}),
          ...(!res.ok ? { error: res.reason } : {}),
          status: await readStatus(),
        };
      } catch (err) {
        return { ok: false, error: errorText(err), status: await readStatus() };
      }
    },
  );

  // 6. Disconnect Reachy Mini (mutating -> assertDataUnlocked).
  ipcMain.handle(
    CONTINUITY_REACHY_IPC_CHANNELS.reachyDisconnect,
    async (event): Promise<ContinuityReachyActionResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("disconnecting Reachy Mini embodiment");
      try {
        const client = deps.attachedClient?.() ?? null;
        if (client) {
          await client.call("reachy.disconnect", {});
          gazeFollowEnabled = false;
          return { ok: true, status: await readStatus() };
        }
        const daemonReachy = deps.reachyMini?.() ?? null;
        if (daemonReachy && daemonReachy.isActive()) {
          await daemonReachy.getAdapter().disconnect();
        }
        if (localAdapter) {
          await localAdapter.disconnect();
        }
        if (localSimulator) {
          localSimulator.dispose();
          localSimulator = null;
        }
        gazeFollowEnabled = false;
        return { ok: true, status: await readStatus() };
      } catch (err) {
        return { ok: false, error: errorText(err), status: await readStatus() };
      }
    },
  );

  // 7. Apply bounded pose on Reachy Mini (mutating -> assertDataUnlocked).
  ipcMain.handle(
    CONTINUITY_REACHY_IPC_CHANNELS.reachySetPose,
    async (event, rawReq: unknown): Promise<ContinuityReachyActionResult<ReachyActuationResult>> => {
      assertSettingsWindow(event);
      assertDataUnlocked("setting Reachy Mini pose");
      const req = asRecord(rawReq) as unknown as ReachyPoseRequest;
      const pose = asRecord(req.pose) as PartialReachyMiniPose;
      try {
        const client = deps.attachedClient?.() ?? null;
        if (client) {
          const result = await client.call<ReachyActuationResult>("reachy.setPose", {
            pose,
            ...(typeof req.torqueRatio === "number" ? { torqueRatio: req.torqueRatio } : {}),
            reason: typeof req.reason === "string" ? req.reason : "settings_ui_pose",
            provenance: { source: "trusted_owner", userConfirmed: true },
          });
          return {
            ok: result.ok,
            result,
            ...(result.code ? { code: result.code } : {}),
            ...(!result.ok ? { error: result.reason } : {}),
            status: await readStatus(),
          };
        }
        const result = await getLocalReachyAdapter().setPose({
          pose,
          ...(typeof req.torqueRatio === "number" ? { torqueRatio: req.torqueRatio } : {}),
          reason: typeof req.reason === "string" ? req.reason : "settings_ui_pose",
          provenance: { source: "trusted_owner", userConfirmed: true },
        });
        return {
          ok: result.ok,
          result,
          ...(result.code ? { code: result.code } : {}),
          ...(!result.ok ? { error: result.reason } : {}),
          status: await readStatus(),
        };
      } catch (err) {
        return { ok: false, error: errorText(err), status: await readStatus() };
      }
    },
  );

  // 8. Toggle live gaze-follow on Reachy Mini (mutating -> assertDataUnlocked).
  ipcMain.handle(
    CONTINUITY_REACHY_IPC_CHANNELS.reachySetGazeFollow,
    async (
      event,
      rawReq: unknown,
    ): Promise<ContinuityReachyActionResult<{ readonly gazeFollowEnabled: boolean }>> => {
      assertSettingsWindow(event);
      assertDataUnlocked("toggling Reachy Mini gaze-follow");
      const req = asRecord(rawReq) as unknown as ReachyGazeFollowRequest;
      const nextEnabled = req.enabled === true;
      const currentSnap = await readStatus();
      if (nextEnabled && (currentSnap.reachy.estopLatched || currentSnap.reachy.actuationDisabled)) {
        return {
          ok: false,
          code: "REACHY_ESTOP_LATCHED",
          error: "Cannot enable gaze-follow while E-Stop safety latch is active.",
          status: currentSnap,
        };
      }
      gazeFollowEnabled = nextEnabled;
      return {
        ok: true,
        result: { gazeFollowEnabled },
        status: await readStatus(),
      };
    },
  );

  // 9. Update torque & velocity clamp limits on Reachy Mini (mutating -> assertDataUnlocked, capped <= 0.65).
  ipcMain.handle(
    CONTINUITY_REACHY_IPC_CHANNELS.reachySetLimits,
    async (
      event,
      rawReq: unknown,
    ): Promise<ContinuityReachyActionResult<{ readonly limits: ReachyKinematicsLimits }>> => {
      assertSettingsWindow(event);
      assertDataUnlocked("updating Reachy Mini torque and velocity clamps");
      const req = asRecord(rawReq) as ReachyLimitsRequest;
      try {
        const client = deps.attachedClient?.() ?? null;
        if (client) {
          const res = await client.call<{ limits: ReachyKinematicsLimits }>("reachy.setLimits", {
            ...(typeof req.maxTorqueRatio === "number" ? { maxTorqueRatio: req.maxTorqueRatio } : {}),
            ...(typeof req.maxJointVelDegPerSec === "number"
              ? { maxJointVelDegPerSec: req.maxJointVelDegPerSec }
              : {}),
            ...(typeof req.maxLinearVelMmPerSec === "number"
              ? { maxLinearVelMmPerSec: req.maxLinearVelMmPerSec }
              : {}),
          });
          return { ok: true, result: { limits: res.limits }, status: await readStatus() };
        }
        const limits = getLocalReachyAdapter().setLimits({
          ...(typeof req.maxTorqueRatio === "number" ? { maxTorqueRatio: req.maxTorqueRatio } : {}),
          ...(typeof req.maxJointVelDegPerSec === "number"
            ? { maxJointVelDegPerSec: req.maxJointVelDegPerSec }
            : {}),
          ...(typeof req.maxLinearVelMmPerSec === "number"
            ? { maxLinearVelMmPerSec: req.maxLinearVelMmPerSec }
            : {}),
        });
        return { ok: true, result: { limits }, status: await readStatus() };
      } catch (err) {
        return { ok: false, error: errorText(err), status: await readStatus() };
      }
    },
  );

  // 10. Explicit Captain + physical reset of Reachy Mini safety latch (mutating -> assertDataUnlocked).
  ipcMain.handle(
    CONTINUITY_REACHY_IPC_CHANNELS.reachyResetSafetyLatch,
    async (event, rawReq: unknown): Promise<ContinuityReachyActionResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("resetting Reachy Mini E-Stop safety latch");
      const req = asRecord(rawReq) as unknown as ReachyResetSafetyLatchRequest;
      try {
        const client = deps.attachedClient?.() ?? null;
        if (client) {
          const res = await client.call<{ ok: boolean; code?: string; reason?: string }>(
            "reachy.resetSafetyLatch",
            {
              physicalResetConfirmed: req.physicalResetConfirmed === true,
              captainResetConfirmed: req.captainResetConfirmed === true,
              releaseEstopPin: req.releaseEstopPin !== false,
              restoreHeartbeatNow: req.restoreHeartbeatNow !== false,
            },
          );
          return {
            ok: res.ok,
            ...(res.code ? { code: res.code } : {}),
            ...(!res.ok ? { error: res.reason } : {}),
            status: await readStatus(),
          };
        }
        const res = getLocalReachyAdapter().resetSafetyLatch({
          physicalResetConfirmed: req.physicalResetConfirmed === true,
          captainResetConfirmed: req.captainResetConfirmed === true,
          releaseEstopPin: req.releaseEstopPin !== false,
          restoreHeartbeatNow: req.restoreHeartbeatNow !== false,
        });
        return {
          ok: res.ok,
          ...(res.code ? { code: res.code } : {}),
          ...(!res.ok ? { error: res.reason } : {}),
          status: await readStatus(),
        };
      } catch (err) {
        return { ok: false, error: errorText(err), status: await readStatus() };
      }
    },
  );

  // 11. FAIL-SAFE PHYSICAL E-STOP: Intentionally NEVER calls `assertDataUnlocked`!
  //     Must ALWAYS halt physical actuation immediately even when the vault is locked!
  ipcMain.handle(
    CONTINUITY_REACHY_IPC_CHANNELS.reachyEstop,
    async (event, rawReason: unknown): Promise<ContinuityReachyActionResult<ReachyEstopReceipt>> => {
      assertSettingsWindow(event);
      const reason =
        typeof rawReason === "string" && rawReason.trim()
          ? rawReason.trim().slice(0, 120)
          : "settings_ui_physical_estop";
      gazeFollowEnabled = false;
      try {
        const client = deps.attachedClient?.() ?? null;
        if (client) {
          const receipt = await client.call<ReachyEstopReceipt>("reachy.estop", { reason });
          return { ok: true, result: receipt, status: await readStatus() };
        }
        const receipt = getLocalReachyAdapter().triggerHardwareEstop(reason);
        return { ok: true, result: receipt, status: await readStatus() };
      } catch (err) {
        return { ok: false, error: errorText(err), status: await readStatus() };
      }
    },
  );
}
