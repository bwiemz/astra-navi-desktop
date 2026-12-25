import type { IncomingMessage, ServerResponse } from "node:http";
import type { Mood } from "../../shared/ipc.ts";
import type { HybridRecoveryProposal, HybridRecoverySummary } from "../../shared/missionInbox.ts";
import {
  PhoneNotificationInputSchema,
  PresenceInputSchema,
  type CompanionSenses,
  type CompanionSensesEvent,
  type DndReason,
  type PresenceSource,
  type PresenceState,
} from "../companionSenses.ts";
import { redactDataImageUris, type ContinuityEndpoint } from "../continuity.ts";
import { sanitizeFederationPayload, type FederationEnvelope } from "../federation.ts";
import type { HandoffContinuityManager } from "../handoffContinuity.ts";
import { isHelperModelNotDownloaded } from "../helperModels.ts";
import { detectMemoryPoisoning } from "../memory.ts";
import { toHybridRecoverySummary } from "../missionInbox.ts";
import {
  moodExpressionLabel,
  normalizeMood,
  type CompanionPostureName,
  type LiveMoodSnapshot,
  type MoodStateChannel,
} from "../moodStream.ts";
import type { PostureHint } from "../multimodal.ts";
import { withoutSecrets } from "../secrets.ts";
import type { StationContinuityHub } from "../stationContinuityWs.ts";
import {
  COMPANION_CAPABILITIES,
  COMPANION_PROTOCOL_VERSION,
  MIN_COMPANION_PROTOCOL_VERSION,
  type CompanionCapability,
} from "../stationVoiceStream.ts";
import {
  OfflinePhoneTurnInputSchema,
  type OfflinePhoneTurnInput,
  type OfflinePhoneTurnRecord,
  type OfflineTurnSyncResult,
} from "../sync/memorySyncBridge.ts";
import { decodeAudioTo16kMono, MAX_VOICE_BYTES } from "../voiceWav.ts";
import {
  buildMeshStatusHelper,
  field,
  publicView,
  readBinary,
  readJson,
  readJsonWithLimit,
  Refusal,
  sendJson,
  type Taken,
  type Tally,
} from "./httpShared.ts";
import {
  annotateApprovalCard,
  MAX_OFFLINE_SYNC_BYTES,
  MAX_PTT_JSON_BYTES,
  MAX_REPLY_KEPT_CHARS,
  MAX_SAY_CHARS,
  NOT_PAIRED,
  SIGN_IN_FIRST,
  WATCH_MAY_NOT_TALK,
  type CompanionMeshStatus,
  type CompanionRequestContext,
  type PttWaiter,
  type StationApprovalCard,
  type StationDeps,
  type StationEvent,
  type StoredDevice,
} from "./types.ts";
import type { TalkPass } from "./authAndStreams.ts";
import type { TalkPermissions } from "./talkPermissions.ts";

export interface CompanionRoutesHost {
  readonly deps: StationDeps;
  readonly companionSenses: CompanionSenses;
  readonly moodChannel: MoodStateChannel;
  readonly continuityHub: StationContinuityHub;
  getHandoffContinuity(): HandoffContinuityManager;
  readonly says: Tally;
  readonly talk: Pick<TalkPermissions, "carries">;
  /** The messages she took, whichever way they came in. */
  readonly takenSays: Taken<TakenMessage>;
  readonly pttWaiters: PttWaiter[];
  readonly fallbackOfflineTurns: OfflinePhoneTurnRecord[];
  readonly fallbackOfflineTurnIds: Set<string>;
  getLastStatus(): "idle" | "thinking";
  /** What she has answered so far to this message. */
  replySoFarTo(said: string): string;
  getStoredDevices(): StoredDevice[];
  fingerprint(): string | null;
  isRunning(): boolean;
  now(): number;
  setMood(mood: Mood | string, postureHint?: PostureHint): LiveMoodSnapshot;
  isOwnerDevice(device: StoredDevice): boolean;
  requireOwnerRole(device: StoredDevice): void;
  pendingRecoveryProposals(): HybridRecoveryProposal[];
  broadcast(event: StationEvent): void;
  broadcastToTarget(event: StationEvent, targetDeviceId?: string, ownerOnly?: boolean): void;
}

/** What a device is told of the message it sent. */
interface Told {
  status: 200 | 202;
  body: Record<string, unknown>;
}

export interface TakenMessage {
  /** The device that sent it. */
  readonly from: string;
  /** Her answer, or that she has it when nobody waits for one or it takes too long. */
  readonly told: Promise<Told>;
}

