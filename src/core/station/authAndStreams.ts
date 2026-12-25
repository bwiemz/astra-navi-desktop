import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { MissionInboxSnapshot } from "../../shared/missionInbox.ts";
import type { HandoffContinuityManager } from "../handoffContinuity.ts";
import type { CameraBorrowPurpose } from "../phone.ts";
import { FRESH_AUTH_MAX_AGE_MS, type StationAccount } from "../stationAccount.ts";
import {
  VOICE_WS_CLOSE_UNAUTHORIZED,
  type StationVoiceStreamServer,
} from "../stationVoiceStream.ts";
import {
  field,
  hashOf,
  isMoodStreamEvent,
  PLAIN_HEADERS,
  publicView,
  readJson,
  redactPinnedMissionForRole,
  Refusal,
  sendJson,
  sessionIn,
  tidyDeviceName,
  verifyDeviceClientCert,
  type Tally,
} from "./httpShared.ts";
import type { CompanionStateSnapshot } from "./companionRoutes.ts";
import { watchTalkEvent } from "./talkPermissions.ts";
import {
  annotateApprovalCard,
  APP_PASS_MS,
  HANDOVER_CODE,
  HANDOVER_MS,
  HEARTBEAT_MS,
  KEY_NEEDS_THE_PASSWORD,
  MAX_DEVICES,
  MAX_STREAMS,
  MAX_STREAMS_PER_DEVICE,
  MAX_UNSENT_BYTES,
  NO_ACCOUNT,
  NOT_PAIRED,
  ONE_TRY_AT_A_TIME,
  RECENT_SHOWN,
  SEEN_EVERY_MS,
  SIGN_IN_FIRST,
  TAKEOVER_MS,
  TOO_MANY_TRIES,
  WRONG_CODE,
  WRONG_CODES_ALLOWED,
  WRONG_SIGN_IN,
  WRONG_UNLOCK,
  type CompanionRequestContext,
  type HandoverEntry,
  type OpenStream,
  type StationApprovalCard,
  type StationDeps,
  type StationEvent,
  type StoredDevice,
  type TakeoverEntry,
  type VoiceTicketEntry,
  type Wire,
} from "./types.ts";

export interface PairingWindow {
  code: string;
  expiresAt: number;
  wrong: number;
}

export interface AuthStreamsHost {
  readonly deps: StationDeps;
  readonly account: StationAccount;
  readonly streams: Set<OpenStream>;
  readonly appPasses: Map<string, number>;
  readonly handovers: Map<string, HandoverEntry>;
  readonly takeovers: Map<string, TakeoverEntry>;
  readonly voiceTickets: Map<string, VoiceTicketEntry>;
  readonly failedAuth: Tally;
  readonly voiceStreamServer: StationVoiceStreamServer;
  dropContinuityDevice(deviceId: string, reason?: string): void;
  getStoredDevices(): StoredDevice[];
  pushStoredDevice(device: StoredDevice): void;
  getPairing(): PairingWindow | null;
  setPairing(pairing: PairingWindow | null): void;
  getHandoffContinuity(): HandoffContinuityManager;
  getLastStatus(): "idle" | "thinking";
  getReplySoFar(): string | null;
  fingerprint(): string | null;
  now(): number;
  saveDevices(): Promise<void>;
  isOwnerDevice(device: StoredDevice): boolean;
  annotateInboxSnapshot(inbox: MissionInboxSnapshot): MissionInboxSnapshot;
  companionState(
    includePrivate: boolean,
    isOwner?: boolean,
    context?: CompanionRequestContext,
  ): CompanionStateSnapshot;
  pendingQueuedApprovalCards(): StationApprovalCard[];
  pendingCameraRequestsFor(deviceId: string): {
    requestId: string;
    nonce: string;
    purpose: CameraBorrowPurpose;
    facing?: "back" | "front";
    expiresAt: number;
  }[];
}

