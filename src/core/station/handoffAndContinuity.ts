import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import {
  evaluateHandoffPrivacy,
  HandoffBlockedError,
  redactDataImageUris,
  scrubHandoffText,
  type ContinuityEndpoint,
} from "../continuity.ts";
import type { HandoffContinuityManager } from "../handoffContinuity.ts";
import { withoutSecrets } from "../secrets.ts";
import type { StationAccount } from "../stationAccount.ts";
import {
  CONTINUITY_STREAM_PATH,
  CONTINUITY_WS_PROTOCOL,
  DESKTOP_ENDPOINT_LOCAL_ONLY_CODE,
  isRemoteContinuityEndpoint,
  type ContinuityUpgradeAuthResult,
  type StationContinuityHub,
} from "../stationContinuityWs.ts";
import {
  COMPANION_CAPABILITIES,
  COMPANION_PROTOCOL_VERSION,
  MIN_COMPANION_PROTOCOL_VERSION,
  VOICE_WS_PROTOCOL,
  VOICE_WS_TICKET_PREFIX,
  type VoiceStreamTurnContext,
  type VoiceStreamTurnResult,
  type VoiceUpgradeAuthResult,
} from "../stationVoiceStream.ts";
import { decodeOpusFramesTo16kMono } from "../voiceWav.ts";
import {
  enforceMinCompanionProtocolVersion,
  field,
  isAllowedClient,
  namesAnAddress,
  plainAddress,
  publicView,
  readJson,
  Refusal,
  sendJson,
  verifyDeviceClientCert,
  type Tally,
} from "./httpShared.ts";
import {
  MAX_REPLY_KEPT_CHARS,
  MAX_SAY_CHARS,
  MAX_VOICE_TICKETS,
  NO_ACCOUNT,
  NOT_PAIRED,
  SIGN_IN_FIRST,
  TOO_MANY_TRIES,
  VOICE_TICKET_MS,
  type StationDeps,
  type StationEvent,
  type StoredDevice,
  type VoiceTicketEntry,
} from "./types.ts";

export interface HandoffContinuityHost {
  readonly deps: StationDeps;
  readonly account: StationAccount;
  readonly continuityHub: StationContinuityHub;
  readonly failedAuth: Tally;
  readonly voiceTickets: Map<string, VoiceTicketEntry>;
  getHandoffContinuity(): HandoffContinuityManager;
  getStoredDevices(): StoredDevice[];
  now(): number;
  isHandsOff(): boolean;
  isOwnerDevice(device: StoredDevice): boolean;
  requireOwnerRole(device: StoredDevice): void;
  requireSession(request: IncomingMessage, device: StoredDevice, isUse?: boolean): string;
  requireFreshAuth(request: IncomingMessage, device: StoredDevice): void;
  authenticate(request: IncomingMessage, address: string): StoredDevice;
  markSeen(device: StoredDevice, now: number): void;
  broadcast(event: StationEvent): void;
  broadcastToTarget(event: StationEvent, targetDeviceId?: string, ownerOnly?: boolean): void;
}

export function handleHandoffPendingRoute(
  host: Pick<HandoffContinuityHost, "getHandoffContinuity">,
  response: ServerResponse,
): void {
  const tickets = host.getHandoffContinuity().pendingFor("mobile");
  sendJson(response, 200, {
    ok: true,
    pending: tickets[0] ?? null,
    tickets,
  });
}

export function handleHandoffThreadRoute(
  host: Pick<HandoffContinuityHost, "deps" | "getHandoffContinuity">,
  response: ServerResponse,
): void {
  const snap = host.getHandoffContinuity().getThreadSnapshot();
  if (!snap.ok) {
    throw new Refusal(
      403,
      "Handoff thread blocked: session contains local-only or tainted context.",
      null,
      { ok: false, blocked: true, reason: "local-only-or-tainted-session" },
    );
  }
  sendJson(response, 200, {
    ok: true,
    turns: snap.turns,
    pinnedMission: snap.pinnedMission ?? host.deps.pinnedMission?.current() ?? null,
    pendingHandoff: snap.pendingHandoff,
  });
}