export interface CompanionStateSnapshot {
  mood: Mood;
  expression: string;
  posture: CompanionPostureName;
  postureHint: PostureHint;
  status: "idle" | "thinking";
  activeMission: {
    id: string;
    title: string;
    state: string;
    doneSteps: number;
    totalSteps: number;
    wake: string | null;
  } | null;
  pendingApprovalsCount: number;
  pendingApprovals: (StationApprovalCard & { pcOnly: boolean })[];
  pendingRecoveryCount: number;
  pendingRecoverySummary: HybridRecoverySummary | null;
  recoveryProposals: HybridRecoveryProposal[];
  dndActive: boolean;
  dndReasons: DndReason[];
  gameActive: boolean;
  gameName: string | null;
  presence: {
    state: PresenceState | "unknown";
    source: PresenceSource | "none";
    deviceName: string;
    updatedAt: string | null;
  };
  unreadNotifications: number;
  queuedNotifications: number;
  vrmAvailable: boolean;
  vrmUrl: string | null;
  authenticatedSession: boolean;
  welcomeBack: ReturnType<CompanionSenses["presenceSnapshot"]>["lastWelcomeBack"];
  meshStatus: CompanionMeshStatus | null;
  protocolVersion: number;
  minCompanionProtocolVersion: number;
  capabilities: readonly CompanionCapability[];
  continuity: {
    activeEndpoint: ContinuityEndpoint;
    activeRoom: {
      roomId: string;
      satelliteId: string;
      lastSeenMs: number;
      fresh: boolean;
    } | null;
    epoch: number;
    pendingQueuedActions: number;
  };
  timestamp: string;
}

export function forwardCompanionEvent(
  host: Pick<CompanionRoutesHost, "broadcast" | "moodChannel" | "now">,
  ev: CompanionSensesEvent,
): void {
  const p = ev.payload;
  if (ev.type === "dnd") {
    host.broadcast({
      type: "dnd",
      active: Boolean(p["active"]),
      reasons: (Array.isArray(p["reasons"]) ? p["reasons"] : []) as DndReason[],
      gameActive: Boolean(p["gameActive"]),
      gameName: typeof p["gameName"] === "string" ? p["gameName"] : null,
      queuedNotifications: Number(p["queuedNotifications"] ?? 0),
    });
  } else if (ev.type === "presence") {
    host.broadcast({
      type: "presence",
      state: (p["state"] === "away" ? "away" : "home") as PresenceState,
      previousState: (p["previousState"] ?? "unknown") as PresenceState | "unknown",
      source: (p["source"] ?? "combined") as PresenceSource,
      deviceName: String(p["deviceName"] ?? "Phone"),
      at: String(p["at"] ?? new Date(host.now()).toISOString()),
    });
  } else if (ev.type === "phone-notification") {
    host.broadcast({
      type: "phone-notification",
      action: (p["action"] ?? "delivered") as "delivered" | "queued" | "flushed",
      count: Number(p["count"] ?? 1),
      queuedNotifications: Number(p["queuedNotifications"] ?? 0),
      unreadNotifications: Number(p["unreadNotifications"] ?? 0),
      ...(typeof p["preview"] === "string" ? { preview: p["preview"] } : {}),
    });
  } else if (ev.type === "welcome-back") {
    host.broadcast({
      type: "welcome-back",
      summary: String(p["summary"] ?? ""),
      deliveredCount: Number(p["deliveredCount"] ?? 0),
      completedMissions: Array.isArray(p["completedMissions"])
        ? (p["completedMissions"] as string[])
        : [],
      waitingApprovals: Number(p["waitingApprovals"] ?? 0),
      mood: String(p["mood"] ?? "happy"),
      at: String(p["at"] ?? new Date(host.now()).toISOString()),
    });
  } else if (ev.type === "mood") {
    const m = normalizeMood(p["mood"]);
    const hint = p["postureHint"] as PostureHint | undefined;
    if (host.moodChannel.snapshot().mood !== m) {
      host.moodChannel.update(m, hint);
    }
  }
}