export function requireSession(
  host: Pick<AuthStreamsHost, "account">,
  request: IncomingMessage,
  device: StoredDevice,
  isUse = true,
): string {
  if (!host.account.exists) throw new Refusal(403, NO_ACCOUNT, "account");
  const session = sessionIn(request);
  const live = isUse
    ? host.account.check(device.id, session)
    : host.account.alive(device.id, session);
  if (!session || !live) {
    throw new Refusal(401, SIGN_IN_FIRST, "sign-in");
  }
  return session;
}

/** What someone talks with: a whole sign-in, or the permission to do only that. */
export interface TalkPass {
  readonly is: "session" | "talk";
  /**
   * False once a talk permission was taken back. A sign-in counts for what was said under it: the
   * phone app signs out whenever it leaves the screen.
   */
  stillGood(): boolean;
}

/**
 * For talking to her, the one thing a watch may do that was allowed to on a signed-in phone (see
 * talkPermissions.ts). Says which of the two it was: a talk permission opens only the talking.
 */
export function requireSessionOrTalk(
  host: Pick<AuthStreamsHost, "account">,
  request: IncomingMessage,
  device: StoredDevice,
): TalkPass {
  const { account } = host;
  const token = sessionIn(request);
  if (account.exists && account.talk.check(device.id, token)) {
    return { is: "talk", stillGood: () => account.talk.alive(device.id, token) };
  }
  requireSession(host, request, device);
  return { is: "session", stillGood: () => true };
}

export function requireFreshAuth(
  host: Pick<AuthStreamsHost, "account">,
  request: IncomingMessage,
  device: StoredDevice,
): void {
  const session = sessionIn(request);
  if (!host.account.hasFreshAuth(device.id, session, FRESH_AUTH_MAX_AGE_MS)) {
    throw new Refusal(
      401,
      "Fresh biometric or sign-in verification (within 5 minutes) is required.",
      "fresh-biometric",
      { ok: false, maxAgeMs: FRESH_AUTH_MAX_AGE_MS },
    );
  }
}

export function markDeviceSeen(
  host: Pick<AuthStreamsHost, "saveDevices">,
  device: StoredDevice,
  now: number,
): void {
  const last = device.lastSeenAt ? Date.parse(device.lastSeenAt) : 0;
  if (now - last < SEEN_EVERY_MS) return;
  device.lastSeenAt = new Date(now).toISOString();
  host.saveDevices().catch((error: unknown) => console.warn("[station]", error));
}

export function closeSseStream(streams: Set<OpenStream>, stream: OpenStream): void {
  if (!streams.delete(stream)) return;
  clearInterval(stream.heartbeat);
  if (!stream.response.writableEnded) stream.response.end();
  stream.response.socket?.destroy();
}

export function writeSseStream(
  streams: Set<OpenStream>,
  stream: OpenStream,
  message: Wire,
): void {
  const { response } = stream;
  if (response.writableEnded || response.destroyed) return;
  if (response.writableLength > MAX_UNSENT_BYTES) {
    closeSseStream(streams, stream);
    return;
  }
  response.write(`data: ${JSON.stringify(message)}\n\n`);
}

/** The app has used its new token: it is now the device's only one, and the browser's is gone. */
function completeTakeover(host: AuthStreamsHost, device: StoredDevice, hash: Buffer): void {
  host.takeovers.delete(device.id);
  device.tokenHash = hash.toString("hex");
  // Whatever was connected with the old token is the browser being left behind, and
  // so is whatever it was signed in as: the new holder signs in with the password, and
  // a key the old one was given opens nothing.
  for (const stream of [...host.streams]) {
    if (stream.deviceId === device.id) closeSseStream(host.streams, stream);
  }
  for (const [ticket, entry] of host.voiceTickets) {
    if (entry.deviceId === device.id) host.voiceTickets.delete(ticket);
  }
  host.voiceStreamServer.dropDevice(device.id, "takeover", VOICE_WS_CLOSE_UNAUTHORIZED);
  host.dropContinuityDevice(device.id, "takeover");
  host.account.endAccess(device.id).catch((error: unknown) => console.warn("[station]", error));
  host.saveDevices().catch((error: unknown) => console.warn("[station]", error));
}

