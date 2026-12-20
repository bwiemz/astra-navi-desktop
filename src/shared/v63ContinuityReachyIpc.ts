/**
 * Type-only IPC contract for Phase v6.3 Track 2 mounted Settings surfaces:
 *   1. 4-Device Continuity Presence & Notification Lease Ledger (`desktop`/`phone`/`watch`/`room_voice_pe`)
 *   2. Embodiment (Reachy Mini 9-DoF): transport status (`offline_sim` / `usb_serial` / `pinned_mtls_lan`),
 *      fail-safe Physical E-Stop (permitted even while vault is locked!), torque/pose clamp limits,
 *      and live gaze-follow toggle.
 *
 * Strictly type-only (zero runtime exports -> 0 `out/preload/chunks/`).
 */
import type {
  ContinuityEndpoint,
  FourDeviceContinuitySnapshot,
  NotificationDismissalEvent,
  NotificationLease,
} from "../core/continuity.ts";
import type {
  PartialReachyMiniPose,
  ReachyActuationResult,
  ReachyEstopReceipt,
  ReachyKinematicsLimits,
  ReachyMiniTransportKind,
  ReachyStatusSnapshot,
} from "../core/reachyMiniAdapter.ts";

export interface ContinuityPresenceUpdateRequest {
  readonly endpoint: ContinuityEndpoint;
  readonly active: boolean;
  readonly unlocked?: boolean;
  readonly wristOn?: boolean;
  readonly glassesWorn?: boolean;
  readonly screenLocked?: boolean;
  readonly suspended?: boolean;
  readonly idleSeconds?: number;
  readonly roomId?: string;
  readonly satelliteId?: string;
}

export interface ContinuityTestAlertRequest {
  readonly notificationId?: string;
  readonly category?: string;
  readonly urgency?: "critical" | "timely" | "digestible";
  readonly title?: string;
  readonly body?: string;
}

export interface ContinuityDismissRequest {
  readonly notificationId: string;
  readonly byEndpoint: ContinuityEndpoint;
}

export interface ReachyConnectRequest {
  readonly transport: ReachyMiniTransportKind;
  readonly devicePath?: string;
  readonly host?: string;
  readonly port?: number;
  readonly expectedServerCertSha256?: string;
}

export interface ReachyPoseRequest {
  readonly pose: PartialReachyMiniPose;
  readonly torqueRatio?: number;
  readonly reason?: string;
}

export interface ReachyGazeFollowRequest {
  readonly enabled: boolean;
}

export interface ReachyLimitsRequest {
  readonly maxTorqueRatio?: number;
  readonly maxJointVelDegPerSec?: number;
  readonly maxLinearVelMmPerSec?: number;
}

export interface ReachyResetSafetyLatchRequest {
  readonly physicalResetConfirmed: boolean;
  readonly captainResetConfirmed: boolean;
  readonly releaseEstopPin?: boolean;
  readonly restoreHeartbeatNow?: boolean;
}

export interface ContinuityReachyStatusView {
  readonly continuity: FourDeviceContinuitySnapshot & {
    readonly connectedWsClients: number;
  };
  readonly reachy: ReachyStatusSnapshot & {
    readonly gazeFollowEnabled: boolean;
  };
}

export interface ContinuityReachyActionResult<T = unknown> {
  readonly ok: boolean;
  readonly result?: T;
  readonly status?: ContinuityReachyStatusView;
  readonly error?: string;
  readonly code?: string;
}

export interface ContinuityReachyBridge {
  status(): Promise<ContinuityReachyStatusView>;
  recordPresence(
    req: ContinuityPresenceUpdateRequest,
  ): Promise<ContinuityReachyActionResult<{ readonly activeEndpoint: ContinuityEndpoint; readonly epoch: number }>>;
  dispatchTestAlert(
    req?: ContinuityTestAlertRequest,
  ): Promise<ContinuityReachyActionResult<{ readonly lease: NotificationLease | null; readonly delivered: boolean }>>;
  dismissNotification(
    req: ContinuityDismissRequest,
  ): Promise<ContinuityReachyActionResult<NotificationDismissalEvent>>;
  reachyConnect(req: ReachyConnectRequest): Promise<ContinuityReachyActionResult>;
  reachyDisconnect(): Promise<ContinuityReachyActionResult>;
  reachySetPose(req: ReachyPoseRequest): Promise<ContinuityReachyActionResult<ReachyActuationResult>>;
  reachySetGazeFollow(
    req: ReachyGazeFollowRequest,
  ): Promise<ContinuityReachyActionResult<{ readonly gazeFollowEnabled: boolean }>>;
  reachySetLimits(
    req: ReachyLimitsRequest,
  ): Promise<ContinuityReachyActionResult<{ readonly limits: ReachyKinematicsLimits }>>;
  reachyResetSafetyLatch(req: ReachyResetSafetyLatchRequest): Promise<ContinuityReachyActionResult>;
  /** Physical E-Stop: ALWAYS permitted fail-safe even when vault/data storage is locked! */
  reachyEstop(reason?: string): Promise<ContinuityReachyActionResult<ReachyEstopReceipt>>;
}