export function buildCompanionState(
  host: CompanionRoutesHost,
  includePrivate: boolean,
  isOwner = includePrivate,
  context?: CompanionRequestContext,
): CompanionStateSnapshot {
  const moodSnap = host.moodChannel.snapshot();
  const dnd = host.companionSenses.dndState();
  const pres = host.companionSenses.presenceSnapshot();
  const mergedCards: StationApprovalCard[] = [...(host.deps.approvals?.cards() ?? [])];
  const seenCardIds = new Set(mergedCards.map((c) => c.id));
  for (const queuedCard of host.continuityHub.pendingApprovalCards()) {
    if (!seenCardIds.has(queuedCard.id)) {
      seenCardIds.add(queuedCard.id);
      mergedCards.push(queuedCard);
    }
  }
  const cards = mergedCards.map(annotateApprovalCard);
  const pendingRecoveries = isOwner ? host.pendingRecoveryProposals() : [];
  const pinned = host.deps.pinnedMission?.current() ?? null;
  const activeMission = pinned
    ? {
        id: pinned.id,
        title: pinned.title,
        state: pinned.state,
        doneSteps: pinned.steps.filter((s) => s.state === "done").length,
        totalSteps: pinned.steps.length,
        wake: pinned.wake ?? null,
      }
    : null;
  const vrm = host.deps.vrmModel?.() ?? null;
  const continuitySnap = host.continuityHub.snapshot();
  return {
    mood: moodSnap.mood,
    expression: moodSnap.expression,
    posture: moodSnap.posture,
    postureHint: moodSnap.postureHint,
    status: host.getLastStatus(),
    activeMission,
    pendingApprovalsCount: cards.length,
    pendingApprovals: includePrivate ? cards : [],
    pendingRecoveryCount: isOwner ? pendingRecoveries.length : 0,
    pendingRecoverySummary:
      isOwner && pendingRecoveries[0] ? toHybridRecoverySummary(pendingRecoveries[0]) : null,
    recoveryProposals: includePrivate ? pendingRecoveries : [],
    dndActive: dnd.dndActive,
    dndReasons: dnd.reasons,
    gameActive: dnd.gameActive || host.deps.isGameActive?.() === true,
    gameName: dnd.gameName,
    presence: {
      state: pres.state,
      source: pres.source,
      deviceName: pres.deviceName,
      updatedAt: pres.updatedAt,
    },
    unreadNotifications: host.companionSenses.unreadCount(),
    queuedNotifications: dnd.queueSize,
    vrmAvailable: Boolean(vrm),
    vrmUrl: vrm ? "/api/avatar/vrm" : null,
    authenticatedSession: includePrivate,
    welcomeBack: includePrivate ? pres.lastWelcomeBack : null,
    meshStatus: isOwner
      ? buildMeshStatusHelper(host.fingerprint(), host.isRunning(), context)
      : null,
    protocolVersion: COMPANION_PROTOCOL_VERSION,
    minCompanionProtocolVersion: MIN_COMPANION_PROTOCOL_VERSION,
    capabilities: [...COMPANION_CAPABILITIES],
    continuity: {
      activeEndpoint: continuitySnap.activeEndpoint,
      activeRoom: continuitySnap.activeRoom,
      epoch: continuitySnap.epoch,
      pendingQueuedActions: includePrivate ? continuitySnap.pendingQueuedActions : 0,
    },
    timestamp: new Date(host.now()).toISOString(),
  };
}

/** She has the message, and the answer comes later or elsewhere. */
function accepted(host: CompanionRoutesHost, transcript: string): Told {
  const moodSnap = host.moodChannel.snapshot();
  return {
    status: 202,
    body: {
      ok: true,
      status: "accepted",
      transcript,
      reply: "",
      mood: moodSnap.mood,
      expression: moodSnap.expression,
      at: new Date(host.now()).toISOString(),
    },
  };
}

