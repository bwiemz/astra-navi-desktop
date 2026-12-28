import { randomBytes } from "node:crypto";
import type { ApprovalCard } from "./missionApproval.ts";
import { redactDataImageUris } from "./continuity/dataImageRedaction.ts";
import {
  derivePresence,
  evaluateHandoffPrivacy,
  HANDOFF_TTL_MS,
  HandoffBlockedError,
  sanitizeHandoff,
  scrubHandoffText,
} from "./continuity/handoffPrivacy.ts";
import type {
  ActiveEndpointResolution,
  ContinuityEndpoint,
  EndpointNotificationPayload,
  EndpointPresenceHeartbeat,
  EndpointPresenceView,
  EscalationCard,
  FourDeviceContinuitySnapshot,
  FourDeviceLeaseLedgerOptions,
  HandoffTicket,
  IssueNotificationLeaseInput,
  IssueNotificationLeaseResult,
  NotificationDismissalEvent,
  NotificationLease,
  NotificationLeaseEvent,
  NotificationLeasePayloadMode,
  PendingHandoffCard,
  PresenceSignals,
  PresenceState,
} from "./continuity/types.ts";
import { allWords, listOfWords, type WordsKept } from "./wordsKept.ts";

export {
  derivePresence,
  evaluateHandoffPrivacy,
  HANDOFF_TTL_MS,
  HandoffBlockedError,
  redactDataImageUris,
  sanitizeHandoff,
  scrubHandoffText,
};
export type {
  ActiveEndpointResolution,
  ContinuityEndpoint,
  EndpointNotificationPayload,
  EndpointPresenceHeartbeat,
  EndpointPresenceView,
  EscalationCard,
  FourDeviceContinuitySnapshot,
  FourDeviceLeaseLedgerOptions,
  HandoffTicket,
  IssueNotificationLeaseInput,
  IssueNotificationLeaseResult,
  NotificationDismissalEvent,
  NotificationLease,
  NotificationLeaseEvent,
  NotificationLeasePayloadMode,
  PendingHandoffCard,
  PresenceSignals,
  PresenceState,
};

const MAX_TICKETS = 10;

/**
 * Coordinates single-use session handoffs and away-mode mission approval escalation
 * across desktop, paired Android station, and KDE Connect while keeping sensitive prompts
 * locked to the physical PC.
 */
export class SessionContinuityManager {
  enabled: boolean;
  readonly leaseLedger: FourDeviceLeaseLedger;
  private readonly now: () => number;
  private readonly tickets = new Map<string, HandoffTicket>();
  private readonly offerStationApproval?: (card: ApprovalCard) => void;
  private readonly pingPhone?: (text: string) => Promise<void> | void;

  constructor(options?: {
    enabled?: boolean;
    now?: () => number;
    leaseLedger?: FourDeviceLeaseLedger;
    stalenessTtlMs?: number;
    leaseTtlMs?: number;
    offerStationApproval?: (card: ApprovalCard) => void;
    pingPhone?: (text: string) => Promise<void> | void;
  }) {
    this.enabled = options?.enabled ?? false;
    this.now = options?.now ?? (() => Date.now());
    this.leaseLedger =
      options?.leaseLedger ??
      new FourDeviceLeaseLedger({
        now: this.now,
        ...(options?.stalenessTtlMs !== undefined ? { stalenessTtlMs: options.stalenessTtlMs } : {}),
        ...(options?.leaseTtlMs !== undefined ? { leaseTtlMs: options.leaseTtlMs } : {}),
      });
    this.offerStationApproval = options?.offerStationApproval;
    this.pingPhone = options?.pingPhone;
  }

  /** Records a 4-device presence heartbeat on the continuity lease ledger. */
  recordPresence(
    heartbeat: Omit<EndpointPresenceHeartbeat, "lastSeenMs"> & { lastSeenMs?: number },
  ): ActiveEndpointResolution {
    return this.leaseLedger.recordPresence(heartbeat);
  }

  /** Issues a single exclusive 4-device notification lease honoring fail-closed privacy rules. */
  issueNotificationLease(input: IssueNotificationLeaseInput): IssueNotificationLeaseResult {
    return this.leaseLedger.issueLease(input);
  }

  /** Dismisses a notification from one endpoint and immediately broadcasts revocation to the other 3. */
  dismissNotification(
    notificationId: string,
    byEndpoint: ContinuityEndpoint,
    nowMs = this.now(),
  ): NotificationDismissalEvent {
    return this.leaseLedger.dismissNotification(notificationId, byEndpoint, nowMs);
  }

  /** Returns the current 4-device continuity presence, lease, and room status snapshot. */
  continuitySnapshot(nowMs = this.now()): FourDeviceContinuitySnapshot {
    return this.leaseLedger.snapshot(nowMs);
  }

  /** The tickets, and what was sent to one of his devices to be shown there. */
  readonly words: WordsKept = allWords(
    listOfWords<HandoffTicket>({
      all: () => [...this.tickets.values()],
      words: (ticket) => [ticket.title, ticket.summary, ticket.missionTitle],
      at: (ticket) => ticket.createdAt,
      remove: (gone) => {
        for (const { id } of gone) this.tickets.delete(id);
      },
    }),
    {
      find: (erased) => this.leaseLedger.words.find(erased),
      drop: (erased) => this.leaseLedger.words.drop(erased),
    },
  );