/** Finds the paired device a request comes from, or refuses it. */
export function authenticateDevice(
  host: AuthStreamsHost,
  request: IncomingMessage,
  address: string,
): StoredDevice {
  const now = host.now();
  if (host.failedAuth.over(address, now)) throw new Refusal(429, TOO_MANY_TRIES);
  const token = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(request.headers.authorization ?? "")?.[1];
  let found: StoredDevice | null = null;
  if (token) {
    const offered = hashOf(token);
    // Every device is compared, in time that does not depend on how close a guess was.
    for (const device of host.getStoredDevices()) {
      const known = Buffer.from(device.tokenHash, "hex");
      if (known.length === offered.length && timingSafeEqual(known, offered)) found = device;
      const waiting = host.takeovers.get(device.id);
      if (
        waiting &&
        waiting.expiresAt > now &&
        waiting.hash.length === offered.length &&
        timingSafeEqual(waiting.hash, offered)
      ) {
        found = device;
        completeTakeover(host, device, waiting.hash);
      }
    }
  }
  if (!found) {
    host.failedAuth.add(address, now);
    throw new Refusal(401, NOT_PAIRED);
  }
  verifyDeviceClientCert(request.socket, found, address, now, host.failedAuth);
  markDeviceSeen(host, found, now);
  return found;
}

function takeHandover(
  host: AuthStreamsHost,
  response: ServerResponse,
  code: string,
  address: string,
  now: number,
): void {
  const entry = host.handovers.get(code);
  const device = entry
    ? host.getStoredDevices().find((known) => known.id === entry.deviceId)
    : undefined;
  if (!entry || entry.expiresAt <= now || !device) {
    if (entry) host.handovers.delete(code);
    host.failedAuth.add(address, now);
    throw new Refusal(403, WRONG_CODE);
  }
  host.handovers.delete(code);
  const token = randomBytes(32).toString("base64url");
  // Not yet the device's token: it becomes that the first time the app uses it.
  host.takeovers.set(device.id, { hash: hashOf(token), expiresAt: now + TAKEOVER_MS });
  sendJson(response, 200, { token, device: publicView(device) });
}

export async function handlePairRoute(
  host: AuthStreamsHost,
  request: IncomingMessage,
  response: ServerResponse,
  address: string,
): Promise<void> {
  if (host.failedAuth.over(address, host.now())) throw new Refusal(429, TOO_MANY_TRIES);
  const body = await readJson(request);
  const now = host.now();
  const offered = String(field(body, "code") ?? "").replace(/\s+/g, "");
  if (HANDOVER_CODE.test(offered)) return takeHandover(host, response, offered, address, now);
  const pairing = host.getPairing();
  const open = pairing !== null && now < pairing.expiresAt;
  // Compared at full length whatever was sent, so the answer's timing says nothing.
  const wanted = Buffer.from(open ? pairing.code : "------");
  const given = Buffer.from(offered.padEnd(6, " ").slice(0, 6));
  const matches =
    open && offered.length === 6 && given.length === 6 && timingSafeEqual(wanted, given);
  if (!matches) {
    host.failedAuth.add(address, now);
    if (pairing && !open) host.setPairing(null);
    else if (pairing && (pairing.wrong += 1) >= WRONG_CODES_ALLOWED) host.setPairing(null);
    throw new Refusal(403, WRONG_CODE);
  }
  if (host.getStoredDevices().length >= MAX_DEVICES) {
    throw new Refusal(
      409,
      `${MAX_DEVICES} devices are already paired. Remove one in her settings on the PC first.`,
    );
  }
  host.setPairing(null);
  const token = randomBytes(32).toString("base64url");
  const device: StoredDevice = {
    id: randomUUID(),
    name: tidyDeviceName(field(body, "name")),
    pairedAt: new Date(now).toISOString(),
    lastSeenAt: new Date(now).toISOString(),
    tokenHash: hashOf(token).toString("hex"),
  };
  host.pushStoredDevice(device);
  await host.saveDevices();
  host.deps.onDevicesChanged?.();
  sendJson(response, 200, { token, device: publicView(device) });
}

