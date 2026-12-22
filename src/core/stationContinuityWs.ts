import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import {
  FourDeviceLeaseLedger,
  scrubHandoffText,
  type ContinuityEndpoint,
  type EndpointNotificationPayload,
  type EndpointPresenceHeartbeat,
  type FourDeviceContinuitySnapshot,
  type NotificationDismissalEvent,
  type NotificationLease,
  type NotificationLeaseEvent,
} from "./continuity.ts";
import {
  hashApprovalCommand,
  mintCrossDeviceApprovalToken,
  verifyCrossDeviceApprovalTokenDetailed,
  type CrossDeviceApprovalToken,
  type CrossDeviceApprovalVerifyErrorCode,
  type CrossDeviceAttestationType,
} from "./missionApproval.ts";
import type { PairedDevice } from "./station.ts";
import {
  computeWebSocketAccept,
  encodeWsCloseFrame,
  encodeWsFrame,
  VOICE_WS_CLOSE_GOING_AWAY,
  VOICE_WS_CLOSE_NORMAL,
  VOICE_WS_CLOSE_PROTOCOL_ERROR,
  WsFrameDecoder,
} from "./stationVoiceStream.ts";
import {
  isXrSafeAmbientAllowlistedCommand,
  XrAmbientGestureBus,
  type AmbientGestureEvaluationResult,
  type AmbientTargetCardDescriptor,
  type XrAmbientGestureBusSnapshot,
} from "./xrAmbientGestureBus.ts";

/**
 * Phase v6.3 Track 2: Live Station TLS/WebSocket 4-Device Continuity Stream &
 * Cryptographic `CrossDeviceApprovalToken` Verification Engine (`src/core/stationContinuityWs.ts`).
 *
 * Security & Runtime Invariants:
 * - Zero external WebSocket dependencies: reuses RFC 6455 `WsFrameDecoder` / `encodeWsFrame`
 *   over Station's single-port TLS/mTLS `https.Server` on `/api/continuity/stream`.
 * - Single-endpoint exclusive lease fan-out: `"lease_issued"` frames are transmitted ONLY to
 *   connected client(s) matching `lease.targetEndpoint` (never broadcast to non-target endpoints).
 * - Instant cross-device dismissal revocation: dismissing on Watch/Phone/Desktop/Room immediately
 *   pushes `"notification_dismissed"` over all active WS sockets (`< 500 ms` SLA, typically `< 5 ms`).
 * - Cryptographic `CrossDeviceApprovalToken` verification (HMAC-SHA256 + Ed25519) with strict
 *   single-use `tokenId` anti-replay, expiry check, canonical `actionDigest` + `approvalId` + `deviceId`
 *   binding, and fail-closed `PC_ONLY_ACTION_REJECTED` on any `pcOnly: true` / sensitive action.
 */

export const CONTINUITY_STREAM_PATH = "/api/continuity/stream";
export const CONTINUITY_WS_PROTOCOL = "astra-continuity-v1";
export const MAX_CONTINUITY_WS_FRAME_BYTES = 32_768;
export const PC_ONLY_ACTION_REJECTED_CODE = "PC_ONLY_ACTION_REJECTED" as const;
export const DESKTOP_ENDPOINT_LOCAL_ONLY_CODE = "DESKTOP_ENDPOINT_LOCAL_ONLY" as const;

export const XR_HIGH_IMPACT_PC_ONLY_CATEGORIES = [
  "shell",
  "file_write",
  "credential",
  "payment",
] as const;

/**
 * Fail-closed high-impact classifier for Android XR glasses (`xr_hud`): denies EVERY action
 * by default unless it strictly matches the harmless ambient allowlist
 * (`isXrSafeAmbientAllowlistedCommand`) with zero metacharacters or destructive/sensitive verbs.
 */
export function isXrHighImpactCommand(command: string, title = ""): boolean {
  return !isXrSafeAmbientAllowlistedCommand(command, title);
}

export type RemoteContinuityEndpoint = Exclude<ContinuityEndpoint, "desktop">;

export function isRemoteContinuityEndpoint(value: unknown): value is RemoteContinuityEndpoint {
  return (
    value === "phone" ||
    value === "watch" ||
    value === "room_voice_pe" ||
    value === "xr_hud"
  );
}

export interface QueuedContinuityAction {
  readonly actionId: string;
  readonly approvalId: string;
  readonly title: string;
  readonly command: string;
  readonly actionDigest: string;
  readonly pcOnly: boolean;
  readonly sourceEndpoint: ContinuityEndpoint;
  readonly roomId?: string;
  readonly createdAtMs: number;
  status: "pending" | "approved" | "denied";
  resolvedByDeviceId?: string;
  resolvedByEndpoint?: ContinuityEndpoint;
  resolvedAtMs?: number;
}

export interface QueuedActionResolutionEvent {
  readonly actionId: string;
  readonly approvalId: string;
  readonly command: string;
  readonly actionDigest: string;
  readonly allow: boolean;
  readonly deviceId: string;
  readonly endpoint: ContinuityEndpoint;
  readonly tokenId: string;
}

export type QueuedActionResolver = (
  event: QueuedActionResolutionEvent,
) => { readonly ok: boolean; readonly code?: string; readonly message?: string } | undefined;

export interface ContinuityApprovalExecutionResult {
  readonly ok: boolean;
  readonly status: number;
  readonly error?: string;
  readonly code?:
    | CrossDeviceApprovalVerifyErrorCode
    | "ACTION_NOT_FOUND"
    | "ALREADY_RESOLVED"
    | "OWNER_REQUIRED"
    | "ACTION_REJECTED"
    | "VAULT_LOCKED"
    | "HANDS_OFF"
    | "INVALID_STEP_STATE";
  readonly reason: string;
  readonly approvalId?: string;
  readonly actionId?: string;
  readonly allow?: boolean;
  readonly tokenId?: string;
}

export type ContinuityUpgradeAuthResult =
  | {
      readonly ok: true;
      readonly device: PairedDevice;
      readonly endpoint: ContinuityEndpoint;
      readonly session: string;
      readonly isOwner: boolean;
      readonly roomId?: string;
      readonly satelliteId?: string;
      readonly negotiatedProtocol?: string;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly body: Record<string, unknown>;
    };

export interface ContinuityApprovalExternalLookup {
  readonly findApprovalCard?: (id: string) => {
    readonly id: string;
    readonly command: string;
    readonly pcOnly: boolean;
    readonly title: string;
  } | null;
  readonly answerApprovalCard?: (
    id: string,
    allow: boolean,
    device: PairedDevice,
  ) => boolean;
}

interface ContinuityWsClient {
  readonly id: string;
  readonly socket: Duplex;
  readonly device: PairedDevice;
  endpoint: ContinuityEndpoint;
  readonly session: string;
  readonly isOwner: boolean;
  roomId?: string;
  satelliteId?: string;
  readonly decoder: WsFrameDecoder;
  closed: boolean;
}