  createHandoff(input: {
    from: "desktop" | "mobile";
    to: "desktop" | "mobile";
    summary: string;
    title?: string;
    missionId?: string;
    missionTitle?: string;
    pinnedMission?: { id?: string; title?: string } | null;
    sessionReadLocalOnly?: boolean;
    tainted?: boolean;
    readOutsideText?: boolean;
    visualTaint?: boolean;
    mcpTaint?: boolean;
    taintReasons?: readonly string[];
    allowMinimalPinnedMissionOnly?: boolean;
    [extra: string]: unknown;
  }): HandoffTicket {
    if (!this.enabled) {
      throw new Error("Cross-device session continuity is switched off.");
    }
    if (input.from === input.to) {
      throw new Error("Handoff source and destination endpoints must differ.");
    }
    const privacy = evaluateHandoffPrivacy(input);
    const rawPinnedTitle =
      typeof input.missionTitle === "string"
        ? input.missionTitle
        : typeof input.pinnedMission?.title === "string"
          ? input.pinnedMission.title
          : "";
    const safeMissionTitle = rawPinnedTitle ? scrubHandoffText(rawPinnedTitle).trim().slice(0, 140) : "";
    const rawPinnedId =
      typeof input.missionId === "string"
        ? input.missionId
        : typeof input.pinnedMission?.id === "string"
          ? input.pinnedMission.id
          : "";
    const safeMissionId = rawPinnedId ? scrubHandoffText(rawPinnedId).trim().slice(0, 64) : "";

    let safeSummary: string;
    let minimalPinnedOnly = false;
    if (privacy.blocked) {
      if (input.allowMinimalPinnedMissionOnly === true && safeMissionTitle.length > 0) {
        // Explicit minimal pinned-mission-title-only card: NEVER includes tainted/local-only prose.
        safeSummary = `Continue pinned mission: ${safeMissionTitle}`;
        minimalPinnedOnly = true;
      } else {
        throw new HandoffBlockedError(
          "Handoff blocked: session contains local-only or tainted context.",
          privacy.reasons,
        );
      }
    } else {
      const safe = sanitizeHandoff(input);
      safeSummary = safe.summary;
    }

    const safeTitle = minimalPinnedOnly
      ? "Continue with Astra"
      : typeof input.title === "string" && input.title.trim().length > 0
        ? scrubHandoffText(input.title).trim().slice(0, 120)
        : "Continue with Astra";

    const now = this.now();
    for (const [id, ticket] of this.tickets) {
      if (ticket.expiresAt <= now) this.tickets.delete(id);
    }
    while (this.tickets.size >= MAX_TICKETS) {
      const oldest = this.tickets.keys().next().value;
      if (oldest) this.tickets.delete(oldest);
      else break;
    }
    const ticket: HandoffTicket = {
      id: randomBytes(12).toString("base64url"),
      from: input.from,
      to: input.to,
      title: safeTitle,
      summary: safeSummary,
      ...(safeMissionId ? { missionId: safeMissionId } : {}),
      ...(safeMissionTitle ? { missionTitle: safeMissionTitle } : {}),
      ...(minimalPinnedOnly ? { minimalPinnedOnly: true } : {}),
      createdAt: now,
      expiresAt: now + HANDOFF_TTL_MS,
    };
    this.tickets.set(ticket.id, ticket);
    return ticket;
  }

  claimHandoff(ticketId: string, claimingEndpoint: "desktop" | "mobile"): HandoffTicket | null {
    if (!this.enabled) return null;
    const ticket = this.tickets.get(ticketId);
    if (!ticket) return null;
    if (ticket.to !== claimingEndpoint || ticket.expiresAt <= this.now()) {
      if (ticket.expiresAt <= this.now()) this.tickets.delete(ticketId);
      return null;
    }
    // Single-use token: delete immediately on claim.
    this.tickets.delete(ticketId);
    return ticket;
  }

  activeTickets(): HandoffTicket[] {
    const now = this.now();
    for (const [id, ticket] of this.tickets) {
      if (ticket.expiresAt <= now) this.tickets.delete(id);
    }
    return [...this.tickets.values()];
  }

  /**
   * Returns minimal safe metadata cards for pending tickets targeting `destination` (newest first),
   * omitting full summaries and thread prose so background pollers cannot leak conversation content.
   */
  peekPending(destination: "desktop" | "mobile" = "mobile"): PendingHandoffCard[] {
    return this.activeTickets()
      .filter((t) => t.to === destination)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((t) => ({
        id: t.id,
        title: t.title ?? "Continue with Astra",
        ...(t.missionTitle ? { missionTitle: t.missionTitle } : {}),
        ...(t.missionId ? { missionId: t.missionId } : {}),
        from: t.from,
        to: t.to,
        createdAt: t.createdAt,
        expiresAt: t.expiresAt,
      }));
  }