export async function handleCompanionPttRoute(
  host: CompanionRoutesHost,
  request: IncomingMessage,
  response: ServerResponse,
  device: StoredDevice,
  /** With only a talk permission, words are talk and never one of the quick commands. */
  pass: TalkPass,
): Promise<void> {
  const now = host.now();
  if (host.says.over(device.id, now)) {
    throw new Refusal(429, "That is a lot of messages. Give her a minute.");
  }
  host.says.add(device.id, now);

  const contentType =
    (request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  let words: () => Promise<string>;
  let waitForReplyMs = 15_000;
  let id: unknown;
  /** Set by a phone that passes on what was said to a watch: whose words they are. */
  let talkFor: unknown;

  const { onVoice } = host.deps;
  if (contentType === "application/json") {
    const body = await readJsonWithLimit(request, MAX_PTT_JSON_BYTES);
    const rawWait = field(body, "waitForReplyMs");
    if (typeof rawWait === "number" && Number.isFinite(rawWait)) {
      waitForReplyMs = Math.max(0, Math.min(30_000, Math.trunc(rawWait)));
    }
    id = field(body, "id");
    talkFor = field(body, "talkFor");
    const rawText = field(body, "text");
    const rawAudio = field(body, "audioBase64");
    if (typeof rawText === "string" && rawText.trim().length > 0) {
      words = () => Promise.resolve(rawText);
    } else if (typeof rawAudio === "string" && rawAudio.trim().length > 0) {
      if (!onVoice) {
        throw new Refusal(503, NO_VOICE);
      }
      const cleaned = rawAudio.replace(/\s+/g, "");
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned) || cleaned.length % 4 === 1) {
        throw new Refusal(400, "Malformed base64 audio payload.");
      }
      const audioBytes = Buffer.from(cleaned, "base64");
      if (audioBytes.length === 0 || audioBytes.length > MAX_VOICE_BYTES) {
        throw new Refusal(413, "That voice clip is too long.");
      }
      const mimeType = String(field(body, "mimeType") ?? "audio/wav").toLowerCase();
      words = async () =>
        inWords(
          onVoice,
          device,
          await decodeAudioTo16kMono(audioBytes, mimeType).catch((err: unknown) => {
            throw new Refusal(400, err instanceof Error ? err.message : "Could not decode audio.");
          }),
        );
    } else {
      throw new Refusal(400, "Provide either text or audioBase64 for push-to-talk.");
    }
  } else if (contentType.startsWith("audio/")) {
    if (!onVoice) {
      throw new Refusal(503, NO_VOICE);
    }
    const waitHeader = request.headers["x-wait-reply-ms"];
    if (typeof waitHeader === "string" && /^\d{1,5}$/.test(waitHeader.trim())) {
      waitForReplyMs = Math.max(0, Math.min(30_000, Number(waitHeader.trim())));
    }
    id = request.headers["x-message-id"];
    const raw = await readBinary(request, MAX_VOICE_BYTES);
    words = async () =>
      inWords(
        onVoice,
        device,
        await decodeAudioTo16kMono(raw, contentType).catch((err: unknown) => {
          const message = err instanceof Error ? err.message : "Could not decode that voice note.";
          throw new Refusal(/ffmpeg|Send voice notes as WAV/i.test(message) ? 415 : 400, message);
        }),
      );
  } else {
    throw new Refusal(415, "Push-to-talk requires application/json or audio/*.");
  }

  const mayStillTalk = (): void => {
    if (!host.getStoredDevices().includes(device)) throw new Refusal(401, NOT_PAIRED);
    if (!pass.stillGood()) throw new Refusal(401, SIGN_IN_FIRST, "sign-in");
    // The phone's sign-in does not stand in for the watch's permission. No 401: the phone's is good.
    if (talkFor !== undefined && !host.talk.carries(String(talkFor))) {
      throw new Refusal(403, WATCH_MAY_NOT_TALK, "ask");
    }
  };
  // Asked of a message that comes again too: what became of the first is not told to just anybody.
  mayStillTalk();
  const { from, told } = await host.takenSays.once(id, async () => {
    const began = performance.now();
    const transcript = (await words()).trim().slice(0, MAX_SAY_CHARS);
    if (!transcript) {
      throw new Refusal(422, "I could not make out any words in that push-to-talk request.");
    }
    // It took a while to hear the words, and the permission may have been taken back meanwhile.
    mayStillTalk();
    const talkOnly = pass.is === "talk" || talkFor !== undefined;
    // The device counts from when it sent this, so making out the words is part of its wait.
    const left = Math.max(0, waitForReplyMs - (performance.now() - began));
    return giveToHer(host, device, transcript, left, talkOnly);
  });
  // Sent again by another device, she has it: the answer is for the one that asked first.
  const { status, body } = from === device.id ? await told : accepted(host, "");
  sendJson(response, status, body);
}

