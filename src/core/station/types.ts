import type { ServerResponse } from "node:http";
import type { Mood } from "../../shared/ipc.ts";
import type {
  MissionInboxActRequest,
  MissionInboxActResult,
  MissionInboxSnapshot,
  WhereWereWeReport,
} from "../../shared/missionInbox.ts";
import { QUESTION_WORDS } from "../../shared/plainWords.ts";
import type { QuestionFacts } from "../../shared/questionFacts.ts";
import type {
  CompanionSenses,
  DndReason,
  PresenceSource,
  PresenceState,
} from "../companionSenses.ts";
import type {
  FourDeviceLeaseLedger,
  NotificationDismissalEvent,
  PendingHandoffCard,
  SessionContinuityManager,
} from "../continuity.ts";
import type { CrossDeviceDispatcher } from "../crossDevice.ts";
import type { EncryptedStore } from "../encryptedStore.ts";
import type { FederationPayload, StationFederation } from "../federation.ts";
import type { HandoffContinuityManager, MirroredThreadTurn } from "../handoffContinuity.ts";
import type { HouseholdIsolationManager, HouseholdRole } from "../household.ts";
import type { ApprovalCard } from "../missionApproval.ts";
import type { PinnedMissionView } from "../missionPlan.ts";
import type { CompanionPostureName, MoodStateChannel } from "../moodStream.ts";
import type { PostureHint } from "../multimodal.ts";
import type { CameraBorrowPurpose } from "../phone.ts";
import { cardFacts } from "../questionFacts.ts";
import type {
  VoiceStreamAudioFrame,
  VoiceStreamTurnHandler,
} from "../stationVoiceStream.ts";
import type { MemorySyncBridge } from "../sync/memorySyncBridge.ts";
import type { ShownTrace } from "../trace.ts";
import { MAX_VOICE_BYTES } from "../voiceWav.ts";

export interface PairedDevice {
  id: string;
  name: string;
  pairedAt: string;
  lastSeenAt: string | null;
  certSha256?: string;
  role?: HouseholdRole;
  userId?: string;
}

export interface StationAlert {
  id: string;
  kind: "order";
  title: string;
  body: string;
  at: string;
}

/** Approval card extended with optional sensitivity/classification metadata for remote PC-only enforcement. */
export interface StationApprovalCard extends ApprovalCard {
  pcOnly?: boolean;
  sensitive?: boolean;
  missionResume?: boolean;
  kind?: string;
  category?: string;
}

export const PC_ONLY_APPROVAL_REASON =
  "Approve sensitive, key, or mission-resume actions directly on your PC.";

const PC_ONLY_EXACT_KINDS = new Set([
  "mission_resume",
  "mission-resume",
  "crash_recovery",
  "crash-recovery",
  "key",
  "keys",
  "recovery",
  "secret",
  "secrets",
  "signing",
  "keyring",
  "credential",
  "credentials",
]);

const PC_ONLY_TEXT_RE =
  /\b(?:keys?|recovery|secrets?|signing|keyring|credentials?|passphrase|mission[-_ ]?resume|crash[-_ ]?recovery)\b/i;

const PC_ONLY_TITLE_RE =
  /\b(?:mission[-_ ]?resume|crash[-_ ]?recovery|keyring|recovery\s+key|signing\s+key|private\s+key|master\s+key|secret\s+key|key\s+rotation|credentials?)\b/i;

/**
 * True when an approval card MUST be approved directly on the physical PC and rejected
 * with HTTP 403 `pc-only-approval` from any remote phone/watch device, even with fresh biometrics.
 */