  /**
   * Routes a mission approval card across endpoints. Cards flagged `sensitive: true`
   * NEVER leave the physical PC even when the user is away.
   */
  async routeApproval(
    escalation: EscalationCard,
    presence: PresenceState,
  ): Promise<{ deliveredTo: ("pc" | "phone" | "kde_connect")[] }> {
    const deliveredTo: ("pc" | "phone" | "kde_connect")[] = ["pc"];
    if (escalation.sensitive || !this.enabled || presence !== "away_from_desk") {
      return { deliveredTo };
    }

    const safeTitle = scrubHandoffText(escalation.card.title);
    const safeReason = scrubHandoffText(escalation.card.reason);
    const safeDiff = escalation.diffSummary
      ? scrubHandoffText(escalation.diffSummary).slice(0, 600)
      : undefined;
    const enriched: ApprovalCard = {
      ...escalation.card,
      title: safeTitle,
      reason: safeDiff ? `${safeReason}\n\n${safeDiff}` : safeReason,
    };

    if (this.offerStationApproval) {
      this.offerStationApproval(enriched);
      deliveredTo.push("phone");
    }
    if (this.pingPhone) {
      await this.pingPhone(`Approval needed: ${safeTitle}`);
      deliveredTo.push("kde_connect");
    }
    return { deliveredTo };
  }
}

// ---------------------------------------------------------------------------
// Phase v6.3 Track 2: 4-Endpoint Cross-Device Notification Lease Ledger
// ---------------------------------------------------------------------------

/** All 5 continuity endpoints arbitrated by the v7.4 notification lease ledger (`desktop` / `phone` / `watch` / `room_voice_pe` / `xr_hud`). */
export const CONTINUITY_ENDPOINTS = ["desktop", "phone", "watch", "room_voice_pe", "xr_hud"] as const;

/**
 * Canonical presence priority rank (lower wins when multiple endpoints are fresh & eligible):
 *   0: active desktop input
 *   1: unlocked phone
 *   2: worn Android XR glasses HUD (`xr_hud`)
 *   3: wrist-on Wear OS
 *   4: last-heard Wyoming room satellite
 */
export const CONTINUITY_ENDPOINT_PRIORITY: Readonly<Record<ContinuityEndpoint, number>> =
  Object.freeze({
    desktop: 0,
    phone: 1,
    xr_hud: 2,
    watch: 3,
    room_voice_pe: 4,
  });

export const DEFAULT_PRESENCE_STALENESS_TTL_MS = 90_000;
export const DEFAULT_NOTIFICATION_LEASE_TTL_MS = 120_000;
export const DEFAULT_DESKTOP_AWAY_IDLE_SECONDS = 300;
const MAX_ACTIVE_LEASES = 512;
const MAX_DISMISSED_IDS = 2_048;
const MAX_RECENT_DISMISSALS = 64;

/** Validates whether an arbitrary value is one of the 5 canonical `ContinuityEndpoint` IDs. */
export function isContinuityEndpoint(value: unknown): value is ContinuityEndpoint {
  return (
    value === "desktop" ||
    value === "phone" ||
    value === "watch" ||
    value === "room_voice_pe" ||
    value === "xr_hud"
  );
}

/** Closed-enum non-prose card/chime labels safe for `"watch"` and `"room_voice_pe"`. */
const MINIMAL_CATEGORY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  approval: "Approval needed",
  mission_approval: "Approval needed",
  mission: "Mission update",
  build_result: "Build update",
  build: "Build update",
  timer: "Timer ready",
  alarm: "Alarm ready",
  reminder: "Reminder",
  agenda: "Upcoming event",
  calendar: "Upcoming event",
  routine: "Routine check-in",
  room: "Room alert",
  handoff: "Continue on PC",
  security: "Check desktop",
  system: "Status update",
});

/**
 * Produces a strictly non-prose minimal card label / room cue for `"watch"` and `"room_voice_pe"`.
 * Never echoes raw chat prose, secrets, tokens, URLs, or local filesystem paths.
 */
export function resolveMinimalNonProseLabel(
  category: string,
  urgency: "critical" | "timely" | "digestible",
): string {
  const cleanKey = category
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .slice(0, 32);
  const mapped = MINIMAL_CATEGORY_LABELS[cleanKey];
  if (mapped) return mapped;
  return urgency === "critical" ? "Urgent alert" : "Attention needed";
}