/** Ends when she has taken the words. What comes of them is wrapped, so as not to be waited for. */
async function giveToHer(
  host: CompanionRoutesHost,
  device: StoredDevice,
  transcript: string,
  waitForReplyMs: number,
  talkOnly: boolean,
): Promise<TakenMessage> {
  const view = publicView(device);
  const told = (what: Told | Promise<Told>): TakenMessage => ({
    from: device.id,
    told: Promise.resolve(what),
  });
  if (!talkOnly && host.deps.onFastVoiceCommand && host.isOwnerDevice(device)) {
    const fast = await host.deps.onFastVoiceCommand({
      transcript,
      device: view,
      eosAtMs: performance.now(),
    });
    if (fast.matched) {
      const reply = withoutSecrets(redactDataImageUris(fast.reply)).slice(0, MAX_REPLY_KEPT_CHARS);
      const moodSnap = fast.mood ? host.setMood(fast.mood) : host.moodChannel.snapshot();
      // Owner-only fast-path PTT frames may contain owner Mission Inbox summaries; never
      // broadcast them to non-owner household member streams.
      host.broadcastToTarget({ type: "said", text: transcript, from: device.name }, undefined, true);
      host.broadcastToTarget({ type: "reply-start" }, undefined, true);
      if (reply) host.broadcastToTarget({ type: "text", delta: reply }, undefined, true);
      host.broadcastToTarget({ type: "reply-end" }, undefined, true);
      return told({
        status: 200,
        body: {
          ok: fast.ok,
          status: "replied",
          fastPath: true,
          transcript,
          reply,
          ...(fast.earcon ? { earcon: fast.earcon } : {}),
          ...(fast.telemetry ? { telemetry: fast.telemetry } : {}),
          mood: moodSnap.mood,
          expression: moodSnap.expression,
          at: new Date(host.now()).toISOString(),
        },
      });
    }
  }
  if (host.deps.onPtt) {
    host.broadcast({ type: "said", text: transcript, from: device.name });
    const res = await host.deps.onPtt({ transcript, device: view, audioTaint: true });
    const reply = withoutSecrets(redactDataImageUris(res.reply)).slice(0, MAX_REPLY_KEPT_CHARS);
    const moodSnap = res.mood ? host.setMood(res.mood) : host.moodChannel.snapshot();
    host.broadcast({ type: "reply-start" });
    if (reply) host.broadcast({ type: "text", delta: reply });
    host.broadcast({ type: "reply-end" });
    return told({
      status: 200,
      body: {
        ok: true,
        status: "replied",
        transcript,
        reply,
        mood: moodSnap.mood,
        expression: moodSnap.expression,
        at: new Date(host.now()).toISOString(),
      },
    });
  }

  const waiterPromise =
    waitForReplyMs > 0
      ? new Promise<{ reply: string; mood: Mood; timedOut: boolean }>((resolve) => {
          const entry: PttWaiter = {
            said: transcript,
            resolve: (result: { reply: string; mood: Mood }) =>
              resolve({ ...result, timedOut: false }),
            timer: setTimeout(() => {
              const idx = host.pttWaiters.indexOf(entry);
              if (idx >= 0) host.pttWaiters.splice(idx, 1);
              resolve({
                reply: host.replySoFarTo(transcript),
                mood: host.moodChannel.snapshot().mood,
                timedOut: true,
              });
            }, waitForReplyMs),
          };
          entry.timer.unref?.();
          host.pttWaiters.push(entry);
        })
      : null;

  if (!host.deps.onSay(transcript, view, { audioTaint: true })) {
    if (waiterPromise) {
      const last = host.pttWaiters.pop();
      if (last) clearTimeout(last.timer);
    }
    throw new Refusal(429, "She already has a few messages waiting. Give her a moment.");
  }
  host.broadcast({ type: "said", text: transcript, from: device.name });

  if (!waiterPromise) return told(accepted(host, transcript));
  return told(
    waiterPromise.then((waited) => ({
      status: waited.timedOut ? 202 : 200,
      body: {
        ok: true,
        status: waited.timedOut ? "accepted" : "replied",
        transcript,
        reply: withoutSecrets(redactDataImageUris(waited.reply)),
        mood: waited.mood,
        expression: moodExpressionLabel(waited.mood),
        at: new Date(host.now()).toISOString(),
      },
    })),
  );
}

export async function handleCompanionDndRoute(
  host: CompanionRoutesHost,
  request: IncomingMessage,
  response: ServerResponse,
  device: StoredDevice,
): Promise<void> {
  host.requireOwnerRole(device);
  const body = await readJson(request);
  const patch: Parameters<CompanionSenses["setDndState"]>[0] = {};
  const manualDnd = field(body, "manualDnd");
  const gameActive = field(body, "gameActive");
  const gameName = field(body, "gameName");
  const focusActive = field(body, "focusActive");
  const quietHoursActive = field(body, "quietHoursActive");
  const flush = field(body, "flush");
  if (typeof manualDnd === "boolean") patch.manualDnd = manualDnd;
  if (typeof gameActive === "boolean") patch.gameActive = gameActive;
  if (typeof gameName === "string" || gameName === null) patch.gameName = gameName;
  if (typeof focusActive === "boolean") patch.focusActive = focusActive;
  if (typeof quietHoursActive === "boolean") patch.quietHoursActive = quietHoursActive;
  if (typeof flush === "boolean") patch.flush = flush;
  const result = host.companionSenses.setDndState(patch);
  const snapshot = host.companionSenses.dndState();
  sendJson(response, 200, {
    ok: true,
    ...snapshot,
    flushedCount: result.flushedCount,
    flushedNotifications: result.flushedNotifications,
    summary: result.summary,
  });
}

export async function handlePhoneNotificationPostRoute(
  host: CompanionRoutesHost,
  request: IncomingMessage,
  response: ServerResponse,
  device: StoredDevice,
): Promise<void> {
  host.requireOwnerRole(device);
  const body = await readJson(request);
  const parsed = PhoneNotificationInputSchema.safeParse(body);
  if (!parsed.success) {
    throw new Refusal(400, parsed.error.issues[0]?.message ?? "Invalid phone notification payload.");
  }
  const result = host.companionSenses.receiveNotification(parsed.data, {
    id: device.id,
    name: device.name,
  });
  sendJson(response, result.status === "duplicate" ? 200 : 202, {
    ok: true,
    id: result.id,
    status: result.status,
    dndActive: result.dndActive,
    dndReasons: result.dndReasons,
    queueSize: result.queueSize,
    unreadCount: result.unreadCount,
  });
}