export function isPcOnlyApprovalCard(
  card: Partial<StationApprovalCard> | null | undefined,
): boolean {
  if (!card) return false;
  if (card.sensitive === true || card.pcOnly === true || card.missionResume === true) {
    return true;
  }
  const kind = typeof card.kind === "string" ? card.kind.trim().toLowerCase() : "";
  const category = typeof card.category === "string" ? card.category.trim().toLowerCase() : "";
  if (kind && (PC_ONLY_EXACT_KINDS.has(kind) || PC_ONLY_TEXT_RE.test(kind))) return true;
  if (category && (PC_ONLY_EXACT_KINDS.has(category) || PC_ONLY_TEXT_RE.test(category))) return true;
  const reason = typeof card.reason === "string" ? card.reason : "";
  if (reason && PC_ONLY_TEXT_RE.test(reason)) return true;
  const title = typeof card.title === "string" ? card.title : "";
  if (title && PC_ONLY_TITLE_RE.test(title)) return true;
  return false;
}

const isThisPc = (where: string): boolean => where === "this PC" || where === "here";

export function annotateApprovalCard(
  card: StationApprovalCard,
): StationApprovalCard & { pcOnly: boolean; facts: QuestionFacts } {
  const pcOnly = isPcOnlyApprovalCard(card);
  const facts =
    card.facts ??
    cardFacts({
      title: card.title,
      command: card.command,
      ...(card.sensitive === undefined ? {} : { sensitive: card.sensitive }),
      reason: card.reason,
      ...(isThisPc(card.where) ? {} : { elsewhere: card.where }),
    });
  return {
    ...card,
    pcOnly,
    facts:
      pcOnly && !facts.pcOnly
        ? { ...facts, pcOnly, pcOnlyReason: QUESTION_WORDS.onlyAtPc }
        : facts,
  };
}

export type StationEvent =
  /** A message from any device or the PC, shown in the thread. */
  | { type: "said"; text: string; from: string }
  | { type: "reply-start" }
  | { type: "text"; delta: string }
  | { type: "reply-end" }
  | {
      type: "mood";
      mood: string;
      expression?: string;
      posture?: CompanionPostureName;
      postureHint?: PostureHint;
      at?: string;
    }
  | { type: "activity"; label: string }
  | { type: "status"; state: "idle" | "thinking" }
  | { type: "caution"; message: string }
  /** An approval is waiting on the PC; it cannot be answered from here. */
  | { type: "needs-captain"; title: string }
  /** She spoke first (a reminder came due, a job finished). */
  | { type: "event"; text: string }
  /** A mission's step is waiting for a yes or no, which this device may give (or displays PC-only). */
  | { type: "approval"; card: StationApprovalCard }
  /** That question has been answered or taken down. */
  | { type: "approval-gone"; id: string }
  /** Cross-device notification dismissal revocation across desktop/phone/watch/room_voice_pe. */
  | { type: "notification-dismissed"; event: NotificationDismissalEvent }
  /** Owner-only PC-lock "Continue with Astra" handoff notification metadata (zero thread prose). */
  | { type: "handoff-ready"; ticket: PendingHandoffCard }
  /** Owner-only scrubbed desktop<->phone mirrored thread turn. */
  | { type: "thread-mirror"; turn: MirroredThreadTurn; pinnedMission?: PinnedMissionView | null }
  /** The one mission thread explicitly pinned at the PC for paired devices. */
  | { type: "pinned-mission"; mission: PinnedMissionView | null }
  /** Unified Mission Inbox snapshot shared live across desktop and Pocket Astra (owner-only). */
  | { type: "mission-inbox"; inbox: MissionInboxSnapshot }
  /** A triggered standing-order alert safe to show on paired phones. */
  | { type: "alert"; alert: StationAlert }
  /** Live Do-Not-Disturb / Game Mode state change affecting companion notifications. */
  | {
      type: "dnd";
      active: boolean;
      reasons: DndReason[];
      gameActive: boolean;
      gameName: string | null;
      queuedNotifications: number;
    }
  /** Companion Home/Away presence transition. */
  | {
      type: "presence";
      state: PresenceState;
      previousState: PresenceState | "unknown";
      source: PresenceSource;
      deviceName: string;
      at: string;
    }
  /** Phone notification intake / queue / flush summary. */
  | {
      type: "phone-notification";
      action: "delivered" | "queued" | "flushed";
      count: number;
      queuedNotifications: number;
      unreadNotifications: number;
      preview?: string;
    }
  /** Welcome-back routine briefing emitted on arriving home. */
  | {
      type: "welcome-back";
      summary: string;
      deliveredCount: number;
      completedMissions: string[];
      waitingApprovals: number;
      mood: string;
      at: string;
    }
  /** Progress update for a cross-device command dispatched via POST /api/command. */
  | {
      type: "command-progress";
      commandId: string;
      command: string;
      status: "accepted" | "running" | "completed" | "failed";
      detail?: string;
    }
  /** Desktop requested a bounded single-use camera frame from paired mobile devices. */
  | {
      type: "camera-request";
      requestId: string;
      nonce?: string;
      purpose: CameraBorrowPurpose;
      facing?: "back" | "front";
      expiresAt: number;
    }
  /** A pending camera borrow request was fulfilled, cancelled, or expired. */
  | {
      type: "camera-gone";
      requestId: string;
      reason?: "completed" | "cancelled" | "expired";
    }
  /** A borrowed camera upload completed and was validated (without leaking image bytes). */
  | {
      type: "camera-ready";
      requestId: string;
      mimeType: "image/jpeg" | "image/png";
      bytes: number;
    }
  /**
   * The watches that ask to be allowed to talk to her, and those that may. Owner-only. Never the
   * code: that is read off the watch.
   */
  | {
      type: "watch-talk";
      waiting: { id: string; name: string; seconds: number }[];
      allowed: { id: string; name: string; since: number }[];
    };