export async function handleSignInRoute(
  host: AuthStreamsHost,
  route: string,
  request: IncomingMessage,
  response: ServerResponse,
  device: StoredDevice,
): Promise<void> {
  const { account } = host;
  const waitSeconds = (): number => Math.ceil(account.mustWait(device.id) / 1000);
  if (route === "GET /account") {
    // What the page needs to choose its first screen. Not the name: that is typed in.
    const activeSession = sessionIn(request);
    const info = account.sessionOf(device.id, activeSession);
    return sendJson(response, 200, {
      set: account.exists,
      // Asked by the page itself when it opens: not use.
      signedIn: info !== null,
      unlock: account.hasUnlock(device.id),
      wait: waitSeconds(),
      ...(info
        ? {
            authMethod: info.authMethod,
            freshAuthAt: info.freshAuthAt,
            freshAuth: account.hasFreshAuth(device.id, activeSession),
          }
        : {}),
    });
  }
  const body = await readJson(request);
  if (route === "POST /sign-out") {
    account.signOut(sessionIn(request));
    for (const [ticket, entry] of host.voiceTickets) {
      if (entry.deviceId === device.id) host.voiceTickets.delete(ticket);
    }
    host.voiceStreamServer.dropDevice(device.id, "signed-out", VOICE_WS_CLOSE_UNAUTHORIZED);
    host.dropContinuityDevice(device.id, "signed-out");
    for (const stream of [...host.streams]) {
      if (stream.deviceId === device.id) closeSseStream(host.streams, stream);
    }
    return sendJson(response, 200, { ok: true });
  }
  if (route === "POST /reset") {
    if (!account.askForReset(device.id)) {
      throw new Refusal(
        429,
        "A reset has been asked for several times already. Change the password on the PC, in her settings under Phone & devices.",
      );
    }
    host.deps.onResetAsked?.(publicView(device));
    return sendJson(response, 202, { ok: true });
  }
  if (!account.exists) throw new Refusal(403, NO_ACCOUNT, "account");
  if (route === "POST /sign-in" || route === "POST /unlock") {
    if (waitSeconds() > 0) {
      throw new Refusal(
        429,
        `Too many wrong tries. Wait ${Math.ceil(waitSeconds() / 60)} minutes, or ask for a reset and change the password on the PC.`,
      );
    }
    if (account.isTrying(device.id)) throw new Refusal(429, ONE_TRY_AT_A_TIME);
    const session =
      route === "POST /sign-in"
        ? await account.signIn(
            device.id,
            String(field(body, "username") ?? ""),
            String(field(body, "password") ?? ""),
          )
        : account.unlock(device.id, String(field(body, "key") ?? ""), sessionIn(request));
    if (!session) {
      throw new Refusal(401, route === "POST /sign-in" ? WRONG_SIGN_IN : WRONG_UNLOCK, "sign-in");
    }
    const info = account.sessionOf(device.id, session);
    return sendJson(response, 200, {
      session,
      unlock: account.hasUnlock(device.id),
      authMethod: info?.authMethod ?? (route === "POST /unlock" ? "biometric" : "passphrase"),
      freshAuthAt: info?.freshAuthAt ?? host.now(),
      freshAuthMaxAgeMs: FRESH_AUTH_MAX_AGE_MS,
    });
  }
  // What is left changes how this device signs in: only from a signed-in session.
  const session = requireSession(host, request, device);
  if (route === "POST /unlock-key") {
    const key = await account.issueUnlock(device.id, session);
    if (!key) throw new Refusal(403, KEY_NEEDS_THE_PASSWORD, "password");
    return sendJson(response, 200, { key });
  }
  await account.dropUnlock(device.id);
  return sendJson(response, 200, { ok: true });
}