export function handlePhoneNotificationGetRoute(
  host: CompanionRoutesHost,
  response: ServerResponse,
): void {
  const dnd = host.companionSenses.dndState();
  sendJson(response, 200, {
    ok: true,
    enabled: host.companionSenses.isNotificationsEnabled,
    dndActive: dnd.dndActive,
    dndReasons: dnd.reasons,
    queued: host.companionSenses.queuedNotifications(),
    delivered: host.companionSenses.deliveredNotifications(),
    unreadCount: host.companionSenses.unreadCount(),
  });
}

export async function handlePhoneNotificationAckRoute(
  host: CompanionRoutesHost,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const body = await readJson(request);
  const rawIds = field(body, "ids");
  const ids = Array.isArray(rawIds)
    ? rawIds.filter((v): v is string => typeof v === "string").slice(0, 100)
    : undefined;
  const clearAll = field(body, "clearAll") === true;
  const unreadCount = host.companionSenses.ackNotifications({ ids, clearAll });
  sendJson(response, 200, { ok: true, unreadCount });
}

export async function handlePhonePresencePostRoute(
  host: CompanionRoutesHost,
  request: IncomingMessage,
  response: ServerResponse,
  device: StoredDevice,
): Promise<void> {
  host.requireOwnerRole(device);
  const body = await readJson(request);
  const parsed = PresenceInputSchema.safeParse(body);
  if (!parsed.success) {
    throw new Refusal(400, parsed.error.issues[0]?.message ?? "Invalid presence payload.");
  }
  const result = await host.companionSenses.updatePresence(parsed.data, {
    id: device.id,
    name: device.name,
  });
  sendJson(response, 200, result);
}

function ingestOfflineTurnsFallback(
  host: CompanionRoutesHost,
  deviceId: string,
  deviceName: string,
  turns: readonly OfflinePhoneTurnInput[],
): OfflineTurnSyncResult {
  let accepted = 0;
  let duplicates = 0;
  let rejected = 0;
  const issues: OfflineTurnSyncResult["issues"] = [];
  const syncedTurnIds: string[] = [];
  const originNodeId = `phone-${deviceId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 48)}`;

  for (const rawTurn of turns) {
    const parsed = OfflinePhoneTurnInputSchema.safeParse(rawTurn);
    if (!parsed.success) {
      rejected += 1;
      issues.push({
        key:
          typeof (rawTurn as { id?: unknown })?.id === "string"
            ? String((rawTurn as { id: string }).id).slice(0, 120)
            : "unknown-turn",
        originNodeId,
        reason: parsed.error.issues[0]?.message ?? "Malformed offline turn.",
      });
      continue;
    }
    const turn = parsed.data;
    const dedupKey = `${deviceId}\u0000${turn.id}`;
    if (host.fallbackOfflineTurnIds.has(dedupKey)) {
      duplicates += 1;
      syncedTurnIds.push(turn.id);
      continue;
    }
    const turnAtMs = Date.parse(turn.at);
    if (!Number.isFinite(turnAtMs) || turnAtMs > host.now() + 5 * 60_000) {
      rejected += 1;
      issues.push({
        key: turn.id,
        originNodeId,
        reason: "Invalid or future offline turn timestamp.",
      });
      continue;
    }
    const said = withoutSecrets(redactDataImageUris(turn.said)).trim();
    const reply = withoutSecrets(redactDataImageUris(turn.reply)).trim();
    const poison = detectMemoryPoisoning(said, [reply]);
    if (poison.poisoned) {
      rejected += 1;
      issues.push({
        key: turn.id,
        originNodeId,
        reason: `Suspected memory poisoning (${poison.category}).`,
      });
      continue;
    }
    host.fallbackOfflineTurnIds.add(dedupKey);
    host.fallbackOfflineTurns.push({
      id: turn.id,
      deviceId,
      deviceName,
      said,
      reply,
      at: new Date(turnAtMs).toISOString(),
      syncedAt: new Date(host.now()).toISOString(),
      ...(turn.mood ? { mood: turn.mood } : {}),
      ...(turn.model ? { model: turn.model } : {}),
    });
    if (host.fallbackOfflineTurns.length > 200) host.fallbackOfflineTurns.shift();
    accepted += 1;
    syncedTurnIds.push(turn.id);
  }

  return {
    accepted,
    duplicates,
    rejected,
    memoriesSynced: 0,
    episodesSynced: accepted,
    issues,
    syncedTurnIds,
  };
}