export interface DeviceRevokedEvent {
  readonly deviceId: string;
  readonly revokedAtMs: number;
  readonly reason: string;
  readonly deviceName?: string;
}

export interface RevokeDeviceEverywhereOptions {
  readonly reason?: string;
}

export interface RevokeDeviceEverywhereResult {
  readonly ok: true;
  readonly deviceId: string;
  readonly existed: boolean;
  readonly revokedAtMs: number;
  readonly reason: string;
  readonly droppedSseStreams: number;
  readonly droppedVoiceStreams: number;
  readonly elapsedMs: number;
  readonly hookNotified: boolean;
}

export interface StationTlsTelemetry {
  readonly mode: "hybrid-compatible" | "strict-pqc-only";
  readonly modeLabel: string;
  readonly strictPqcOnly: boolean;
  readonly minVersion: "TLSv1.3";
  readonly ecdhCurve: string;
  readonly pqcConnections: number;
  readonly classicalTls13Connections: number;
  readonly rejectedConnections: number;
  readonly lastNegotiatedGroup: string | null;
}

export interface StationSayOptions {
  /** True when the remote turn originated from a Station voice/PTT route (`WhisperInject` audio taint). */
  readonly audioTaint?: boolean;
}

export interface StationDeps {
  /** A private folder for the certificate, its key and the list of paired devices. */
  dir: string;
  port: number;
  /** A message typed or spoken on another device. */
  /** Returning false means the message was not taken (she is too busy); the device is told so. */
  onSay(text: string, device: PairedDevice, options?: StationSayOptions): boolean;
  /** Its user is writing or saying a message to her now. */
  onTyping?(device: PairedDevice): void;
  onStop(device: PairedDevice): void;
  /** `watch` may talk to her from now on: the owner said so on `by`. */
  onTalkAllowed?(watch: PairedDevice, by: PairedDevice): void;
  /** The last few exchanges, shown when a device connects. */
  recent?(): { said: string; reply: string; at: string }[];
  now?(): number;
  /**
   * The phone app, when it has been built on this computer: the file to hand to a paired
   * phone that asks for it. Null or left out: no app is offered.
   */
  phoneApp?(): { file: string; version: string } | null;
  /** A device was paired or unpaired: whatever shows how many there are is out of date. */
  onDevicesChanged?(): void;
  /**
   * The questions about mission steps that are open now and may be answered from a
   * device, and the way to answer one. Left out: devices are offered none.
   */
  approvals?: {
    cards(): StationApprovalCard[];
    /** Optional full card list (including sensitive/PC-only cards) for strict 403 pc-only-approval enforcement. */
    allCards?(): StationApprovalCard[];
    /** True when the answer settled the question. */
    answer(id: string, allowed: boolean, device: PairedDevice): boolean;
  };
  /**
   * The single mission explicitly pinned at the PC so paired devices can follow its
   * thread, add steering notes, or stop it. Pinning, unpinning and resuming stay at the PC.
   */
  pinnedMission?: {
    current(): PinnedMissionView | null;
    steer(missionId: string, note: string, device: PairedDevice): Promise<PinnedMissionView | null>;
    stop(missionId: string, device: PairedDevice): Promise<boolean>;
  };
  /** Unified Mission Inbox shared across desktop, CLI, voice, and Pocket Astra (owner-only). */
  missionInbox?: {
    snapshot(): MissionInboxSnapshot;
    whereWereWe(taskId?: string): WhereWereWeReport;
    act(req: MissionInboxActRequest, device: PairedDevice): Promise<MissionInboxActResult>;
    subscribe?(listener: (inbox: MissionInboxSnapshot) => void): () => void;
  };
  /** Per-turn traces for messages sent from paired devices (never desktop PC chat or notifications). */
  traces?(): ShownTrace[];
  /** Triggered standing-order alerts (never desktop notifications, screen captures, or local chat). */
  alerts?(sinceId?: string): StationAlert[];
  /** Transcribes a 16 kHz mono voice note from a signed-in device into text. */
  onVoice?(samples: Float32Array, device: PairedDevice): Promise<string>;
  /** Local LAN webhook push into the Tier 10 event bus (default-off when omitted). */
  onWebhook?(event: { topic: string; data: Record<string, unknown>; device: PairedDevice }): boolean;
  /** Optional multi-user household isolation manager enforcing owner-only routes & per-user roles. */
  household?: HouseholdIsolationManager;
  /** Optional station-to-station LAN/VPN federation manager (`POST /api/federation`). */
  federation?: StationFederation;
  /** Optional handler invoked after accepting a signed federation envelope. */
  onFederationPayload?(
    payload: FederationPayload,
    senderId: string,
  ): Promise<FederationPayload | undefined> | FederationPayload | undefined;
  /** Optional cross-device typed command dispatcher (`POST /api/command`). */
  crossDevice?: CrossDeviceDispatcher | (() => CrossDeviceDispatcher | null | undefined);
  /** Optional cross-device command handler override (`POST /api/command`). */
  onCommand?(req: {
    command: string;
    args: Record<string, unknown>;
    device: PairedDevice;
  }):
    | Promise<{ ok: boolean; commandId?: string; result?: unknown; error?: string }>
    | { ok: boolean; commandId?: string; result?: unknown; error?: string };
  /** Optional callback receiving validated borrowed phone camera frames (`POST /api/camera/upload`). */
  onCameraUpload?(upload: {
    requestId: string;
    mimeType: "image/jpeg" | "image/png";
    data: Buffer;
    device: PairedDevice;
  }): Promise<void> | void;
  /** Optional session continuity manager (`POST /api/handoff`). */
  continuity?: SessionContinuityManager;
  /** Optional shared 4-device notification lease ledger (`desktop`/`phone`/`watch`/`room_voice_pe`). */
  leaseLedger?: FourDeviceLeaseLedger;
  /** Optional HMAC secret for Station `CrossDeviceApprovalToken` verification (defaults to CSPRNG). */
  approvalSecret?: string | Buffer;
  /** Optional high-level PC-lock handoff & live thread mirror manager. */
  handoffContinuity?: HandoffContinuityManager;
  /** Optional Companion Senses manager (phone notifications, DND/game queue, Home/Away presence). */
  companionSenses?: CompanionSenses;
  /** Optional live mood state broadcaster shared with `MoodStream` / desktop avatar stage. */
  moodChannel?: MoodStateChannel;
  /** Optional `MemorySyncBridge` persisting offline phone conversation turns & memories. */
  memorySyncBridge?: MemorySyncBridge;
  /** Optional lazy `MemorySyncBridge` getter (for daemons that initialize sync on demand). */
  getMemorySyncBridge?(): MemorySyncBridge | null;
  /**
   * Optional direct Push-to-Talk handler for `POST /api/companion/ptt`.
   * When omitted, `/api/companion/ptt` delegates to `onSay()` and awaits the streaming reply.
   */
  onPtt?(input: {
    transcript: string;
    device: PairedDevice;
    audioTaint?: boolean;
  }): Promise<{ reply: string; mood?: Mood }> | { reply: string; mood?: Mood };
  /**
   * Optional zero-LLM fast voice command hook invoked on owner PTT requests BEFORE LLM dispatch.
   * Returning `{ matched: false }` falls through to normal PTT / LLM handling.
   */
  onFastVoiceCommand?(input: {
    transcript: string;
    device: PairedDevice;
    eosAtMs: number;
  }): Promise<
    | { matched: false }
    | { matched: true; ok: boolean; reply: string; earcon?: string; mood?: Mood; telemetry?: unknown }
  >;
  /** Optional local VRM model provider enabling the Pocket Astra VRM preview toggle. */
  vrmModel?(): { file: string; name: string } | null;
  /**
   * The folder with the still pictures of the bundled character, asked at every request.
   * Null, or left out, while a character of the user's own is shown: then none is sent.
   */
  characterPictures?(): string | null;
  /** What she calls the owner, for the greeting on the owner's own devices. */
  callsUser?(): string;
  /**
   * Optional Phase v9.3 Track 1 Encrypted 3D Room Digital Twin & Tethered OpenXR Stereo AR bridge
   * backing `GET /api/room-twin/pins` and `POST /api/room-twin/anchor` over pinned `X25519MLKEM768` TLS.
   */
  roomTwinAr?: {
    getSpatialObjectPins(): Promise<
      readonly {
        readonly objectId: string;
        readonly label: string;
        readonly roomZone: string;
        readonly worldCenter: readonly [number, number, number];
        readonly confidence: number;
      }[]
    >;
    ingestAnchorTelemetry(input: {
      readonly anchorId: string;
      readonly locked: boolean;
      readonly currentDriftMeters: number;
      readonly maxObservedDriftMeters: number;
      readonly relocalizationCount: number;
      readonly stereoRenderHz: number;
      readonly tlsGroup?: string;
      readonly ipdMeters?: number;
      readonly pose?: {
        readonly x: number;
        readonly y: number;
        readonly z: number;
        readonly qx: number;
        readonly qy: number;
        readonly qz: number;
        readonly qw: number;
        readonly timestampMs: number;
      };
      readonly rawSensorDriftDeltaMeters?: readonly [number, number, number];
    }): Promise<{
      readonly ok: boolean;
      readonly status?: number;
      readonly code?: string;
      readonly message?: string;
      readonly anchor?: unknown;
      readonly stereo?: unknown;
    }>;
  };
  /**
   * Whoever holds a paired device asked for the sign-in password to be reset. Nothing
   * has been changed: the person at the PC is to be told, and may set a new one there.
   */
  onResetAsked?(device: PairedDevice): void;
  /**
   * Seals the certificate with its key, the paired devices and the sign-in account in the
   * store's folder (`station-tls.enc`, `station-devices.enc`, `station-account.enc`); the
   * key is handed to Node from memory and never written readable. The daemon always gives
   * one. Without it (her test rigs) they are plain files in `dir`.
   */
  encryptedStore?: EncryptedStore | null;
  /**
   * For tests: how the certificate is made, as `cert.pem` and `key.pem` in the folder given.
   * By default openssl makes it, or, sealed, she makes it herself in memory.
   */
  makeCertificate?(dir: string, addresses: string[]): Promise<void>;
  /** scrypt's N for the sign-in password. For tests; left out, the account's own. */
  passwordCost?: number;
  /** For tests: the addresses to listen for. By default this machine's private IPv4 addresses. */
  localAddresses?(): string[];
  /** Advertise `_astranavi._tcp.local` over mDNS while running (default true outside mocked certs). */
  mdns?: boolean;
  /**
   * When `true`, Station refuses classical-only TLS 1.3 (`X25519`/`P-256`) phone/watch/browser
   * clients and requires hybrid `X25519MLKEM768` exclusively. Defaults to `false` (hybrid PQC
   * preferred first with seamless TLS 1.3 `X25519`/`P-256` fallback for mobile/XR/browser clients).
   */
  strictPqcOnly?: boolean;
  /** Optional initial `handsOff` state (blocks remote voice stream upgrades until cleared). */
  handsOff?: boolean;
  /** Optional external `handsOff` predicate evaluated alongside `station.setHandsOff()`. */
  isHandsOff?(): boolean;
  /** Optional GameWatch predicate; when true, voice streams switch to the 0-VRAM `cpu_fast` lane. */
  isGameActive?(): boolean;
  /**
   * Optional handler for finalized `/api/voice/stream` turns.
   * Receives `{ auth: { authSource: "remote_voice", voiceDerivedProfile: true, audioTaint: true } }`,
   * `preferZeroVramTts`, and a live `AbortSignal` triggered immediately on barge-in `interrupt`.
   */
  onVoiceStreamTurn?: VoiceStreamTurnHandler;
  /** Optional custom decoder turning streamed raw Opus frames into 16 kHz mono float32 PCM. */
  decodeOpusFrames?(
    packets: readonly Buffer[],
    opts: { sampleRate: number; frameMs: number; signal: AbortSignal },
  ): Promise<Float32Array>;
  /**
   * Optional voice reply synthesizer returning the reply's sound, streamed before `reply-end`:
   * frames of 16-bit little-endian mono PCM at `sampleRate`.
   */
  synthesizeVoiceReply?(
    replyText: string,
    opts: {
      codec: "pcm16";
      sampleRate: 48_000 | 24_000 | 16_000;
      frameMs: number;
      preferZeroVramTts: boolean;
      signal: AbortSignal;
    },
  ): Promise<AsyncIterable<Uint8Array> | Iterable<Uint8Array> | null>;
  /** Optional per-frame streaming callback invoked as 20 ms Opus/PCM16 frames arrive over WSS. */
  onVoiceStreamFrame?(
    frame: VoiceStreamAudioFrame,
    meta: {
      device: PairedDevice;
      turnId: string;
      codec: "opus" | "pcm16";
      sampleRate: 48_000 | 16_000;
      frameMs: number;
    },
  ): void;
  /** Optional override for the voice WebSocket ping/pong heartbeat interval (default 20 s). */
  voiceStreamHeartbeatMs?: number;
  /**
   * Injectable hook invoked by `station.revokeDeviceEverywhere()` so callers (e.g. `PeerStateSyncEngine`)
   * can gossip revocation across peers without tight coupling.
   */
  onDeviceRevoked?(event: DeviceRevokedEvent): void | Promise<void>;
}