export function issueAppPassRoute(
  host: Pick<AuthStreamsHost, "deps" | "appPasses" | "now">,
  response: ServerResponse,
): void {
  const app = host.deps.phoneApp?.();
  if (!app) throw new Refusal(404, "The phone app has not been built on the PC yet.");
  const now = host.now();
  for (const [pass, until] of host.appPasses) if (until <= now) host.appPasses.delete(pass);
  if (host.appPasses.size >= 20) throw new Refusal(429, "Try again in a couple of minutes.");
  const pass = randomBytes(24).toString("base64url");
  host.appPasses.set(pass, now + APP_PASS_MS);
  sendJson(response, 200, { path: `/app/${pass}/astra-navi.apk`, version: app.version });
}

export function issueHandoverRoute(
  host: Pick<AuthStreamsHost, "handovers" | "fingerprint" | "now">,
  request: IncomingMessage,
  response: ServerResponse,
  device: StoredDevice,
): void {
  const now = host.now();
  for (const [code, entry] of host.handovers) {
    if (entry.expiresAt <= now || entry.deviceId === device.id) host.handovers.delete(code);
  }
  const code = randomBytes(18).toString("base64url");
  host.handovers.set(code, { deviceId: device.id, expiresAt: now + HANDOVER_MS });
  sendJson(response, 200, {
    code,
    // The address as this device reached her, which the Host check has already vetted.
    at: request.headers.host ?? "",
    fingerprint: (host.fingerprint() ?? "").replaceAll(":", ""),
  });
}

export function deliverEventToStreams(host: AuthStreamsHost, event: StationEvent): void {
  const moodAllowed = isMoodStreamEvent(event);
  for (const stream of [...host.streams]) {
    // Nothing more goes to a page whose session has ended, not even until its next
    // heartbeat: what is sent may be a reply, or a command waiting for a yes.
    if (!host.account.alive(stream.deviceId, stream.session)) {
      writeSseStream(host.streams, stream, { type: "signed-out" });
      closeSseStream(host.streams, stream);
      continue;
    }
    if (stream.kind === "mood" && !moodAllowed) continue;
    const dev = host.getStoredDevices().find((entry) => entry.id === stream.deviceId);
    if (!dev || !host.isOwnerDevice(dev)) {
      if (
        event.type === "approval" ||
        event.type === "approval-gone" ||
        event.type === "notification-dismissed" ||
        event.type === "welcome-back" ||
        event.type === "camera-request" ||
        event.type === "camera-gone" ||
        event.type === "camera-ready" ||
        event.type === "mission-inbox" ||
        event.type === "handoff-ready" ||
        event.type === "watch-talk" ||
        event.type === "thread-mirror"
      ) {
        continue;
      }
      if (event.type === "pinned-mission") {
        writeSseStream(host.streams, stream, {
          type: "pinned-mission",
          mission: redactPinnedMissionForRole(event.mission, false),
        });
        continue;
      }
      if (event.type === "phone-notification") {
        const safeEvent: StationEvent = {
          type: "phone-notification",
          action: event.action,
          count: event.count,
          queuedNotifications: event.queuedNotifications,
          unreadNotifications: event.unreadNotifications,
        };
        writeSseStream(host.streams, stream, safeEvent);
        continue;
      }
    }
    writeSseStream(host.streams, stream, event);
  }
}

export function broadcastEventToTarget(
  host: AuthStreamsHost,
  event: StationEvent,
  targetDeviceId?: string,
  ownerOnly = false,
): void {
  const moodAllowed = isMoodStreamEvent(event);
  for (const stream of [...host.streams]) {
    if (!host.account.alive(stream.deviceId, stream.session)) {
      writeSseStream(host.streams, stream, { type: "signed-out" });
      closeSseStream(host.streams, stream);
      continue;
    }
    if (stream.kind === "mood" && !moodAllowed) continue;
    if (ownerOnly) {
      const stored = host.getStoredDevices().find((d) => d.id === stream.deviceId);
      if (!stored || !host.isOwnerDevice(stored)) continue;
    }
    if (!targetDeviceId || targetDeviceId === "local" || stream.deviceId === targetDeviceId) {
      writeSseStream(host.streams, stream, event);
    }
  }
}