function buildEndpointNotificationPayload(
  lease: NotificationLease,
  input: IssueNotificationLeaseInput,
): EndpointNotificationPayload {
  const safeCategory =
    input.category
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_:-]+/g, "_")
      .slice(0, 40) || "general";

  if (lease.targetEndpoint === "watch") {
    const label = resolveMinimalNonProseLabel(safeCategory, input.urgency);
    return {
      notificationId: lease.notificationId,
      leaseId: lease.leaseId,
      targetEndpoint: "watch",
      payloadMode: "card_minimal",
      urgency: input.urgency,
      category: safeCategory,
      epoch: lease.epoch,
      title: label,
      proseOmitted: true,
      hapticPattern: input.urgency === "critical" ? "urgent" : "tap",
    };
  }

  if (lease.targetEndpoint === "room_voice_pe") {
    const label = resolveMinimalNonProseLabel(safeCategory, input.urgency);
    return {
      notificationId: lease.notificationId,
      leaseId: lease.leaseId,
      targetEndpoint: "room_voice_pe",
      payloadMode: "tone_minimal",
      urgency: input.urgency,
      category: safeCategory,
      epoch: lease.epoch,
      title: label,
      proseOmitted: true,
      tone: input.urgency === "critical" ? "chime_urgent" : "chime_soft",
      shortCue: label,
      ...(lease.roomId ? { roomId: lease.roomId } : {}),
      ...(lease.satelliteId ? { satelliteId: lease.satelliteId } : {}),
    };
  }

  if (lease.targetEndpoint === "xr_hud") {
    const scrubbedTitle = scrubHandoffText(input.title).trim().slice(0, 120) || "Astra alert";
    const scrubbedBody =
      typeof input.body === "string" && input.body.trim().length > 0
        ? scrubHandoffText(input.body).trim().slice(0, 160)
        : undefined;
    return {
      notificationId: lease.notificationId,
      leaseId: lease.leaseId,
      targetEndpoint: "xr_hud",
      payloadMode: "hud_glance",
      urgency: input.urgency,
      category: safeCategory,
      epoch: lease.epoch,
      title: scrubbedTitle,
      ...(scrubbedBody ? { body: scrubbedBody } : {}),
      proseOmitted: false,
    };
  }

  const scrubbedTitle = scrubHandoffText(input.title).trim().slice(0, 120) || "Astra alert";
  const scrubbedBody =
    typeof input.body === "string" && input.body.trim().length > 0
      ? scrubHandoffText(input.body).trim().slice(0, 600)
      : undefined;

  return {
    notificationId: lease.notificationId,
    leaseId: lease.leaseId,
    targetEndpoint: lease.targetEndpoint,
    payloadMode: "full",
    urgency: input.urgency,
    category: safeCategory,
    epoch: lease.epoch,
    title: scrubbedTitle,
    ...(scrubbedBody ? { body: scrubbedBody } : {}),
    proseOmitted: false,
  };
}

/**
 * 4-Endpoint Cross-Device Notification Lease Ledger (`desktop` / `phone` / `watch` / `room_voice_pe`).
 *
 * Guarantees:
 * - Single exclusive delivery lease per `notificationId` across all 4 endpoints (`0` duplicate alerts).
 * - Presence priority: `active desktop input` -> `unlocked phone` -> `wrist-on Wear OS` -> `last-heard Wyoming room satellite`,
 *   with configurable staleness TTL and deterministic tie-breaking.
 * - Instant cross-device dismissal revocation broadcast to all other connected endpoints (`< 500 ms` SLA).
 * - Fail-closed `evaluateHandoffPrivacy()`: tainted or local-only sessions remain strictly desktop-only;
 *   `"watch"` and `"room_voice_pe"` receive non-prose minimal cards/tones ONLY.
 */
export class FourDeviceLeaseLedger {
  private readonly stalenessTtlMs: number;
  private readonly leaseTtlMs: number;
  private readonly desktopAwayIdleSeconds: number;
  private readonly now: () => number;
  private readonly heartbeats = new Map<ContinuityEndpoint, EndpointPresenceHeartbeat>();
  private readonly roomSatellites = new Map<string, EndpointPresenceHeartbeat>();
  private readonly leases = new Map<string, NotificationLease>();
  private readonly leasePayloads = new Map<string, IssueNotificationLeaseInput>();
  private readonly dismissedIds = new Map<string, number>();
  private readonly recentDismissals: NotificationDismissalEvent[] = [];
  private readonly listeners = new Set<(event: NotificationLeaseEvent) => void>();
  private epoch = 0;
  private lastResolvedEndpoint: ContinuityEndpoint | null = null;

  /** What each notice says. One that goes is handed on to no other device. */
  readonly words: WordsKept = listOfWords<[string, IssueNotificationLeaseInput]>({
    all: () => [...this.leasePayloads],
    words: ([, { title, body }]) => [title, body],
    at: ([id]) => this.leases.get(id)?.issuedAtMs,
    remove: (gone) => {
      for (const [id] of gone) {
        this.leases.delete(id);
        this.leasePayloads.delete(id);
      }
    },
  });

  constructor(options: FourDeviceLeaseLedgerOptions = {}) {
    this.stalenessTtlMs = Math.max(
      1_000,
      Math.trunc(options.stalenessTtlMs ?? DEFAULT_PRESENCE_STALENESS_TTL_MS),
    );
    this.leaseTtlMs = Math.max(
      1_000,
      Math.trunc(options.leaseTtlMs ?? DEFAULT_NOTIFICATION_LEASE_TTL_MS),
    );
    this.desktopAwayIdleSeconds = Math.max(
      10,
      Math.trunc(options.desktopAwayIdleSeconds ?? DEFAULT_DESKTOP_AWAY_IDLE_SECONDS),
    );
    this.now = options.now ?? (() => Date.now());
  }

  get currentEpoch(): number {
    return this.epoch;
  }