export interface QueuedApprovalCardView {
  readonly id: string;
  readonly mission: string;
  readonly missionId: string;
  readonly step: number;
  readonly steps: number;
  readonly title: string;
  readonly where: string;
  readonly command: string;
  readonly reason: string;
  readonly askedAt: string;
  readonly pcOnly: boolean;
  readonly kind: string;
}

export function queuedActionToApprovalCard(
  action: QueuedContinuityAction,
): QueuedApprovalCardView {
  const isFleet = action.command.startsWith("a2a-fleet:");
  const parts = isFleet ? action.command.split(":") : [];
  const missionId = isFleet && parts[1] ? scrubHandoffText(parts[1]).trim() : action.actionId;
  const where = isFleet && parts[3] ? scrubHandoffText(parts[3]).trim() : action.sourceEndpoint;
  return {
    id: action.approvalId,
    mission: isFleet ? "Personal Fleet DAG" : "Queued continuity action",
    missionId: missionId || action.actionId,
    step: 1,
    steps: 1,
    title: action.title,
    where: where || "paired PC",
    command: action.command,
    reason: action.pcOnly
      ? "Approve sensitive, key, or mission-resume actions directly on your PC."
      : isFleet
        ? "Approve this remote fleet step on Phone, Watch, or Desktop."
        : "Approve this queued action on Phone, Watch, or Desktop.",
    askedAt: new Date(action.createdAtMs).toISOString(),
    pcOnly: action.pcOnly,
    kind: isFleet ? "a2a_fleet" : "continuity_action",
  };
}

export interface StationContinuityHubOptions {
  readonly leaseLedger?: FourDeviceLeaseLedger;
  readonly approvalSecret?: string | Buffer;
  readonly authenticateUpgrade: (
    request: IncomingMessage,
    socket: Duplex,
  ) => ContinuityUpgradeAuthResult;
  readonly onUpgraded?: (socket: Duplex) => void;
  readonly isSessionAlive: (deviceId: string, session: string) => boolean;
  readonly externalApprovals?: ContinuityApprovalExternalLookup;
  readonly onQueuedActionChanged?: (
    action: QueuedContinuityAction,
    kind: "queued" | "resolved",
  ) => void;
  readonly onDismissalBroadcast?: (event: NotificationDismissalEvent) => void;
  readonly onLeaseIssuedBroadcast?: (
    lease: NotificationLease,
    payload: EndpointNotificationPayload,
  ) => void;
  readonly ambientGestureBus?: XrAmbientGestureBus;
  readonly ambientGesturesEnabled?: boolean;
  readonly now?: () => number;
}

function isValidWebSocketKey(key: string): boolean {
  if (!key || key.length > 64 || !/^[A-Za-z0-9+/]+=*$/.test(key)) return false;
  try {
    return Buffer.from(key, "base64").byteLength === 16;
  } catch {
    return false;
  }
}

function writeUpgradeHttpError(
  socket: Duplex,
  status: number,
  body: Record<string, unknown>,
): void {
  const payload = JSON.stringify(body);
  const statusText =
    status === 400
      ? "Bad Request"
      : status === 401
        ? "Unauthorized"
        : status === 403
          ? "Forbidden"
          : status === 404
            ? "Not Found"
            : "Error";
  try {
    socket.end(
      `HTTP/1.1 ${status} ${statusText}\r\n` +
        `Content-Type: application/json; charset=utf-8\r\n` +
        `Content-Length: ${Buffer.byteLength(payload, "utf8")}\r\n` +
        `Cache-Control: no-store\r\n` +
        `Connection: close\r\n\r\n` +
        payload,
    );
  } catch {
    socket.destroy();
  }
}

/**
 * Coordinates 4-device continuity WebSocket clients, single-endpoint lease fan-out,
 * instant cross-device dismissal sync, and cryptographic `CrossDeviceApprovalToken`
 * verification + `pcOnly` enforcement for Station.
 */
export class StationContinuityHub {
  readonly leaseLedger: FourDeviceLeaseLedger;
  readonly ambientGestureBus: XrAmbientGestureBus;
  private readonly approvalSecret: Buffer;
  private readonly now: () => number;
  private readonly options: StationContinuityHubOptions;
  private readonly clients = new Set<ContinuityWsClient>();
  private readonly queuedActions = new Map<string, QueuedContinuityAction>();
  private readonly queuedActionResolvers = new Map<string, QueuedActionResolver>();
  private readonly queuedActionResolvedListeners = new Set<QueuedActionResolver>();
  private readonly seenTokenIds = new Map<string, number>();
  private readonly devicePublicKeys = new Map<string, string>();
  private readonly unsubscribeLedger: () => void;

  constructor(options: StationContinuityHubOptions) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    this.leaseLedger = options.leaseLedger ?? new FourDeviceLeaseLedger({ now: this.now });
    this.ambientGestureBus =
      options.ambientGestureBus ??
      new XrAmbientGestureBus({
        enabled: options.ambientGesturesEnabled !== false,
        now: this.now,
        isHighImpactCommand: isXrHighImpactCommand,
      });
    this.approvalSecret =
      options.approvalSecret !== undefined
        ? Buffer.isBuffer(options.approvalSecret)
          ? options.approvalSecret
          : Buffer.from(options.approvalSecret, "utf8")
        : randomBytes(32);

