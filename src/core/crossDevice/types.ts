/**
 * Pure type definitions for cross-device command dispatch, camera borrow, handoff,
 * and continuity-ux daemon wiring. Zero runtime imports or exports.
 */
import type { AttentionArbiter, AttentionSignals } from "../attention.ts";
import type { CapabilityGrantStore } from "../capabilityGrants.ts";
import type { HandoffTicket, SessionContinuityManager } from "../continuity.ts";
import type { DataRoutingPolicy } from "../dataRoutingPolicy.ts";
import type { StationFederation } from "../federation.ts";
import type { Fleet } from "../fleet.ts";
import type { GuidedCoach } from "../guidedCoachCore.ts";
import type { HandoffContinuityManager } from "../handoffContinuity.ts";
import type {
  HouseholdAuthSource,
  HouseholdIsolationManager,
  HouseholdRole,
} from "../household.ts";
import type { CrossDeviceApprovalToken } from "../missionApproval.ts";
import type { PolicyContext } from "../permissions.ts";
import type { CameraBorrowPurpose, PhoneCameraTransport, PhoneRunner } from "../phone.ts";
import type { Reach } from "../reach.ts";
import type { ToolSequenceGuard } from "../riskRules.ts";
import type { Sight } from "../sight.ts";
import type { SpatialContextBinder } from "../spatialBinding.ts";
import type { Station } from "../station.ts";
import type { WorkerMesh } from "../workerMesh.ts";

export interface CrossDeviceCommandRequest {
  command: string;
  params?: Record<string, unknown>;
  args?: Record<string, unknown>;
  deviceId?: string;
  deviceName?: string;
  role?: HouseholdRole;
  userId?: string;
  authSource?: HouseholdAuthSource;
  approved?: boolean;
  /** Cryptographic confirmation token minted for an irreversible command action digest. */
  approvalToken?: CrossDeviceApprovalToken;
  /** Optional task ID for CapabilityGrantStore scoping. */
  taskId?: string;
  /** Optional explicit CapabilityGrant ID to evaluate & consume. */
  grantId?: string;
}

export interface CrossDeviceCommandContext {
  commandId: string;
  command: string;
  deviceId: string;
  deviceName?: string;
  taskId?: string;
  approvedByToken?: boolean;
  policyContext: PolicyContext;
}

export type CrossDeviceCommandHandler = (
  params: Record<string, unknown>,
  ctx: CrossDeviceCommandContext,
) => Promise<unknown> | unknown;

export interface CrossDeviceCommandReceipt {
  ok: true;
  commandId: string;
  command: string;
  status: "accepted" | "completed";
  acceptedAt: string;
  result?: unknown;
}

export interface CrossDeviceProgressEvent {
  commandId: string;
  command: string;
  status: "accepted" | "running" | "completed" | "failed";
  detail?: string;
}

export interface CameraBorrowRequest {
  purpose: CameraBorrowPurpose;
  facing?: "back" | "front";
  maxDimensionPx?: number;
  timeoutMs?: number;
  deviceId?: string;
  role?: HouseholdRole;
  authSource?: HouseholdAuthSource;
}

export interface HandoffDispatchRequest {
  from?: "desktop" | "mobile";
  to?: "desktop" | "mobile";
  title?: string;
  summary?: string;
  missionId?: string;
  taskId?: string;
  reason?: string;
  targetHost?: string;
  targetNode?: string;
  peerId?: string;
  senderId?: string;
  privateKeyPem?: string;
  sensitive?: boolean;
  allowMinimalPinnedMissionOnly?: boolean;
  sessionReadLocalOnly?: boolean;
  tainted?: boolean;
  readOutsideText?: boolean;
  visualTaint?: boolean;
  deviceId?: string;
  role?: HouseholdRole;
  authSource?: HouseholdAuthSource;
}

export interface HandoffDispatchResult {
  ok: true;
  ticketId: string;
  ticket: HandoffTicket;
  from: "desktop" | "mobile";
  to: "desktop" | "mobile";
  summary: string;
  missionId?: string;
  expiresAt: number;
  federationStatus?: number;
}

export interface CrossDeviceDispatcherDeps {
  policyContext?: PolicyContext | (() => PolicyContext);
  sequenceGuard?: ToolSequenceGuard;
  dataRoutingPolicy?: DataRoutingPolicy;
  capabilityGrants?: CapabilityGrantStore | (() => CapabilityGrantStore | null | undefined);
  household?: HouseholdIsolationManager;
  continuity?: SessionContinuityManager;
  handoffContinuity?: HandoffContinuityManager;
  federation?: StationFederation;
  workerMesh?: WorkerMesh;
  reach?: Reach;
  fleet?: Fleet;
  commandHandlers?: Record<string, CrossDeviceCommandHandler>;
  allowedCommands?: readonly string[];
  cameraTransport?: PhoneCameraTransport;
  /** Optional HMAC secret for CrossDeviceApprovalToken verification (defaults to CSPRNG per instance). */
  approvalSecret?: string | Buffer;
  /**
   * When true, destructive commands without `approved: true` require a single-use
   * `CrossDeviceApprovalToken` bound to `(deviceId, actionDigest)`.
   */
  requireApprovalTokenForDestructive?: boolean;
  onProgress?: (event: CrossDeviceProgressEvent) => void;
  now?: () => number;
}

export interface StationCameraTransportDeps {
  /** Returns the currently running Station, or null when Station is off. */
  getStation(): Station | null | undefined;
  /** Optional Sight instance for RAM-only OCR/vision inspection + visual taint latch. */
  getSight?(): Sight | null | undefined;
  /** Optional policy source checked before opening a camera request. */
  getPolicy?(): PolicyContext;
  /** Optional KDE Connect runner override (defaults to system `kdeconnect-cli`). */
  phoneRunner?: PhoneRunner;
  /** Enable best-effort KDE Connect URL/notification handoff when paired on Linux (default true). */
  enableKdeConnectHandoff?: boolean;
  /** Optional AbortSignal source (e.g., active Brain turn interruption). */
  getSignal?(): AbortSignal | undefined;
}

export interface ContinuityAndUxSubsystemDeps<TDispatcher = unknown> {
  dispatcher?: TDispatcher;
  continuity?: SessionContinuityManager;
  handoffContinuity?: HandoffContinuityManager;
  federation?: StationFederation;
  workerMesh?: WorkerMesh;
  coach?: GuidedCoach;
  spatialBinder?: SpatialContextBinder;
  attentionArbiter?: AttentionArbiter;
  getSignals?: () => Promise<AttentionSignals> | AttentionSignals;
  commandHandlers?: Record<string, CrossDeviceCommandHandler>;
  cameraTransport?: PhoneCameraTransport;
  /** Optional override for KDE Connect runner in camera borrow handoff (for tests). */
  phoneRunner?: PhoneRunner;
  /** Require cryptographic CrossDeviceApprovalToken for destructive remote commands (default true). */
  requireApprovalTokenForDestructive?: boolean;
  enableFocusPolling?: boolean;
  focusPollMs?: number;
}