export type CompanionMeshTransport = "lan" | "tailscale" | "wireguard" | "loopback";

export interface CompanionMeshStatus {
  transport: CompanionMeshTransport;
  transportLabel: string;
  pinnedFingerprintDisplay: string | null;
  fingerprintLength: number;
  tlsPinVerified: boolean;
  deviceCertPinned: boolean;
  privateMeshActive: boolean;
  zeroRawSubnetTrust: true;
}

export interface CompanionRequestContext {
  callerAddress?: string;
  localAddress?: string;
  hostHeader?: string;
  tlsEncrypted?: boolean;
  clientCertPinned?: boolean;
}

/** What a connected device is sent besides the events themselves. */
export type Wire =
  | StationEvent
  /** `app` is true when the phone app has been built on the PC and can be downloaded. */
  | {
      type: "hello";
      device: string;
      app: boolean;
      vrmAvailable?: boolean;
      pictures: boolean;
      calls?: string;
    }
  /** Whether still pictures of her can be fetched has changed: another character is shown. */
  | { type: "pictures"; pictures: boolean }
  /** Initial snapshot delivered on `/api/mood/stream` and `/events`. */
  | {
      type: "mood-snapshot";
      mood: Mood;
      expression: string;
      posture: CompanionPostureName;
      postureHint: PostureHint;
      status: "idle" | "thinking";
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
      pendingApprovalsCount: number;
      activeMission: {
        id: string;
        title: string;
        state: string;
        doneSteps: number;
        totalSteps: number;
        wake: string | null;
      } | null;
      vrmAvailable: boolean;
      meshStatus?: CompanionMeshStatus | null;
      timestamp: string;
    }
  /** The session this connection was opened under has ended: the page asks to sign in again. */
  | { type: "signed-out" }
  | { type: "recent"; exchanges: { said: string; reply: string; at: string }[] };