    this.unsubscribeLedger = this.leaseLedger.subscribe((event) => {
      this.handleLedgerEvent(event);
    });
  }

  /** Registers an optional Ed25519 SPKI public key PEM for a paired device's approval tokens. */
  registerDeviceApprovalPublicKey(deviceId: string, publicKeyPem: string): void {
    const cleanId = deviceId.trim();
    if (!cleanId || !publicKeyPem.trim()) return;
    this.devicePublicKeys.set(cleanId, publicKeyPem.trim());
  }

  /** Subscribes to verified Phone/Watch/XR resolutions of queued continuity actions. */
  subscribeQueuedActionResolved(listener: QueuedActionResolver): () => void {
    this.queuedActionResolvedListeners.add(listener);
    return () => {
      this.queuedActionResolvedListeners.delete(listener);
    };
  }

  /** Queues a room or desktop action that can be approved via cryptographic `CrossDeviceApprovalToken` unless `pcOnly: true`. */
  queueAction(input: {
    actionId?: string;
    approvalId?: string;
    title: string;
    command: string;
    pcOnly?: boolean;
    sourceEndpoint?: ContinuityEndpoint;
    roomId?: string;
    onResolve?: QueuedActionResolver;
  }): QueuedContinuityAction {
    const actionId =
      input.actionId?.trim() || `act_${randomBytes(10).toString("base64url")}`;
    const approvalId = input.approvalId?.trim() || actionId;
    const command = input.command;
    const action: QueuedContinuityAction = {
      actionId,
      approvalId,
      title: scrubHandoffText(input.title).trim().slice(0, 120) || "Queued action",
      command,
      actionDigest: hashApprovalCommand(command),
      pcOnly: input.pcOnly === true,
      sourceEndpoint: input.sourceEndpoint ?? "room_voice_pe",
      ...(input.roomId?.trim() ? { roomId: input.roomId.trim().slice(0, 64) } : {}),
      createdAtMs: this.now(),
      status: "pending",
    };
    if (this.queuedActions.size >= 256) {
      const oldest = this.queuedActions.keys().next().value;
      if (oldest) {
        this.queuedActions.delete(oldest);
        this.queuedActionResolvers.delete(oldest);
      }
    }
    this.queuedActions.set(action.actionId, action);
    if (input.onResolve) {
      this.queuedActionResolvers.set(action.actionId, input.onResolve);
    }
    this.options.onQueuedActionChanged?.({ ...action }, "queued");
    return action;
  }

  private dispatchQueuedActionResolution(
    action: QueuedContinuityAction,
    event: QueuedActionResolutionEvent,
  ):
    | { readonly ok: true; readonly message?: string }
    | {
        readonly ok: false;
        readonly code: NonNullable<ContinuityApprovalExecutionResult["code"]>;
        readonly message: string;
      } {
    const resolver = this.queuedActionResolvers.get(action.actionId);
    const callbacks: QueuedActionResolver[] = [];
    if (resolver) callbacks.push(resolver);
    for (const listener of this.queuedActionResolvedListeners) {
      if (listener !== resolver) callbacks.push(listener);
    }
    const normalizeCode = (
      raw: string | undefined,
    ): NonNullable<ContinuityApprovalExecutionResult["code"]> => {
      switch (raw) {
        case "PC_ONLY_ACTION_REJECTED":
        case "ACTION_NOT_FOUND":
        case "ALREADY_RESOLVED":
        case "OWNER_REQUIRED":
        case "VAULT_LOCKED":
        case "HANDS_OFF":
        case "INVALID_STEP_STATE":
          return raw;
        default:
          return "ACTION_REJECTED";
      }
    };
    let message: string | undefined;
    for (const fn of callbacks) {
      const outcome = fn(event);
      if (outcome && outcome.ok === false) {
        return {
          ok: false,
          code: normalizeCode(outcome.code),
          message: outcome.message ?? "Queued action resolver rejected approval.",
        };
      }
      if (outcome?.message && !message) {
        message = outcome.message;
      }
    }
    return message ? { ok: true, message } : { ok: true };
  }

  /**
   * Resolves a pending queued continuity action on behalf of a freshly authenticated owner
   * paired device (used by `POST /approve` for Station Phone/Watch cards).
   */
  resolveQueuedActionByVerifiedOwner(input: {
    id: string;
    allow: boolean;
    device: PairedDevice;
    byEndpoint?: ContinuityEndpoint;
    tokenId?: string;
  }): ContinuityApprovalExecutionResult | null {
    const action = this.getQueuedAction(input.id);
    if (!action) return null;
    const isXrOnly = this.isXrOnlyRegisteredDevice(input.device.id);
    const isXrHighImpact = isXrHighImpactCommand(action.command, action.title);
    if (action.pcOnly || (isXrHighImpact && (input.byEndpoint === "xr_hud" || isXrOnly))) {
      return {
        ok: false,
        status: 403,
        error: "pc-only-approval",
        code: PC_ONLY_ACTION_REJECTED_CODE,
        reason: "PC-only high-impact action cannot be approved from a remote device.",
        approvalId: action.approvalId,
        actionId: action.actionId,
      };
    }
    if (action.status !== "pending") {
      return {
        ok: false,
        status: 409,
        error: "already-resolved",
        code: "ALREADY_RESOLVED",
        reason: "That action has already been settled.",
        approvalId: action.approvalId,
        actionId: action.actionId,
      };
    }
    const endpoint = input.byEndpoint ?? (isXrOnly ? "xr_hud" : "phone");
    const tokenId = input.tokenId ?? `owner-session:${input.device.id}:${randomBytes(6).toString("hex")}`;
    const outcome = this.dispatchQueuedActionResolution(action, {
      actionId: action.actionId,
      approvalId: action.approvalId,
      command: action.command,
      actionDigest: action.actionDigest,
      allow: input.allow,
      deviceId: input.device.id,
      endpoint,
      tokenId,
    });
    if (!outcome.ok) {
      return {
        ok: false,
        status: 409,
        error: outcome.code.toLowerCase(),
        code: outcome.code,
        reason: outcome.message,
        approvalId: action.approvalId,
        actionId: action.actionId,
      };
    }
    action.status = input.allow ? "approved" : "denied";
    action.resolvedByDeviceId = input.device.id;
    action.resolvedByEndpoint = endpoint;
    action.resolvedAtMs = this.now();
    this.queuedActionResolvers.delete(action.actionId);
    this.leaseLedger.dismissNotification(action.actionId, endpoint, this.now());
    this.options.onQueuedActionChanged?.({ ...action }, "resolved");
    return {
      ok: true,
      status: 200,
      reason: outcome.message ?? (input.allow ? "Queued action approved." : "Queued action denied."),
      approvalId: action.approvalId,
      actionId: action.actionId,
      allow: input.allow,
      tokenId,
    };
  }

  getQueuedAction(id: string): QueuedContinuityAction | null {
    const needle = id.trim();
    if (!needle) return null;
    const direct = this.queuedActions.get(needle);
    if (direct) return direct;
    for (const action of this.queuedActions.values()) {
      if (action.approvalId === needle) return action;
    }
    return null;
  }

  listQueuedActions(): QueuedContinuityAction[] {
    return [...this.queuedActions.values()].map((a) => ({ ...a }));
  }

  /** Returns pending queued continuity/fleet actions formatted as Station approval cards. */
  pendingApprovalCards(): QueuedApprovalCardView[] {
    const cards: QueuedApprovalCardView[] = [];
    for (const action of this.queuedActions.values()) {
      if (action.status === "pending") {
        cards.push(queuedActionToApprovalCard(action));
      }
    }
    return cards;
  }

  /**
   * Returns true when `deviceId` is registered on `xr_hud` (either in `leaseLedger` or an active
   * continuity WS socket) without a separate `phone` or `watch` registration.
   */
  isXrOnlyRegisteredDevice(deviceId: string): boolean {
    if (!deviceId) return false;
    let seenXr = false;
    let seenPhoneOrWatch = false;
    for (const ep of this.leaseLedger.snapshot().endpoints) {
      if (ep.deviceId !== deviceId) continue;
      if (ep.endpoint === "xr_hud") seenXr = true;
      if (ep.endpoint === "phone" || ep.endpoint === "watch") seenPhoneOrWatch = true;
    }
    for (const client of this.clients) {
      if (client.device.id !== deviceId) continue;
      if (client.endpoint === "xr_hud") seenXr = true;
      if (client.endpoint === "phone" || client.endpoint === "watch") seenPhoneOrWatch = true;
    }
    return seenXr && !seenPhoneOrWatch;
  }

  /**
   * Mints a bounded-TTL HMAC-SHA256 `CrossDeviceApprovalToken` challenge for an authenticated
   * owner Phone/Watch/XR device targeting a non-`pcOnly` open approval or queued action.
   */
  mintApprovalChallenge(input: {
    id: string;
    deviceId: string;
    attestationType?: CrossDeviceAttestationType;
    byEndpoint?: ContinuityEndpoint;
    ttlMs?: number;
  }):
    | {
        readonly ok: true;
        readonly approvalToken: CrossDeviceApprovalToken;
        readonly approvalId: string;
        readonly actionId: string;
        readonly actionDigest: string;
        readonly expiresAt: number;
      }
    | {
        readonly ok: false;
        readonly status: number;
        readonly error: string;
        readonly code: string;
        readonly reason: string;
      } {
    const target = this.resolveTargetActionOrCard(input.id);
    if (!target) {
      return {
        ok: false,
        status: 404,
        error: "not-found",
        code: "ACTION_NOT_FOUND",
        reason: "No pending approval card or queued action matches that ID.",
      };
    }
    const isXrContext =
      input.byEndpoint === "xr_hud" ||
      input.attestationType === "xr_tap" ||
      this.isXrOnlyRegisteredDevice(input.deviceId);
    const xrHighImpactBlocked =
      isXrContext && isXrHighImpactCommand(target.command, target.title);
    if (target.pcOnly || xrHighImpactBlocked) {
      return {
        ok: false,
        status: 403,
        error: "pc-only-approval",
        code: PC_ONLY_ACTION_REJECTED_CODE,
        reason: xrHighImpactBlocked
          ? "High-impact shell/file-write/credential/payment action cannot be approved from XR glasses (pcOnly)."
          : "High-impact PC-only action cannot be approved remotely.",
      };
    }
    if (target.alreadyResolved) {
      return {
        ok: false,
        status: 409,
        error: "already-resolved",
        code: "ALREADY_RESOLVED",
        reason: "That action has already been settled.",
      };
    }
    const token = mintCrossDeviceApprovalToken({
      approvalId: target.approvalId,
      actionId: target.actionId,
      actionDigest: target.actionDigest,
      deviceId: input.deviceId,
      attestationType: input.attestationType ?? "biometric",
      ttlMs: input.ttlMs ?? 120_000,
      secret: this.approvalSecret,
      now: this.now(),
    });
    return {
      ok: true,
      approvalToken: token,
      approvalId: target.approvalId,
      actionId: target.actionId,
      actionDigest: target.actionDigest,
      expiresAt: token.expiresAt,
    };
  }

  private resolveTargetActionOrCard(id: string): {
    readonly kind: "queued_action" | "approval_card";
    readonly actionId: string;
    readonly approvalId: string;
    readonly command: string;
    readonly title: string;
    readonly actionDigest: string;
    readonly pcOnly: boolean;
    readonly alreadyResolved: boolean;
    readonly action?: QueuedContinuityAction;
  } | null {
    const cleanId = id.trim();
    if (!cleanId) return null;
    const queued = this.getQueuedAction(cleanId);
    if (queued) {
      return {
        kind: "queued_action",
        actionId: queued.actionId,
        approvalId: queued.approvalId,
        command: queued.command,
        title: queued.title,
        actionDigest: queued.actionDigest,
        pcOnly: queued.pcOnly,
        alreadyResolved: queued.status !== "pending",
        action: queued,
      };
    }
    const card = this.options.externalApprovals?.findApprovalCard?.(cleanId) ?? null;
    if (card) {
      return {
        kind: "approval_card",
        actionId: card.id,
        approvalId: card.id,
        command: card.command,
        title: card.title,
        actionDigest: hashApprovalCommand(card.command),
        pcOnly: card.pcOnly,
        alreadyResolved: false,
      };
    }
    return null;
  }

  /**
   * Cryptographically verifies a `CrossDeviceApprovalToken` and executes approval/denial on
   * an open approval card or queued room/desktop action. Strictly fails closed on `pcOnly`,
   * forged signatures, expired tokens, mismatched bindings, or replayed `tokenId`s.
   */
  verifyAndExecuteTokenApproval(input: {
    id: string;
    allow: boolean;
    approvalToken: unknown;
    device: PairedDevice;
    isOwner: boolean;
    byEndpoint?: ContinuityEndpoint;
  }): ContinuityApprovalExecutionResult {
    if (!input.isOwner) {
      return {
        ok: false,
        status: 403,
        error: "owner-required",
        code: "OWNER_REQUIRED",
        reason: "Only an owner-paired device may submit cross-device approvals.",
      };
    }
    const target = this.resolveTargetActionOrCard(input.id);
    if (!target) {
      return {
        ok: false,
        status: 404,
        error: "not-found",
        code: "ACTION_NOT_FOUND",
        reason: "No open approval or queued action matches that ID.",
      };
    }
    const rawTokenAttestation =
      input.approvalToken &&
      typeof input.approvalToken === "object" &&
      !Array.isArray(input.approvalToken)
        ? (input.approvalToken as Record<string, unknown>)["attestationType"]
        : undefined;
    const isXrDeviceOnly = this.isXrOnlyRegisteredDevice(input.device.id);
    const isXrHighImpact = isXrHighImpactCommand(target.command, target.title);
    const xrHighImpactBlockedPre =
      isXrHighImpact &&
      (input.byEndpoint === "xr_hud" ||
        rawTokenAttestation === "xr_tap" ||
        isXrDeviceOnly);
    if (target.pcOnly || xrHighImpactBlockedPre) {
      return {
        ok: false,
        status: 403,
        error: "pc-only-approval",
        code: PC_ONLY_ACTION_REJECTED_CODE,
        reason: xrHighImpactBlockedPre
          ? "High-impact shell/file-write/credential/payment action cannot be approved from XR glasses (pcOnly)."
          : "PC-only high-impact action cannot be approved from a Phone, Watch, or XR HUD.",
        approvalId: target.approvalId,
        actionId: target.actionId,
      };
    }
    if (target.alreadyResolved) {
      return {
        ok: false,
        status: 409,
        error: "already-resolved",
        code: "ALREADY_RESOLVED",
        reason: "That action has already been settled.",
        approvalId: target.approvalId,
        actionId: target.actionId,
      };
    }

    const publicKeyPem = this.devicePublicKeys.get(input.device.id);
    const verified = verifyCrossDeviceApprovalTokenDetailed(input.approvalToken, {
      expectedApprovalId: target.approvalId,
      expectedActionId: target.actionId,
      expectedActionDigest: target.actionDigest,
      expectedDeviceId: input.device.id,
      pcOnly: target.pcOnly,
      secret: this.approvalSecret,
      ...(publicKeyPem ? { publicKeyPem } : {}),
      seenTokenIds: this.seenTokenIds,
      consume: false,
      now: this.now(),
    });

    if (!verified.ok) {
      return {
        ok: false,
        status: 403,
        error:
          verified.code === PC_ONLY_ACTION_REJECTED_CODE
            ? "pc-only-approval"
            : verified.code.toLowerCase(),
        code: verified.code,
        reason: verified.reason,
        approvalId: target.approvalId,
        actionId: target.actionId,
      };
    }

    if (verified.token.attestationType === "xr_tap" && isXrHighImpact) {
      return {
        ok: false,
        status: 403,
        error: "pc-only-approval",
        code: PC_ONLY_ACTION_REJECTED_CODE,
        reason: "High-impact shell/file-write/credential/payment action cannot be approved with xr_tap attestation (pcOnly).",
        approvalId: target.approvalId,
        actionId: target.actionId,
      };
    }

    // Consume single-use tokenId ONLY after all authorization & pcOnly checks pass.
    this.seenTokenIds.set(verified.token.tokenId, verified.token.expiresAt);

    const endpoint =
      input.byEndpoint ??
      (verified.token.attestationType === "xr_tap" || isXrDeviceOnly ? "xr_hud" : "phone");
    if (target.kind === "queued_action" && target.action) {
      const outcome = this.dispatchQueuedActionResolution(target.action, {
        actionId: target.action.actionId,
        approvalId: target.action.approvalId,
        command: target.action.command,
        actionDigest: target.action.actionDigest,
        allow: input.allow,
        deviceId: input.device.id,
        endpoint,
        tokenId: verified.token.tokenId,
      });
      if (!outcome.ok) {
        return {
          ok: false,
          status: 409,
          error: outcome.code.toLowerCase(),
          code: outcome.code,
          reason: outcome.message,
          approvalId: target.approvalId,
          actionId: target.actionId,
        };
      }
      target.action.status = input.allow ? "approved" : "denied";
      target.action.resolvedByDeviceId = input.device.id;
      target.action.resolvedByEndpoint = endpoint;
      target.action.resolvedAtMs = this.now();
      this.queuedActionResolvers.delete(target.action.actionId);
      this.leaseLedger.dismissNotification(target.action.actionId, endpoint, this.now());
      this.options.onQueuedActionChanged?.({ ...target.action }, "resolved");
      return {
        ok: true,
        status: 200,
        reason: outcome.message ?? (input.allow ? "Queued action approved." : "Queued action denied."),
        approvalId: target.approvalId,
        actionId: target.actionId,
        allow: input.allow,
        tokenId: verified.token.tokenId,
      };
    }

    const answered =
      this.options.externalApprovals?.answerApprovalCard?.(
        target.approvalId,
        input.allow,
        input.device,
      ) ?? false;
    if (!answered) {
      return {
        ok: false,
        status: 409,
        error: "already-resolved",
        code: "ALREADY_RESOLVED",
        reason: "Approval card was already answered or withdrawn.",
        approvalId: target.approvalId,
        actionId: target.actionId,
      };
    }
    this.leaseLedger.dismissNotification(target.approvalId, endpoint, this.now());
    return {
      ok: true,
      status: 200,
      reason: input.allow ? "Approval settled." : "Approval denied.",
      approvalId: target.approvalId,
      actionId: target.actionId,
      allow: input.allow,
      tokenId: verified.token.tokenId,
    };
  }

  /**
   * Verifies an optional `CrossDeviceApprovalToken` when supplied alongside legacy `/approve`
   * calls so any caller passing a token gets strict cryptographic enforcement fail-closed.
   */
  verifySuppliedApprovalToken(input: {
    approvalId: string;
    command: string;
    title?: string;
    pcOnly: boolean;
    deviceId: string;
    approvalToken: unknown;
  }): ContinuityApprovalExecutionResult {
    const rawTokenAttestation =
      input.approvalToken &&
      typeof input.approvalToken === "object" &&
      !Array.isArray(input.approvalToken)
        ? (input.approvalToken as Record<string, unknown>)["attestationType"]
        : undefined;
    const isXrHighImpact = isXrHighImpactCommand(input.command, input.title ?? "");
    if (
      isXrHighImpact &&
      (rawTokenAttestation === "xr_tap" || this.isXrOnlyRegisteredDevice(input.deviceId))
    ) {
      return {
        ok: false,
        status: 403,
        error: "pc-only-approval",
        code: PC_ONLY_ACTION_REJECTED_CODE,
        reason: "High-impact shell/file-write/credential/payment action cannot be approved from XR glasses (pcOnly).",
        approvalId: input.approvalId,
      };
    }
    const publicKeyPem = this.devicePublicKeys.get(input.deviceId);
    const verified = verifyCrossDeviceApprovalTokenDetailed(input.approvalToken, {
      expectedApprovalId: input.approvalId,
      expectedActionDigest: hashApprovalCommand(input.command),
      expectedDeviceId: input.deviceId,
      pcOnly: input.pcOnly,
      secret: this.approvalSecret,
      ...(publicKeyPem ? { publicKeyPem } : {}),
      seenTokenIds: this.seenTokenIds,
      consume: false,
      now: this.now(),
    });
    if (!verified.ok) {
      return {
        ok: false,
        status: 403,
        error:
          verified.code === PC_ONLY_ACTION_REJECTED_CODE
            ? "pc-only-approval"
            : verified.code.toLowerCase(),
        code: verified.code,
        reason: verified.reason,
        approvalId: input.approvalId,
      };
    }
    if (verified.token.attestationType === "xr_tap" && isXrHighImpact) {
      return {
        ok: false,
        status: 403,
        error: "pc-only-approval",
        code: PC_ONLY_ACTION_REJECTED_CODE,
        reason: "High-impact shell/file-write/credential/payment action cannot be approved with xr_tap attestation (pcOnly).",
        approvalId: input.approvalId,
      };
    }
    this.seenTokenIds.set(verified.token.tokenId, verified.token.expiresAt);
    return {
      ok: true,
      status: 200,
      reason: "CrossDeviceApprovalToken verified.",
      approvalId: input.approvalId,
      tokenId: verified.token.tokenId,
    };
  }

  /**
   * Evaluates and executes an OpenXR ambient micro-gesture (`gaze_dwell`, `hand_pinch`,
   * `double_pinch`, `head_nod_dismiss`, or reserved `emg_pinch`/`emg_flick`) from an
   * authenticated `xr_hud` device over pinned `X25519MLKEM768` TLS.
   * Strictly enforces `< 300 ms` silent HUD dismiss/snooze/safe-confirm and fail-closed
   * `403 PC_ONLY_ACTION_REJECTED` on any `pcOnly` or high-impact card.
   */
  handleAmbientGesture(input: {
    device: PairedDevice;
    isOwner: boolean;
    endpoint: ContinuityEndpoint;
    event: unknown;
  }): AmbientGestureEvaluationResult & {
    readonly executed: boolean;
    readonly dismissedAcrossEndpoints?: boolean;
    readonly approvedSafeCard?: boolean;
    readonly pcOnlyBlockedCount: number;
  } {
    const rawEvent =
      input.event && typeof input.event === "object" && !Array.isArray(input.event)
        ? (input.event as Record<string, unknown>)
        : {};
    const cardId = typeof rawEvent["cardId"] === "string" ? rawEvent["cardId"].trim() : "";

    if (input.endpoint !== "xr_hud") {
      return {
        ok: false,
        status: 403,
        code: "AMBIENT_ACTION_FORBIDDEN",
        cardId,
        sequence: typeof rawEvent["sequence"] === "number" ? rawEvent["sequence"] : 0,
        latencyMs: 0,
        reason:
          input.endpoint === "desktop"
            ? "Remote ambient gestures cannot spoof the local desktop endpoint."
            : "Ambient micro-gestures are strictly restricted to paired xr_hud glasses.",
        executed: false,
        pcOnlyBlockedCount: this.ambientGestureBus.snapshot().pcOnlyBlockedCount,
      };
    }

    const resolvedTarget = cardId ? this.resolveTargetActionOrCard(cardId) : null;
    let targetCard: AmbientTargetCardDescriptor | null = null;
    if (resolvedTarget) {
      targetCard = {
        cardId: resolvedTarget.approvalId,
        kind: resolvedTarget.kind,
        title: resolvedTarget.title,
        command: resolvedTarget.command,
        pcOnly: resolvedTarget.pcOnly,
        alreadyResolved: resolvedTarget.alreadyResolved,
      };
    } else if (cardId) {
      const snap = this.leaseLedger.snapshot(this.now());
      const lease = snap.activeLeases.find((l) => l.notificationId === cardId);
      if (lease) {
        targetCard = {
          cardId: lease.notificationId,
          kind: "notification",
          title: `HUD ${lease.payloadMode}`,
          command: "hud_notification_safe_ack",
          pcOnly: lease.privacyConstrainedToDesktop,
        };
      }
    }

    const evalRes = this.ambientGestureBus.processGesture({
      deviceId: input.device.id,
      isOwner: input.isOwner,
      event: input.event,
      targetCard,
      receivedAtMs: this.now(),
    });

    const pcOnlyBlockedCount = this.ambientGestureBus.snapshot().pcOnlyBlockedCount;
    if (!evalRes.ok) {
      return {
        ...evalRes,
        executed: false,
        pcOnlyBlockedCount,
      };
    }

    if (evalRes.resolvedAction === "focus") {
      return {
        ...evalRes,
        executed: true,
        pcOnlyBlockedCount,
      };
    }

    if (evalRes.resolvedAction === "dismiss" || evalRes.resolvedAction === "snooze") {
      this.leaseLedger.dismissNotification(evalRes.cardId, input.endpoint, this.now());
      return {
        ...evalRes,
        executed: true,
        dismissedAcrossEndpoints: true,
        pcOnlyBlockedCount,
      };
    }

    // `confirm_safe`: defense-in-depth re-verification against `pcOnly` & high-impact commands!
    if (
      resolvedTarget &&
      (resolvedTarget.pcOnly || isXrHighImpactCommand(resolvedTarget.command, resolvedTarget.title))
    ) {
      return {
        ok: false,
        status: 403,
        code: PC_ONLY_ACTION_REJECTED_CODE,
        modality: evalRes.modality,
        modalityFamily: evalRes.modalityFamily,
        cardId: evalRes.cardId,
        sequence: evalRes.sequence,
        latencyMs: evalRes.latencyMs,
        reason:
          "High-impact or pcOnly action refused fail-closed on ambient XR gesture.",
        executed: false,
        pcOnlyBlockedCount: pcOnlyBlockedCount + 1,
      };
    }

    if (resolvedTarget?.kind === "queued_action" && resolvedTarget.action) {
      resolvedTarget.action.status = "approved";
      resolvedTarget.action.resolvedByDeviceId = input.device.id;
      resolvedTarget.action.resolvedByEndpoint = input.endpoint;
      resolvedTarget.action.resolvedAtMs = this.now();
      this.leaseLedger.dismissNotification(
        resolvedTarget.action.actionId,
        input.endpoint,
        this.now(),
      );
      this.options.onQueuedActionChanged?.({ ...resolvedTarget.action }, "resolved");
      return {
        ...evalRes,
        executed: true,
        approvedSafeCard: true,
        dismissedAcrossEndpoints: true,
        pcOnlyBlockedCount,
      };
    }

    if (resolvedTarget?.kind === "approval_card") {
      const answered =
        this.options.externalApprovals?.answerApprovalCard?.(
          resolvedTarget.approvalId,
          true,
          input.device,
        ) ?? false;
      if (!answered) {
        return {
          ok: false,
          status: 409,
          code: "GESTURE_DEBOUNCED",
          modality: evalRes.modality,
          modalityFamily: evalRes.modalityFamily,
          cardId: evalRes.cardId,
          sequence: evalRes.sequence,
          latencyMs: evalRes.latencyMs,
          reason: "Safe approval card was already answered or withdrawn.",
          executed: false,
          pcOnlyBlockedCount,
        };
      }
      this.leaseLedger.dismissNotification(resolvedTarget.approvalId, input.endpoint, this.now());
      return {
        ...evalRes,
        executed: true,
        approvedSafeCard: true,
        dismissedAcrossEndpoints: true,
        pcOnlyBlockedCount,
      };
    }

    // Active notification safe ack -> dismiss cleanly across endpoints
    this.leaseLedger.dismissNotification(evalRes.cardId, input.endpoint, this.now());
    return {
      ...evalRes,
      executed: true,
      approvedSafeCard: true,
      dismissedAcrossEndpoints: true,
      pcOnlyBlockedCount,
    };
  }

  /** Returns the current 4-device continuity snapshot plus connected WS client count and XR gesture metrics. */
  snapshot(): FourDeviceContinuitySnapshot & {
    readonly connectedWsClients: number;
    readonly pendingQueuedActions: number;
    readonly ambientGestures: XrAmbientGestureBusSnapshot;
  } {
    const snap = this.leaseLedger.snapshot(this.now());
    const pendingQueuedActions = [...this.queuedActions.values()].filter(
      (a) => a.status === "pending",
    ).length;
    return {
      ...snap,
      connectedWsClients: this.clients.size,
      pendingQueuedActions,
      ambientGestures: this.ambientGestureBus.snapshot(),
    };
  }

  /** Upgrades an authenticated TLS HTTP Upgrade request on `/api/continuity/stream` to RFC 6455 WebSocket. */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const upgradeHeader = String(request.headers.upgrade ?? "").toLowerCase();
    const wsKey = String(request.headers["sec-websocket-key"] ?? "").trim();
    const wsVersion = String(request.headers["sec-websocket-version"] ?? "").trim();
    if (upgradeHeader !== "websocket" || wsVersion !== "13" || !isValidWebSocketKey(wsKey)) {
      writeUpgradeHttpError(socket, 400, {
        ok: false,
        error: "Invalid WebSocket upgrade headers.",
      });
      return;
    }

    const auth = this.options.authenticateUpgrade(request, socket);
    if (!auth.ok) {
      writeUpgradeHttpError(socket, auth.status, auth.body);
      return;
    }
    if (!isRemoteContinuityEndpoint(auth.endpoint)) {
      writeUpgradeHttpError(socket, 403, {
        ok: false,
        code: DESKTOP_ENDPOINT_LOCAL_ONLY_CODE,
        error: "Desktop continuity endpoint is strictly local-only.",
      });
      return;
    }

    const accept = computeWebSocketAccept(wsKey);
    const headers = [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      ...(auth.negotiatedProtocol ? [`Sec-WebSocket-Protocol: ${auth.negotiatedProtocol}`] : []),
      "",
      "",
    ].join("\r\n");

    socket.write(headers);
    this.options.onUpgraded?.(socket);

    const client: ContinuityWsClient = {
      id: randomUUID(),
      socket,
      device: auth.device,
      endpoint: auth.endpoint,
      session: auth.session,
      isOwner: auth.isOwner,
      ...(auth.roomId ? { roomId: auth.roomId } : {}),
      ...(auth.satelliteId ? { satelliteId: auth.satelliteId } : {}),
      decoder: new WsFrameDecoder({
        maxFrameBytes: MAX_CONTINUITY_WS_FRAME_BYTES,
        requireMasked: true,
      }),
      closed: false,
    };
    this.clients.add(client);

    const snap = this.leaseLedger.snapshot(this.now());
    this.sendJsonFrame(client, {
      type: "hello",
      clientId: client.id,
      endpoint: client.endpoint,
      deviceId: client.device.id,
      activeEndpoint: snap.activeEndpoint,
      epoch: snap.epoch,
      activeRoom: snap.activeRoom,
    });

    const onData = (chunk: Buffer): void => {
      if (client.closed) return;
      if (!this.options.isSessionAlive(client.device.id, client.session)) {
        this.closeClient(client, VOICE_WS_CLOSE_GOING_AWAY, "session-expired");
        return;
      }
      const { messages, error } = client.decoder.push(chunk);
      if (error) {
        this.closeClient(client, error.code, error.reason);
        return;
      }
      for (const msg of messages) {
        if (msg.opcode === 0x8) {
          this.closeClient(client, VOICE_WS_CLOSE_NORMAL, "client-closed");
          return;
        }
        if (msg.opcode === 0x9) {
          this.sendRawFrame(client, encodeWsFrame(0xa, msg.payload));
          continue;
        }
        if (msg.opcode === 0xa) continue;
        if (msg.opcode === 0x1) {
          this.handleClientTextMessage(client, msg.payload.toString("utf8"));
        } else {
          this.closeClient(client, VOICE_WS_CLOSE_PROTOCOL_ERROR, "Only JSON text frames supported.");
          return;
        }
      }
    };

    const cleanup = (): void => {
      if (client.closed) return;
      client.closed = true;
      this.clients.delete(client);
    };

    socket.on("data", onData);
    socket.once("close", cleanup);
    socket.once("end", cleanup);
    socket.once("error", cleanup);

    if (head && head.length > 0) {
      onData(head);
    }
  }

  private handleClientTextMessage(client: ContinuityWsClient, raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.sendJsonFrame(client, { type: "error", code: "INVALID_JSON", reason: "Malformed JSON frame." });
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      this.sendJsonFrame(client, { type: "error", code: "INVALID_FRAME", reason: "Frame must be an object." });
      return;
    }
    const msg = parsed as Record<string, unknown>;
    const msgType = typeof msg["type"] === "string" ? msg["type"].trim() : "";

    if (msgType === "presence") {
      const requestedEp =
        typeof msg["endpoint"] === "string" ? msg["endpoint"].trim().toLowerCase() : undefined;
      if (requestedEp === "desktop") {
        this.sendJsonFrame(client, {
          type: "error",
          code: DESKTOP_ENDPOINT_LOCAL_ONLY_CODE,
          reason: "Remote devices cannot spoof desktop presence or bind to the desktop endpoint.",
        });
        return;
      }
      if (requestedEp !== undefined && !isRemoteContinuityEndpoint(requestedEp)) {
        this.sendJsonFrame(client, {
          type: "error",
          code: "INVALID_ENDPOINT",
          reason: 'Remote continuity endpoint must be "phone", "watch", "room_voice_pe", or "xr_hud".',
        });
        return;
      }
      const targetEp: RemoteContinuityEndpoint =
        requestedEp !== undefined && isRemoteContinuityEndpoint(requestedEp)
          ? requestedEp
          : isRemoteContinuityEndpoint(client.endpoint)
            ? client.endpoint
            : "phone";
      client.endpoint = targetEp;
      if (typeof msg["roomId"] === "string" && msg["roomId"].trim()) {
        client.roomId = msg["roomId"].trim().slice(0, 64);
      }
      if (typeof msg["satelliteId"] === "string" && msg["satelliteId"].trim()) {
        client.satelliteId = msg["satelliteId"].trim().slice(0, 64);
      }
      const hb: Omit<EndpointPresenceHeartbeat, "lastSeenMs"> & { lastSeenMs?: number } = {
        endpoint: targetEp,
        active: msg["active"] !== false,
        deviceId: client.device.id,
        deviceName: client.device.name,
        ...(typeof msg["unlocked"] === "boolean" ? { unlocked: msg["unlocked"] } : {}),
        ...(typeof msg["wristOn"] === "boolean" ? { wristOn: msg["wristOn"] } : {}),
        ...(typeof msg["glassesWorn"] === "boolean" ? { glassesWorn: msg["glassesWorn"] } : {}),
        ...(typeof msg["screenLocked"] === "boolean" ? { screenLocked: msg["screenLocked"] } : {}),
        ...(typeof msg["suspended"] === "boolean" ? { suspended: msg["suspended"] } : {}),
        ...(typeof msg["idleSeconds"] === "number" ? { idleSeconds: msg["idleSeconds"] } : {}),
        ...(client.roomId ? { roomId: client.roomId } : {}),
        ...(client.satelliteId ? { satelliteId: client.satelliteId } : {}),
      };
      const resolved = this.leaseLedger.recordPresence(hb);
      this.sendJsonFrame(client, {
        type: "presence_ack",
        endpoint: targetEp,
        activeEndpoint: resolved.endpoint,
        reason: resolved.reason,
        epoch: resolved.epoch,
      });
      this.broadcastRoomStatus();
      return;
    }

    if (msgType === "dismiss") {
      const notificationId =
        typeof msg["notificationId"] === "string" ? msg["notificationId"].trim() : "";
      if (!notificationId || notificationId.length > 128) {
        this.sendJsonFrame(client, {
          type: "error",
          code: "INVALID_NOTIFICATION_ID",
          reason: "dismiss requires a valid notificationId.",
        });
        return;
      }
      const requestedEp =
        typeof msg["endpoint"] === "string" ? msg["endpoint"].trim().toLowerCase() : undefined;
      if (requestedEp === "desktop") {
        this.sendJsonFrame(client, {
          type: "error",
          code: DESKTOP_ENDPOINT_LOCAL_ONLY_CODE,
          reason: "Remote devices cannot spoof desktop dismissal origin.",
        });
        return;
      }
      const byEndpoint: ContinuityEndpoint =
        requestedEp !== undefined && isRemoteContinuityEndpoint(requestedEp)
          ? requestedEp
          : client.endpoint;
      const ev = this.leaseLedger.dismissNotification(notificationId, byEndpoint, this.now());
      this.sendJsonFrame(client, {
        type: "dismiss_ack",
        notificationId: ev.notificationId,
        dismissedBy: ev.dismissedBy,
        epoch: ev.epoch,
        dismissedAtMs: ev.dismissedAtMs,
      });
      return;
    }

    if (msgType === "approve") {
      const targetId = String(msg["approvalId"] ?? msg["actionId"] ?? msg["id"] ?? "").trim();
      const allow = typeof msg["allow"] === "boolean" ? msg["allow"] : null;
      if (!targetId || allow === null) {
        this.sendJsonFrame(client, {
          type: "approval_result",
          ok: false,
          code: "INVALID_FRAME",
          reason: "approve requires approvalId/actionId and boolean allow.",
        });
        return;
      }
      const result = this.verifyAndExecuteTokenApproval({
        id: targetId,
        allow,
        approvalToken: msg["approvalToken"],
        device: client.device,
        isOwner: client.isOwner,
        byEndpoint: client.endpoint,
      });
      this.sendJsonFrame(client, {
        type: "approval_result",
        ok: result.ok,
        status: result.status,
        ...(result.code ? { code: result.code } : {}),
        ...(result.error ? { error: result.error } : {}),
        reason: result.reason,
        approvalId: result.approvalId ?? targetId,
        ...(result.actionId ? { actionId: result.actionId } : {}),
        allow,
      });
      return;
    }

    if (msgType === "ambient_gesture") {
      const requestedEp =
        typeof msg["endpoint"] === "string" ? msg["endpoint"].trim().toLowerCase() : undefined;
      if (requestedEp === "desktop") {
        this.sendJsonFrame(client, {
          type: "ambient_gesture_ack",
          ok: false,
          status: 403,
          code: DESKTOP_ENDPOINT_LOCAL_ONLY_CODE,
          reason: "Remote devices cannot spoof desktop origin for ambient XR gestures.",
        });
        return;
      }
      const gesturePayload =
        msg["gesture"] && typeof msg["gesture"] === "object" && !Array.isArray(msg["gesture"])
          ? msg["gesture"]
          : msg;
      const result = this.handleAmbientGesture({
        device: client.device,
        isOwner: client.isOwner,
        endpoint: client.endpoint,
        event: gesturePayload,
      });
      this.sendJsonFrame(client, {
        type: "ambient_gesture_ack",
        ...result,
      });
      return;
    }

    this.sendJsonFrame(client, {
      type: "error",
      code: "UNSUPPORTED_TYPE",
      reason: `Unsupported continuity WS message type "${msgType}".`,
    });
  }

  private handleLedgerEvent(event: NotificationLeaseEvent): void {
    if (event.type === "lease_issued") {
      this.options.onLeaseIssuedBroadcast?.(event.lease, event.payload);
      // Fail-closed privacy boundary: NEVER transmit tainted, local-only, or desktop-bound
      // notification leases over any remote paired-device WebSocket!
      if (
        event.lease.privacyConstrainedToDesktop ||
        event.lease.targetEndpoint === "desktop"
      ) {
        return;
      }
      // Single-endpoint exclusive delivery: send ONLY to client(s) representing targetEndpoint!
      let deliveredToRoomSat = false;
      for (const client of this.clients) {
        if (client.closed || client.endpoint !== event.lease.targetEndpoint) continue;
        if (
          event.lease.targetEndpoint === "room_voice_pe" &&
          event.lease.satelliteId &&
          client.satelliteId &&
          client.satelliteId !== event.lease.satelliteId
        ) {
          continue;
        }
        this.sendJsonFrame(client, {
          type: "lease_notification",
          lease: event.lease,
          payload: event.payload,
        });
        if (event.lease.targetEndpoint === "room_voice_pe") {
          deliveredToRoomSat = true;
          break;
        }
      }
      void deliveredToRoomSat;
      return;
    }

    if (event.type === "notification_dismissed") {
      this.options.onDismissalBroadcast?.(event);
      for (const client of this.clients) {
        if (client.closed) continue;
        if (event.targetEndpoints.includes(client.endpoint)) {
          this.sendJsonFrame(client, {
            type: "notification_dismissed",
            notificationId: event.notificationId,
            leaseId: event.leaseId,
            dismissedBy: event.dismissedBy,
            epoch: event.epoch,
            dismissedAtMs: event.dismissedAtMs,
          });
        }
      }
      return;
    }

    if (event.type === "lease_revoked") {
      if (event.endpoint === "desktop") return;
      for (const client of this.clients) {
        if (client.closed || client.endpoint !== event.endpoint) continue;
        this.sendJsonFrame(client, {
          type: "lease_revoked",
          notificationId: event.notificationId,
          leaseId: event.leaseId,
          endpoint: event.endpoint,
          reason: event.reason,
          epoch: event.epoch,
          atMs: event.atMs,
        });
      }
      return;
    }

    if (event.type === "presence_changed") {
      this.broadcastRoomStatus();
    }
  }

  private broadcastRoomStatus(): void {
    const snap = this.leaseLedger.snapshot(this.now());
    for (const client of this.clients) {
      if (client.closed) continue;
      this.sendJsonFrame(client, {
        type: "room_status",
        activeEndpoint: snap.activeEndpoint,
        activeRoom: snap.activeRoom,
        epoch: snap.epoch,
      });
    }
  }

  private sendJsonFrame(client: ContinuityWsClient, body: Record<string, unknown>): void {
    if (client.closed) return;
    const buf = Buffer.from(JSON.stringify(body), "utf8");
    this.sendRawFrame(client, encodeWsFrame(0x1, buf));
  }

  private sendRawFrame(client: ContinuityWsClient, frame: Buffer): void {
    if (client.closed || client.socket.destroyed) return;
    try {
      client.socket.write(frame);
    } catch {
      this.closeClient(client, VOICE_WS_CLOSE_GOING_AWAY, "write-error");
    }
  }

  private closeClient(
    client: ContinuityWsClient,
    code: number,
    reason: string,
    options?: { forceImmediate?: boolean },
  ): void {
    if (client.closed) return;
    client.closed = true;
    this.clients.delete(client);
    const delayMs = options?.forceImmediate ? 50 : 250;
    const forceTimer = setTimeout(() => {
      if (!client.socket.destroyed) client.socket.destroy();
    }, delayMs);
    forceTimer.unref?.();
    client.socket.once("close", () => clearTimeout(forceTimer));
    try {
      client.socket.end(encodeWsCloseFrame(code, reason));
    } catch {
      clearTimeout(forceTimer);
      client.socket.destroy();
    }
  }

  /** Drops all active continuity WebSocket clients cleanly (e.g. on device revocation or station stop). */
  dropDevice(deviceId: string, reason = "device-revoked"): void {
    for (const client of [...this.clients]) {
      if (client.device.id === deviceId) {
        this.closeClient(client, VOICE_WS_CLOSE_GOING_AWAY, reason, { forceImmediate: true });
      }
    }
  }

  dropAll(reason = "station-stopped"): void {
    for (const client of [...this.clients]) {
      this.closeClient(client, VOICE_WS_CLOSE_GOING_AWAY, reason, { forceImmediate: true });
    }
  }

  dispose(): void {
    this.dropAll("disposed");
    this.unsubscribeLedger();
  }
}