export async function handleHandoffRoute(
  host: HandoffContinuityHost,
  request: IncomingMessage,
  response: ServerResponse,
  device: StoredDevice,
): Promise<void> {
  host.requireOwnerRole(device);
  const handoffContinuity = host.getHandoffContinuity();
  const body = await readJson(request);
  const bodyObj =
    typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  const action = field(body, "action");

  if (action === "create") {
    const rawFrom = field(body, "from");
    const rawTo = field(body, "to");
    const from = rawFrom === "mobile" ? "mobile" : "desktop";
    const to = rawTo === "desktop" ? "desktop" : "mobile";
    const rawSummary = field(body, "summary");
    const summary = typeof rawSummary === "string" ? scrubHandoffText(rawSummary).trim() : "";
    const rawTitle = field(body, "title");
    const title =
      typeof rawTitle === "string" && rawTitle.trim()
        ? scrubHandoffText(rawTitle).trim()
        : undefined;
    const rawMission = field(body, "missionId");
    const missionId =
      typeof rawMission === "string" && rawMission.trim()
        ? scrubHandoffText(rawMission).trim()
        : undefined;
    const rawMissionTitle = field(body, "missionTitle");
    const activePinned = host.deps.pinnedMission?.current() ?? null;
    const missionTitle =
      typeof rawMissionTitle === "string" && rawMissionTitle.trim()
        ? scrubHandoffText(rawMissionTitle).trim()
        : activePinned?.title;
    const allowMinimal = field(body, "allowMinimalPinnedMissionOnly") === true;
    const isPrivacyBlocked =
      handoffContinuity.isSessionBlocked().blocked || evaluateHandoffPrivacy(bodyObj).blocked;

    if (isPrivacyBlocked) {
      // Fail closed on tainted/local-only sessions: NEVER accept caller-supplied title,
      // missionTitle, missionId, or summary. Only the server-authoritative pinned mission
      // may be emitted when `allowMinimalPinnedMissionOnly === true`.
      const authoritativeTitle = activePinned?.title
        ? scrubHandoffText(activePinned.title).trim()
        : "";
      if (!allowMinimal || !authoritativeTitle) {
        throw new Refusal(
          403,
          "Handoff blocked: session contains local-only or tainted context.",
          null,
          { ok: false, blocked: true, reason: "local-only-or-tainted-session" },
        );
      }
      try {
        const ticket = handoffContinuity.createHandoff({
          from,
          to,
          summary: "",
          title: "Continue with Astra",
          ...(activePinned?.id ? { missionId: scrubHandoffText(activePinned.id).trim() } : {}),
          missionTitle: authoritativeTitle,
          sessionReadLocalOnly: true,
          tainted: true,
          allowMinimalPinnedMissionOnly: true,
        });
        const safeTicket = {
          ...ticket,
          summary: scrubHandoffText(ticket.summary),
          title: "Continue with Astra",
          ...(ticket.missionId ? { missionId: scrubHandoffText(ticket.missionId) } : {}),
          ...(ticket.missionTitle ? { missionTitle: scrubHandoffText(ticket.missionTitle) } : {}),
        };
        sendJson(response, 201, {
          ok: true,
          ticket: safeTicket,
          ticketId: safeTicket.id,
        });
        return;
      } catch (error) {
        if (error instanceof HandoffBlockedError) {
          throw new Refusal(403, error.message, null, {
            ok: false,
            blocked: true,
            reason: "local-only-or-tainted-session",
          });
        }
        throw new Refusal(
          400,
          scrubHandoffText(error instanceof Error ? error.message : String(error)),
        );
      }
    }

    if (!summary) {
      throw new Refusal(400, "Handoff summary is required.");
    }

    try {
      const ticket = handoffContinuity.createHandoff({
        ...bodyObj,
        from,
        to,
        summary,
        ...(title ? { title } : {}),
        ...(missionId ? { missionId } : activePinned?.id ? { missionId: activePinned.id } : {}),
        ...(missionTitle ? { missionTitle } : {}),
      });
      const safeTicket = {
        ...ticket,
        summary: scrubHandoffText(ticket.summary),
        ...(ticket.title ? { title: scrubHandoffText(ticket.title) } : {}),
        ...(ticket.missionId ? { missionId: scrubHandoffText(ticket.missionId) } : {}),
        ...(ticket.missionTitle ? { missionTitle: scrubHandoffText(ticket.missionTitle) } : {}),
      };
      sendJson(response, 201, {
        ok: true,
        ticket: safeTicket,
        ticketId: safeTicket.id,
      });
      return;
    } catch (error) {
      if (error instanceof Refusal) throw error;
      if (error instanceof HandoffBlockedError) {
        throw new Refusal(403, error.message, null, {
          ok: false,
          blocked: true,
          reason: "local-only-or-tainted-session",
        });
      }
      throw new Refusal(
        400,
        scrubHandoffText(error instanceof Error ? error.message : String(error)),
      );
    }
  }

  if (action === "claim") {
    const ticketId =
      typeof field(body, "ticketId") === "string" ? String(field(body, "ticketId")).trim() : "";
    const endpoint = field(body, "endpoint");
    if (!ticketId || (endpoint !== "desktop" && endpoint !== "mobile")) {
      throw new Refusal(400, "Give a valid ticketId and claiming endpoint (desktop or mobile).");
    }
    let claimed: ReturnType<HandoffContinuityManager["claimHandoff"]>;
    try {
      claimed = handoffContinuity.claimHandoff(ticketId, endpoint);
    } catch (error) {
      if (error instanceof HandoffBlockedError) {
        throw new Refusal(403, error.message, null, {
          ok: false,
          blocked: true,
          reason: "local-only-or-tainted-session",
        });
      }
      throw error;
    }
    if (!claimed) {
      throw new Refusal(409, "Handoff ticket is missing, expired, or already claimed.");
    }
    const { ticket } = claimed;
    const safeTicket = {
      ...ticket,
      summary: scrubHandoffText(ticket.summary),
      ...(ticket.title ? { title: scrubHandoffText(ticket.title) } : {}),
      ...(ticket.missionId ? { missionId: scrubHandoffText(ticket.missionId) } : {}),
      ...(ticket.missionTitle ? { missionTitle: scrubHandoffText(ticket.missionTitle) } : {}),
    };
    sendJson(response, 200, {
      ok: true,
      ticket: safeTicket,
      pinnedMission: claimed.pinnedMission ?? host.deps.pinnedMission?.current() ?? null,
      thread: claimed.thread,
    });
    return;
  }

  throw new Refusal(400, 'Handoff action must be "create" or "claim".');
}