export interface StoredDevice extends PairedDevice {
  /** SHA-256 of the device's token, in hex. The token itself is never kept. */
  tokenHash: string;
}

export interface OpenStream {
  response: ServerResponse;
  deviceId: string;
  /** The session it was opened under; the connection ends when that does. */
  session: string;
  kind: "events" | "mood";
  /** What this page was last told about pictures of her. */
  pictures: boolean;
  heartbeat: NodeJS.Timeout;
}

export type CameraUploadWaitResult =
  | {
      cancelled: false;
      requestId: string;
      mimeType: "image/jpeg" | "image/png";
      data: Buffer;
      deviceId: string;
      deviceName: string;
    }
  | {
      cancelled: true;
      requestId: string;
      reason?: string;
    };

export interface PendingCameraRequest {
  requestId: string;
  nonce: string;
  deviceId: string;
  purpose: CameraBorrowPurpose;
  facing?: "back" | "front";
  expiresAt: number;
}

export interface CameraWaiter {
  resolve: (res: CameraUploadWaitResult) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  cleanup?: () => void;
}

export interface PttWaiter {
  /** What was said: only the answer to that is for whoever waits here. */
  said: string;
  resolve: (res: { reply: string; mood: Mood }) => void;
  timer: NodeJS.Timeout;
}