export async function handleSyncOfflineTurnsPostRoute(
  host: CompanionRoutesHost,
  request: IncomingMessage,
  response: ServerResponse,
  device: StoredDevice,
): Promise<void> {
  host.requireOwnerRole(device);
  const body = await readJsonWithLimit(request, MAX_OFFLINE_SYNC_BYTES);
  const rawTurns = field(body, "turns");
  if (!Array.isArray(rawTurns) || rawTurns.length === 0) {
    throw new Refusal(400, "Provide a non-empty turns array for offline sync.");
  }
  if (rawTurns.length > 50) {
    throw new Refusal(400, "At most 50 offline turns may be synced per request.");
  }
  // Accept both canonical { said, reply } and ergonomic { userText, assistantText } aliases.
  const normalizedTurns: OfflinePhoneTurnInput[] = rawTurns.map((entry) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return entry as OfflinePhoneTurnInput;
    }
    const obj = entry as Record<string, unknown>;
    return {
      ...(obj as Record<string, unknown>),
      said: typeof obj["said"] === "string" ? obj["said"] : String(obj["userText"] ?? ""),
      reply: typeof obj["reply"] === "string" ? obj["reply"] : String(obj["assistantText"] ?? ""),
    } as OfflinePhoneTurnInput;
  });

  const rawDeviceId = field(body, "deviceId");
  const syncDeviceId =
    typeof rawDeviceId === "string" && rawDeviceId.trim().length > 0
      ? rawDeviceId.trim().slice(0, 64)
      : device.id;

  let result: OfflineTurnSyncResult;
  const syncBridge = host.deps.memorySyncBridge ?? host.deps.getMemorySyncBridge?.() ?? null;
  if (syncBridge) {
    result = await syncBridge.ingestOfflinePhoneTurns({
      deviceId: syncDeviceId,
      deviceName: device.name,
      turns: normalizedTurns,
    });
  } else {
    result = ingestOfflineTurnsFallback(host, syncDeviceId, device.name, normalizedTurns);
  }

  sendJson(response, 200, { ok: true, ...result });
}

export function handleSyncOfflineTurnsGetRoute(
  host: CompanionRoutesHost,
  response: ServerResponse,
): void {
  const syncBridge = host.deps.memorySyncBridge ?? host.deps.getMemorySyncBridge?.() ?? null;
  const turns = syncBridge
    ? syncBridge.listSyncedOfflineTurns(50)
    : [...host.fallbackOfflineTurns].reverse();
  sendJson(response, 200, { ok: true, count: turns.length, turns });
}

export async function handleSayRoute(
  host: CompanionRoutesHost,
  request: IncomingMessage,
  response: ServerResponse,
  device: StoredDevice,
): Promise<void> {
  const now = host.now();
  if (host.says.over(device.id, now)) {
    throw new Refusal(429, "That is a lot of messages. Give her a minute.");
  }
  // Counted before the body is read: many requests sent at once must not all slip past
  // the check while their bodies are still arriving.
  host.says.add(device.id, now);
  const body = await readJson(request);
  const raw = field(body, "text");
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text.length === 0 || text.length > MAX_SAY_CHARS) {
    throw new Refusal(400, `A message needs 1 to ${MAX_SAY_CHARS} characters.`);
  }
  // Still paired? It could have been removed on the PC while the message was arriving.
  if (!host.getStoredDevices().includes(device)) throw new Refusal(401, NOT_PAIRED);
  await host.takenSays.once(field(body, "id"), async () => {
    if (!host.deps.onSay(text, publicView(device))) {
      throw new Refusal(429, "She already has a few messages waiting. Give her a moment.");
    }
    // Her reply arrives after this, so it lands beneath the message it answers.
    if (host.isOwnerDevice(device)) {
      host.getHandoffContinuity().recordThreadTurn({
        role: "user",
        source: "mobile",
        from: device.name,
        text,
        emit: false,
      });
    }
    host.broadcast({ type: "said", text, from: device.name });
    return { from: device.id, told: Promise.resolve(accepted(host, text)) };
  });
  sendJson(response, 202, { ok: true });
}

const NO_VOICE = "Voice notes are not available right now.";

/** Spoken words in writing, for the two ways a recording comes in. */
async function inWords(
  onVoice: NonNullable<StationDeps["onVoice"]>,
  device: StoredDevice,
  samples: Float32Array,
): Promise<string> {
  const heard = await onVoice(samples, publicView(device)).catch((error: unknown) => {
    // The recogniser is fetched only once the user allows it at the PC; never from here.
    if (isHelperModelNotDownloaded(error)) {
      throw new Refusal(
        503,
        'Voice notes need a speech model that has not been downloaded to the PC yet. It can be allowed at the PC, in Settings under "Helper models". You can still type.',
        "speech-model",
      );
    }
    throw error;
  });
  return heard.replace(/\s+/g, " ").trim();
}