export function issueVoiceTicketRoute(
  host: Pick<HandoffContinuityHost, "voiceTickets" | "now">,
  response: ServerResponse,
  device: StoredDevice,
  session: string,
): void {
  const now = host.now();
  for (const [key, entry] of host.voiceTickets) {
    if (entry.expiresAt <= now) host.voiceTickets.delete(key);
  }
  while (host.voiceTickets.size >= MAX_VOICE_TICKETS) {
    const oldest = host.voiceTickets.keys().next().value;
    if (oldest) host.voiceTickets.delete(oldest);
    else break;
  }
  const ticket = randomBytes(24).toString("base64url");
  const expiresAt = now + VOICE_TICKET_MS;
  host.voiceTickets.set(ticket, { deviceId: device.id, session, expiresAt });
  sendJson(response, 200, {
    ok: true,
    ticket,
    expiresAt,
    protocol: VOICE_WS_PROTOCOL,
    protocolVersion: COMPANION_PROTOCOL_VERSION,
    minCompanionProtocolVersion: MIN_COMPANION_PROTOCOL_VERSION,
    capabilities: [...COMPANION_CAPABILITIES],
  });
}

export function authenticateVoiceUpgrade(
  host: HandoffContinuityHost,
  request: IncomingMessage,
  socket: Duplex,
): VoiceUpgradeAuthResult {
  const caller = request.socket.remoteAddress;
  if (!isAllowedClient(caller)) {
    return {
      ok: false,
      status: 403,
      body: { error: "Only local or private mesh clients are allowed." },
    };
  }
  if (!namesAnAddress(request.headers.host)) {
    return {
      ok: false,
      status: 421,
      body: { error: "Reach her by the address shown on the PC." },
    };
  }
  const address = plainAddress(caller ?? "");
  const now = host.now();

  const offeredProtocols = String(request.headers["sec-websocket-protocol"] ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const negotiatedProtocol = offeredProtocols.includes(VOICE_WS_PROTOCOL)
    ? VOICE_WS_PROTOCOL
    : undefined;

  try {
    enforceMinCompanionProtocolVersion(request);
    let device: StoredDevice;
    let session: string;

    if (
      typeof request.headers.authorization === "string" &&
      request.headers.authorization.trim()
    ) {
      device = host.authenticate(request, address);
      session = host.requireSession(request, device, false);
    } else {
      const ticketProto = offeredProtocols.find((p) => p.startsWith(VOICE_WS_TICKET_PREFIX));
      const rawTicket = ticketProto ? ticketProto.slice(VOICE_WS_TICKET_PREFIX.length).trim() : "";
      if (host.failedAuth.over(address, now)) {
        throw new Refusal(429, TOO_MANY_TRIES);
      }
      const entry = rawTicket ? host.voiceTickets.get(rawTicket) : undefined;
      if (rawTicket) host.voiceTickets.delete(rawTicket);
      if (!entry || entry.expiresAt <= now) {
        host.failedAuth.add(address, now);
        throw new Refusal(401, NOT_PAIRED);
      }
      const found = host.getStoredDevices().find((candidate) => candidate.id === entry.deviceId);
      if (!found) {
        host.failedAuth.add(address, now);
        throw new Refusal(401, NOT_PAIRED);
      }
      // Always re-verify real TLS peer certificate pin on the live upgraded TLSSocket.
      verifyDeviceClientCert(socket, found, address, now, host.failedAuth);
      if (!host.account.exists) throw new Refusal(403, NO_ACCOUNT, "account");
      if (!host.account.alive(found.id, entry.session)) {
        throw new Refusal(401, SIGN_IN_FIRST, "sign-in");
      }
      host.markSeen(found, now);
      device = found;
      session = entry.session;
    }

    if (host.isHandsOff()) {
      return { ok: false, status: 403, body: { error: "hands-off" } };
    }
    // Strictly owner-only: reject household members BEFORE sending 101 Switching Protocols.
    if (!host.isOwnerDevice(device)) {
      return {
        ok: false,
        status: 403,
        body: { error: "Only the machine owner may open a voice stream." },
      };
    }
    const ownerKey = device.userId ? `user:${device.userId}` : "owner";
    return {
      ok: true,
      device: publicView(device),
      ownerKey,
      session,
      ...(negotiatedProtocol ? { negotiatedProtocol } : {}),
    };
  } catch (error) {
    if (error instanceof Refusal) {
      return {
        ok: false,
        status: error.status,
        body: {
          ...(error.extra ?? {}),
          error: error.message,
          ...(error.need ? { need: error.need } : {}),
        },
      };
    }
    return { ok: false, status: 500, body: { error: "Voice stream upgrade failed." } };
  }
}

export function authenticateContinuityUpgrade(
  host: HandoffContinuityHost,
  request: IncomingMessage,
): ContinuityUpgradeAuthResult {
  const caller = request.socket.remoteAddress;
  if (!isAllowedClient(caller)) {
    return {
      ok: false,
      status: 403,
      body: { error: "Only local or private mesh clients are allowed." },
    };
  }
  if (!namesAnAddress(request.headers.host)) {
    return {
      ok: false,
      status: 421,
      body: { error: "Reach her by the address shown on the PC." },
    };
  }
  const address = plainAddress(caller ?? "");
  const offeredProtocols = String(request.headers["sec-websocket-protocol"] ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const negotiatedProtocol = offeredProtocols.includes(CONTINUITY_WS_PROTOCOL)
    ? CONTINUITY_WS_PROTOCOL
    : undefined;

  try {
    const device = host.authenticate(request, address);
    const session = host.requireSession(request, device, false);
    if (!host.isOwnerDevice(device)) {
      return {
        ok: false,
        status: 403,
        body: { error: "Only the machine owner may open a continuity stream." },
      };
    }
    const parsedUrl = new URL(request.url ?? CONTINUITY_STREAM_PATH, "https://local");
    const rawEndpoint = String(
      request.headers["x-astra-endpoint"] ?? parsedUrl.searchParams.get("endpoint") ?? "phone",
    )
      .trim()
      .toLowerCase();
    if (rawEndpoint === "desktop") {
      return {
        ok: false,
        status: 403,
        body: {
          ok: false,
          code: DESKTOP_ENDPOINT_LOCAL_ONLY_CODE,
          error: "Desktop continuity endpoint is strictly local-only.",
        },
      };
    }
    const endpoint: ContinuityEndpoint = isRemoteContinuityEndpoint(rawEndpoint)
      ? rawEndpoint
      : "phone";
    const roomId = String(
      request.headers["x-astra-room"] ?? parsedUrl.searchParams.get("roomId") ?? "",
    )
      .trim()
      .slice(0, 64);
    const satelliteId = String(
      request.headers["x-astra-satellite"] ?? parsedUrl.searchParams.get("satelliteId") ?? "",
    )
      .trim()
      .slice(0, 64);

    return {
      ok: true,
      device: publicView(device),
      endpoint,
      session,
      isOwner: true,
      ...(roomId ? { roomId } : {}),
      ...(satelliteId ? { satelliteId } : {}),
      ...(negotiatedProtocol ? { negotiatedProtocol } : {}),
    };
  } catch (error) {
    if (error instanceof Refusal) {
      return {
        ok: false,
        status: error.status,
        body: {
          ...(error.extra ?? {}),
          error: error.message,
          ...(error.need ? { need: error.need } : {}),
        },
      };
    }
    return { ok: false, status: 500, body: { error: "Continuity stream upgrade failed." } };
  }
}

export async function handleContinuityPresencePostRoute(
  host: Pick<HandoffContinuityHost, "continuityHub">,
  request: IncomingMessage,
  response: ServerResponse,
  device: StoredDevice,
): Promise<void> {
  const body = await readJson(request);
  const rawEndpoint = String(field(body, "endpoint") ?? "phone")
    .trim()
    .toLowerCase();
  if (rawEndpoint === "desktop") {
    throw new Refusal(403, "Desktop continuity presence is strictly local-only.", null, {
      ok: false,
      code: DESKTOP_ENDPOINT_LOCAL_ONLY_CODE,
    });
  }
  if (!isRemoteContinuityEndpoint(rawEndpoint)) {
    throw new Refusal(400, "endpoint must be phone, watch, room_voice_pe, or xr_hud.");
  }
  const active = field(body, "active") !== false;
  const unlocked = field(body, "unlocked");
  const wristOn = field(body, "wristOn");
  const glassesWorn = field(body, "glassesWorn");
  const screenLocked = field(body, "screenLocked");
  const suspended = field(body, "suspended");
  const idleSeconds = field(body, "idleSeconds");
  const roomId = field(body, "roomId");
  const satelliteId = field(body, "satelliteId");

  const resolved = host.continuityHub.leaseLedger.recordPresence({
    endpoint: rawEndpoint,
    active,
    deviceId: device.id,
    deviceName: device.name,
    ...(typeof unlocked === "boolean" ? { unlocked } : {}),
    ...(typeof wristOn === "boolean" ? { wristOn } : {}),
    ...(typeof glassesWorn === "boolean" ? { glassesWorn } : {}),
    ...(typeof screenLocked === "boolean" ? { screenLocked } : {}),
    ...(typeof suspended === "boolean" ? { suspended } : {}),
    ...(typeof idleSeconds === "number" ? { idleSeconds } : {}),
    ...(typeof roomId === "string" && roomId.trim() ? { roomId: roomId.trim().slice(0, 64) } : {}),
    ...(typeof satelliteId === "string" && satelliteId.trim()
      ? { satelliteId: satelliteId.trim().slice(0, 64) }
      : {}),
  });
  sendJson(response, 200, {
    ok: true,
    activeEndpoint: resolved.endpoint,
    reason: resolved.reason,
    epoch: resolved.epoch,
    snapshot: host.continuityHub.snapshot(),
  });
}

export async function handleContinuityDismissPostRoute(
  host: Pick<HandoffContinuityHost, "continuityHub" | "now">,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const body = await readJson(request);
  const notificationId = String(field(body, "notificationId") ?? field(body, "id") ?? "").trim();
  if (!notificationId || notificationId.length > 128) {
    throw new Refusal(400, "notificationId is required.");
  }
  const rawEp = String(field(body, "byEndpoint") ?? field(body, "endpoint") ?? "phone")
    .trim()
    .toLowerCase();
  if (rawEp === "desktop") {
    throw new Refusal(403, "Desktop continuity dismissal is strictly local-only.", null, {
      ok: false,
      code: DESKTOP_ENDPOINT_LOCAL_ONLY_CODE,
    });
  }
  const byEndpoint: ContinuityEndpoint = isRemoteContinuityEndpoint(rawEp) ? rawEp : "phone";
  const event = host.continuityHub.leaseLedger.dismissNotification(
    notificationId,
    byEndpoint,
    host.now(),
  );
  sendJson(response, 200, { ok: true, event });
}

export async function handleContinuityApproveChallengePostRoute(
  host: Pick<HandoffContinuityHost, "continuityHub" | "requireFreshAuth">,
  request: IncomingMessage,
  response: ServerResponse,
  device: StoredDevice,
): Promise<void> {
  host.requireFreshAuth(request, device);
  const body = await readJson(request);
  const id = String(
    field(body, "id") ?? field(body, "approvalId") ?? field(body, "actionId") ?? "",
  ).trim();
  if (!id || id.length > 128) {
    throw new Refusal(400, "approvalId or actionId is required.");
  }
  const rawAtt = field(body, "attestationType");
  const attestationType =
    rawAtt === "biometric" || rawAtt === "watch_tap" || rawAtt === "pin" || rawAtt === "xr_tap"
      ? rawAtt
      : "biometric";
  const rawEp = String(field(body, "endpoint") ?? "")
    .trim()
    .toLowerCase();
  const byEndpoint = isRemoteContinuityEndpoint(rawEp) ? rawEp : undefined;
  const result = host.continuityHub.mintApprovalChallenge({
    id,
    deviceId: device.id,
    attestationType,
    ...(byEndpoint ? { byEndpoint } : {}),
  });
  if (!result.ok) {
    throw new Refusal(result.status, result.error, null, {
      ok: false,
      code: result.code,
      reason: result.reason,
    });
  }
  sendJson(response, 200, result);
}

export async function handleContinuityApprovePostRoute(
  host: Pick<HandoffContinuityHost, "continuityHub" | "isOwnerDevice">,
  request: IncomingMessage,
  response: ServerResponse,
  device: StoredDevice,
): Promise<void> {
  const body = await readJson(request);
  const id = String(
    field(body, "id") ?? field(body, "approvalId") ?? field(body, "actionId") ?? "",
  ).trim();
  const rawAllow = field(body, "allow");
  const rawDecision = field(body, "decision");
  const allow =
    typeof rawAllow === "boolean"
      ? rawAllow
      : rawDecision === "approve"
        ? true
        : rawDecision === "deny"
          ? false
          : null;
  if (!id || id.length > 128 || allow === null) {
    throw new Refusal(400, "approvalId/actionId and boolean allow are required.");
  }
  const rawEp = String(field(body, "endpoint") ?? "")
    .trim()
    .toLowerCase();
  if (rawEp === "desktop") {
    throw new Refusal(403, "Desktop continuity endpoint is strictly local-only.", null, {
      ok: false,
      code: DESKTOP_ENDPOINT_LOCAL_ONLY_CODE,
    });
  }
  const byEndpoint: ContinuityEndpoint | undefined = isRemoteContinuityEndpoint(rawEp)
    ? rawEp
    : undefined;
  const result = host.continuityHub.verifyAndExecuteTokenApproval({
    id,
    allow,
    approvalToken: field(body, "approvalToken"),
    device: publicView(device),
    isOwner: host.isOwnerDevice(device),
    ...(byEndpoint ? { byEndpoint } : {}),
  });
  if (!result.ok) {
    throw new Refusal(result.status, result.error ?? "approval-rejected", null, {
      ok: false,
      code: result.code,
      reason: result.reason,
      approvalId: result.approvalId ?? id,
    });
  }
  sendJson(response, 200, result);
}

export async function handleContinuityGesturePostRoute(
  host: Pick<HandoffContinuityHost, "continuityHub" | "isOwnerDevice" | "requireFreshAuth">,
  request: IncomingMessage,
  response: ServerResponse,
  device: StoredDevice,
): Promise<void> {
  host.requireFreshAuth(request, device);
  const body = await readJson(request);
  const rawEp = String(field(body, "endpoint") ?? "xr_hud")
    .trim()
    .toLowerCase();
  if (rawEp === "desktop") {
    throw new Refusal(403, "Desktop continuity endpoint is strictly local-only.", null, {
      ok: false,
      code: DESKTOP_ENDPOINT_LOCAL_ONLY_CODE,
    });
  }
  if (rawEp === "phone" || rawEp === "watch") {
    throw new Refusal(
      403,
      "Ambient gestures are strictly restricted to paired xr_hud glasses.",
      null,
      {
        ok: false,
        code: "AMBIENT_ACTION_FORBIDDEN",
      },
    );
  }
  if (rawEp !== "xr_hud") {
    throw new Refusal(400, "Invalid continuity endpoint.", null, {
      ok: false,
      code: "INVALID_CONTINUITY_ENDPOINT",
    });
  }
  const endpoint: ContinuityEndpoint = "xr_hud";
  const gesturePayload =
    field(body, "gesture") && typeof field(body, "gesture") === "object"
      ? field(body, "gesture")
      : body;
  const result = host.continuityHub.handleAmbientGesture({
    device: publicView(device),
    isOwner: host.isOwnerDevice(device),
    endpoint,
    event: gesturePayload,
  });
  if (!result.ok) {
    throw new Refusal(result.status, result.code, null, {
      ok: false,
      code: result.code,
      reason: result.reason,
      cardId: result.cardId,
      sequence: result.sequence,
      pcOnlyBlockedCount: result.pcOnlyBlockedCount,
    });
  }
  sendJson(response, 200, result);
}

/**
 * Serves live 3D Room Digital Twin spatial object pins (`GET /api/room-twin/pins`) to paired
 * owner XR clients over DER-pinned `X25519MLKEM768` Station HTTPS.
 * Fail-closed: returns empty `pins: []` whenever vault is locked, twin is disabled, or tampered.
 */
export async function handleRoomTwinPinsGetRoute(
  host: Pick<HandoffContinuityHost, "deps">,
  _request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const provider = host.deps.roomTwinAr;
  if (!provider) {
    return sendJson(response, 200, { ok: true, pins: [] });
  }
  const pins = await provider.getSpatialObjectPins();
  sendJson(response, 200, { ok: true, pins });
}

function readFiniteNumber(obj: Record<string, unknown>, key: string): number {
  const raw = obj[key];
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new Refusal(400, `Field "${key}" must be a finite number.`, null, {
      ok: false,
      code: "INVALID_ANCHOR_TELEMETRY",
    });
  }
  return raw;
}

/**
 * Ingests tethered OpenXR Stereo AR 6DoF room-anchor telemetry (`POST /api/room-twin/anchor`)
 * from `XrStationClient.postStereoAnchorTelemetry` over pinned `X25519MLKEM768` HTTPS.
 * Strictly validates finite numbers and PQC TLS group fail-closed before updating `StereoArSessionController`.
 */
export async function handleRoomTwinAnchorPostRoute(
  host: Pick<HandoffContinuityHost, "deps">,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const body = await readJson(request);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Refusal(400, "Anchor telemetry payload must be a JSON object.", null, {
      ok: false,
      code: "INVALID_ANCHOR_TELEMETRY",
    });
  }
  const rec = body as Record<string, unknown>;
  const rawAnchorId = typeof rec["anchorId"] === "string" ? rec["anchorId"].trim() : "";
  if (!rawAnchorId || rawAnchorId.length > 80) {
    throw new Refusal(400, 'Field "anchorId" must be a non-empty string (<= 80 chars).', null, {
      ok: false,
      code: "INVALID_ANCHOR_TELEMETRY",
    });
  }
  if (typeof rec["locked"] !== "boolean") {
    throw new Refusal(400, 'Field "locked" must be a boolean.', null, {
      ok: false,
      code: "INVALID_ANCHOR_TELEMETRY",
    });
  }
  const currentDriftMeters = readFiniteNumber(rec, "currentDriftMeters");
  const maxObservedDriftMeters = readFiniteNumber(rec, "maxObservedDriftMeters");
  const relocalizationCount = readFiniteNumber(rec, "relocalizationCount");
  const stereoRenderHz = readFiniteNumber(rec, "stereoRenderHz");

  if (
    currentDriftMeters < 0 ||
    currentDriftMeters > 10 ||
    maxObservedDriftMeters < 0 ||
    maxObservedDriftMeters > 10 ||
    relocalizationCount < 0 ||
    stereoRenderHz <= 0 ||
    stereoRenderHz > 480
  ) {
    throw new Refusal(400, "Numeric anchor telemetry values are out of valid bounds.", null, {
      ok: false,
      code: "INVALID_ANCHOR_TELEMETRY",
    });
  }

  let tlsGroup: string | undefined;
  if (rec["tlsGroup"] !== undefined) {
    if (typeof rec["tlsGroup"] !== "string" || rec["tlsGroup"] !== "X25519MLKEM768") {
      throw new Refusal(400, "tlsGroup must be X25519MLKEM768.", null, {
        ok: false,
        code: "INVALID_ANCHOR_TELEMETRY",
      });
    }
    tlsGroup = rec["tlsGroup"];
  }

  let ipdMeters: number | undefined;
  if (rec["ipdMeters"] !== undefined) {
    ipdMeters = readFiniteNumber(rec, "ipdMeters");
    if (ipdMeters <= 0 || ipdMeters > 0.12) {
      throw new Refusal(400, 'Field "ipdMeters" is out of range.', null, {
        ok: false,
        code: "INVALID_ANCHOR_TELEMETRY",
      });
    }
  }

  let pose:
    | {
        readonly x: number;
        readonly y: number;
        readonly z: number;
        readonly qx: number;
        readonly qy: number;
        readonly qz: number;
        readonly qw: number;
        readonly timestampMs: number;
      }
    | undefined;
  if (rec["pose"] !== undefined) {
    if (!rec["pose"] || typeof rec["pose"] !== "object" || Array.isArray(rec["pose"])) {
      throw new Refusal(400, 'Field "pose" must be an object.', null, {
        ok: false,
        code: "INVALID_ANCHOR_TELEMETRY",
      });
    }
    const p = rec["pose"] as Record<string, unknown>;
    pose = {
      x: readFiniteNumber(p, "x"),
      y: readFiniteNumber(p, "y"),
      z: readFiniteNumber(p, "z"),
      qx: readFiniteNumber(p, "qx"),
      qy: readFiniteNumber(p, "qy"),
      qz: readFiniteNumber(p, "qz"),
      qw: readFiniteNumber(p, "qw"),
      timestampMs: readFiniteNumber(p, "timestampMs"),
    };
  }

  let rawSensorDriftDeltaMeters: readonly [number, number, number] | undefined;
  if (rec["rawSensorDriftDeltaMeters"] !== undefined) {
    const arr = rec["rawSensorDriftDeltaMeters"];
    if (
      !Array.isArray(arr) ||
      arr.length !== 3 ||
      typeof arr[0] !== "number" ||
      typeof arr[1] !== "number" ||
      typeof arr[2] !== "number" ||
      !Number.isFinite(arr[0]) ||
      !Number.isFinite(arr[1]) ||
      !Number.isFinite(arr[2])
    ) {
      throw new Refusal(400, "rawSensorDriftDeltaMeters must be a 3-tuple of finite numbers.", null, {
        ok: false,
        code: "INVALID_ANCHOR_TELEMETRY",
      });
    }
    rawSensorDriftDeltaMeters = [arr[0], arr[1], arr[2]];
  }

  const provider = host.deps.roomTwinAr;
  if (!provider) {
    throw new Refusal(503, "Room Digital Twin & Stereo AR handler is not attached.", null, {
      ok: false,
      code: "ROOM_TWIN_AR_UNAVAILABLE",
    });
  }
  const result = await provider.ingestAnchorTelemetry({
    anchorId: rawAnchorId,
    locked: rec["locked"],
    currentDriftMeters,
    maxObservedDriftMeters,
    relocalizationCount,
    stereoRenderHz,
    ...(tlsGroup !== undefined ? { tlsGroup } : {}),
    ...(ipdMeters !== undefined ? { ipdMeters } : {}),
    ...(pose !== undefined ? { pose } : {}),
    ...(rawSensorDriftDeltaMeters !== undefined ? { rawSensorDriftDeltaMeters } : {}),
  });
  if (!result.ok) {
    throw new Refusal(result.status ?? 400, result.message ?? "Anchor telemetry rejected.", null, {
      ok: false,
      code: result.code ?? "INVALID_ANCHOR_TELEMETRY",
    });
  }
  sendJson(response, 200, result);
}