export interface VoiceTicketEntry {
  deviceId: string;
  session: string;
  expiresAt: number;
}

export interface HandoverEntry {
  deviceId: string;
  expiresAt: number;
}

export interface TakeoverEntry {
  hash: Buffer;
  expiresAt: number;
}

export const CERT_FILE = "cert.pem";
export const KEY_FILE = "key.pem";
export const DEVICES_FILE = "devices.json";
/** Sealed, top-level in the data folder so key rotation re-seals them. */
export const STATION_TLS_FILE = "station-tls.enc";
export const STATION_DEVICES_FILE = "station-devices.enc";

export const MAX_BODY_BYTES = 8 * 1024;
export const MAX_OFFLINE_SYNC_BYTES = 256 * 1024;
export const MAX_PTT_JSON_BYTES = Math.ceil(MAX_VOICE_BYTES * 1.4) + 16 * 1024;
export const MAX_CAMERA_UPLOAD_BYTES = 4 * 1024 * 1024;
export const MAX_CAMERA_JSON_BYTES = Math.ceil(MAX_CAMERA_UPLOAD_BYTES * 1.4) + 16 * 1024;
/**
 * How much of a refused request's body is read and thrown away before it is answered, and
 * for how long at most (see `hearOutRequestBody` in listenerSecurity.ts): a little more than
 * the largest body taken at all.
 */