  subscribe(listener: (event: NotificationLeaseEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: NotificationLeaseEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber failures so dismissal/lease broadcasts never stall.
      }
    }
  }

  private isFresh(lastSeenMs: number, nowMs: number): boolean {
    const age = nowMs - lastSeenMs;
    return age >= -5_000 && age <= this.stalenessTtlMs;
  }

  private evaluateEndpoint(
    endpoint: ContinuityEndpoint,
    hb: EndpointPresenceHeartbeat | undefined,
    nowMs: number,
  ): EndpointPresenceView {
    const priorityRank = CONTINUITY_ENDPOINT_PRIORITY[endpoint];
    if (!hb) {
      return {
        endpoint,
        priorityRank,
        active: false,
        fresh: false,
        eligible: false,
        lastSeenMs: null,
        ageMs: null,
        reason: "no_heartbeat",
      };
    }
    const ageMs = Math.max(0, nowMs - hb.lastSeenMs);
    const fresh = this.isFresh(hb.lastSeenMs, nowMs);
    let eligible = false;
    let reason: string;

    if (!fresh) {
      reason = "stale_heartbeat";
    } else if (!hb.active) {
      reason = "inactive";
    } else if (endpoint === "desktop") {
      if (hb.suspended === true) {
        reason = "desktop_suspended";
      } else if (hb.screenLocked === true) {
        reason = "desktop_locked";
      } else if ((hb.idleSeconds ?? 0) >= this.desktopAwayIdleSeconds) {
        reason = "desktop_idle_away";
      } else {
        eligible = true;
        reason = "active_desktop_input";
      }
    } else if (endpoint === "phone") {
      if (hb.unlocked !== true) {
        reason = "phone_locked";
      } else {
        eligible = true;
        reason = "unlocked_phone";
      }
    } else if (endpoint === "xr_hud") {
      if (hb.glassesWorn !== true) {
        reason = "xr_glasses_removed";
      } else {
        eligible = true;
        reason = "worn_xr_hud";
      }
    } else if (endpoint === "watch") {
      if (hb.wristOn !== true) {
        reason = "watch_off_wrist";
      } else {
        eligible = true;
        reason = "wrist_on_watch";
      }
    } else {
      eligible = true;
      reason = "last_heard_room_voice_pe";
    }

    return {
      endpoint,
      priorityRank,
      active: hb.active,
      fresh,
      eligible,
      lastSeenMs: hb.lastSeenMs,
      ageMs,
      ...(hb.screenLocked !== undefined ? { screenLocked: hb.screenLocked } : {}),
      ...(hb.suspended !== undefined ? { suspended: hb.suspended } : {}),
      ...(hb.idleSeconds !== undefined ? { idleSeconds: hb.idleSeconds } : {}),
      ...(hb.unlocked !== undefined ? { unlocked: hb.unlocked } : {}),
      ...(hb.wristOn !== undefined ? { wristOn: hb.wristOn } : {}),
      ...(hb.glassesWorn !== undefined ? { glassesWorn: hb.glassesWorn } : {}),
      ...(hb.roomId ? { roomId: hb.roomId } : {}),
      ...(hb.satelliteId ? { satelliteId: hb.satelliteId } : {}),
      ...(hb.deviceId ? { deviceId: hb.deviceId } : {}),
      ...(hb.deviceName ? { deviceName: hb.deviceName } : {}),
      reason,
    };
  }

  private pickFreshestRoomHeartbeat(nowMs: number): EndpointPresenceHeartbeat | undefined {
    const candidates = [...this.roomSatellites.values()];
    if (candidates.length === 0) return this.heartbeats.get("room_voice_pe");
    // Sort: eligible (fresh & active) first, then freshest lastSeenMs, then deterministic satelliteId/roomId tie-break.
    candidates.sort((a, b) => {
      const aElig = a.active && this.isFresh(a.lastSeenMs, nowMs) ? 1 : 0;
      const bElig = b.active && this.isFresh(b.lastSeenMs, nowMs) ? 1 : 0;
      if (aElig !== bElig) return bElig - aElig;
      if (a.lastSeenMs !== b.lastSeenMs) return b.lastSeenMs - a.lastSeenMs;
      const aKey = `${a.satelliteId ?? ""}|${a.roomId ?? ""}`;
      const bKey = `${b.satelliteId ?? ""}|${b.roomId ?? ""}`;
      return aKey.localeCompare(bKey);
    });
    return candidates[0];
  }

  /** Records a presence heartbeat for one of the 4 endpoints and returns the updated active endpoint resolution. */
  recordPresence(
    heartbeat: Omit<EndpointPresenceHeartbeat, "lastSeenMs"> & { lastSeenMs?: number },
  ): ActiveEndpointResolution {
    const nowMs = this.now();
    const rawSeen =
      typeof heartbeat.lastSeenMs === "number" && Number.isFinite(heartbeat.lastSeenMs)
        ? Math.min(heartbeat.lastSeenMs, nowMs + 5_000)
        : nowMs;
    const normalized: EndpointPresenceHeartbeat = {
      endpoint: heartbeat.endpoint,
      active: heartbeat.active === true,
      lastSeenMs: Math.trunc(rawSeen),
      ...(heartbeat.screenLocked !== undefined ? { screenLocked: heartbeat.screenLocked === true } : {}),
      ...(heartbeat.suspended !== undefined ? { suspended: heartbeat.suspended === true } : {}),
      ...(typeof heartbeat.idleSeconds === "number" && Number.isFinite(heartbeat.idleSeconds)
        ? { idleSeconds: Math.max(0, Math.trunc(heartbeat.idleSeconds)) }
        : {}),
      ...(heartbeat.unlocked !== undefined ? { unlocked: heartbeat.unlocked === true } : {}),
      ...(heartbeat.wristOn !== undefined ? { wristOn: heartbeat.wristOn === true } : {}),
      ...(heartbeat.glassesWorn !== undefined ? { glassesWorn: heartbeat.glassesWorn === true } : {}),
      ...(typeof heartbeat.roomId === "string" && heartbeat.roomId.trim()
        ? { roomId: heartbeat.roomId.trim().slice(0, 64) }
        : {}),
      ...(typeof heartbeat.satelliteId === "string" && heartbeat.satelliteId.trim()
        ? { satelliteId: heartbeat.satelliteId.trim().slice(0, 64) }
        : {}),
      ...(typeof heartbeat.deviceId === "string" && heartbeat.deviceId.trim()
        ? { deviceId: heartbeat.deviceId.trim().slice(0, 96) }
        : {}),
      ...(typeof heartbeat.deviceName === "string" && heartbeat.deviceName.trim()
        ? { deviceName: heartbeat.deviceName.trim().slice(0, 64) }
        : {}),
    };

    if (normalized.endpoint === "room_voice_pe") {
      const satKey = normalized.satelliteId ?? normalized.roomId ?? "default";
      this.roomSatellites.set(satKey, normalized);
      if (this.roomSatellites.size > 32) {
        const oldest = this.roomSatellites.keys().next().value;
        if (oldest) this.roomSatellites.delete(oldest);
      }
      const freshestRoom = this.pickFreshestRoomHeartbeat(nowMs);
      if (freshestRoom) this.heartbeats.set("room_voice_pe", freshestRoom);
    } else {
      this.heartbeats.set(normalized.endpoint, normalized);
    }

    const prev = this.lastResolvedEndpoint;
    const resolved = this.resolveActiveEndpoint(nowMs);
    if (prev !== resolved.endpoint) {
      this.epoch += 1;
      this.lastResolvedEndpoint = resolved.endpoint;
      this.emit({
        type: "presence_changed",
        activeEndpoint: resolved.endpoint,
        previousEndpoint: prev,
        epoch: this.epoch,
        atMs: nowMs,
      });
      return { ...resolved, epoch: this.epoch };
    }
    return resolved;
  }

  /**
   * Resolves the single highest-priority fresh & eligible endpoint using explicit tie-breaking:
   *   `active desktop input` -> `unlocked phone` -> `wrist-on Wear OS` -> `last-heard Wyoming room satellite`.
   */
  resolveActiveEndpoint(nowMs = this.now()): ActiveEndpointResolution {
    const roomHb = this.pickFreshestRoomHeartbeat(nowMs);
    const orderedCandidates: {
      endpoint: ContinuityEndpoint;
      hb: EndpointPresenceHeartbeat | undefined;
      view: EndpointPresenceView;
    }[] = CONTINUITY_ENDPOINTS.map((endpoint) => {
      const hb = endpoint === "room_voice_pe" ? roomHb : this.heartbeats.get(endpoint);
      return { endpoint, hb, view: this.evaluateEndpoint(endpoint, hb, nowMs) };
    });

    const eligible = orderedCandidates
      .filter((entry) => entry.view.eligible)
      .sort((a, b) => {
        if (a.view.priorityRank !== b.view.priorityRank) {
          return a.view.priorityRank - b.view.priorityRank;
        }
        const aSeen = a.hb?.lastSeenMs ?? 0;
        const bSeen = b.hb?.lastSeenMs ?? 0;
        if (aSeen !== bSeen) return bSeen - aSeen;
        return a.endpoint.localeCompare(b.endpoint);
      });

    const winner = eligible[0];
    if (winner && winner.hb) {
      return {
        endpoint: winner.endpoint,
        reason: winner.view.reason,
        heartbeat: winner.hb,
        ...(winner.hb.roomId ? { roomId: winner.hb.roomId } : {}),
        ...(winner.hb.satelliteId ? { satelliteId: winner.hb.satelliteId } : {}),
        ...(winner.hb.deviceId ? { deviceId: winner.hb.deviceId } : {}),
        fallbackUsed: false,
        epoch: this.epoch,
      };
    }

    const desktopHb = this.heartbeats.get("desktop") ?? null;
    return {
      endpoint: "desktop",
      reason: "fallback_desktop_local",
      heartbeat: desktopHb,
      fallbackUsed: true,
      epoch: this.epoch,
    };
  }

  private pruneExpiredLeases(nowMs: number): void {
    for (const [id, lease] of this.leases) {
      if (!lease.dismissed && lease.expiresAtMs <= nowMs) {
        this.leases.delete(id);
        this.leasePayloads.delete(id);
      }
    }
  }

  /**
   * Issues a single exclusive delivery lease for `notificationId` to the winning endpoint.
   * Guarantees `0` duplicate alerts (re-issuing an already-leased or dismissed ID never re-delivers)
   * and enforces fail-closed `evaluateHandoffPrivacy()` + Watch/Room non-prose redaction.
   */
  issueLease(input: IssueNotificationLeaseInput): IssueNotificationLeaseResult {
    const nowMs = input.nowMs ?? this.now();
    this.pruneExpiredLeases(nowMs);
    const notificationId = input.notificationId.trim();
    if (!notificationId || notificationId.length > 128) {
      return {
        ok: false,
        delivered: false,
        duplicate: false,
        dismissed: false,
        lease: null,
        payload: null,
        reason: "invalid_notification_id",
      };
    }

    if (this.dismissedIds.has(notificationId)) {
      return {
        ok: false,
        delivered: false,
        duplicate: false,
        dismissed: true,
        lease: this.leases.get(notificationId) ?? null,
        payload: null,
        reason: "already_dismissed",
      };
    }

    const existing = this.leases.get(notificationId);
    if (existing && !existing.dismissed && existing.expiresAtMs > nowMs) {
      return {
        ok: true,
        delivered: false,
        duplicate: true,
        dismissed: false,
        lease: existing,
        payload: null,
        reason: "already_leased",
      };
    }

    const privacy = input.privacy ? evaluateHandoffPrivacy(input.privacy) : { blocked: false, reasons: [] };
    const resolved = this.resolveActiveEndpoint(nowMs);
    const targetEndpoint: ContinuityEndpoint = privacy.blocked ? "desktop" : resolved.endpoint;
    const payloadMode: NotificationLeasePayloadMode =
      targetEndpoint === "watch"
        ? "card_minimal"
        : targetEndpoint === "room_voice_pe"
          ? "tone_minimal"
          : targetEndpoint === "xr_hud"
            ? "hud_glance"
            : "full";

    this.epoch += 1;
    const ttlMs = Math.max(1_000, Math.trunc(input.leaseTtlMs ?? this.leaseTtlMs));
    const lease: NotificationLease = {
      leaseId: `lease_${randomBytes(10).toString("base64url")}`,
      notificationId,
      targetEndpoint,
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
      epoch: this.epoch,
      privacyConstrainedToDesktop: privacy.blocked,
      privacyReasons: privacy.reasons,
      payloadMode,
      ...(!privacy.blocked && resolved.roomId ? { roomId: resolved.roomId } : {}),
      ...(!privacy.blocked && resolved.satelliteId ? { satelliteId: resolved.satelliteId } : {}),
      ...(!privacy.blocked && resolved.deviceId ? { deviceId: resolved.deviceId } : {}),
      dismissed: false,
    };

    const payload = buildEndpointNotificationPayload(lease, input);
    if (this.leases.size >= MAX_ACTIVE_LEASES) {
      const oldest = this.leases.keys().next().value;
      if (oldest) {
        this.leases.delete(oldest);
        this.leasePayloads.delete(oldest);
      }
    }
    this.leases.set(notificationId, lease);
    this.leasePayloads.set(notificationId, input);
    this.emit({ type: "lease_issued", lease, payload });

    return {
      ok: true,
      delivered: true,
      duplicate: false,
      dismissed: false,
      lease,
      payload,
      reason: privacy.blocked ? "privacy_desktop_only" : resolved.reason,
    };
  }

  /**
   * Dismisses `notificationId` from `byEndpoint` and immediately broadcasts revocation
   * to all other connected endpoints so alerts clear synchronously across Desktop/Phone/Watch/Room.
   */
  dismissNotification(
    notificationId: string,
    byEndpoint: ContinuityEndpoint,
    nowMs = this.now(),
  ): NotificationDismissalEvent {
    const cleanId = notificationId.trim().slice(0, 128);
    this.epoch += 1;
    const existing = this.leases.get(cleanId);
    if (existing) {
      this.leases.set(cleanId, {
        ...existing,
        dismissed: true,
        dismissedBy: byEndpoint,
        dismissedAtMs: nowMs,
        epoch: this.epoch,
      });
    }
    this.leasePayloads.delete(cleanId);
    if (this.dismissedIds.size >= MAX_DISMISSED_IDS) {
      const oldest = this.dismissedIds.keys().next().value;
      if (oldest) this.dismissedIds.delete(oldest);
    }
    this.dismissedIds.set(cleanId, nowMs);

    const event: NotificationDismissalEvent = {
      type: "notification_dismissed",
      notificationId: cleanId,
      leaseId: existing?.leaseId ?? null,
      dismissedBy: byEndpoint,
      targetEndpoints: CONTINUITY_ENDPOINTS.filter((ep) => ep !== byEndpoint),
      epoch: this.epoch,
      dismissedAtMs: nowMs,
    };
    this.recentDismissals.push(event);
    if (this.recentDismissals.length > MAX_RECENT_DISMISSALS) {
      this.recentDismissals.splice(0, this.recentDismissals.length - MAX_RECENT_DISMISSALS);
    }
    this.emit(event);
    return event;
  }

  /**
   * Desktop `powerMonitor` suspend / lock hook: yields desktop's active presence & revokes
   * desktop leases cleanly (optionally handing off non-private pending alerts to the next
   * unlocked Phone/Watch/Room endpoint in a strictly higher epoch with `0` duplicate holders).
   */
  onDesktopSuspend(options?: {
    nowMs?: number;
    reason?: string;
    handoffActiveDesktopLeases?: boolean;
  }): {
    activeEndpoint: ContinuityEndpoint;
    revokedDesktopLeaseIds: string[];
    handedOffLeases: NotificationLease[];
    epoch: number;
  } {
    const nowMs = options?.nowMs ?? this.now();
    this.pruneExpiredLeases(nowMs);
    const prevDesktop = this.heartbeats.get("desktop");
    const resolution = this.recordPresence({
      endpoint: "desktop",
      active: false,
      suspended: true,
      screenLocked: true,
      idleSeconds: prevDesktop?.idleSeconds ?? this.desktopAwayIdleSeconds,
      lastSeenMs: nowMs,
    });

    const revokedDesktopLeaseIds: string[] = [];
    const handedOffLeases: NotificationLease[] = [];

    for (const [id, lease] of [...this.leases.entries()]) {
      if (lease.dismissed || lease.targetEndpoint !== "desktop") continue;
      if (lease.privacyConstrainedToDesktop) continue;
      if (resolution.endpoint === "desktop") continue;

      // Always revoke desktop's exclusive hold FIRST before handing off to another endpoint.
      this.epoch += 1;
      revokedDesktopLeaseIds.push(lease.leaseId);
      this.emit({
        type: "lease_revoked",
        notificationId: id,
        leaseId: lease.leaseId,
        endpoint: "desktop",
        reason: options?.reason ?? "desktop_suspend",
        epoch: this.epoch,
        atMs: nowMs,
      });

      if (options?.handoffActiveDesktopLeases === true) {
        const storedInput = this.leasePayloads.get(id);
        const nextMode: NotificationLeasePayloadMode =
          resolution.endpoint === "watch"
            ? "card_minimal"
            : resolution.endpoint === "room_voice_pe"
              ? "tone_minimal"
              : resolution.endpoint === "xr_hud"
                ? "hud_glance"
                : "full";
        const nextLease: NotificationLease = {
          ...lease,
          leaseId: `lease_${randomBytes(10).toString("base64url")}`,
          targetEndpoint: resolution.endpoint,
          issuedAtMs: nowMs,
          expiresAtMs: Math.max(lease.expiresAtMs, nowMs + this.leaseTtlMs),
          epoch: this.epoch,
          payloadMode: nextMode,
          ...(resolution.roomId ? { roomId: resolution.roomId } : {}),
          ...(resolution.satelliteId ? { satelliteId: resolution.satelliteId } : {}),
          ...(resolution.deviceId ? { deviceId: resolution.deviceId } : {}),
        };
        this.leases.set(id, nextLease);
        handedOffLeases.push(nextLease);
        const payload = buildEndpointNotificationPayload(
          nextLease,
          storedInput ?? {
            notificationId: id,
            category: "system",
            urgency: "timely",
            title: "Astra alert",
          },
        );
        this.emit({ type: "lease_issued", lease: nextLease, payload });
      } else {
        this.leases.delete(id);
        this.leasePayloads.delete(id);
      }
    }

    return {
      activeEndpoint: resolution.endpoint,
      revokedDesktopLeaseIds,
      handedOffLeases,
      epoch: this.epoch,
    };
  }

  /** Desktop `powerMonitor` resume / unlock hook: reclaims desktop presence cleanly without re-firing alerts. */
  onDesktopResume(options?: { nowMs?: number }): {
    activeEndpoint: ContinuityEndpoint;
    epoch: number;
  } {
    const nowMs = options?.nowMs ?? this.now();
    this.pruneExpiredLeases(nowMs);
    const resolution = this.recordPresence({
      endpoint: "desktop",
      active: true,
      suspended: false,
      screenLocked: false,
      idleSeconds: 0,
      lastSeenMs: nowMs,
    });
    return {
      activeEndpoint: resolution.endpoint,
      epoch: this.epoch,
    };
  }

  getLease(notificationId: string): NotificationLease | null {
    return this.leases.get(notificationId.trim()) ?? null;
  }

  isDismissed(notificationId: string): boolean {
    return this.dismissedIds.has(notificationId.trim());
  }

  /** Returns a UI- and API-safe snapshot of all 4 endpoints, active leases, room status, and recent dismissals. */
  snapshot(nowMs = this.now()): FourDeviceContinuitySnapshot {
    this.pruneExpiredLeases(nowMs);
    const resolved = this.resolveActiveEndpoint(nowMs);
    const roomHb = this.pickFreshestRoomHeartbeat(nowMs);
    const endpoints: EndpointPresenceView[] = CONTINUITY_ENDPOINTS.map((endpoint) => {
      const hb = endpoint === "room_voice_pe" ? roomHb : this.heartbeats.get(endpoint);
      return this.evaluateEndpoint(endpoint, hb, nowMs);
    });
    const activeLeases = [...this.leases.values()].filter(
      (lease) => !lease.dismissed && lease.expiresAtMs > nowMs,
    );
    return {
      activeEndpoint: resolved.endpoint,
      activeReason: resolved.reason,
      epoch: this.epoch,
      stalenessTtlMs: this.stalenessTtlMs,
      leaseTtlMs: this.leaseTtlMs,
      activeRoom:
        roomHb && roomHb.active
          ? {
              roomId: roomHb.roomId ?? "default",
              satelliteId: roomHb.satelliteId ?? roomHb.roomId ?? "voice-pe",
              lastSeenMs: roomHb.lastSeenMs,
              fresh: this.isFresh(roomHb.lastSeenMs, nowMs),
            }
          : null,
      endpoints,
      activeLeases,
      dismissedCount: this.dismissedIds.size,
      recentDismissals: [...this.recentDismissals],
    };
  }
}