function hasCharacterPictures(host: AuthStreamsHost): boolean {
  return Boolean(host.deps.characterPictures?.());
}

export function openSseStream(
  host: AuthStreamsHost,
  response: ServerResponse,
  device: StoredDevice,
  session: string,
  kind: "events" | "mood" = "events",
  meshContext?: CompanionRequestContext,
): void {
  const own = [...host.streams].filter(
    (stream) => stream.deviceId === device.id && stream.kind === kind,
  );
  // The oldest gives way: a page reloaded on a phone leaves its old connection behind.
  while (own.length >= MAX_STREAMS_PER_DEVICE) {
    const oldest = own.shift();
    if (oldest) closeSseStream(host.streams, oldest);
  }
  while (host.streams.size >= MAX_STREAMS * 2) {
    const [oldest] = host.streams;
    if (!oldest) break;
    closeSseStream(host.streams, oldest);
  }
  response.writeHead(200, {
    ...PLAIN_HEADERS,
    "Content-Type": "text/event-stream; charset=utf-8",
    "X-Accel-Buffering": "no",
  });
  const stream: OpenStream = {
    response,
    deviceId: device.id,
    session,
    kind,
    pictures: hasCharacterPictures(host),
    heartbeat: setInterval(() => {
      // An open page is not use of the session. When the session is over (unused for
      // half an hour, half a day old, the password changed), the page is told and
      // the connection ends.
      if (!host.account.alive(device.id, session)) {
        writeSseStream(host.streams, stream, { type: "signed-out" });
        closeSseStream(host.streams, stream);
        return;
      }
      if (kind === "events" && stream.pictures !== hasCharacterPictures(host)) {
        stream.pictures = !stream.pictures;
        writeSseStream(host.streams, stream, { type: "pictures", pictures: stream.pictures });
      }
      if (!response.writableEnded) response.write(": still here\n\n");
    }, HEARTBEAT_MS),
  };
  stream.heartbeat.unref();
  host.streams.add(stream);
  response.on("close", () => closeSseStream(host.streams, stream));

  const isOwner = host.isOwnerDevice(device);
  const snap = host.companionState(isOwner, isOwner, meshContext);
  const moodSnapshotFrame: Wire = {
    type: "mood-snapshot",
    mood: snap.mood,
    expression: snap.expression,
    posture: snap.posture,
    postureHint: snap.postureHint,
    status: snap.status,
    dndActive: snap.dndActive,
    dndReasons: snap.dndReasons,
    gameActive: snap.gameActive,
    gameName: snap.gameName,
    presence: snap.presence,
    unreadNotifications: snap.unreadNotifications,
    queuedNotifications: snap.queuedNotifications,
    pendingApprovalsCount: snap.pendingApprovalsCount,
    activeMission: snap.activeMission,
    vrmAvailable: snap.vrmAvailable,
    meshStatus: snap.meshStatus,
    timestamp: snap.timestamp,
  };

  if (kind === "mood") {
    writeSseStream(host.streams, stream, moodSnapshotFrame);
    writeSseStream(host.streams, stream, { type: "status", state: host.getLastStatus() });
    if (isOwner) {
      try {
        const merged: StationApprovalCard[] = [...(host.deps.approvals?.cards() ?? [])];
        const seen = new Set(merged.map((c) => c.id));
        for (const q of host.pendingQueuedApprovalCards()) {
          if (!seen.has(q.id)) {
            seen.add(q.id);
            merged.push(q);
          }
        }
        for (const card of merged) {
          writeSseStream(host.streams, stream, {
            type: "approval",
            card: annotateApprovalCard(card),
          });
        }
      } catch (error) {
        console.warn("[station] the open questions could not be read:", error);
      }
      if (host.deps.missionInbox) {
        try {
          writeSseStream(host.streams, stream, {
            type: "mission-inbox",
            inbox: host.annotateInboxSnapshot(host.deps.missionInbox.snapshot()),
          });
        } catch (error) {
          console.warn("[station] the mission inbox could not be read:", error);
        }
      }
      const pendingHandoff = host.getHandoffContinuity().pendingFor("mobile")[0];
      if (pendingHandoff) {
        writeSseStream(host.streams, stream, { type: "handoff-ready", ticket: pendingHandoff });
      }
    }
    try {
      writeSseStream(host.streams, stream, {
        type: "pinned-mission",
        mission: redactPinnedMissionForRole(host.deps.pinnedMission?.current() ?? null, isOwner),
      });
    } catch (error) {
      console.warn("[station] the pinned mission could not be read:", error);
    }
    return;
  }

  writeSseStream(host.streams, stream, {
    type: "hello",
    device: device.name,
    app: Boolean(host.deps.phoneApp?.()),
    vrmAvailable: snap.vrmAvailable,
    pictures: stream.pictures,
    ...(isOwner && host.deps.callsUser ? { calls: host.deps.callsUser() } : {}),
  });
  writeSseStream(host.streams, stream, moodSnapshotFrame);
  let exchanges: { said: string; reply: string; at: string }[] = [];
  try {
    exchanges = (host.deps.recent?.() ?? []).slice(-RECENT_SHOWN);
  } catch (error) {
    console.warn("[station] the recent conversation could not be read:", error);
  }
  writeSseStream(host.streams, stream, { type: "recent", exchanges });
  writeSseStream(host.streams, stream, { type: "status", state: host.getLastStatus() });
  // Questions that were put while this device was away are waiting for it (owner devices only).
  if (isOwner) {
    try {
      const merged: StationApprovalCard[] = [...(host.deps.approvals?.cards() ?? [])];
      const seen = new Set(merged.map((c) => c.id));
      for (const q of host.pendingQueuedApprovalCards()) {
        if (!seen.has(q.id)) {
          seen.add(q.id);
          merged.push(q);
        }
      }
      for (const card of merged) {
        writeSseStream(host.streams, stream, {
          type: "approval",
          card: annotateApprovalCard(card),
        });
      }
    } catch (error) {
      console.warn("[station] the open questions could not be read:", error);
    }
    if (host.deps.missionInbox) {
      try {
        writeSseStream(host.streams, stream, {
          type: "mission-inbox",
          inbox: host.annotateInboxSnapshot(host.deps.missionInbox.snapshot()),
        });
      } catch (error) {
        console.warn("[station] the mission inbox could not be read:", error);
      }
    }
    const pendingHandoff = host.getHandoffContinuity().pendingFor("mobile")[0];
    if (pendingHandoff) {
      writeSseStream(host.streams, stream, { type: "handoff-ready", ticket: pendingHandoff });
    }
  }
  // Active camera-borrow requests targeting this owner device (or any owner device) are replayed immediately.
  if (host.isOwnerDevice(device)) {
    const talk = watchTalkEvent(host.account.talk, host.getStoredDevices());
    if (talk.waiting.length + talk.allowed.length > 0) writeSseStream(host.streams, stream, talk);
    for (const camReq of host.pendingCameraRequestsFor(device.id)) {
      writeSseStream(host.streams, stream, {
        type: "camera-request",
        requestId: camReq.requestId,
        nonce: camReq.nonce,
        purpose: camReq.purpose,
        ...(camReq.facing ? { facing: camReq.facing } : {}),
        expiresAt: camReq.expiresAt,
      });
    }
  }
  try {
    writeSseStream(host.streams, stream, {
      type: "pinned-mission",
      mission: redactPinnedMissionForRole(host.deps.pinnedMission?.current() ?? null, isOwner),
    });
  } catch (error) {
    console.warn("[station] the pinned mission could not be read:", error);
  }
  const replySoFar = host.getReplySoFar();
  if (replySoFar !== null) {
    writeSseStream(host.streams, stream, { type: "reply-start" });
    if (replySoFar) writeSseStream(host.streams, stream, { type: "text", delta: replySoFar });
  }
}