export const HEAR_OUT_MAX_BYTES = MAX_CAMERA_JSON_BYTES + 64 * 1024;
export const HEAR_OUT_MAX_MS = 5_000;
export const MAX_PENDING_CAMERA_REQUESTS = 8;
export const MAX_JSON_DEPTH = 16;
export const COMMAND_NONCE_TTL_MS = 5 * 60_000;
export const MAX_COMMAND_NONCES = 1000;
export const CAMERA_REQUEST_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const CAMERA_NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const COMMAND_NONCE_RE = /^[A-Za-z0-9._:-]{8,128}$/;

export const CAMERA_PURPOSES: ReadonlySet<string> = new Set([
  "document_scan",
  "two_factor_qr",
  "snapshot",
]);
export const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const MAX_SAY_CHARS = 2000;
export const MAX_DEVICES = 6;
export const MAX_NAME_CHARS = 40;
export const PAIRING_MS = 5 * 60_000;
export const WRONG_CODES_ALLOWED = 5;
export const MAX_STREAMS = 8;
export const MAX_STREAMS_PER_DEVICE = 2;
export const HEARTBEAT_MS = 25_000;
export const SAYS_PER_MINUTE = 12;
export const FAILED_AUTH_PER_MINUTE = 10;
export const MINUTE_MS = 60_000;
export const SEEN_EVERY_MS = 60_000;
export const RECENT_SHOWN = 10;
/** A device that lets this much pile up unread has stopped listening; it is let go. */
export const MAX_UNSENT_BYTES = 1024 * 1024;
/** How much of a reply under way is kept for a device that connects in the middle of it. */
export const MAX_REPLY_KEPT_CHARS = 20_000;