export async function handleVoiceStreamTurn(
  host: Pick<HandoffContinuityHost, "deps" | "broadcast" | "broadcastToTarget">,
  turn: VoiceStreamTurnContext,
): Promise<VoiceStreamTurnResult | undefined> {
  if (host.deps.onVoiceStreamTurn) {
    const handled = await host.deps.onVoiceStreamTurn(turn);
    return handled ?? undefined;
  }
  let transcript = turn.transcript?.trim() ?? "";
  if (!transcript && turn.frames.length > 0 && host.deps.onVoice) {
    let samples: Float32Array | null = null;
    if (turn.codec === "pcm16") {
      const pcmBytes = Buffer.concat(turn.frames.map((frame) => frame.payload));
      const sampleCount = Math.floor(pcmBytes.byteLength / 2);
      if (sampleCount > 0) {
        const rawFloat = new Float32Array(sampleCount);
        for (let i = 0; i < sampleCount; i += 1) {
          rawFloat[i] = pcmBytes.readInt16LE(i * 2) / 32768;
        }
        samples = rawFloat;
        if (turn.sampleRate !== 16_000) {
          const outLen = Math.max(1, Math.round((rawFloat.length * 16_000) / turn.sampleRate));
          const resampled = new Float32Array(outLen);
          const ratio = turn.sampleRate / 16_000;
          for (let i = 0; i < outLen; i += 1) {
            const pos = i * ratio;
            const i0 = Math.min(rawFloat.length - 1, Math.floor(pos));
            const i1 = Math.min(rawFloat.length - 1, i0 + 1);
            const frac = pos - i0;
            resampled[i] = (rawFloat[i0] ?? 0) + ((rawFloat[i1] ?? 0) - (rawFloat[i0] ?? 0)) * frac;
          }
          samples = resampled;
        }
      }
    } else if (turn.codec === "opus") {
      const decodeOpus = host.deps.decodeOpusFrames ?? decodeOpusFramesTo16kMono;
      const packets = turn.frames.map((frame) => frame.payload);
      samples = await decodeOpus(packets, {
        sampleRate: turn.sampleRate,
        frameMs: turn.frameMs,
        signal: turn.signal,
      });
    }
    if (samples && samples.length > 0) {
      if (turn.signal.aborted) return;
      transcript = (await host.deps.onVoice(samples, turn.device))
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_SAY_CHARS);
    }
  }
  if (!transcript || turn.signal.aborted) return;

  const synthesizeReply = async (replyText: string) => {
    const format = turn.replyFormat;
    if (!replyText || !format || !host.deps.synthesizeVoiceReply || turn.signal.aborted) return null;
    return host.deps.synthesizeVoiceReply(replyText, {
      ...format,
      frameMs: turn.frameMs,
      preferZeroVramTts: turn.preferZeroVramTts,
      signal: turn.signal,
    });
  };

  if (host.deps.onFastVoiceCommand) {
    const fast = await host.deps.onFastVoiceCommand({
      transcript,
      device: turn.device,
      eosAtMs: performance.now(),
    });
    if (fast.matched) {
      const reply = withoutSecrets(redactDataImageUris(fast.reply)).slice(0, MAX_REPLY_KEPT_CHARS);
      host.broadcastToTarget(
        { type: "said", text: transcript, from: turn.device.name },
        undefined,
        true,
      );
      host.broadcastToTarget({ type: "reply-start" }, undefined, true);
      if (reply) host.broadcastToTarget({ type: "text", delta: reply }, undefined, true);
      host.broadcastToTarget({ type: "reply-end" }, undefined, true);
      const audioChunks = await synthesizeReply(reply);
      return {
        transcript,
        reply,
        ...(audioChunks ? { audioChunks, codec: "pcm16" } : {}),
      };
    }
  }
  if (host.deps.onPtt) {
    host.broadcast({ type: "said", text: transcript, from: turn.device.name });
    const res = await host.deps.onPtt({
      transcript,
      device: turn.device,
      audioTaint: turn.auth.audioTaint,
    });
    const reply = withoutSecrets(redactDataImageUris(res.reply)).slice(0, MAX_REPLY_KEPT_CHARS);
    host.broadcast({ type: "reply-start" });
    if (reply) host.broadcast({ type: "text", delta: reply });
    host.broadcast({ type: "reply-end" });
    const audioChunks = await synthesizeReply(reply);
    return {
      transcript,
      reply,
      ...(audioChunks ? { audioChunks, codec: "pcm16" } : {}),
    };
  }
  if (!host.deps.onSay(transcript, turn.device, { audioTaint: turn.auth.audioTaint })) {
    // Told to the phone as the end of the turn; what was said would be gone without a word.
    throw new Error("She already has a few messages waiting. Give her a moment.");
  }
  host.broadcast({ type: "said", text: transcript, from: turn.device.name });
  return { transcript };
}
