import type { ApprovalCard } from "../missionApproval.ts";

export interface PresenceSignals {
  screenLocked: boolean;
  idleSeconds: number;
  phoneOnLan: boolean;
}

export type PresenceState = "at_desk" | "away_from_desk";

export interface HandoffTicket {
  id: string;
  from: "desktop" | "mobile";
  to: "desktop" | "mobile";
  title?: string;
  summary: string;
  missionId?: string;
  missionTitle?: string;
  minimalPinnedOnly?: boolean;
  createdAt: number;
  expiresAt: number;
}

/** Minimal non-prose card safe for Bearer-only background notification polling. */
export interface PendingHandoffCard {
  id: string;
  title: string;
  missionTitle?: string;
  missionId?: string;
  from: "desktop" | "mobile";
  to: "desktop" | "mobile";
  createdAt: number;
  expiresAt: number;
}

export interface EscalationCard {
  card: ApprovalCard;
  sensitive: boolean;
  diffSummary?: string;
}

export type ContinuityEndpoint = "desktop" | "phone" | "watch" | "room_voice_pe" | "xr_hud";

export interface EndpointPresenceHeartbeat {
  readonly endpoint: ContinuityEndpoint;
  readonly active: boolean;
  readonly lastSeenMs: number;
  readonly screenLocked?: boolean;
  readonly suspended?: boolean;
  readonly idleSeconds?: number;
  readonly unlocked?: boolean;
  readonly wristOn?: boolean;
  readonly glassesWorn?: boolean;
  readonly roomId?: string;
  readonly satelliteId?: string;
  readonly deviceId?: string;
  readonly deviceName?: string;
}

export interface EndpointPresenceView {
  readonly endpoint: ContinuityEndpoint;
  readonly priorityRank: number;
  readonly active: boolean;
  readonly fresh: boolean;
  readonly eligible: boolean;
  readonly lastSeenMs: number | null;
  readonly ageMs: number | null;
  readonly screenLocked?: boolean;
  readonly suspended?: boolean;
  readonly idleSeconds?: number;
  readonly unlocked?: boolean;
  readonly wristOn?: boolean;
  readonly glassesWorn?: boolean;
  readonly roomId?: string;
  readonly satelliteId?: string;
  readonly deviceId?: string;
  readonly deviceName?: string;
  readonly reason: string;
}

export interface ActiveEndpointResolution {
  readonly endpoint: ContinuityEndpoint;
  readonly reason: string;
  readonly heartbeat: EndpointPresenceHeartbeat | null;
  readonly roomId?: string;
  readonly satelliteId?: string;
  readonly deviceId?: string;
  readonly fallbackUsed: boolean;
  readonly epoch: number;
}

export type NotificationLeasePayloadMode = "full" | "card_minimal" | "tone_minimal" | "hud_glance";

export interface NotificationLease {
  readonly leaseId: string;
  readonly notificationId: string;
  readonly targetEndpoint: ContinuityEndpoint;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly epoch: number;
  readonly privacyConstrainedToDesktop: boolean;
  readonly privacyReasons: readonly string[];
  readonly payloadMode: NotificationLeasePayloadMode;
  readonly roomId?: string;
  readonly satelliteId?: string;
  readonly deviceId?: string;
  readonly dismissed: boolean;
  readonly dismissedBy?: ContinuityEndpoint;
  readonly dismissedAtMs?: number;
}

export interface EndpointNotificationPayload {
  readonly notificationId: string;
  readonly leaseId: string;
  readonly targetEndpoint: ContinuityEndpoint;
  readonly payloadMode: NotificationLeasePayloadMode;
  readonly urgency: "critical" | "timely" | "digestible";
  readonly category: string;
  readonly epoch: number;
  readonly title: string;
  /** Omitted on `"watch"` and `"room_voice_pe"` so raw prose/secrets never leave desktop/phone. */
  readonly body?: string;
  readonly proseOmitted: boolean;
  readonly hapticPattern?: "tap" | "urgent";
  readonly tone?: "chime_soft" | "chime_urgent" | "chime_clear";
  readonly shortCue?: string;
  readonly roomId?: string;
  readonly satelliteId?: string;
}

export interface NotificationDismissalEvent {
  readonly type: "notification_dismissed";
  readonly notificationId: string;
  readonly leaseId: string | null;
  readonly dismissedBy: ContinuityEndpoint;
  readonly targetEndpoints: readonly ContinuityEndpoint[];
  readonly epoch: number;
  readonly dismissedAtMs: number;
}

export type NotificationLeaseEvent =
  | {
      readonly type: "lease_issued";
      readonly lease: NotificationLease;
      readonly payload: EndpointNotificationPayload;
    }
  | {
      readonly type: "lease_revoked";
      readonly notificationId: string;
      readonly leaseId: string;
      readonly endpoint: ContinuityEndpoint;
      readonly reason: string;
      readonly epoch: number;
      readonly atMs: number;
    }
  | NotificationDismissalEvent
  | {
      readonly type: "presence_changed";
      readonly activeEndpoint: ContinuityEndpoint;
      readonly previousEndpoint: ContinuityEndpoint | null;
      readonly epoch: number;
      readonly atMs: number;
    };

export interface IssueNotificationLeaseInput {
  readonly notificationId: string;
  readonly category: string;
  readonly urgency: "critical" | "timely" | "digestible";
  readonly title: string;
  readonly body?: string;
  /** Optional privacy/taint descriptor passed through fail-closed `evaluateHandoffPrivacy()`. */
  readonly privacy?: Record<string, unknown>;
  readonly leaseTtlMs?: number;
  readonly nowMs?: number;
}

export interface IssueNotificationLeaseResult {
  readonly ok: boolean;
  readonly delivered: boolean;
  readonly duplicate: boolean;
  readonly dismissed: boolean;
  readonly lease: NotificationLease | null;
  readonly payload: EndpointNotificationPayload | null;
  readonly reason: string;
}

export interface FourDeviceContinuitySnapshot {
  readonly activeEndpoint: ContinuityEndpoint;
  readonly activeReason: string;
  readonly epoch: number;
  readonly stalenessTtlMs: number;
  readonly leaseTtlMs: number;
  readonly activeRoom: {
    readonly roomId: string;
    readonly satelliteId: string;
    readonly lastSeenMs: number;
    readonly fresh: boolean;
  } | null;
  readonly endpoints: readonly EndpointPresenceView[];
  readonly activeLeases: readonly NotificationLease[];
  readonly dismissedCount: number;
  readonly recentDismissals: readonly NotificationDismissalEvent[];
}

export interface FourDeviceLeaseLedgerOptions {
  readonly stalenessTtlMs?: number;
  readonly leaseTtlMs?: number;
  readonly desktopAwayIdleSeconds?: number;
  readonly now?: () => number;
}