export async function handleVoiceRoute(
  host: CompanionRoutesHost,
  request: IncomingMessage,
  response: ServerResponse,
  device: StoredDevice,
): Promise<void> {
  const { onVoice } = host.deps;
  if (!onVoice) throw new Refusal(503, NO_VOICE);
  const now = host.now();
  if (host.says.over(device.id, now)) {
    throw new Refusal(429, "That is a lot of messages. Give her a minute.");
  }
  host.says.add(device.id, now);
  const contentType =
    (request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (!contentType.startsWith("audio/")) {
    throw new Refusal(415, "Send voice notes as audio.");
  }
  const raw = await readBinary(request, MAX_VOICE_BYTES);
  let samples: Float32Array;
  try {
    samples = await decodeAudioTo16kMono(raw, contentType);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not decode that voice note.";
    const status = /ffmpeg|Send voice notes as WAV/i.test(message) ? 415 : 400;
    throw new Refusal(status, message);
  }
  if (!host.getStoredDevices().includes(device)) throw new Refusal(401, NOT_PAIRED);
  const transcribed = await inWords(onVoice, device, samples);
  if (!transcribed) {
    throw new Refusal(422, "I could not make out any words in that voice note.");
  }
  const text = transcribed.slice(0, MAX_SAY_CHARS);
  if (!host.deps.onSay(text, publicView(device), { audioTaint: true })) {
    throw new Refusal(429, "She already has a few messages waiting. Give her a moment.");
  }
  host.broadcast({ type: "said", text, from: device.name });
  sendJson(response, 202, { ok: true, transcript: text });
}

export async function handleReceiveFederationRoute(
  host: Pick<CompanionRoutesHost, "deps" | "now">,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (!host.deps.federation?.enabled) {
    throw new Refusal(404, "Station-to-station federation is disabled.");
  }
  const body = await readJson(request);
  if (
    typeof body !== "object" ||
    body === null ||
    Array.isArray(body) ||
    typeof (body as Record<string, unknown>)["senderId"] !== "string" ||
    typeof (body as Record<string, unknown>)["peerId"] !== "string" ||
    typeof (body as Record<string, unknown>)["issuedAtMs"] !== "number" ||
    typeof (body as Record<string, unknown>)["nonce"] !== "string" ||
    typeof (body as Record<string, unknown>)["signature"] !== "string" ||
    typeof (body as Record<string, unknown>)["payload"] !== "object" ||
    (body as Record<string, unknown>)["payload"] === null
  ) {
    throw new Refusal(400, "Malformed federation envelope.");
  }
  const envelope = body as FederationEnvelope;
  const verdict = host.deps.federation.receiveIncoming(envelope, host.now());
  if (!verdict.accepted || !verdict.payload) {
    throw new Refusal(
      403,
      withoutSecrets(redactDataImageUris(verdict.reason ?? "Rejected federation envelope.")),
    );
  }
  const reply = await host.deps.onFederationPayload?.(verdict.payload, envelope.senderId);
  const safeReply = reply
    ? (sanitizeFederationPayload(reply as unknown as Record<string, unknown>) ?? undefined)
    : undefined;
  sendJson(response, 200, {
    ok: true,
    accepted: verdict.payload.kind,
    ...(safeReply ? { reply: safeReply } : {}),
  });
}

export async function handleWebhookRoute(
  host: CompanionRoutesHost,
  request: IncomingMessage,
  response: ServerResponse,
  device: StoredDevice,
): Promise<void> {
  host.requireOwnerRole(device);
  if (!host.deps.onWebhook) {
    throw new Refusal(503, "Local webhooks are switched off.");
  }
  const now = host.now();
  if (host.says.over(device.id, now)) {
    throw new Refusal(429, "Too many webhook events. Slow down.");
  }
  host.says.add(device.id, now);
  const body = await readJson(request);
  const topic = String(field(body, "topic") ?? "").trim();
  if (!/^[A-Za-z0-9._/-]{1,80}$/.test(topic)) {
    throw new Refusal(
      400,
      "Give a valid webhook topic (1-80 characters of letters, digits, ., _, /, -).",
    );
  }
  const rawData = field(body, "data");
  const data =
    typeof rawData === "object" && rawData !== null && !Array.isArray(rawData)
      ? (rawData as Record<string, unknown>)
      : {};
  if (!host.deps.onWebhook({ topic, data, device: publicView(device) })) {
    throw new Refusal(429, "Event bus is busy.");
  }
  sendJson(response, 202, { ok: true });
}