export const WRONG_CODE = "That code is wrong or has expired.";
export const NOT_PAIRED = "This device is not paired with her.";
export const TOO_MANY_TRIES = "Too many tries. Wait a minute.";
export const NO_ACCOUNT =
  "No name and password have been set for her station yet. Set them on the PC, in her settings under Phone & devices.";
export const SIGN_IN_FIRST = "Sign in first.";
export const WRONG_SIGN_IN = "That name or password is not right.";
export const WRONG_UNLOCK = "This device has to sign in with the password.";
export const KEY_NEEDS_THE_PASSWORD =
  "Sign out, sign in with the password, and switch this on within five minutes of doing so.";
export const ONE_TRY_AT_A_TIME = "The last try is still being checked. Wait a moment.";

/** What a device asks about signing in. All need the device to be paired; none needs it signed in already. */
export const ACCOUNT_ROUTES: ReadonlySet<string> = new Set([
  "GET /account",
  "POST /sign-in",
  "POST /unlock",
  "POST /sign-out",
  "POST /reset",
  "POST /unlock-key",
  "POST /unlock-key/forget",
]);

/** Letting a watch talk to her. The watch asks and collects; a signed-in phone allows and ends. */
export const TALK_ROUTES: ReadonlySet<string> = new Set([
  "POST /api/watch/talk/ask",
  "POST /api/watch/talk/collect",
  "POST /api/watch/talk/allow",
  "POST /api/watch/talk/end",
]);
export const TALK_ASKS_PER_MINUTE = 6;
export const TALK_ASKS_PER_HOUR = 20;
export const TALK_COLLECTS_PER_MINUTE = 60;
export const TALK_YESES_PER_MINUTE = 10;
export const WRONG_TALK_CODE = "That is not the code on the watch. Look at it once more.";
export const WATCH_MAY_NOT_TALK = "That watch may not talk to her. Allow it on your phone first.";
export const NOT_ASKING = "The watch is not asking any more. Get a new code on it.";

/** A code that hands a pairing over: far longer than the six digits typed by hand. */
export const HANDOVER_CODE = /^[A-Za-z0-9_-]{20,64}$/;
export const HANDOVER_MS = 2 * 60_000;
/** How long a token handed to the app waits to be used before the hand-over is dropped. */
export const TAKEOVER_MS = 5 * 60_000;
export const DOOR_PLACES_PER_ADDRESS = 12;
export const APP_PASS_MS = 2 * 60_000;
export const VOICE_TICKET_MS = 30_000;
export const MAX_VOICE_TICKETS = 32;
