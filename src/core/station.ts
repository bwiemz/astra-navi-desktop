import { execFile } from "node:child_process";
import {
  createHash,
  createPrivateKey,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
  X509Certificate,
} from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, mkdir, open, readdir, readFile, rm, rmdir } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import { createServer as createDoor, isIP, type Server as Door, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import type { TLSSocket } from "node:tls";
import type { Mood } from "../shared/ipc.ts";
import {
  emptyMissionInboxSnapshot,
  type HybridRecoveryProposal,
  type HybridRecoverySummary,
  type MissionInboxActRequest,
  type MissionInboxActResult,
  type MissionInboxSnapshot,
  type WhereWereWeReport,
} from "../shared/missionInbox.ts";
import {
  CompanionSenses,
  PhoneNotificationInputSchema,
  PresenceInputSchema,
  type CompanionSensesEvent,
  type DndReason,
  type PresenceSource,
  type PresenceState,
} from "./companionSenses.ts";
import {
  evaluateHandoffPrivacy,
  HandoffBlockedError,
  redactDataImageUris,
  scrubHandoffText,
  SessionContinuityManager,
  type ContinuityEndpoint,
  type FourDeviceLeaseLedger,
  type NotificationDismissalEvent,
  type PendingHandoffCard,
} from "./continuity.ts";
import {
  HandoffContinuityManager,
  type MirroredThreadTurn,
} from "./handoffContinuity.ts";
import {
  CrossDeviceConfirmationRequiredError,
  CrossDeviceDispatcher,
  CrossDeviceNotImplementedError,
  CrossDevicePolicyError,
  CrossDeviceValidationError,
  sanitizeOutboundPayload,
  type CrossDeviceApprovalToken,
} from "./crossDevice.ts";
import {
  renameReplacing,
  syncFolder,
  tempPathBeside,
  writeFileDurably,
  writeFlushedFile,
} from "./durableFile.ts";
import { readFileNoFollow, type EncryptedStore } from "./encryptedStore.ts";
import {
  sanitizeFederationPayload,
  type FederationEnvelope,
  type FederationPayload,
  type StationFederation,
} from "./federation.ts";
import type { HouseholdIsolationManager, HouseholdRole } from "./household.ts";
import { hearOutRequestBody } from "./listenerSecurity.ts";
import { detectMemoryPoisoning } from "./memory.ts";
import type { ApprovalCard } from "./missionApproval.ts";
import {
  isPcOnlyRecoveryProposal as isPcOnlyRecoveryProposalContent,
  toHybridRecoverySummary,
} from "./missionInbox.ts";
import {
  MoodStateChannel,
  moodExpressionLabel,
  normalizeMood,
  type CompanionPostureName,
  type LiveMoodSnapshot,
} from "./moodStream.ts";
import type { PostureHint } from "./multimodal.ts";
import { isPrivateIpv4 } from "./permissions.ts";
import {
  CONTINUITY_STREAM_PATH,
  CONTINUITY_WS_PROTOCOL,
  DESKTOP_ENDPOINT_LOCAL_ONLY_CODE,
  isRemoteContinuityEndpoint,
  isXrHighImpactCommand,
  StationContinuityHub,
  type ContinuityUpgradeAuthResult,
  type QueuedContinuityAction,
} from "./stationContinuityWs.ts";
import { parseIpv6Groups } from "./workerMesh.ts";
import type { CameraBorrowPurpose } from "./phone.ts";
import { startMdnsAdvertiser, type MdnsAdvertiserHandle } from "./mdns.ts";
import type { PinnedMissionView } from "./missionPlan.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import { privateRuntimeDirSync, withPrivateScratch } from "./ramDir.ts";
import { SealedDocument } from "./sealedFile.ts";
import { noteBroughtIn, notePlainCopyLeft, plainCopyIsHers } from "./sealedSince.ts";
import { withoutSecrets } from "./secrets.ts";
import { generateSelfSignedCertPem, writeSelfSignedCertFiles } from "./selfSignedCert.ts";
import {
  isAllowlistedSample2dRigAsset,
  normalizeSample2dRigManifest,
  SAMPLE_2D_RIG_ASSET_PREFIX,
  SAMPLE_2D_RIG_ASSET_URLS,
  SAMPLE_2D_RIG_MANIFEST,
  type Sample2dRigAssetPath,
} from "../shared/sample2dRig.ts";
import { FRESH_AUTH_MAX_AGE_MS, StationAccount } from "./stationAccount.ts";
import { stationPage } from "./stationPage.ts";
import { STATION_SCRIPT } from "./stationPageScript.ts";
import { STATION_STYLE } from "./stationPageStyle.ts";
import {
  AUDIO_WORKLET_SCRIPT,
  COMPANION_CAPABILITIES,
  COMPANION_PROTOCOL_VERSION,
  createRemoteVoiceAuthContext,
  isRemoteVoiceToolAllowed,
  MAX_VOICE_WS_FRAME_BYTES,
  MIN_COMPANION_PROTOCOL_VERSION,
  StationVoiceStreamServer,
  VOICE_WS_CLOSE_UNAUTHORIZED,
  VOICE_WS_PROTOCOL,
  VOICE_WS_TICKET_PREFIX,
  type CompanionCapability,
  type RemoteVoiceTurnAuthContext,
  type VoiceStreamAudioFrame,
  type VoiceStreamTurnContext,
  type VoiceStreamTurnHandler,
  type VoiceStreamTurnResult,
  type VoiceUpgradeAuthResult,
} from "./stationVoiceStream.ts";
import {
  OfflinePhoneTurnInputSchema,
  type MemorySyncBridge,
  type OfflinePhoneTurnInput,
  type OfflinePhoneTurnRecord,
  type OfflineTurnSyncResult,
} from "./sync/memorySyncBridge.ts";
import type { ShownTrace } from "./trace.ts";
import {
  decodeAudioTo16kMono,
  decodeOpusFramesTo16kMono,
  MAX_VOICE_BYTES,
} from "./voiceWav.ts";

export {
  COMPANION_CAPABILITIES,
  COMPANION_PROTOCOL_VERSION,
  createRemoteVoiceAuthContext,
  isRemoteVoiceToolAllowed,
  MAX_VOICE_WS_FRAME_BYTES,
  MIN_COMPANION_PROTOCOL_VERSION,
  type CompanionCapability,
  type RemoteVoiceTurnAuthContext,
  type VoiceStreamAudioFrame,
  type VoiceStreamTurnContext,
  type VoiceStreamTurnHandler,
  type VoiceStreamTurnResult,
};

/**
 * Her station: a small page she serves on the home network, so Captain's other devices
 * (a phone, a laptop) can talk to her while the PC sits in another room.
 *
 * It is built to be reachable by the household and by nobody else:
 * - Only addresses on this computer or the local network are answered at all.
 * - Everything travels encrypted, under a certificate made on this computer. No authority
 *   vouches for it, so a device warns the first time; the fingerprint shown on the PC is
 *   how the two are compared by eye.
 * - A device gets in by typing a six-digit code that is on the PC's screen for five
 *   minutes. In return it is given a long random token. Only a hash of that token is kept
 *   here, so reading her files does not yield a working token.
 * - Being paired is not enough to use her: whoever holds the device signs in with the
 *   name and password set at the PC, every time the page or the app is opened (see
 *   `stationAccount.ts`). Until one is set, a paired device can do nothing but say so.
 * - A device can talk to her and stop her. Questions she asks before acting in a
 *   conversation are answered at the PC and nowhere else. The one thing a device may
 *   say yes or no to is a step of a mission the user set going at the PC, and then
 *   only freshly signed in: within a few minutes of giving the password or passing
 *   the phone's own check (see `offerApproval`).
 */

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

function annotateApprovalCard(card: StationApprovalCard): StationApprovalCard & { pcOnly: boolean } {
  return {
    ...card,
    pcOnly: isPcOnlyApprovalCard(card),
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
  onStop(device: PairedDevice): void;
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
  /** Optional voice reply synthesizer returning binary reply frames streamed before `reply-end`. */
  synthesizeVoiceReply?(
    replyText: string,
    opts: {
      codec: "opus" | "pcm16";
      sampleRate: 48_000 | 16_000;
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

interface CompanionRequestContext {
  callerAddress?: string;
  localAddress?: string;
  hostHeader?: string;
  tlsEncrypted?: boolean;
  clientCertPinned?: boolean;
}

/** What a connected device is sent besides the events themselves. */
type Wire =
  | StationEvent
  /** `app` is true when the phone app has been built on the PC and can be downloaded. */
  | { type: "hello"; device: string; app: boolean; vrmAvailable?: boolean }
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

interface StoredDevice extends PairedDevice {
  /** SHA-256 of the device's token, in hex. The token itself is never kept. */
  tokenHash: string;
}

interface OpenStream {
  response: ServerResponse;
  deviceId: string;
  /** The session it was opened under; the connection ends when that does. */
  session: string;
  kind: "events" | "mood";
  heartbeat: NodeJS.Timeout;
}

const CERT_FILE = "cert.pem";
const KEY_FILE = "key.pem";
const DEVICES_FILE = "devices.json";
/** Sealed, top-level in the data folder so key rotation re-seals them. */
export const STATION_TLS_FILE = "station-tls.enc";
export const STATION_DEVICES_FILE = "station-devices.enc";

/** A certificate and its key as kept sealed, or null when the text is not a matching pair. */
function parseSealedTls(text: string): { cert: string; key: string } | null {
  try {
    const raw = JSON.parse(text) as { certPem?: unknown; keyPem?: unknown };
    if (typeof raw.certPem !== "string" || typeof raw.keyPem !== "string") return null;
    if (!new X509Certificate(raw.certPem).checkPrivateKey(createPrivateKey(raw.keyPem))) {
      return null;
    }
    return { cert: raw.certPem, key: raw.keyPem };
  } catch {
    return null;
  }
}

/** A readable file's bytes; null when there is none; "other" when what is there is not one. */
async function plainBytes(file: string): Promise<Buffer | null | "other"> {
  try {
    return await readFileNoFollow(file);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "other";
  }
}

/**
 * The certificate and key an older version kept readable in `dir`, or null. Taken only when
 * both are hers (`plainCopyIsHers`: left there when her data was first sealed, as they were
 * then). When either is not, neither is read as hers: each that is not is left where it is,
 * unread, and named. Without a store (her test rigs) they are the only copy, and are hers.
 */
async function readPlainCertificate(
  enc: EncryptedStore | null,
  dir: string,
): Promise<{ cert: string; key: string } | null> {
  const files = [join(dir, CERT_FILE), join(dir, KEY_FILE)];
  const found = await Promise.all(files.map((file) => plainBytes(file)));
  let hers = true;
  files.forEach((file, i) => {
    const bytes = found[i] ?? null;
    if (bytes === null || (enc === null && bytes !== "other")) return;
    if (bytes === "other" || !enc || !plainCopyIsHers(enc, file, bytes)) {
      if (enc) notePlainCopyLeft(enc, file);
      hers = false;
    }
  });
  const [cert, key] = found;
  if (!hers || !Buffer.isBuffer(cert) || !Buffer.isBuffer(key)) return null;
  try {
    new X509Certificate(cert); // throws when the file is not a certificate
  } catch {
    return null;
  }
  return { cert: cert.toString("utf8"), key: key.toString("utf8") };
}

/**
 * The certificate and its key from the sealed store. A sealed copy that does not open (her
 * data is locked) throws. With none yet, the pair an older version kept readable in `dir` is
 * taken when it is hers (so paired devices still know her), or `make` gives a new one; it is
 * sealed and read back. The readable pair is then deleted when it is hers or holds what the
 * sealed copy holds; any other is left where it is, unread, and named. Null only when there
 * is none and no `make`.
 */
async function sealedCertificate(
  enc: EncryptedStore,
  dir: string,
  make: (() => Promise<{ cert: string; key: string }>) | null,
): Promise<{ cert: string; key: string } | null> {
  let kept: { cert: string; key: string } | null = null;
  try {
    kept = parseSealedTls((await enc.readEncrypted(STATION_TLS_FILE)).toString("utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!kept) {
    const legacy = await readPlainCertificate(enc, dir);
    const made = legacy ?? (make ? await make() : null);
    if (made) {
      const text = JSON.stringify({ version: 1, certPem: made.cert, keyPem: made.key });
      await enc.writeEncrypted(STATION_TLS_FILE, text);
      if ((await enc.readEncrypted(STATION_TLS_FILE)).toString("utf8") !== text) {
        throw new Error(`Could not verify the sealed copy "${STATION_TLS_FILE}".`);
      }
      kept = made;
    }
  }
  // The pair itself, and the copies a crash while one was being made left beside it
  // (`key.pem.new`, `key.pem.<pid>.new`), which are deleted unread.
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    if (!/^(?:key|cert)\.pem(?:(?:\.\d+)?\.new)?$/.test(name)) continue;
    const file = join(dir, name);
    if (name === CERT_FILE || name === KEY_FILE) {
      const bytes = await plainBytes(file);
      if (bytes === null) continue;
      const same = name === CERT_FILE ? kept?.cert : kept?.key;
      const removable =
        bytes !== "other" &&
        (plainCopyIsHers(enc, file, bytes) ||
          (same !== undefined && bytes.equals(Buffer.from(same))));
      if (!removable) {
        notePlainCopyLeft(enc, file);
        continue;
      }
      noteBroughtIn(enc, file);
    }
    await rm(file, { force: true });
  }
  return kept;
}

/**
 * Seals what an older version left readable in the station's folder (its certificate and
 * key, the paired devices, the name and password devices sign in with) and removes the
 * folder, without starting the station. Her daemon does this at every start, so that
 * nothing readable waits there for the day the station is next turned on.
 */
export async function sealLegacyStationFiles(dir: string, enc: EncryptedStore): Promise<void> {
  try {
    await readdir(dir);
  } catch {
    return; // no such folder: nothing was left
  }
  await sealedCertificate(enc, dir, null);
  await new SealedDocument(join(dir, DEVICES_FILE), enc, STATION_DEVICES_FILE).read();
  await new StationAccount({ dir, encryptedStore: enc }).load();
  await rmdir(dir).catch(() => undefined);
}

const MAX_BODY_BYTES = 8 * 1024;
const MAX_OFFLINE_SYNC_BYTES = 256 * 1024;
const MAX_PTT_JSON_BYTES = Math.ceil(MAX_VOICE_BYTES * 1.4) + 16 * 1024;
const MAX_CAMERA_UPLOAD_BYTES = 4 * 1024 * 1024;
const MAX_CAMERA_JSON_BYTES = Math.ceil(MAX_CAMERA_UPLOAD_BYTES * 1.4) + 16 * 1024;
/**
 * How much of a refused request's body is read and thrown away before it is answered, and
 * for how long at most (see `hearOutRequestBody` in listenerSecurity.ts): a little more than
 * the largest body taken at all.
 */
const HEAR_OUT_MAX_BYTES = MAX_CAMERA_JSON_BYTES + 64 * 1024;
const HEAR_OUT_MAX_MS = 5_000;
const MAX_PENDING_CAMERA_REQUESTS = 8;
const MAX_JSON_DEPTH = 16;
const COMMAND_NONCE_TTL_MS = 5 * 60_000;
const MAX_COMMAND_NONCES = 1000;
const CAMERA_REQUEST_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const CAMERA_NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const COMMAND_NONCE_RE = /^[A-Za-z0-9._:-]{8,128}$/;

function exceedsJsonDepth(value: unknown, limit = MAX_JSON_DEPTH, depth = 0): boolean {
  if (depth > limit) return true;
  if (Array.isArray(value)) {
    return value.some((item) => exceedsJsonDepth(item, limit, depth + 1));
  }
  if (typeof value === "object" && value !== null) {
    return Object.values(value as Record<string, unknown>).some((v) =>
      exceedsJsonDepth(v, limit, depth + 1),
    );
  }
  return false;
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
const CAMERA_PURPOSES: ReadonlySet<string> = new Set([
  "document_scan",
  "two_factor_qr",
  "snapshot",
]);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const MAX_SAY_CHARS = 2000;
export const MAX_DEVICES = 6;
const MAX_NAME_CHARS = 40;
const PAIRING_MS = 5 * 60_000;
const WRONG_CODES_ALLOWED = 5;
const MAX_STREAMS = 8;
const MAX_STREAMS_PER_DEVICE = 2;
const HEARTBEAT_MS = 25_000;
const SAYS_PER_MINUTE = 12;
const FAILED_AUTH_PER_MINUTE = 10;
const MINUTE_MS = 60_000;
const SEEN_EVERY_MS = 60_000;
const RECENT_SHOWN = 10;
/** A device that lets this much pile up unread has stopped listening; it is let go. */
const MAX_UNSENT_BYTES = 1024 * 1024;
/** How much of a reply under way is kept for a device that connects in the middle of it. */
const MAX_REPLY_KEPT_CHARS = 20_000;

const WRONG_CODE = "That code is wrong or has expired.";
const NOT_PAIRED = "This device is not paired with her.";
const TOO_MANY_TRIES = "Too many tries. Wait a minute.";
const NO_ACCOUNT =
  "No name and password have been set for her station yet. Set them on the PC, in her settings under Devices.";
const SIGN_IN_FIRST = "Sign in first.";
const WRONG_SIGN_IN = "That name or password is not right.";
const WRONG_UNLOCK = "This device has to sign in with the password.";
const KEY_NEEDS_THE_PASSWORD =
  "Sign out, sign in with the password, and switch this on within five minutes of doing so.";
const ONE_TRY_AT_A_TIME = "The last try is still being checked. Wait a moment.";

/** A refusal with the status it is answered with. Its message is shown on the device. */
class Refusal extends Error {
  readonly status: number;
  /**
   * What the device has to do first, for the page to show the right thing: set an
   * account at the PC, sign in, type the password, or complete fresh biometric step-up.
   */
  readonly need: "account" | "sign-in" | "password" | "fresh-biometric" | null;
  readonly extra?: Record<string, unknown>;

  constructor(
    status: number,
    message: string,
    need: "account" | "sign-in" | "password" | "fresh-biometric" | null = null,
    extra?: Record<string, unknown>,
  ) {
    super(message);
    this.status = status;
    this.need = need;
    this.extra = extra;
  }
}

/** Counts how often something happened lately, per key: the basis of every limit here. */
class Tally {
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly hits = new Map<string, number[]>();

  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  private recent(key: string, now: number): number[] {
    const kept = (this.hits.get(key) ?? []).filter((at) => now - at < this.windowMs);
    if (kept.length > 0) this.hits.set(key, kept);
    else this.hits.delete(key);
    return kept;
  }

  /** True once the limit has been reached for this key. */
  over(key: string, now: number): boolean {
    return this.recent(key, now).length >= this.limit;
  }

  add(key: string, now: number): void {
    const kept = this.recent(key, now);
    kept.push(now);
    this.hits.set(key, kept);
    // Many different keys (addresses) must not make this grow without end.
    if (this.hits.size > 500) {
      for (const other of [...this.hits.keys()]) this.recent(other, now);
    }
  }
}

/** The plain IPv4 address inside the form a connection reports ("::ffff:192.168.1.5"), or the address as it is. */
function plainAddress(address: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  return mapped?.[1] ?? address;
}

/**
 * True for a caller on this computer or on the local network: the only ones she answers.
 * Allows loopback (127.0.0.0/8, ::1), RFC 1918 private IPv4 (10/8, 172.16/12, 192.168/16),
 * RFC 6598 CGNAT / Tailscale IPv4 (100.64/10), and RFC 4193 ULA IPv6 (fc00::/7, including
 * Tailscale IPv6 fd7a:115c:a1e0::/48). Strictly rejects IPv4 link-local/metadata (169.254/16),
 * IPv6 link-local (fe80::/10), multicast (ff00::/8), and all public addresses.
 */
export function isAllowedClient(address: string | undefined): boolean {
  if (!address) return false;
  const trimmed = address.trim();
  if (!trimmed) return false;
  if (trimmed === "::1") return true;
  const plain = plainAddress(trimmed);
  const family = isIP(plain);
  if (family === 4) {
    if (!isPrivateIpv4(plain)) return false;
    const [a, b] = plain.split(".").map(Number);
    if (a === undefined || b === undefined) return false;
    return (
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) // private VPN meshes hand out these
    );
  }
  if (family === 6) {
    const groups = parseIpv6Groups(plain);
    if (!groups) return false;
    const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) {
      return true;
    }
    return (g0 & 0xfe00) === 0xfc00;
  }
  return false;
}

const TAILSCALE_MAGICDNS_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/i;
const WIREGUARD_IFACE_NAME_RE = /^(?:wg\d*|wireguard[\w-]*)$/i;

function isTailscaleCgnatIp(ip: string): boolean {
  if (isIP(ip) !== 4) return false;
  const parts = ip.split(".").map(Number);
  const a = parts[0];
  const b = parts[1];
  return a === 100 && b !== undefined && b >= 64 && b <= 127;
}

function isTailscaleIpv6(ip: string): boolean {
  const clean = ip.trim().replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (isIP(clean) !== 6) return false;
  const groups = parseIpv6Groups(clean);
  return (
    groups !== null &&
    groups[0] === 0xfd7a &&
    groups[1] === 0x115c &&
    groups[2] === 0xa1e0
  );
}

function isTailscaleMeshIp(ip: string): boolean {
  return isTailscaleCgnatIp(ip) || isTailscaleIpv6(ip);
}

function isLoopbackIp(ip: string): boolean {
  if (ip === "::1") return true;
  const family = isIP(ip);
  if (family === 4) return ip.startsWith("127.");
  if (family === 6) {
    const groups = parseIpv6Groups(ip);
    return (
      groups !== null &&
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0 &&
      groups[6] === 0 &&
      groups[7] === 1
    );
  }
  return false;
}

function isWireGuardLocalAddress(ip: string): boolean {
  if (!ip) return false;
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    if (!WIREGUARD_IFACE_NAME_RE.test(name)) continue;
    for (const entry of entries ?? []) {
      if (!entry.internal && plainAddress(entry.address) === ip) return true;
    }
  }
  return false;
}

export function classifyCompanionTransport(
  context?: CompanionRequestContext,
  wireguardIps?: ReadonlySet<string>,
): CompanionMeshTransport {
  const rawHost = context?.hostHeader?.trim() ?? "";
  const hostName = rawHost.startsWith("[")
    ? rawHost.slice(1, rawHost.indexOf("]") === -1 ? undefined : rawHost.indexOf("]")).toLowerCase()
    : rawHost.replace(/:\d{1,5}$/, "").replace(/\.$/, "").toLowerCase();
  const caller = context?.callerAddress ? plainAddress(context.callerAddress) : "";
  const local = context?.localAddress ? plainAddress(context.localAddress) : "";
  const isWg = (ip: string): boolean =>
    Boolean(ip) && (wireguardIps ? wireguardIps.has(ip) : isWireGuardLocalAddress(ip));

  if (isWg(local) || isWg(caller) || isWg(hostName)) {
    return "wireguard";
  }
  if (
    (hostName && (TAILSCALE_MAGICDNS_RE.test(hostName) || isTailscaleMeshIp(hostName))) ||
    (caller && isTailscaleMeshIp(caller)) ||
    (local && isTailscaleMeshIp(local))
  ) {
    return "tailscale";
  }
  if (!caller || isLoopbackIp(caller)) {
    if (
      hostName &&
      isIP(hostName) !== 0 &&
      !isLoopbackIp(hostName) &&
      isAllowedClient(hostName)
    ) {
      return "lan";
    }
    return "loopback";
  }
  return "lan";
}

/**
 * True when the request names this station by a bare address ("192.168.1.5:47821"),
 * localhost, or a valid Tailscale MagicDNS hostname (`*.ts.net`, already gated by
 * `isAllowedClient` private/CGNAT socket check). A page elsewhere that has pointed its
 * own name at this computer is turned away.
 */
export function namesAnAddress(host: string | undefined): boolean {
  if (!host) return false;
  const name = host.startsWith("[")
    ? host.slice(1, host.indexOf("]") === -1 ? undefined : host.indexOf("]"))
    : host.replace(/:\d{1,5}$/, "");
  return name === "localhost" || isIP(name) !== 0 || TAILSCALE_MAGICDNS_RE.test(name);
}

/** A device's name as it will be shown: one short line with nothing invisible in it. */
export function tidyDeviceName(raw: unknown): string {
  const name = (typeof raw === "string" ? raw : "")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NAME_CHARS)
    .trim();
  return name || "A device";
}

function hashOf(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

/** This machine's addresses on the local network. */
function privateAddresses(): string[] {
  const found: string[] = [];
  for (const group of Object.values(networkInterfaces())) {
    for (const entry of group ?? []) {
      if (entry.family === "IPv4" && !entry.internal && isAllowedClient(entry.address)) {
        found.push(entry.address);
      }
    }
  }
  return found;
}

/**
 * Flushes a file openssl wrote at `path` to the disk, first giving it `mode` when one is asked
 * for, through a handle opened without following a link at its name.
 */
async function flushWrittenFile(path: string, mode?: number): Promise<void> {
  const handle = await openNoFollow(path, fsConstants.O_WRONLY);
  try {
    if (mode !== undefined) await handle.chmod(mode);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Makes the certificate and its key with openssl, falling back to pure Node crypto when openssl is absent. */
async function makeWithOpenssl(dir: string, addresses: string[]): Promise<void> {
  const names = [...new Set([...addresses, "127.0.0.1"])].filter((entry) => isIP(entry) !== 0);
  // openssl writes through a link at a name it is given (the fixed `<file>.new` names were
  // written through one), so the files it writes into are made here first: new, at names
  // nobody can guess, exclusively and never through a link, the key owner-only.
  const cert = tempPathBeside(join(dir, CERT_FILE));
  const key = tempPathBeside(join(dir, KEY_FILE));
  let missingOpenssl = false;
  try {
    await writeFlushedFile(key, "", 0o600);
    await writeFlushedFile(cert, "", 0o644);
    await new Promise<void>((resolve, reject) => {
      execFile(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "ec",
          "-pkeyopt",
          "ec_paramgen_curve:prime256v1",
          "-nodes",
          "-keyout",
          key,
          "-out",
          cert,
          "-days",
          "3650",
          "-subj",
          "/CN=Astra Navi station",
          "-addext",
          `subjectAltName=${names.map((entry) => `IP:${entry}`).join(",")}`,
        ],
        { timeout: 30_000 },
        (error) => {
          if (!error) return resolve();
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            missingOpenssl = true;
            return resolve();
          }
          reject(
            new Error(
              `The certificate for other devices could not be made: ${error.message.split("\n")[0] ?? "openssl failed"}`,
            ),
          );
        },
      );
    });
    if (missingOpenssl) {
      await writeSelfSignedCertFiles(join(dir, KEY_FILE), join(dir, CERT_FILE), {
        commonName: "Astra Navi station",
        ipAddresses: names,
        days: 3650,
      });
      return;
    }
    // Flushed, then put in place, the key first, by renames tried again while Windows refuses
    // them for a moment; then the folder is flushed, so that the renames last.
    await flushWrittenFile(key, 0o600);
    await flushWrittenFile(cert);
    await renameReplacing(key, join(dir, KEY_FILE));
    await renameReplacing(cert, join(dir, CERT_FILE));
    await syncFolder(dir);
  } finally {
    await rm(key, { force: true });
    await rm(cert, { force: true });
  }
}

function isStoredDevice(value: unknown): value is StoredDevice {
  if (typeof value !== "object" || value === null) return false;
  const device = value as Record<string, unknown>;
  const roleOk =
    device["role"] === undefined || device["role"] === "owner" || device["role"] === "member";
  const certOk =
    device["certSha256"] === undefined ||
    (typeof device["certSha256"] === "string" && /^[0-9a-f]{64}$/i.test(device["certSha256"]));
  const userOk = device["userId"] === undefined || typeof device["userId"] === "string";
  return (
    typeof device["id"] === "string" &&
    typeof device["name"] === "string" &&
    typeof device["pairedAt"] === "string" &&
    (device["lastSeenAt"] === null || typeof device["lastSeenAt"] === "string") &&
    typeof device["tokenHash"] === "string" &&
    /^[0-9a-f]{64}$/.test(device["tokenHash"]) &&
    roleOk &&
    certOk &&
    userOk
  );
}

function publicView(device: StoredDevice): PairedDevice {
  return {
    id: device.id,
    name: device.name,
    pairedAt: device.pairedAt,
    lastSeenAt: device.lastSeenAt,
    ...(device.certSha256 !== undefined ? { certSha256: device.certSha256 } : {}),
    ...(device.role !== undefined ? { role: device.role } : {}),
    ...(device.userId !== undefined ? { userId: device.userId } : {}),
  };
}

/** What a device asks about signing in. All need the device to be paired; none needs it signed in already. */
const ACCOUNT_ROUTES: ReadonlySet<string> = new Set([
  "GET /account",
  "POST /sign-in",
  "POST /unlock",
  "POST /sign-out",
  "POST /reset",
  "POST /unlock-key",
  "POST /unlock-key/forget",
]);

/** The session a request names, in a header of its own beside the device's token. */
function sessionIn(request: IncomingMessage): string | undefined {
  const given = request.headers["x-session"];
  return typeof given === "string" && /^[A-Za-z0-9_-]{40,50}$/.test(given) ? given : undefined;
}

/** A code that hands a pairing over: far longer than the six digits typed by hand. */
const HANDOVER_CODE = /^[A-Za-z0-9_-]{20,64}$/;
const HANDOVER_MS = 2 * 60_000;
/** How long a token handed to the app waits to be used before the hand-over is dropped. */
const TAKEOVER_MS = 5 * 60_000;
const DOOR_PLACES_PER_ADDRESS = 12;
const APP_PASS_MS = 2 * 60_000;
const VOICE_TICKET_MS = 30_000;
const MAX_VOICE_TICKETS = 32;

export const STATION_SW_CACHE_NAME = "astra-station-shell-v5";
export const STATION_SW_CACHE_PREFIX = "astra-station-shell-";
export const STATION_SVG_SANDBOX_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

export const STATION_SW_SHELL_ASSETS: readonly string[] = [
  "/",
  "/station-app.js",
  "/station-app.css",
  "/audio-worklet.js",
  "/manifest.webmanifest",
  "/apple-touch-icon.png",
  ...SAMPLE_2D_RIG_ASSET_URLS,
];

export const STATION_SW_BYPASS_PREFIXES: readonly string[] = [
  "/api/",
  "/events",
  "/say",
  "/voice",
  "/unlock",
  "/approve",
  "/deny",
  "/pair",
  "/mission",
  "/alerts",
  "/state",
  "/handoff",
  "/sign-in",
  "/sign-out",
  "/account",
  "/reset",
  "/stop",
  "/traces",
  "/app/",
  "/app-pass",
  "/handover",
];

/** Builds the versioned Cache API Service Worker script served at `GET /sw.js`. */
export function buildStationServiceWorkerScript(): string {
  const shellAssetsJson = JSON.stringify(STATION_SW_SHELL_ASSETS);
  const bypassPrefixesJson = JSON.stringify(STATION_SW_BYPASS_PREFIXES);
  return [
    "(function () {",
    '  "use strict";',
    `  var CACHE_NAME = ${JSON.stringify(STATION_SW_CACHE_NAME)};`,
    `  var CACHE_PREFIX = ${JSON.stringify(STATION_SW_CACHE_PREFIX)};`,
    "  var PUSH_CONFIG = { pushEnabled: false };",
    `  var SHELL_ASSETS = ${shellAssetsJson};`,
    "  var SHELL_ASSET_SET = Object.create(null);",
    "  for (var i = 0; i < SHELL_ASSETS.length; i += 1) {",
    "    SHELL_ASSET_SET[SHELL_ASSETS[i]] = true;",
    "  }",
    `  var BYPASS_PREFIXES = ${bypassPrefixesJson};`,
    "",
    "  function hasSensitiveHeader(headers) {",
    '    if (!headers || typeof headers.get !== "function") return false;',
    "    return Boolean(",
    '      headers.get("Authorization") ||',
    '      headers.get("authorization") ||',
    '      headers.get("X-Session") ||',
    '      headers.get("x-session") ||',
    '      headers.get("Cookie") ||',
    '      headers.get("cookie")',
    "    );",
    "  }",
    "",
    "  function isBypassPath(pathname) {",
    '    if (pathname === "/api") return true;',
    "    for (var j = 0; j < BYPASS_PREFIXES.length; j += 1) {",
    "      var prefix = BYPASS_PREFIXES[j];",
    "      if (pathname === prefix || pathname.indexOf(prefix) === 0) return true;",
    "    }",
    "    return false;",
    "  }",
    "",
    "  function notifyClientsOfflineShell(pathname) {",
    '    if (!self.clients || typeof self.clients.matchAll !== "function") return;',
    '    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {',
    "      for (var k = 0; k < list.length; k += 1) {",
    "        try {",
    '          list[k].postMessage({ type: "astra-offline-shell", cached: true, path: pathname });',
    "        } catch (e) { /* ignore detached window */ }",
    "      }",
    "    }).catch(function () {});",
    "  }",
    "",
    '  self.addEventListener("install", function (event) {',
    "    event.waitUntil(",
    "      caches.open(CACHE_NAME).then(function (cache) {",
    "        return Promise.all(",
    "          SHELL_ASSETS.map(function (assetUrl) {",
    '            return fetch(new Request(assetUrl, { cache: "no-cache", credentials: "omit" }))',
    "              .then(function (res) {",
    "                if (res && res.ok) return cache.put(assetUrl, res.clone());",
    "              })",
    "              .catch(function () {});",
    "          })",
    "        );",
    "      }).then(function () {",
    "        return self.skipWaiting();",
    "      })",
    "    );",
    "  });",
    "",
    '  self.addEventListener("activate", function (event) {',
    "    event.waitUntil(",
    "      caches.keys().then(function (keys) {",
    "        return Promise.all(",
    "          keys.map(function (key) {",
    "            if (key !== CACHE_NAME && (key.indexOf(CACHE_PREFIX) === 0 || key.length > 0)) {",
    "              return caches.delete(key);",
    "            }",
    "            return Promise.resolve(false);",
    "          })",
    "        );",
    "      }).then(function () {",
    "        return self.clients.claim();",
    "      })",
    "    );",
    "  });",
    "",
    '  self.addEventListener("fetch", function (event) {',
    "    var req = event.request;",
    "    // HARD SECURITY BYPASS: strictly bypass Cache API for any non-GET, cross-origin,",
    "    // credential-bearing (Authorization / X-Session / Cookie), or API/dynamic route.",
    '    if (!req || req.method !== "GET") return;',
    "    var url = new URL(req.url);",
    "    if (url.origin !== self.location.origin) return;",
    "    if (hasSensitiveHeader(req.headers)) return;",
    "    if (isBypassPath(url.pathname)) return;",
    "    if (!SHELL_ASSET_SET[url.pathname]) return;",
    "",
    "    event.respondWith(",
    "      fetch(req).then(function (networkRes) {",
    '        if (networkRes && networkRes.ok && networkRes.type === "basic") {',
    "          var copy = networkRes.clone();",
    "          caches.open(CACHE_NAME).then(function (cache) {",
    "            return cache.put(url.pathname, copy);",
    "          }).catch(function () {});",
    "        }",
    "        return networkRes;",
    "      }).catch(function () {",
    "        return caches.open(CACHE_NAME).then(function (cache) {",
    "          return cache.match(url.pathname).then(function (cached) {",
    "            if (cached) {",
    '              if (url.pathname === "/") notifyClientsOfflineShell(url.pathname);',
    "              return cached;",
    "            }",
    '            return new Response("Offline shell asset unavailable.", {',
    "              status: 503,",
    '              headers: { "Content-Type": "text/plain; charset=utf-8" }',
    "            });",
    "          });",
    "        });",
    "      })",
    "    );",
    "  });",
    "",
    "  // W3C Web Push is strictly default-OFF (pushEnabled: false).",
    '  // Even when enabled, only zero-prose { kind: "wake" } pings are permitted.',
    '  self.addEventListener("push", function (event) {',
    "    if (!PUSH_CONFIG.pushEnabled) return;",
    "    var payload = null;",
    "    try {",
    "      payload = event.data ? event.data.json() : null;",
    "    } catch (e) {",
    "      payload = null;",
    "    }",
    '    if (!payload || payload.kind !== "wake") return;',
    "    event.waitUntil(",
    '      self.registration.showNotification("Astra Station", {',
    '        body: "Open Astra Station to check for updates.",',
    '        tag: "astra-wake"',
    "      })",
    "    );",
    "  });",
    "})();",
    "",
  ].join("\n");
}

const PLAIN_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
} as const;

function sendJson(response: ServerResponse, status: number, body: unknown, close = false): void {
  if (response.headersSent) return;
  response.writeHead(status, {
    ...PLAIN_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    ...(close ? { Connection: "close" } : {}),
  });
  response.end(JSON.stringify(body));
}

/** Reads a small JSON body up to `maxBytes`. Anything larger than the cap, or not JSON, is refused. */
function readJsonWithLimit(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  const kind = (request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
  if (kind !== "application/json") {
    return Promise.reject(new Refusal(415, "Send this as JSON."));
  }
  if (Number(request.headers["content-length"] ?? 0) > maxBytes) {
    return Promise.reject(new Refusal(413, "That is too long."));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const fail = (refusal: Refusal): void => {
      if (settled) return;
      settled = true;
      reject(refusal);
    };
    request.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        request.pause();
        fail(new Refusal(413, "That is too long."));
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (settled) return;
      settled = true;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown);
      } catch {
        reject(new Refusal(400, "That was not readable."));
      }
    });
    request.on("error", () => fail(new Refusal(400, "The message did not arrive whole.")));
    request.on("close", () => fail(new Refusal(400, "The message did not arrive whole.")));
  });
}

function readJson(request: IncomingMessage): Promise<unknown> {
  return readJsonWithLimit(request, MAX_BODY_BYTES);
}

/**
 * Answers a request that was refused or failed. The rest of its body is heard out first
 * (see `hearOutRequestBody`); when it could not all be, the answer says the connection
 * closes, and it is closed once the answer is out.
 */
async function answerFailure(
  request: IncomingMessage,
  response: ServerResponse,
  error: unknown,
): Promise<void> {
  const refusal = error instanceof Refusal ? error : null;
  if (!refusal) console.warn("[station] a request failed:", error);
  const whole = await hearOutRequestBody(request, HEAR_OUT_MAX_BYTES, HEAR_OUT_MAX_MS);
  const status = refusal?.status ?? 500;
  sendJson(
    response,
    status,
    refusal
      ? {
          ...(refusal.extra ?? {}),
          error: refusal.message,
          ...(refusal.need ? { need: refusal.need } : {}),
        }
      : { error: "Something went wrong on the PC." },
    // A body that was too long is not taken on this connection again either way.
    !whole || status === 413,
  );
  if (!whole) response.on("finish", () => request.socket.destroy());
}

/** Reads a raw binary upload up to `maxBytes`. Refuses larger payloads with 413. */
function readBinary(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  if (Number(request.headers["content-length"] ?? 0) > maxBytes) {
    return Promise.reject(new Refusal(413, "That voice clip is too long."));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const fail = (refusal: Refusal): void => {
      if (settled) return;
      settled = true;
      reject(refusal);
    };
    request.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        request.pause();
        fail(new Refusal(413, "That voice clip is too long."));
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    request.on("error", () => fail(new Refusal(400, "The voice note did not arrive whole.")));
    request.on("close", () => fail(new Refusal(400, "The voice note did not arrive whole.")));
  });
}

function field(body: unknown, key: string): unknown {
  return typeof body === "object" && body !== null
    ? (body as Record<string, unknown>)[key]
    : undefined;
}

export class Station {
  private readonly deps: StationDeps;
  private server: Server | null = null;
  private listeningPort = 0;
  /**
   * What actually listens on the port. It looks at the first byte of each connection:
   * an encrypted hello is handed to the server proper, and a browser that came without
   * "https://" is sent to the same address with it, instead of being hung up on.
   */
  private door: Door | null = null;
  private readonly callers = new Set<Socket>();
  private certificate: string | null = null;
  private stored: StoredDevice[] = [];
  private pairing: { code: string; expiresAt: number; wrong: number } | null = null;
  private readonly streams = new Set<OpenStream>();
  /** Who may use her once a device is paired: the name and password, and who is signed in. */
  readonly account: StationAccount;
  /** Short-lived passes for downloading the phone app, each with when it runs out. */
  private readonly appPasses = new Map<string, number>();
  /** Codes that carry a device's pairing over to the phone app, by code. */
  private readonly handovers = new Map<string, { deviceId: string; expiresAt: number }>();
  /**
   * Tokens given to the app that it has not used yet, by device. Until the app's first
   * request with it, the browser's token goes on working: a hand-over whose answer got
   * lost on the way leaves the pairing where it was.
   */
  private readonly takeovers = new Map<string, { hash: Buffer; expiresAt: number }>();
  private readonly says = new Tally(SAYS_PER_MINUTE, MINUTE_MS);
  private readonly failedAuth = new Tally(FAILED_AUTH_PER_MINUTE, MINUTE_MS);
  private saveChain: Promise<void> = Promise.resolve();
  /** What a device connecting in the middle of things needs to catch up. */
  private lastStatus: "idle" | "thinking" = "idle";
  private replySoFar: string | null = null;
  private mdnsHandle: MdnsAdvertiserHandle | null = null;
  private readonly defaultCrossDevice: CrossDeviceDispatcher;
  private readonly defaultContinuity: SessionContinuityManager;
  private handoffContinuityInstance: HandoffContinuityManager;
  private readonly companionSensesInstance: CompanionSenses;
  private readonly moodStateChannel: MoodStateChannel;
  private unsubSenses: (() => void) | null = null;
  private unsubMood: (() => void) | null = null;
  private unsubMissionInbox: (() => void) | null = null;
  private unsubHandoff: (() => void) | null = null;
  private readonly knownPcOnlyApprovalIds = new Set<string>();
  private readonly knownPcOnlyRecoveryIds = new Set<string>();
  private readonly fallbackOfflineTurns: OfflinePhoneTurnRecord[] = [];
  private readonly fallbackOfflineTurnIds = new Set<string>();
  private readonly pttWaiters: {
    resolve: (res: { reply: string; mood: Mood }) => void;
    timer: NodeJS.Timeout;
  }[] = [];
  private readonly pendingCameraRequests = new Map<
    string,
    {
      requestId: string;
      nonce: string;
      deviceId: string;
      purpose: CameraBorrowPurpose;
      facing?: "back" | "front";
      expiresAt: number;
    }
  >();
  private readonly cameraWaiters = new Map<
    string,
    {
      resolve: (res: CameraUploadWaitResult) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
      cleanup?: () => void;
    }
  >();
  /** Bounded replay-protection set for client-supplied `/api/command` nonces. */
  private readonly commandNonces = new Map<string, number>();
  /** Local hands-off flag enforced synchronously on voice stream upgrades and live sockets. */
  private handsOffActive = false;
  /** Short-lived single-use browser WebSocket tickets minted by `POST /api/voice/ticket`. */
  private readonly voiceTickets = new Map<
    string,
    { deviceId: string; session: string; expiresAt: number }
  >();
  /** Zero-dep RFC 6455 20 ms Opus/PCM16 voice stream server sharing Station's TLS listener. */
  private readonly voiceStreamServer: StationVoiceStreamServer;
  /** Phase v6.3: Live 4-device continuity WS/HTTP hub + cryptographic `CrossDeviceApprovalToken` verifier. */
  private readonly continuityHubInstance: StationContinuityHub;

  /** The paired devices: sealed when there is a store, otherwise `devices.json` in `dir`. */
  private readonly devicesDocument: SealedDocument;

  constructor(deps: StationDeps) {
    this.deps = deps;
    this.handsOffActive = deps.handsOff === true;
    this.account = new StationAccount({
      dir: deps.dir,
      now: () => this.now(),
      cost: deps.passwordCost,
      encryptedStore: deps.encryptedStore ?? null,
    });
    this.devicesDocument = new SealedDocument(
      join(deps.dir, DEVICES_FILE),
      deps.encryptedStore ?? null,
      STATION_DEVICES_FILE,
    );
    this.defaultCrossDevice = new CrossDeviceDispatcher({
      household: deps.household,
      now: () => this.now(),
    });
    this.defaultContinuity = new SessionContinuityManager({
      enabled: true,
      now: () => this.now(),
    });
    this.handoffContinuityInstance =
      deps.handoffContinuity ??
      new HandoffContinuityManager({
        continuity: deps.continuity ?? this.defaultContinuity,
        now: () => this.now(),
        getPinnedMission: () => this.deps.pinnedMission?.current() ?? null,
      });
    this.moodStateChannel = deps.moodChannel ?? new MoodStateChannel("neutral");
    this.companionSensesInstance =
      deps.companionSenses ??
      new CompanionSenses({
        now: () => this.now(),
        getPendingApprovals: () => this.deps.approvals?.cards() ?? [],
        getMissionsSummary: () => {
          const pinned = this.deps.pinnedMission?.current() ?? null;
          return {
            completed: pinned?.state === "completed" ? [pinned.title] : [],
            waiting:
              pinned &&
              (pinned.state === "awaiting_approval" ||
                pinned.state === "blocked" ||
                pinned.state === "planned")
                ? [pinned.title]
                : [],
            running: pinned?.state === "running" ? [pinned.title] : [],
            pinned,
          };
        },
        onMood: (mood, postureHint) => {
          this.setMood(mood, postureHint);
        },
      });
    this.voiceStreamServer = new StationVoiceStreamServer({
      authenticateUpgrade: (request, socket) => this.authenticateVoiceUpgrade(request, socket),
      onUpgraded: (socket) => this.releaseDoorSlotForUpgradedSocket(socket),
      isSessionAlive: (deviceId, session) =>
        this.stored.some((d) => d.id === deviceId) && this.account.alive(deviceId, session),
      isHandsOff: () => this.isHandsOff(),
      isGameActive: () => this.isGameActive(),
      onTurn: (turn) => this.handleVoiceStreamTurn(turn),
      onFrame: (frame, meta) => this.deps.onVoiceStreamFrame?.(frame, meta),
      heartbeatMs: deps.voiceStreamHeartbeatMs,
      now: () => this.now(),
    });
    this.continuityHubInstance = new StationContinuityHub({
      leaseLedger: deps.leaseLedger ?? (deps.continuity ?? this.defaultContinuity).leaseLedger,
      ...(deps.approvalSecret !== undefined ? { approvalSecret: deps.approvalSecret } : {}),
      authenticateUpgrade: (request) => this.authenticateContinuityUpgrade(request),
      onUpgraded: (socket) => this.releaseDoorSlotForUpgradedSocket(socket),
      isSessionAlive: (deviceId, session) =>
        this.stored.some((d) => d.id === deviceId) && this.account.alive(deviceId, session),
      externalApprovals: {
        findApprovalCard: (id) => {
          const card = this.findApprovalCardById(id);
          if (!card) return null;
          return {
            id: card.id,
            command: card.command,
            pcOnly: this.knownPcOnlyApprovalIds.has(id) || isPcOnlyApprovalCard(card),
            title: card.title,
          };
        },
        answerApprovalCard: (id, allow, dev) =>
          this.deps.approvals?.answer(id, allow, dev) === true,
      },
      onDismissalBroadcast: (event) => {
        this.broadcastToTarget({ type: "notification-dismissed", event }, undefined, true);
      },
      now: () => this.now(),
    });
    this.bindCompanionListeners();
  }

  private bindCompanionListeners(): void {
    this.unsubSenses ??= this.companionSensesInstance.subscribe((ev) => {
      this.forwardCompanionEvent(ev);
    });
    this.unsubMood ??= this.moodStateChannel.subscribe((snap) => {
      this.broadcastMoodSnapshot(snap);
    });
    if (!this.unsubMissionInbox && this.deps.missionInbox?.subscribe) {
      this.unsubMissionInbox = this.deps.missionInbox.subscribe((inbox) => {
        this.pushMissionInbox(inbox);
      });
    }
    this.unsubHandoff ??= this.handoffContinuityInstance.subscribe((ev) => {
      if (ev.type === "handoff-ready") {
        this.pushHandoffReady(ev.ticket);
      } else if (ev.type === "thread-mirror") {
        this.pushThreadMirror(ev.turn, ev.pinnedMission);
      }
    });
  }

  private unbindCompanionListeners(): void {
    this.unsubSenses?.();
    this.unsubSenses = null;
    this.unsubMood?.();
    this.unsubMood = null;
    this.unsubMissionInbox?.();
    this.unsubMissionInbox = null;
    this.unsubHandoff?.();
    this.unsubHandoff = null;
  }

  /** High-level PC-lock handoff & live thread mirror coordinator bound to this station. */
  get handoff(): HandoffContinuityManager {
    return this.handoffContinuityInstance;
  }

  /** Phase v6.3: Live 4-device continuity WS/HTTP hub bound to this station. */
  get continuityHub(): StationContinuityHub {
    return this.continuityHubInstance;
  }

  /** Phase v6.3: Shared 4-endpoint notification lease ledger bound to this station. */
  get leaseLedger(): FourDeviceLeaseLedger {
    return this.continuityHubInstance.leaseLedger;
  }

  /** Queues a room or desktop action for cryptographic Phone/Watch approval (blocked fail-closed when `pcOnly: true`). */
  queueContinuityAction(input: {
    actionId?: string;
    approvalId?: string;
    title: string;
    command: string;
    pcOnly?: boolean;
    sourceEndpoint?: ContinuityEndpoint;
    roomId?: string;
  }): QueuedContinuityAction {
    return this.continuityHubInstance.queueAction(input);
  }

  /** Registers an optional Ed25519 SPKI public key PEM for verifying device-signed `CrossDeviceApprovalToken`s. */
  registerDeviceApprovalPublicKey(deviceId: string, publicKeyPem: string): void {
    this.continuityHubInstance.registerDeviceApprovalPublicKey(deviceId, publicKeyPem);
  }

  /** Replaces the active `HandoffContinuityManager` and re-wires owner-only SSE forwarding. */
  attachHandoffContinuity(manager: HandoffContinuityManager): void {
    this.unsubHandoff?.();
    this.unsubHandoff = null;
    this.handoffContinuityInstance = manager;
    if (this.deps.pinnedMission) {
      manager.setPinnedMissionProvider(() => this.deps.pinnedMission?.current() ?? null);
    }
    this.unsubHandoff = manager.subscribe((ev) => {
      if (ev.type === "handoff-ready") {
        this.pushHandoffReady(ev.ticket);
      } else if (ev.type === "thread-mirror") {
        this.pushThreadMirror(ev.turn, ev.pinnedMission);
      }
    });
  }

  /** Companion Senses engine (phone notifications, DND/game queue, Home/Away presence). */
  get senses(): CompanionSenses {
    return this.companionSensesInstance;
  }

  /** Live mood state channel driving `/api/mood/stream` and Pocket Astra avatar expression. */
  get moodChannel(): MoodStateChannel {
    return this.moodStateChannel;
  }

  /** Updates Astra's live mood/expression and broadcasts immediately to SSE listeners. */
  setMood(mood: Mood | string, postureHint?: PostureHint): LiveMoodSnapshot {
    return this.moodStateChannel.update(mood, postureHint);
  }

  private forwardCompanionEvent(ev: CompanionSensesEvent): void {
    const p = ev.payload;
    if (ev.type === "dnd") {
      this.broadcast({
        type: "dnd",
        active: Boolean(p["active"]),
        reasons: (Array.isArray(p["reasons"]) ? p["reasons"] : []) as DndReason[],
        gameActive: Boolean(p["gameActive"]),
        gameName: typeof p["gameName"] === "string" ? p["gameName"] : null,
        queuedNotifications: Number(p["queuedNotifications"] ?? 0),
      });
    } else if (ev.type === "presence") {
      this.broadcast({
        type: "presence",
        state: (p["state"] === "away" ? "away" : "home") as PresenceState,
        previousState: (p["previousState"] ?? "unknown") as PresenceState | "unknown",
        source: (p["source"] ?? "combined") as PresenceSource,
        deviceName: String(p["deviceName"] ?? "Phone"),
        at: String(p["at"] ?? new Date(this.now()).toISOString()),
      });
    } else if (ev.type === "phone-notification") {
      this.broadcast({
        type: "phone-notification",
        action: (p["action"] ?? "delivered") as "delivered" | "queued" | "flushed",
        count: Number(p["count"] ?? 1),
        queuedNotifications: Number(p["queuedNotifications"] ?? 0),
        unreadNotifications: Number(p["unreadNotifications"] ?? 0),
        ...(typeof p["preview"] === "string" ? { preview: p["preview"] } : {}),
      });
    } else if (ev.type === "welcome-back") {
      this.broadcast({
        type: "welcome-back",
        summary: String(p["summary"] ?? ""),
        deliveredCount: Number(p["deliveredCount"] ?? 0),
        completedMissions: Array.isArray(p["completedMissions"])
          ? (p["completedMissions"] as string[])
          : [],
        waitingApprovals: Number(p["waitingApprovals"] ?? 0),
        mood: String(p["mood"] ?? "happy"),
        at: String(p["at"] ?? new Date(this.now()).toISOString()),
      });
    } else if (ev.type === "mood") {
      const m = normalizeMood(p["mood"]);
      const hint = p["postureHint"] as PostureHint | undefined;
      if (this.moodStateChannel.snapshot().mood !== m) {
        this.moodStateChannel.update(m, hint);
      }
    }
  }

  private broadcastMoodSnapshot(snap: LiveMoodSnapshot): void {
    const frame: StationEvent = {
      type: "mood",
      mood: snap.mood,
      expression: snap.expression,
      posture: snap.posture,
      postureHint: snap.postureHint,
      at: snap.updatedAt,
    };
    this.deliverToStreams(frame);
  }

  private buildMeshStatus(context?: CompanionRequestContext): CompanionMeshStatus {
    const transport = classifyCompanionTransport(context);
    const rawFp = this.fingerprint();
    const fp64 = rawFp ? rawFp.replaceAll(":", "").trim().toUpperCase() : "";
    const validFp64 = /^[0-9A-F]{64}$/.test(fp64) ? fp64 : null;
    const pinnedFingerprintDisplay = validFp64
      ? `${validFp64.slice(0, 12)}…${validFp64.slice(-12)}`
      : null;
    const tlsEncrypted = context?.tlsEncrypted ?? this.running;
    const transportLabel =
      transport === "tailscale"
        ? "Pinned Tailscale Mesh"
        : transport === "wireguard"
          ? "Pinned WireGuard Tunnel"
          : transport === "lan"
            ? "Pinned Local LAN"
            : "Local Loopback (TLS)";
    return {
      transport,
      transportLabel,
      pinnedFingerprintDisplay,
      fingerprintLength: validFp64 ? 64 : 0,
      tlsPinVerified: Boolean(validFp64 && tlsEncrypted),
      deviceCertPinned: Boolean(context?.clientCertPinned),
      privateMeshActive: transport === "tailscale" || transport === "wireguard",
      zeroRawSubnetTrust: true,
    };
  }

  /** Structured state snapshot served on `/api/companion/state` and `/api/mood/stream`. */
  companionState(
    includePrivate: boolean,
    isOwner = includePrivate,
    context?: CompanionRequestContext,
  ): {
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
  } {
    const moodSnap = this.moodStateChannel.snapshot();
    const dnd = this.companionSensesInstance.dndState();
    const pres = this.companionSensesInstance.presenceSnapshot();
    const cards = (this.deps.approvals?.cards() ?? []).map(annotateApprovalCard);
    const pendingRecoveries = isOwner ? this.pendingRecoveryProposals() : [];
    const pinned = this.deps.pinnedMission?.current() ?? null;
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
    const vrm = this.deps.vrmModel?.() ?? null;
    return {
      mood: moodSnap.mood,
      expression: moodSnap.expression,
      posture: moodSnap.posture,
      postureHint: moodSnap.postureHint,
      status: this.lastStatus,
      activeMission,
      pendingApprovalsCount: cards.length,
      pendingApprovals: includePrivate ? cards : [],
      pendingRecoveryCount: isOwner ? pendingRecoveries.length : 0,
      pendingRecoverySummary:
        isOwner && pendingRecoveries[0] ? toHybridRecoverySummary(pendingRecoveries[0]) : null,
      recoveryProposals: includePrivate ? pendingRecoveries : [],
      dndActive: dnd.dndActive,
      dndReasons: dnd.reasons,
      gameActive: dnd.gameActive || this.deps.isGameActive?.() === true,
      gameName: dnd.gameName,
      presence: {
        state: pres.state,
        source: pres.source,
        deviceName: pres.deviceName,
        updatedAt: pres.updatedAt,
      },
      unreadNotifications: this.companionSensesInstance.unreadCount(),
      queuedNotifications: dnd.queueSize,
      vrmAvailable: Boolean(vrm),
      vrmUrl: vrm ? "/api/avatar/vrm" : null,
      authenticatedSession: includePrivate,
      welcomeBack: includePrivate ? pres.lastWelcomeBack : null,
      meshStatus: isOwner ? this.buildMeshStatus(context) : null,
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      minCompanionProtocolVersion: MIN_COMPANION_PROTOCOL_VERSION,
      capabilities: [...COMPANION_CAPABILITIES],
      continuity: (() => {
        const snap = this.continuityHubInstance.snapshot();
        return {
          activeEndpoint: snap.activeEndpoint,
          activeRoom: snap.activeRoom,
          epoch: snap.epoch,
          pendingQueuedActions: includePrivate ? snap.pendingQueuedActions : 0,
        };
      })(),
      timestamp: new Date(this.now()).toISOString(),
    };
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** True when `handsOff` is active via `setHandsOff(true)` or the external `isHandsOff` hook. */
  isHandsOff(): boolean {
    return this.handsOffActive || this.deps.isHandsOff?.() === true;
  }

  /**
   * Toggles `handsOff` on the station. Enabling `handsOff` immediately blocks new voice upgrades
   * (`403 { error: "hands-off" }`) and closes + destroys active voice WS sockets in `< 50 ms`.
   */
  setHandsOff(off: boolean): void {
    this.handsOffActive = off;
    if (off) {
      this.voiceTickets.clear();
      this.dropVoiceStreams("hands-off");
    }
  }

  /** Immediately closes + destroys all active `/api/voice/stream` WebSocket connections (`< 50 ms`). */
  dropVoiceStreams(reason = "hands-off"): number {
    return this.voiceStreamServer.dropAll(reason);
  }

  /** Returns the count of currently open authenticated `/api/voice/stream` connections. */
  activeVoiceStreamCount(): number {
    return this.voiceStreamServer.activeCount();
  }

  /** Returns active SSE + voice WebSocket stream counts for a paired device (for Trust Ledger badges). */
  activeStreamsForDevice(deviceId: string): { sseCount: number; voiceCount: number } {
    let sseCount = 0;
    for (const stream of this.streams) {
      if (stream.deviceId === deviceId) sseCount += 1;
    }
    return {
      sseCount,
      voiceCount: this.voiceStreamServer.activeCountForDevice(deviceId),
    };
  }

  private isGameActive(): boolean {
    return this.deps.isGameActive?.() === true || this.companionSensesInstance.dndState().gameActive;
  }

  /**
   * Sets the name and password devices sign in with. Done at the PC only. Everyone
   * signed in is signed out, and every open connection closed: they sign in again.
   */
  async setAccount(username: string, password: string): Promise<void> {
    await this.account.set(username, password);
    this.voiceTickets.clear();
    this.voiceStreamServer.dropAll("signed-out", VOICE_WS_CLOSE_UNAUTHORIZED);
    for (const stream of [...this.streams]) {
      this.write(stream, { type: "signed-out" });
      this.closeStream(stream);
    }
  }

  private localAddresses(): string[] {
    return this.deps.localAddresses?.() ?? privateAddresses();
  }

  get running(): boolean {
    return this.door?.listening === true;
  }

  get port(): number {
    return this.running ? this.listeningPort : 0;
  }

  /** Makes the certificate when there is none yet, loads the paired devices, and starts answering. */
  async start(): Promise<void> {
    if (this.server) return;
    this.bindCompanionListeners();
    const { dir, port } = this.deps;
    const sealed = Boolean(this.deps.encryptedStore);
    // Sealed, nothing of hers is kept in `dir`: it is only where an older version left its
    // readable files, which are moved in below and the folder removed.
    if (!sealed) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700);
    }
    const { cert, key } = await this.loadCertificate();
    await this.loadDevices();
    await this.account.load();
    if (sealed) await rmdir(dir).catch(() => undefined);

    const server = createServer(
      {
        cert,
        key,
        minVersion: "TLSv1.2",
        handshakeTimeout: 10_000,
        requestCert: true,
        rejectUnauthorized: false,
      },
      (request, response) => {
        this.handle(request, response)
          .catch((error: unknown) => answerFailure(request, response, error))
          .catch(() => request.socket.destroy());
      },
    );
    // A slow or silent caller is hung up on instead of holding a place open.
    server.headersTimeout = 10_000;
    server.requestTimeout = 15_000;
    server.keepAliveTimeout = 5_000;
    server.maxHeadersCount = 40;
    server.maxConnections = 48;
    // Callers from outside the local network are dropped before the encrypted hello.
    server.on("connection", (socket) => {
      if (!isAllowedClient(socket.remoteAddress)) socket.destroy();
    });
    server.on("clientError", (_error, socket) => socket.destroy());
    server.on("tlsClientError", () => undefined);
    server.on("upgrade", (request, socket, head) => {
      const upgradePath = (request.url ?? "/").split("?")[0] ?? "/";
      if (upgradePath === CONTINUITY_STREAM_PATH) {
        this.continuityHubInstance.handleUpgrade(request, socket, head);
        return;
      }
      this.voiceStreamServer.handleUpgrade(request, socket, head);
    });

    const door = createDoor((socket) => this.greet(socket, server));
    door.maxConnections = 48;
    await new Promise<void>((resolve, reject) => {
      const failed = (error: NodeJS.ErrnoException): void => {
        reject(
          new Error(
            error.code === "EADDRINUSE"
              ? `Port ${port} is already in use by another program. Choose another port for other devices.`
              : `Other devices cannot be listened for: ${error.message}`,
            { cause: error },
          ),
        );
      };
      door.once("error", failed);
      door.listen(port, "0.0.0.0", () => {
        door.off("error", failed);
        door.on("error", (error) => console.warn("[station]", error));
        resolve();
      });
    });
    server.on("error", (error) => console.warn("[station]", error));
    const bound = door.address();
    this.listeningPort = typeof bound === "object" && bound !== null ? bound.port : port;
    this.certificate = cert;
    this.server = server;
    this.door = door;
    if (this.deps.mdns ?? !this.deps.makeCertificate) {
      this.mdnsHandle = await startMdnsAdvertiser({
        instanceName: "Astra Navi Desktop",
        port: this.listeningPort,
        addresses: this.localAddresses(),
        fingerprintTail: (this.fingerprint() ?? "").replaceAll(":", "").slice(-8),
      }).catch(() => null);
    }
  }

  /**
   * Meets one new connection. A caller from outside the local network is dropped at
   * once. The rest have a few seconds to say something: an encrypted hello goes on to
   * the server, a plain web request is pointed at the https address, and anything else
   * (or silence) is hung up on.
   */
  private greet(socket: Socket, server: Server): void {
    if (!isAllowedClient(socket.remoteAddress)) {
      socket.destroy();
      return;
    }
    // One address may hold a few connections at once, not every place there is.
    let sameCaller = 0;
    for (const other of this.callers) {
      if (other.remoteAddress === socket.remoteAddress) sameCaller += 1;
    }
    if (sameCaller >= DOOR_PLACES_PER_ADDRESS) {
      socket.destroy();
      return;
    }
    this.callers.add(socket);
    socket.once("close", () => this.callers.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(10_000, () => socket.destroy());
    socket.once("data", (first: Buffer) => {
      socket.setTimeout(0);
      // 0x16 is how every TLS handshake begins.
      if (first[0] === 0x16) {
        socket.pause();
        socket.unshift(first);
        server.emit("connection", socket);
        process.nextTick(() => socket.resume());
        return;
      }
      if (
        !/^(?:GET|HEAD) \S+ HTTP\/1\.[01]\r?\n/.test(first.subarray(0, 2048).toString("latin1"))
      ) {
        socket.destroy();
        return;
      }
      // Sent to this computer's own address as the caller reached it, never to
      // anything the request itself names.
      const here = (socket.localAddress ?? "").replace(/^::ffff:/, "");
      if (!isIP(here)) {
        socket.destroy();
        return;
      }
      const target = `https://${here}:${this.listeningPort}/`;
      // Answered and then closed from this side too: a caller that never hangs up must
      // not be able to sit on the place.
      socket.setTimeout(3000, () => socket.destroy());
      socket.end(
        `HTTP/1.1 301 Moved Permanently\r\nLocation: ${target}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: 0\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n`,

        () => socket.destroy(),
      );
    });
  }

  /** Stops answering and closes every connection. Paired devices stay paired. */
  async stop(): Promise<void> {
    const { server, door } = this;
    if (this.mdnsHandle) {
      await this.mdnsHandle.close().catch(() => undefined);
      this.mdnsHandle = null;
    }
    if (!server || !door) return;
    this.server = null;
    this.door = null;
    this.pairing = null;
    this.appPasses.clear();
    this.handovers.clear();
    this.takeovers.clear();
    this.voiceTickets.clear();
    this.pendingCameraRequests.clear();
    this.commandNonces.clear();
    this.knownPcOnlyApprovalIds.clear();
    this.knownPcOnlyRecoveryIds.clear();
    this.voiceStreamServer.dropAll("station-stopped");
    this.continuityHubInstance.dropAll("station-stopped");
    for (const waiter of this.cameraWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.cleanup?.();
      waiter.reject(new Error("Station stopped."));
    }
    this.cameraWaiters.clear();
    this.unbindCompanionListeners();
    for (const waiter of this.pttWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve({ reply: this.replySoFar ?? "", mood: this.moodStateChannel.snapshot().mood });
    }
    this.account.signEveryoneOut();
    for (const stream of [...this.streams]) this.closeStream(stream);
    await new Promise<void>((resolve) => {
      door.close(() => resolve());
      server.closeAllConnections();
      for (const caller of [...this.callers]) caller.destroy();
    });
    await this.saveChain.catch(() => undefined);
  }

  /** Where a device finds her, one address per network this computer is on. */
  addresses(): string[] {
    if (!this.running) return [];
    return this.localAddresses().map((address) => `https://${address}:${this.listeningPort}`);
  }

  /** The certificate's SHA-256 fingerprint, as a device shows it, for comparing by eye. */
  fingerprint(): string | null {
    if (!this.certificate) return null;
    try {
      return new X509Certificate(this.certificate).fingerprint256;
    } catch {
      return null;
    }
  }

  /** Opens five minutes in which one device may pair, with the code to show on the PC. */
  beginPairing(): { code: string; expiresAt: number } {
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    this.pairing = { code, expiresAt: this.now() + PAIRING_MS, wrong: 0 };
    return { code, expiresAt: this.pairing.expiresAt };
  }

  cancelPairing(): void {
    this.pairing = null;
  }

  devices(): PairedDevice[] {
    return this.stored.map(publicView);
  }

  /** Assigns optional household role, user id, or per-device certificate pin and persists it. */
  async setDeviceIdentity(
    deviceId: string,
    identity: { role?: HouseholdRole; userId?: string; certSha256?: string },
  ): Promise<boolean> {
    const target = this.stored.find((device) => device.id === deviceId);
    if (!target) return false;
    if (identity.certSha256 !== undefined) {
      const normalized = identity.certSha256.trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(normalized)) {
        throw new Error("Device certificate pin must be a 64-character SHA-256 hex string.");
      }
      target.certSha256 = normalized;
    }
    if (identity.role !== undefined) target.role = identity.role;
    if (identity.userId !== undefined) target.userId = identity.userId;
    await this.saveDevices();
    this.deps.onDevicesChanged?.();
    return true;
  }

  private purgeDeviceEphemeralTokens(deviceId: string): void {
    this.takeovers.delete(deviceId);
    for (const [code, entry] of this.handovers) {
      if (entry.deviceId === deviceId) this.handovers.delete(code);
    }
    for (const [ticket, entry] of this.voiceTickets) {
      if (entry.deviceId === deviceId) this.voiceTickets.delete(ticket);
    }
    for (const [requestId, entry] of [...this.pendingCameraRequests.entries()]) {
      if (entry.deviceId === deviceId) {
        this.cancelCameraRequest(requestId, "Device revoked.");
      }
    }
  }

  /** Unpairs a device: its token stops working at once and its open connections are closed. */
  async forget(id: string): Promise<void> {
    const before = this.stored.length;
    this.stored = this.stored.filter((device) => device.id !== id);
    this.purgeDeviceEphemeralTokens(id);
    for (const stream of [...this.streams]) {
      if (stream.deviceId === id) this.closeStream(stream);
    }
    this.voiceStreamServer.dropDevice(id, "revoked", VOICE_WS_CLOSE_UNAUTHORIZED);
    await this.account.forgetDevice(id);
    if (this.stored.length === before) return;
    await this.saveDevices();
    this.deps.onDevicesChanged?.();
  }

  /**
   * Atomically revokes a paired device everywhere within `< 100 ms`:
   * (a) drops ALL active SSE streams (`/events`, `/api/mood/stream`) and active `wss://` voice streams,
   * (b) purges all `StationAccount` sessions + biometric unlock keys for the device,
   * (c) forgets the device credential from `Station` immediately, and
   * (d) invokes the optional `onDeviceRevoked` hook (e.g. for `PeerStateSyncEngine` revocation gossip).
   */
  async revokeDeviceEverywhere(
    deviceId: string,
    opts?: RevokeDeviceEverywhereOptions,
  ): Promise<RevokeDeviceEverywhereResult> {
    const startedAt = performance.now();
    const revokedAtMs = this.now();
    const reason = opts?.reason?.trim() || "owner-revoke-everywhere";
    const existing = this.stored.find((device) => device.id === deviceId);
    const existed = existing !== undefined;

    // 1. Synchronously invalidate credentials, ephemeral tickets/handovers, and all active sockets.
    this.stored = this.stored.filter((device) => device.id !== deviceId);
    this.purgeDeviceEphemeralTokens(deviceId);

    let droppedSseStreams = 0;
    for (const stream of [...this.streams]) {
      if (stream.deviceId === deviceId) {
        this.closeStream(stream);
        droppedSseStreams += 1;
      }
    }
    const droppedVoiceStreams = this.voiceStreamServer.dropDevice(
      deviceId,
      "revoked",
      VOICE_WS_CLOSE_UNAUTHORIZED,
    );
    this.continuityHubInstance.dropDevice(deviceId, "revoked");

    // 2. Purge all StationAccount sessions + biometric unlock keys for this device.
    await this.account.forgetDevice(deviceId);

    // 3. Persist removed credential and notify local listeners.
    if (existed) {
      await this.saveDevices();
      this.deps.onDevicesChanged?.();
    }

    // 4. Invoke optional revocation gossip hook (never rolls back local revocation on failure).
    let hookNotified = false;
    if (this.deps.onDeviceRevoked) {
      try {
        await this.deps.onDeviceRevoked({
          deviceId,
          revokedAtMs,
          reason,
          ...(existing ? { deviceName: existing.name } : {}),
        });
        hookNotified = true;
      } catch (error) {
        console.warn("[station] onDeviceRevoked hook failed:", error);
      }
    }

    return {
      ok: true,
      deviceId,
      existed,
      revokedAtMs,
      reason,
      droppedSseStreams,
      droppedVoiceStreams,
      elapsedMs: Math.max(0, performance.now() - startedAt),
      hookNotified,
    };
  }

  /** Puts a mission's question before every signed-in owner device that is connected. */
  offerApproval(card: StationApprovalCard): void {
    const annotated = annotateApprovalCard(card);
    if (annotated.pcOnly) {
      if (this.knownPcOnlyApprovalIds.size >= 500) {
        const oldest = this.knownPcOnlyApprovalIds.values().next().value;
        if (oldest) this.knownPcOnlyApprovalIds.delete(oldest);
      }
      this.knownPcOnlyApprovalIds.add(annotated.id);
    }
    this.broadcast({ type: "approval", card: annotated });
  }

  /** Takes it down again: it was answered somewhere, or is no longer asked. */
  withdrawApproval(id: string): void {
    this.knownPcOnlyApprovalIds.delete(id);
    this.broadcast({ type: "approval-gone", id });
  }

  /** Broadcasts an owner-only PC-lock "Continue with Astra" handoff card over SSE. */
  pushHandoffReady(ticket: PendingHandoffCard): void {
    this.broadcastToTarget({ type: "handoff-ready", ticket }, undefined, true);
  }

  /** Broadcasts an owner-only scrubbed desktop<->phone mirrored thread turn over SSE. */
  pushThreadMirror(turn: MirroredThreadTurn, pinnedMission?: PinnedMissionView | null): void {
    this.broadcastToTarget(
      {
        type: "thread-mirror",
        turn,
        ...(pinnedMission !== undefined ? { pinnedMission } : {}),
      },
      undefined,
      true,
    );
  }

  /** Sends the currently pinned mission snapshot (or null when unpinned) to connected devices. */
  updatePinnedMission(mission: PinnedMissionView | null): void {
    this.broadcast({ type: "pinned-mission", mission });
  }

  /** Broadcasts the live unified Mission Inbox snapshot to connected owner devices. */
  pushMissionInbox(inbox: MissionInboxSnapshot): void {
    this.broadcast({ type: "mission-inbox", inbox: this.annotateInboxSnapshot(inbox) });
  }

  /** Pushes a triggered standing-order alert to connected signed-in devices. */
  pushAlert(alert: StationAlert): void {
    this.broadcast({ type: "alert", alert });
  }

  /** Sends something that happened to every connected device. */
  broadcast(event: StationEvent): void {
    if (event.type === "mood") {
      this.moodStateChannel.update(event.mood, event.postureHint);
      return;
    }
    if (event.type === "status") {
      this.lastStatus = event.state;
      if (event.state === "idle") this.replySoFar = null;
    } else if (event.type === "reply-start") this.replySoFar = "";
    else if (event.type === "reply-end") {
      const completed = this.replySoFar ?? "";
      this.replySoFar = null;
      if (completed.trim()) {
        this.handoffContinuityInstance.recordThreadTurn({
          role: "assistant",
          source: "desktop",
          from: "Astra",
          text: completed,
          emit: false,
        });
      }
      if (this.pttWaiters.length > 0) {
        const waiter = this.pttWaiters.shift();
        if (waiter) {
          clearTimeout(waiter.timer);
          waiter.resolve({ reply: completed, mood: this.moodStateChannel.snapshot().mood });
        }
      }
    } else if (event.type === "text" && this.replySoFar !== null) {
      this.replySoFar = (this.replySoFar + event.delta).slice(-MAX_REPLY_KEPT_CHARS);
    }
    this.deliverToStreams(event);
  }

  private isMoodStreamEvent(event: StationEvent): boolean {
    return (
      event.type === "mood" ||
      event.type === "status" ||
      event.type === "dnd" ||
      event.type === "presence" ||
      event.type === "phone-notification" ||
      event.type === "welcome-back" ||
      event.type === "approval" ||
      event.type === "approval-gone" ||
      event.type === "notification-dismissed" ||
      event.type === "pinned-mission" ||
      event.type === "mission-inbox" ||
      event.type === "handoff-ready" ||
      event.type === "thread-mirror"
    );
  }

  private redactPinnedMissionForRole(
    mission: PinnedMissionView | null,
    isOwner: boolean,
  ): PinnedMissionView | null {
    if (!mission || isOwner) return mission;
    return {
      ...mission,
      steps: mission.steps.map((step) => {
        if (!("pendingRecovery" in step) || step.pendingRecovery === undefined) return step;
        const safeStep = { ...step };
        delete safeStep.pendingRecovery;
        return safeStep;
      }),
    };
  }

  private deliverToStreams(event: StationEvent): void {
    const moodAllowed = this.isMoodStreamEvent(event);
    for (const stream of [...this.streams]) {
      // Nothing more goes to a page whose session has ended, not even until its next
      // heartbeat: what is sent may be a reply, or a command waiting for a yes.
      if (!this.account.alive(stream.deviceId, stream.session)) {
        this.write(stream, { type: "signed-out" });
        this.closeStream(stream);
        continue;
      }
      if (stream.kind === "mood" && !moodAllowed) continue;
      const dev = this.stored.find((entry) => entry.id === stream.deviceId);
      if (!dev || !this.isOwnerDevice(dev)) {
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
          event.type === "thread-mirror"
        ) {
          continue;
        }
        if (event.type === "pinned-mission") {
          this.write(stream, {
            type: "pinned-mission",
            mission: this.redactPinnedMissionForRole(event.mission, false),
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
          this.write(stream, safeEvent);
          continue;
        }
      }
      this.write(stream, event);
    }
  }

  // ---------- certificate and devices on disk ----------

  /** A new certificate and key that never touch the data folder. */
  private async makeCertificateInMemory(
    enc: EncryptedStore,
  ): Promise<{ cert: string; key: string }> {
    const addresses = this.localAddresses();
    const hook = this.deps.makeCertificate;
    if (!hook) {
      const made = generateSelfSignedCertPem({
        commonName: "Astra Navi station",
        ipAddresses: [...new Set([...addresses, "127.0.0.1"])].filter((entry) => isIP(entry) !== 0),
        days: 3650,
      });
      return { cert: made.certPem, key: made.keyPem };
    }
    // A test's own way of making one writes files: it is given a private folder outside the
    // data folder (in memory where the system has one), which is removed straight after.
    return withPrivateScratch(privateRuntimeDirSync(enc.dataDir, "station"), async (scratch) => {
      await hook(scratch, addresses);
      const [cert, key] = await Promise.all([
        readFile(join(scratch, CERT_FILE), "utf8"),
        readFile(join(scratch, KEY_FILE), "utf8"),
      ]);
      new X509Certificate(cert); // throws when the file is not a certificate
      return { cert, key };
    });
  }

  private async loadCertificate(): Promise<{ cert: string; key: string }> {
    const { dir } = this.deps;
    const read = (): Promise<{ cert: string; key: string } | null> =>
      readPlainCertificate(null, dir);
    const enc = this.deps.encryptedStore;
    if (enc) {
      // Sealed: a copy that does not open throws, and the station does not start. A new
      // one is made in memory, never in the data folder.
      const kept = await sealedCertificate(enc, dir, () => this.makeCertificateInMemory(enc));
      if (!kept) throw new Error("The certificate for other devices could not be made.");
      return kept;
    }
    const existing = await read();
    if (existing) {
      await chmod(join(dir, KEY_FILE), 0o600).catch(() => undefined);
      return existing;
    }
    await (this.deps.makeCertificate ?? makeWithOpenssl)(dir, this.localAddresses());
    await chmod(join(dir, KEY_FILE), 0o600).catch(() => undefined);
    const made = await read();
    if (!made) throw new Error("The certificate for other devices could not be made.");
    return made;
  }

  private async loadDevices(): Promise<void> {
    if (this.devicesDocument.sealed) {
      // A sealed list that does not open throws: the station does not start without it.
      const text = await this.devicesDocument.read();
      let list: unknown;
      try {
        list = text === null ? [] : field(JSON.parse(text) as unknown, "devices");
      } catch (error) {
        console.warn("[station] the list of paired devices could not be read:", error);
      }
      if (text !== null && !Array.isArray(list)) {
        // It opened but is not a list of devices she can read: nobody is paired, he pairs
        // again, and the next save keeps his copy beside the new list.
        this.devicesDocument.keepAsideOnNextWrite();
      }
      this.stored = Array.isArray(list) ? list.filter(isStoredDevice).slice(0, MAX_DEVICES) : [];
      return;
    }
    const file = join(this.deps.dir, DEVICES_FILE);
    try {
      const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
      await chmod(file, 0o600).catch(() => undefined);
      const list = field(parsed, "devices");
      this.stored = Array.isArray(list) ? list.filter(isStoredDevice).slice(0, MAX_DEVICES) : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("[station] the list of paired devices could not be read:", error);
      }
      this.stored = [];
    }
  }

  private saveDevices(): Promise<void> {
    const file = join(this.deps.dir, DEVICES_FILE);
    const snapshot = JSON.stringify({ devices: this.stored }, null, 2);
    this.saveChain = this.saveChain
      .catch(() => undefined)
      .then(async () => {
        if (this.devicesDocument.sealed) {
          await this.devicesDocument.write(snapshot);
          return;
        }
        // Owner-only, flushed, at a temporary name never written through a link, and put in
        // place by a rename tried again while Windows refuses it for a moment.
        await writeFileDurably(file, snapshot);
      });
    return this.saveChain;
  }

  // ---------- requests ----------

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const caller = request.socket.remoteAddress;
    if (!isAllowedClient(caller)) {
      response.writeHead(403, { ...PLAIN_HEADERS, Connection: "close" }).end();
      request.socket.destroy();
      return;
    }
    if (!namesAnAddress(request.headers.host)) {
      throw new Refusal(421, "Reach her by the address shown on the PC.");
    }
    if (request.method !== "GET" && request.method !== "POST") {
      response.writeHead(405, { ...PLAIN_HEADERS, Allow: "GET, POST" }).end();
      return;
    }
    // Only the path matters; a query string is neither needed nor read.
    const path = (request.url ?? "/").split("?")[0] ?? "/";
    const address = plainAddress(caller ?? "");
    const route = `${request.method} ${path}`;

    if (route === "GET /") return this.sendPage(response);
    if (route === "GET /station-app.js") return this.sendStationScript(response);
    if (route === "GET /station-app.css") return this.sendStationStyle(response);
    if (route === "GET /manifest.webmanifest") return this.sendManifest(response);
    if (route === "GET /apple-touch-icon.png") return await this.sendTouchIcon(response);
    if (route === "GET /sw.js") return this.sendServiceWorker(response);
    if (route === "GET /audio-worklet.js") return this.sendAudioWorklet(response);
    if (request.method === "GET" && path.startsWith(SAMPLE_2D_RIG_ASSET_PREFIX)) {
      return await this.sendSample2dRigAsset(
        response,
        path.slice(SAMPLE_2D_RIG_ASSET_PREFIX.length),
      );
    }
    if (route === "POST /pair") return this.pair(request, response, address);
    if (route === "POST /api/federation") return this.receiveFederation(request, response);
    const pass = /^\/app\/([A-Za-z0-9_-]{20,64})\/(?:astra-navi|ai-chan)\.apk$/.exec(path)?.[1];
    if (request.method === "GET" && pass) return this.sendApp(response, pass, address);
    if (ACCOUNT_ROUTES.has(route)) {
      const device = this.authenticate(request, address);
      return this.signInRoute(route, request, response, device);
    }
    if (route === "POST /app-pass" || route === "POST /handover") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device);
      await readJson(request);
      return route === "POST /app-pass"
        ? this.issueAppPass(response)
        : this.issueHandover(request, response, device);
    }
    if (route === "POST /approve" || route === "POST /api/companion/approve") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device);
      return this.approve(request, response, device);
    }
    if (route === "GET /api/companion/state") {
      this.enforceMinCompanionProtocolVersion(request);
      const device = this.authenticate(request, address);
      const isOwner = this.isOwnerDevice(device);
      const hasSession = this.account.alive(device.id, sessionIn(request));
      const includePrivate = hasSession && isOwner;
      return sendJson(
        response,
        200,
        this.companionState(includePrivate, isOwner, {
          callerAddress: address,
          localAddress: request.socket.localAddress,
          hostHeader: request.headers.host,
          tlsEncrypted: Boolean((request.socket as Partial<TLSSocket>).encrypted),
          clientCertPinned: Boolean(device.certSha256),
        }),
      );
    }
    if (route === "POST /api/voice/ticket") {
      this.enforceMinCompanionProtocolVersion(request);
      const device = this.authenticate(request, address);
      const session = this.requireSession(request, device);
      this.requireOwnerRole(device);
      if (this.isHandsOff()) {
        throw new Refusal(403, "hands-off");
      }
      await readJson(request);
      return this.issueVoiceTicket(response, device, session);
    }
    if (route === "GET /api/mood/stream") {
      const device = this.authenticate(request, address);
      const session = this.requireSession(request, device, false);
      return this.openStream(response, device, session, "mood", {
        callerAddress: address,
        localAddress: request.socket.localAddress,
        hostHeader: request.headers.host,
        tlsEncrypted: Boolean((request.socket as Partial<TLSSocket>).encrypted),
        clientCertPinned: Boolean(device.certSha256),
      });
    }
    if (route === "POST /api/companion/ptt") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device);
      return this.handleCompanionPtt(request, response, device);
    }
    if (route === "GET /api/companion/dnd") {
      this.authenticate(request, address);
      return sendJson(response, 200, { ok: true, ...this.companionSensesInstance.dndState() });
    }
    if (route === "POST /api/companion/dnd") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device);
      return this.handleCompanionDnd(request, response, device);
    }
    if (route === "POST /api/phone/notifications") {
      const device = this.authenticate(request, address);
      return this.handlePhoneNotificationPost(request, response, device);
    }
    if (route === "GET /api/phone/notifications") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device, false);
      this.requireOwnerRole(device);
      return this.handlePhoneNotificationGet(response);
    }
    if (route === "POST /api/phone/notifications/ack") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device);
      this.requireOwnerRole(device);
      return this.handlePhoneNotificationAck(request, response);
    }
    if (route === "POST /api/phone/presence") {
      const device = this.authenticate(request, address);
      return this.handlePhonePresencePost(request, response, device);
    }
    if (route === "GET /api/phone/presence") {
      const device = this.authenticate(request, address);
      const hasSession = this.account.alive(device.id, sessionIn(request));
      const includePrivate = hasSession && this.isOwnerDevice(device);
      const snap = this.companionSensesInstance.presenceSnapshot();
      return sendJson(response, 200, {
        ok: true,
        ...snap,
        lastWelcomeBack: includePrivate ? snap.lastWelcomeBack : null,
        lockAuditCount: this.companionSensesInstance.lockAudit().length,
      });
    }
    if (route === "POST /api/sync/offline-turns") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device);
      return this.handleSyncOfflineTurnsPost(request, response, device);
    }
    if (route === "GET /api/sync/offline-turns") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device, false);
      this.requireOwnerRole(device);
      return this.handleSyncOfflineTurnsGet(response);
    }
    if (route === "GET /api/avatar/vrm") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device, false);
      return this.sendVrmModel(response);
    }
    if (route === "POST /api/command") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device);
      return this.handleCommand(request, response, device);
    }
    if (route === "POST /api/camera/request") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device);
      return this.handleCameraRequest(request, response, device);
    }
    if (route === "GET /api/camera/pending") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device, false);
      return this.handleCameraPending(response, device);
    }
    if (route === "POST /api/camera/cancel") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device);
      return this.handleCameraCancel(request, response, device);
    }
    if (route === "POST /api/camera/upload") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device);
      return this.handleCameraUpload(request, response, device);
    }
    if (route === "GET /api/handoff/pending") {
      const device = this.authenticate(request, address);
      this.requireOwnerRole(device);
      return this.handleHandoffPending(response);
    }
    if (route === "GET /api/handoff/thread") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device, false);
      this.requireOwnerRole(device);
      return this.handleHandoffThread(response);
    }
    if (route === "POST /api/handoff") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device);
      return this.handleHandoff(request, response, device);
    }
    if (route === "GET /api/continuity/state") {
      const device = this.authenticate(request, address);
      const isOwner = this.isOwnerDevice(device);
      const hasSession = this.account.alive(device.id, sessionIn(request));
      const snap = this.continuityHubInstance.snapshot();
      return sendJson(response, 200, {
        ok: true,
        activeEndpoint: snap.activeEndpoint,
        activeReason: snap.activeReason,
        epoch: snap.epoch,
        activeRoom: snap.activeRoom,
        endpoints: snap.endpoints,
        activeLeases: isOwner && hasSession ? snap.activeLeases : [],
        dismissedCount: snap.dismissedCount,
        connectedWsClients: snap.connectedWsClients,
        pendingQueuedActions: isOwner && hasSession ? snap.pendingQueuedActions : 0,
      });
    }
    if (route === "POST /api/continuity/presence") {
      const device = this.authenticate(request, address);
      this.requireOwnerRole(device);
      return this.handleContinuityPresencePost(request, response, device);
    }
    if (route === "POST /api/continuity/dismiss") {
      const device = this.authenticate(request, address);
      this.requireOwnerRole(device);
      return this.handleContinuityDismissPost(request, response);
    }
    if (route === "POST /api/continuity/approve/challenge") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device);
      this.requireOwnerRole(device);
      return this.handleContinuityApproveChallengePost(request, response, device);
    }
    if (route === "POST /api/continuity/approve") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device);
      this.requireOwnerRole(device);
      return this.handleContinuityApprovePost(request, response, device);
    }
    if (route === "GET /api/mission/inbox") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device, false);
      this.requireOwnerRole(device);
      return this.handleMissionInboxGet(request, response);
    }
    if (route === "POST /api/mission/inbox/act") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device);
      this.requireOwnerRole(device);
      return this.handleMissionInboxAct(request, response, device);
    }
    if (route === "GET /mission") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device, false);
      const mission = this.redactPinnedMissionForRole(
        this.deps.pinnedMission?.current() ?? null,
        this.isOwnerDevice(device),
      );
      return sendJson(response, 200, { mission });
    }
    if (route === "POST /mission/steer") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device);
      return this.steerMission(request, response, device);
    }
    if (route === "POST /mission/stop") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device);
      return this.stopPinnedMission(request, response, device);
    }
    if (route === "GET /traces") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device);
      return sendJson(response, 200, { traces: this.deps.traces?.() ?? [] });
    }
    if (route === "GET /alerts") {
      this.authenticate(request, address);
      const since = new URL(request.url ?? "/alerts", "https://local").searchParams.get("since") ?? undefined;
      if (since && since.length > 64) {
        throw new Refusal(400, "That alert cursor is not valid.");
      }
      return sendJson(response, 200, { alerts: this.deps.alerts?.(since) ?? [] });
    }
    if (route === "POST /voice") {
      const device = this.authenticate(request, address);
      this.requireSession(request, device);
      return this.voice(request, response, device);
    }
    if (route === "POST /webhook") {
      const device = this.authenticate(request, address);
      return this.webhook(request, response, device);
    }
    if (route === "POST /active") {
      // The page says its user is there (a tap, a key): that is use, as a request is.
      const device = this.authenticate(request, address);
      this.requireSession(request, device);
      await readJson(request);
      return sendJson(response, 200, { ok: true });
    }
    if (route === "GET /events" || route === "POST /say" || route === "POST /stop") {
      const device = this.authenticate(request, address);
      // The page opens its connection by itself, and again whenever the network drops
      // it: that is not use, or a phone asleep on a table would keep itself signed in.
      const session = this.requireSession(request, device, route !== "GET /events");
      if (route === "GET /events") {
        return this.openStream(response, device, session, "events", {
          callerAddress: address,
          localAddress: request.socket.localAddress,
          hostHeader: request.headers.host,
          tlsEncrypted: Boolean((request.socket as Partial<TLSSocket>).encrypted),
          clientCertPinned: Boolean(device.certSha256),
        });
      }
      if (route === "POST /stop") {
        await readJson(request);
        this.deps.onStop(publicView(device));
        return sendJson(response, 202, { ok: true });
      }
      return this.say(request, response, device);
    }
    throw new Refusal(404, "There is nothing here.");
  }

  // ---------- signing in ----------

  /**
   * The session a request from a paired device was made under. Refuses it, saying what
   * is needed, when no name and password have been set or the device is not signed in.
   */
  private requireSession(request: IncomingMessage, device: StoredDevice, isUse = true): string {
    if (!this.account.exists) throw new Refusal(403, NO_ACCOUNT, "account");
    const session = sessionIn(request);
    const live = isUse
      ? this.account.check(device.id, session)
      : this.account.alive(device.id, session);
    if (!session || !live) {
      throw new Refusal(401, SIGN_IN_FIRST, "sign-in");
    }
    return session;
  }

  /**
   * Enforces <= 5 minute fresh biometric or passphrase presence proof for high-impact remote
   * actions (`/approve`, `/api/companion/approve`, `/api/command`, Mission Inbox `decide`/`undo`).
   */
  private requireFreshAuth(request: IncomingMessage, device: StoredDevice): void {
    const session = sessionIn(request);
    if (!this.account.hasFreshAuth(device.id, session, FRESH_AUTH_MAX_AGE_MS)) {
      throw new Refusal(
        401,
        "Fresh biometric or sign-in verification (within 5 minutes) is required.",
        "fresh-biometric",
        { ok: false, maxAgeMs: FRESH_AUTH_MAX_AGE_MS },
      );
    }
  }

  private findApprovalCardById(id: string): StationApprovalCard | undefined {
    const all = this.deps.approvals?.allCards?.() ?? [];
    const fromAll = all.find((entry) => entry.id === id);
    if (fromAll) return fromAll;
    const offered = this.deps.approvals?.cards() ?? [];
    return offered.find((entry) => entry.id === id);
  }

  private rememberPcOnlyRecoveryId(id: string | undefined): void {
    const clean = id?.trim();
    if (!clean) return;
    if (this.knownPcOnlyRecoveryIds.size >= 500) {
      const oldest = this.knownPcOnlyRecoveryIds.values().next().value;
      if (oldest) this.knownPcOnlyRecoveryIds.delete(oldest);
    }
    this.knownPcOnlyRecoveryIds.add(clean);
  }

  private isPcOnlyRecoveryProposal(
    proposal: Partial<HybridRecoveryProposal> | null | undefined,
  ): boolean {
    if (!proposal) return false;
    if (proposal.pcOnly === true || proposal.sensitive === true) return true;
    if (proposal.proposalId && this.knownPcOnlyRecoveryIds.has(proposal.proposalId)) return true;
    if (proposal.approvalId) {
      if (
        this.knownPcOnlyApprovalIds.has(proposal.approvalId) ||
        isPcOnlyApprovalCard(this.findApprovalCardById(proposal.approvalId))
      ) {
        return true;
      }
    }
    return isPcOnlyRecoveryProposalContent(proposal);
  }

  private annotateRecoveryProposal(proposal: HybridRecoveryProposal): HybridRecoveryProposal {
    const pcOnly = this.isPcOnlyRecoveryProposal(proposal);
    if (pcOnly) {
      this.rememberPcOnlyRecoveryId(proposal.proposalId);
      if (proposal.approvalId) {
        if (this.knownPcOnlyApprovalIds.size >= 500) {
          const oldest = this.knownPcOnlyApprovalIds.values().next().value;
          if (oldest) this.knownPcOnlyApprovalIds.delete(oldest);
        }
        this.knownPcOnlyApprovalIds.add(proposal.approvalId);
      }
    }
    return {
      ...proposal,
      pcOnly,
    };
  }

  private annotateInboxSnapshot(inbox: MissionInboxSnapshot): MissionInboxSnapshot {
    const rawList = Array.isArray(inbox.recoveryProposals) ? inbox.recoveryProposals : [];
    const annotated = rawList.map((proposal) => this.annotateRecoveryProposal(proposal));
    return {
      ...inbox,
      recoveryProposals: annotated,
    };
  }

  private pendingRecoveryProposals(): HybridRecoveryProposal[] {
    const snap = this.deps.missionInbox?.snapshot();
    if (!snap || !Array.isArray(snap.recoveryProposals)) return [];
    return snap.recoveryProposals
      .filter((proposal) => proposal.status === "pending")
      .map((proposal) => this.annotateRecoveryProposal(proposal));
  }

  private findPendingRecoveryProposal(id: string): HybridRecoveryProposal | undefined {
    const needle = id.trim();
    if (!needle) return undefined;
    const stripped = needle.startsWith("approval:") ? needle.slice("approval:".length) : needle;
    return this.pendingRecoveryProposals().find(
      (proposal) =>
        proposal.proposalId === needle ||
        proposal.proposalId === stripped ||
        proposal.approvalId === needle ||
        proposal.approvalId === stripped,
    );
  }

  private isOwnerDevice(device: StoredDevice): boolean {
    const household = this.deps.household;
    if (!household?.enabled) {
      return device.role !== "member";
    }
    const profile =
      household.resolveDeviceUser(device.id) ??
      (device.role
        ? {
            userId: device.userId ?? device.id,
            displayName: device.name,
            role: device.role,
            deviceIds: [device.id],
            memoryNamespace: device.userId ?? device.id,
            calendarIds: [],
          }
        : null);
    const decision = household.authorizeAction(profile, { tool: "start_mission" });
    return decision.allowed && profile?.role === "owner";
  }

  private requireOwnerRole(device: StoredDevice): void {
    const household = this.deps.household;
    if (!household?.enabled) {
      if (device.role === "member") {
        throw new Refusal(403, "Only the machine owner may perform this action.");
      }
      return;
    }
    const profile =
      household.resolveDeviceUser(device.id) ??
      (device.role
        ? {
            userId: device.userId ?? device.id,
            displayName: device.name,
            role: device.role,
            deviceIds: [device.id],
            memoryNamespace: device.userId ?? device.id,
            calendarIds: [],
          }
        : null);
    const decision = household.authorizeAction(profile, { tool: "start_mission" });
    if (!decision.allowed || profile?.role !== "owner") {
      throw new Refusal(403, decision.reason ?? "Only the machine owner may perform this action.");
    }
  }

  /**
   * A yes or no to a mission's step, from a device that is freshly signed in (<= 5m).
   * Sensitive, key/recovery, and mission-resume/crash-recovery approvals are strictly PC-only
   * and rejected with HTTP 403 `pc-only-approval` even with a fresh biometric `X-Session`.
   */
  private async approve(
    request: IncomingMessage,
    response: ServerResponse,
    device: StoredDevice,
  ): Promise<void> {
    this.requireOwnerRole(device);
    const body = await readJson(request);
    const id = String(
      field(body, "id") ?? field(body, "approvalId") ?? field(body, "proposalId") ?? "",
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
    const matchingRecovery = this.findPendingRecoveryProposal(id);
    const validApprovalId = /^[A-Za-z0-9_-]{16,40}$/.test(id);
    const validRecoveryId =
      /^[A-Za-z0-9_:-]{6,80}$/.test(id) &&
      (matchingRecovery !== undefined || this.knownPcOnlyRecoveryIds.has(id));
    if ((!validApprovalId && !validRecoveryId) || allow === null) {
      throw new Refusal(400, "That is not an answer to a question.");
    }
    const matchingCard = this.findApprovalCardById(id);
    if (
      this.knownPcOnlyApprovalIds.has(id) ||
      this.knownPcOnlyRecoveryIds.has(id) ||
      isPcOnlyApprovalCard(matchingCard) ||
      this.isPcOnlyRecoveryProposal(matchingRecovery) ||
      (matchingCard &&
        this.continuityHubInstance.isXrOnlyRegisteredDevice(device.id) &&
        isXrHighImpactCommand(matchingCard.command, matchingCard.title))
    ) {
      throw new Refusal(403, "pc-only-approval", null, {
        ok: false,
        reason: PC_ONLY_APPROVAL_REASON,
      });
    }
    const rawApprovalToken = field(body, "approvalToken");
    if (rawApprovalToken !== undefined) {
      const cardCommand = matchingCard?.command ?? id;
      const tokenCheck = this.continuityHubInstance.verifySuppliedApprovalToken({
        approvalId: id,
        command: cardCommand,
        pcOnly: false,
        deviceId: device.id,
        approvalToken: rawApprovalToken,
      });
      if (!tokenCheck.ok) {
        throw new Refusal(403, tokenCheck.error ?? "invalid-approval-token", null, {
          ok: false,
          code: tokenCheck.code,
          reason: tokenCheck.reason,
        });
      }
    }
    this.requireFreshAuth(request, device);
    if (matchingRecovery && this.deps.missionInbox) {
      const result = await this.deps.missionInbox.act(
        { action: "decide_recovery", proposalId: matchingRecovery.proposalId, allow },
        publicView(device),
      );
      if (!this.unsubMissionInbox) {
        this.pushMissionInbox(result.snapshot);
      }
      if (!result.ok) {
        throw new Refusal(409, result.message);
      }
      this.continuityHubInstance.leaseLedger.dismissNotification(
        matchingRecovery.proposalId,
        "phone",
        this.now(),
      );
      sendJson(response, 200, {
        ok: true,
        id: matchingRecovery.proposalId,
        proposalId: matchingRecovery.proposalId,
        allow,
      });
      return;
    }
    // Legacy `/approve` is gated by paired device token, owner role, PC-only guard, and <= 5m fresh
    // auth above (cryptographic `CrossDeviceApprovalToken` verification is enforced unconditionally
    // on `/api/continuity/approve` and WS `/api/continuity/stream`).
    if (!this.deps.approvals?.answer(id, allow, publicView(device))) {
      throw new Refusal(409, "That question has been answered already, or is no longer asked.");
    }
    this.continuityHubInstance.leaseLedger.dismissNotification(id, "phone", this.now());
    sendJson(response, 200, { ok: true, id, allow });
  }

  private handleMissionInboxGet(request: IncomingMessage, response: ServerResponse): void {
    const taskId =
      new URL(request.url ?? "/api/mission/inbox", "https://local").searchParams.get("taskId") ??
      undefined;
    if (taskId && taskId.length > 120) {
      throw new Refusal(400, "That taskId is too long.");
    }
    const rawInbox =
      this.deps.missionInbox?.snapshot() ??
      emptyMissionInboxSnapshot(new Date(this.now()).toISOString());
    const inbox = this.annotateInboxSnapshot(rawInbox);
    const whereWereWe = this.deps.missionInbox?.whereWereWe(taskId) ?? {
      taskId: null,
      objective: null,
      verified: [],
      nextDecision: null,
      spokenSummary: "Nothing is currently active in the Mission Inbox.",
    };
    sendJson(response, 200, { ok: true, inbox, whereWereWe });
  }

  private async handleMissionInboxAct(
    request: IncomingMessage,
    response: ServerResponse,
    device: StoredDevice,
  ): Promise<void> {
    if (!this.deps.missionInbox) {
      throw new Refusal(503, "Mission Inbox is not available right now.");
    }
    const body = await readJson(request);
    const actionRaw = String(field(body, "action") ?? "").trim();
    if (
      actionRaw !== "where_were_we" &&
      actionRaw !== "stop" &&
      actionRaw !== "undo" &&
      actionRaw !== "decide" &&
      actionRaw !== "decide_recovery"
    ) {
      throw new Refusal(
        400,
        'Mission Inbox action must be "where_were_we", "stop", "undo", "decide", or "decide_recovery".',
      );
    }
    const rawTaskId = field(body, "taskId");
    const rawDecisionId = field(body, "decisionId");
    const rawProposalId = field(body, "proposalId");
    const rawAllow = field(body, "allow");
    const rawOption = field(body, "option");
    if (rawTaskId !== undefined && (typeof rawTaskId !== "string" || rawTaskId.length > 120)) {
      throw new Refusal(400, "Invalid taskId.");
    }
    if (
      rawDecisionId !== undefined &&
      (typeof rawDecisionId !== "string" || rawDecisionId.length > 120)
    ) {
      throw new Refusal(400, "Invalid decisionId.");
    }
    if (
      rawProposalId !== undefined &&
      (typeof rawProposalId !== "string" ||
        rawProposalId.trim().length === 0 ||
        rawProposalId.length > 120)
    ) {
      throw new Refusal(400, "Invalid proposalId.");
    }
    if (rawAllow !== undefined && typeof rawAllow !== "boolean") {
      throw new Refusal(400, "allow must be a boolean.");
    }
    if (rawOption !== undefined && (typeof rawOption !== "string" || rawOption.length > 80)) {
      throw new Refusal(400, "Invalid option.");
    }

    const reqPayload: MissionInboxActRequest = {
      action: actionRaw,
      ...(typeof rawTaskId === "string" && rawTaskId.trim() ? { taskId: rawTaskId.trim() } : {}),
      ...(typeof rawDecisionId === "string" && rawDecisionId.trim()
        ? { decisionId: rawDecisionId.trim() }
        : {}),
      ...(typeof rawProposalId === "string" && rawProposalId.trim()
        ? { proposalId: rawProposalId.trim() }
        : {}),
      ...(typeof rawAllow === "boolean" ? { allow: rawAllow } : {}),
      ...(typeof rawOption === "string" && rawOption.trim() ? { option: rawOption.trim() } : {}),
    };

    if (actionRaw === "decide_recovery") {
      const targetProposalId = reqPayload.proposalId ?? reqPayload.decisionId ?? "";
      if (!targetProposalId || typeof reqPayload.allow !== "boolean") {
        throw new Refusal(400, "decide_recovery requires a proposalId and boolean allow.");
      }
      reqPayload.proposalId = targetProposalId;

      const snap = this.annotateInboxSnapshot(this.deps.missionInbox.snapshot());
      const strippedId = targetProposalId.startsWith("approval:")
        ? targetProposalId.slice("approval:".length)
        : targetProposalId;
      const proposal = (snap.recoveryProposals ?? []).find(
        (entry) =>
          entry.proposalId === targetProposalId ||
          entry.proposalId === strippedId ||
          entry.approvalId === targetProposalId ||
          entry.approvalId === strippedId,
      );
      const linkedItem = snap.items.find(
        (entry) =>
          entry.nextDecision?.proposalId === targetProposalId ||
          entry.nextDecision?.id === targetProposalId ||
          entry.nextDecision?.approvalId === targetProposalId ||
          (proposal && entry.taskId === proposal.taskId),
      );
      const linkedDecision =
        linkedItem?.nextDecision && !linkedItem.nextDecision.resolvedAt
          ? linkedItem.nextDecision
          : undefined;
      const linkedApprovalId = proposal?.approvalId ?? linkedDecision?.approvalId;
      const isPcOnly =
        this.knownPcOnlyRecoveryIds.has(targetProposalId) ||
        this.knownPcOnlyRecoveryIds.has(strippedId) ||
        this.knownPcOnlyApprovalIds.has(targetProposalId) ||
        this.knownPcOnlyApprovalIds.has(strippedId) ||
        isPcOnlyApprovalCard(this.findApprovalCardById(targetProposalId)) ||
        isPcOnlyApprovalCard(this.findApprovalCardById(strippedId)) ||
        this.isPcOnlyRecoveryProposal(proposal) ||
        (linkedApprovalId !== undefined &&
          (this.knownPcOnlyApprovalIds.has(linkedApprovalId) ||
            isPcOnlyApprovalCard(this.findApprovalCardById(linkedApprovalId)))) ||
        linkedDecision?.pcOnly === true ||
        linkedDecision?.sensitive === true;
      if (isPcOnly) {
        throw new Refusal(403, "pc-only-approval", null, {
          ok: false,
          reason: PC_ONLY_APPROVAL_REASON,
        });
      }
    }

    if (actionRaw === "decide") {
      const snap = this.annotateInboxSnapshot(this.deps.missionInbox.snapshot());
      const proposals = snap.recoveryProposals ?? [];

      // 1. Check caller-supplied decisionId directly against known/open PC-only approval & recovery IDs
      //    (including MissionInbox's `approval:<cardId>` convention and recovery `proposalId`).
      if (reqPayload.decisionId) {
        const rawDecId = reqPayload.decisionId;
        const strippedDecId = rawDecId.startsWith("approval:")
          ? rawDecId.slice("approval:".length)
          : rawDecId;
        const matchedProposal = proposals.find(
          (entry) =>
            entry.proposalId === rawDecId ||
            entry.proposalId === strippedDecId ||
            entry.approvalId === rawDecId ||
            entry.approvalId === strippedDecId,
        );
        if (
          this.knownPcOnlyApprovalIds.has(rawDecId) ||
          this.knownPcOnlyApprovalIds.has(strippedDecId) ||
          this.knownPcOnlyRecoveryIds.has(rawDecId) ||
          this.knownPcOnlyRecoveryIds.has(strippedDecId) ||
          isPcOnlyApprovalCard(this.findApprovalCardById(rawDecId)) ||
          isPcOnlyApprovalCard(this.findApprovalCardById(strippedDecId)) ||
          this.isPcOnlyRecoveryProposal(matchedProposal)
        ) {
          throw new Refusal(403, "pc-only-approval", null, {
            ok: false,
            reason: PC_ONLY_APPROVAL_REASON,
          });
        }
      }

      // 2. Resolve the target item/decision with the exact same precedence as
      //    `MissionInboxStore.resolveDecision` across ALL `snap.items`.
      const findSnapItem = (id?: string | null) => {
        const trimmed = id?.trim();
        if (!trimmed) return undefined;
        return snap.items.find((entry) => entry.taskId === trimmed || entry.missionId === trimmed);
      };
      const isActiveStatus = (status: string): boolean =>
        status === "running" || status === "waiting_decision" || status === "paused";

      let targetItem = reqPayload.decisionId
        ? snap.items.find(
            (entry) =>
              entry.nextDecision?.id === reqPayload.decisionId ||
              entry.nextDecision?.proposalId === reqPayload.decisionId ||
              entry.nextDecision?.approvalId === reqPayload.decisionId,
          )
        : undefined;
      if (!targetItem) {
        targetItem =
          findSnapItem(reqPayload.taskId) ??
          findSnapItem(snap.lastActionableTaskId) ??
          snap.items.find((entry) => isActiveStatus(entry.status)) ??
          snap.items[0];
      }

      const decision =
        (targetItem?.nextDecision && !targetItem.nextDecision.resolvedAt
          ? targetItem.nextDecision
          : undefined) ??
        (snap.items.length === 0 ? (snap.nextDecision ?? undefined) : undefined);

      if (decision) {
        const decisionRecord = decision as unknown as Record<string, unknown>;
        const linkedProposal = decision.proposalId
          ? proposals.find((entry) => entry.proposalId === decision.proposalId)
          : proposals.find(
              (entry) =>
                entry.proposalId === decision.id ||
                (decision.approvalId !== undefined && entry.approvalId === decision.approvalId),
            );
        const linkedCard = decision.approvalId
          ? this.findApprovalCardById(decision.approvalId)
          : undefined;
        const linkedPcOnly =
          (decision.approvalId !== undefined &&
            this.knownPcOnlyApprovalIds.has(decision.approvalId)) ||
          (decision.proposalId !== undefined &&
            this.knownPcOnlyRecoveryIds.has(decision.proposalId)) ||
          this.isPcOnlyRecoveryProposal(linkedProposal) ||
          isPcOnlyApprovalCard(linkedCard) ||
          isPcOnlyApprovalCard({
            sensitive: decisionRecord["sensitive"] === true,
            pcOnly: decisionRecord["pcOnly"] === true,
            missionResume: decisionRecord["missionResume"] === true,
            kind: typeof decisionRecord["kind"] === "string" ? decisionRecord["kind"] : undefined,
            category:
              typeof decisionRecord["category"] === "string"
                ? decisionRecord["category"]
                : undefined,
            reason: decision.prompt,
            title: decision.prompt,
          });
        if (linkedPcOnly) {
          throw new Refusal(403, "pc-only-approval", null, {
            ok: false,
            reason: PC_ONLY_APPROVAL_REASON,
          });
        }
      }
    }

    if (actionRaw === "decide" || actionRaw === "decide_recovery" || actionRaw === "undo") {
      this.requireFreshAuth(request, device);
    }

    const result = await this.deps.missionInbox.act(reqPayload, publicView(device));
    const annotatedSnap = this.annotateInboxSnapshot(result.snapshot);
    if (!this.unsubMissionInbox && actionRaw !== "where_were_we") {
      this.pushMissionInbox(annotatedSnap);
    }
    sendJson(response, result.ok ? 200 : (result.statusCode ?? 409), {
      ...result,
      snapshot: annotatedSnap,
      inbox: annotatedSnap,
    });
  }

  private async handleCompanionPtt(
    request: IncomingMessage,
    response: ServerResponse,
    device: StoredDevice,
  ): Promise<void> {
    const now = this.now();
    if (this.says.over(device.id, now)) {
      throw new Refusal(429, "That is a lot of messages. Give her a minute.");
    }
    this.says.add(device.id, now);

    const contentType = (request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    let transcript: string;
    let waitForReplyMs = 15_000;

    if (contentType === "application/json") {
      const body = await readJsonWithLimit(request, MAX_PTT_JSON_BYTES);
      const rawWait = field(body, "waitForReplyMs");
      if (typeof rawWait === "number" && Number.isFinite(rawWait)) {
        waitForReplyMs = Math.max(0, Math.min(30_000, Math.trunc(rawWait)));
      }
      const rawText = field(body, "text");
      const rawAudio = field(body, "audioBase64");
      if (typeof rawText === "string" && rawText.trim().length > 0) {
        transcript = rawText.trim().slice(0, MAX_SAY_CHARS);
      } else if (typeof rawAudio === "string" && rawAudio.trim().length > 0) {
        if (!this.deps.onVoice) {
          throw new Refusal(503, "Voice notes are not available right now.");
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
        const samples = await decodeAudioTo16kMono(audioBytes, mimeType).catch((err: unknown) => {
          throw new Refusal(400, err instanceof Error ? err.message : "Could not decode audio.");
        });
        transcript = (await this.deps.onVoice(samples, publicView(device)))
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, MAX_SAY_CHARS);
      } else {
        throw new Refusal(400, "Provide either text or audioBase64 for push-to-talk.");
      }
    } else if (contentType.startsWith("audio/")) {
      if (!this.deps.onVoice) {
        throw new Refusal(503, "Voice notes are not available right now.");
      }
      const waitHeader = request.headers["x-wait-reply-ms"];
      if (typeof waitHeader === "string" && /^\d{1,5}$/.test(waitHeader.trim())) {
        waitForReplyMs = Math.max(0, Math.min(30_000, Number(waitHeader.trim())));
      }
      const raw = await readBinary(request, MAX_VOICE_BYTES);
      const samples = await decodeAudioTo16kMono(raw, contentType).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : "Could not decode that voice note.";
        throw new Refusal(/ffmpeg|Send voice notes as WAV/i.test(message) ? 415 : 400, message);
      });
      transcript = (await this.deps.onVoice(samples, publicView(device)))
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_SAY_CHARS);
    } else {
      throw new Refusal(415, "Push-to-talk requires application/json or audio/*.");
    }

    if (!transcript) {
      throw new Refusal(422, "I could not make out any words in that push-to-talk request.");
    }
    if (!this.stored.includes(device)) throw new Refusal(401, NOT_PAIRED);

    const view = publicView(device);
    if (this.deps.onFastVoiceCommand && this.isOwnerDevice(device)) {
      const fast = await this.deps.onFastVoiceCommand({
        transcript,
        device: view,
        eosAtMs: performance.now(),
      });
      if (fast.matched) {
        const reply = withoutSecrets(redactDataImageUris(fast.reply)).slice(0, MAX_REPLY_KEPT_CHARS);
        const moodSnap = fast.mood ? this.setMood(fast.mood) : this.moodStateChannel.snapshot();
        // Owner-only fast-path PTT frames may contain owner Mission Inbox summaries; never
        // broadcast them to non-owner household member streams.
        this.broadcastToTarget({ type: "said", text: transcript, from: device.name }, undefined, true);
        this.broadcastToTarget({ type: "reply-start" }, undefined, true);
        if (reply) this.broadcastToTarget({ type: "text", delta: reply }, undefined, true);
        this.broadcastToTarget({ type: "reply-end" }, undefined, true);
        return sendJson(response, 200, {
          ok: fast.ok,
          status: "replied",
          fastPath: true,
          transcript,
          reply,
          ...(fast.earcon ? { earcon: fast.earcon } : {}),
          ...(fast.telemetry ? { telemetry: fast.telemetry } : {}),
          mood: moodSnap.mood,
          expression: moodSnap.expression,
          at: new Date(this.now()).toISOString(),
        });
      }
    }
    if (this.deps.onPtt) {
      this.broadcast({ type: "said", text: transcript, from: device.name });
      const res = await this.deps.onPtt({ transcript, device: view, audioTaint: true });
      const reply = withoutSecrets(redactDataImageUris(res.reply)).slice(0, MAX_REPLY_KEPT_CHARS);
      const moodSnap = res.mood ? this.setMood(res.mood) : this.moodStateChannel.snapshot();
      this.broadcast({ type: "reply-start" });
      if (reply) this.broadcast({ type: "text", delta: reply });
      this.broadcast({ type: "reply-end" });
      return sendJson(response, 200, {
        ok: true,
        status: "replied",
        transcript,
        reply,
        mood: moodSnap.mood,
        expression: moodSnap.expression,
        at: new Date(this.now()).toISOString(),
      });
    }

    const waiterPromise =
      waitForReplyMs > 0
        ? new Promise<{ reply: string; mood: Mood; timedOut: boolean }>((resolve) => {
            const entry = {
              resolve: (result: { reply: string; mood: Mood }) =>
                resolve({ ...result, timedOut: false }),
              timer: setTimeout(() => {
                const idx = this.pttWaiters.indexOf(entry);
                if (idx >= 0) this.pttWaiters.splice(idx, 1);
                resolve({
                  reply: this.replySoFar ?? "",
                  mood: this.moodStateChannel.snapshot().mood,
                  timedOut: true,
                });
              }, waitForReplyMs),
            };
            entry.timer.unref?.();
            this.pttWaiters.push(entry);
          })
        : null;

    if (!this.deps.onSay(transcript, view, { audioTaint: true })) {
      if (waiterPromise) {
        const last = this.pttWaiters.pop();
        if (last) clearTimeout(last.timer);
      }
      throw new Refusal(429, "She already has a few messages waiting. Give her a moment.");
    }
    this.broadcast({ type: "said", text: transcript, from: device.name });

    if (!waiterPromise) {
      const moodSnap = this.moodStateChannel.snapshot();
      return sendJson(response, 202, {
        ok: true,
        status: "accepted",
        transcript,
        reply: "",
        mood: moodSnap.mood,
        expression: moodSnap.expression,
        at: new Date(this.now()).toISOString(),
      });
    }

    const waited = await waiterPromise;
    const moodSnap = this.moodStateChannel.snapshot();
    sendJson(response, waited.timedOut ? 202 : 200, {
      ok: true,
      status: waited.timedOut ? "accepted" : "replied",
      transcript,
      reply: withoutSecrets(redactDataImageUris(waited.reply)),
      mood: waited.mood ?? moodSnap.mood,
      expression: moodExpressionLabel(waited.mood ?? moodSnap.mood),
      at: new Date(this.now()).toISOString(),
    });
  }

  private async handleCompanionDnd(
    request: IncomingMessage,
    response: ServerResponse,
    device: StoredDevice,
  ): Promise<void> {
    this.requireOwnerRole(device);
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
    const result = this.companionSensesInstance.setDndState(patch);
    const snapshot = this.companionSensesInstance.dndState();
    sendJson(response, 200, {
      ok: true,
      ...snapshot,
      flushedCount: result.flushedCount,
      flushedNotifications: result.flushedNotifications,
      summary: result.summary,
    });
  }

  private async handlePhoneNotificationPost(
    request: IncomingMessage,
    response: ServerResponse,
    device: StoredDevice,
  ): Promise<void> {
    this.requireOwnerRole(device);
    const body = await readJson(request);
    const parsed = PhoneNotificationInputSchema.safeParse(body);
    if (!parsed.success) {
      throw new Refusal(400, parsed.error.issues[0]?.message ?? "Invalid phone notification payload.");
    }
    const result = this.companionSensesInstance.receiveNotification(parsed.data, {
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

  private handlePhoneNotificationGet(response: ServerResponse): void {
    const dnd = this.companionSensesInstance.dndState();
    sendJson(response, 200, {
      ok: true,
      enabled: this.companionSensesInstance.isNotificationsEnabled,
      dndActive: dnd.dndActive,
      dndReasons: dnd.reasons,
      queued: this.companionSensesInstance.queuedNotifications(),
      delivered: this.companionSensesInstance.deliveredNotifications(),
      unreadCount: this.companionSensesInstance.unreadCount(),
    });
  }

  private async handlePhoneNotificationAck(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const body = await readJson(request);
    const rawIds = field(body, "ids");
    const ids = Array.isArray(rawIds)
      ? rawIds.filter((v): v is string => typeof v === "string").slice(0, 100)
      : undefined;
    const clearAll = field(body, "clearAll") === true;
    const unreadCount = this.companionSensesInstance.ackNotifications({ ids, clearAll });
    sendJson(response, 200, { ok: true, unreadCount });
  }

  private async handlePhonePresencePost(
    request: IncomingMessage,
    response: ServerResponse,
    device: StoredDevice,
  ): Promise<void> {
    this.requireOwnerRole(device);
    const body = await readJson(request);
    const parsed = PresenceInputSchema.safeParse(body);
    if (!parsed.success) {
      throw new Refusal(400, parsed.error.issues[0]?.message ?? "Invalid presence payload.");
    }
    const result = await this.companionSensesInstance.updatePresence(parsed.data, {
      id: device.id,
      name: device.name,
    });
    sendJson(response, 200, result);
  }

  private async handleSyncOfflineTurnsPost(
    request: IncomingMessage,
    response: ServerResponse,
    device: StoredDevice,
  ): Promise<void> {
    this.requireOwnerRole(device);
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
    const syncBridge = this.deps.memorySyncBridge ?? this.deps.getMemorySyncBridge?.() ?? null;
    if (syncBridge) {
      result = await syncBridge.ingestOfflinePhoneTurns({
        deviceId: syncDeviceId,
        deviceName: device.name,
        turns: normalizedTurns,
      });
    } else {
      result = this.ingestOfflineTurnsFallback(syncDeviceId, device.name, normalizedTurns);
    }

    sendJson(response, 200, { ok: true, ...result });
  }

  private handleSyncOfflineTurnsGet(response: ServerResponse): void {
    const syncBridge = this.deps.memorySyncBridge ?? this.deps.getMemorySyncBridge?.() ?? null;
    const turns = syncBridge
      ? syncBridge.listSyncedOfflineTurns(50)
      : [...this.fallbackOfflineTurns].reverse();
    sendJson(response, 200, { ok: true, count: turns.length, turns });
  }

  private ingestOfflineTurnsFallback(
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
          key: typeof (rawTurn as { id?: unknown })?.id === "string"
            ? String((rawTurn as { id: string }).id).slice(0, 120)
            : "unknown-turn",
          originNodeId,
          reason: parsed.error.issues[0]?.message ?? "Malformed offline turn.",
        });
        continue;
      }
      const turn = parsed.data;
      const dedupKey = `${deviceId}\u0000${turn.id}`;
      if (this.fallbackOfflineTurnIds.has(dedupKey)) {
        duplicates += 1;
        syncedTurnIds.push(turn.id);
        continue;
      }
      const turnAtMs = Date.parse(turn.at);
      if (!Number.isFinite(turnAtMs) || turnAtMs > this.now() + 5 * 60_000) {
        rejected += 1;
        issues.push({ key: turn.id, originNodeId, reason: "Invalid or future offline turn timestamp." });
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
      this.fallbackOfflineTurnIds.add(dedupKey);
      this.fallbackOfflineTurns.push({
        id: turn.id,
        deviceId,
        deviceName,
        said,
        reply,
        at: new Date(turnAtMs).toISOString(),
        syncedAt: new Date(this.now()).toISOString(),
        ...(turn.mood ? { mood: turn.mood } : {}),
        ...(turn.model ? { model: turn.model } : {}),
      });
      if (this.fallbackOfflineTurns.length > 200) this.fallbackOfflineTurns.shift();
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

  private async sendVrmModel(response: ServerResponse): Promise<void> {
    const vrm = this.deps.vrmModel?.();
    if (!vrm || !vrm.file.toLowerCase().endsWith(".vrm")) {
      throw new Refusal(404, "No local VRM avatar model is configured on this PC.");
    }
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(vrm.file, "r");
    } catch {
      throw new Refusal(404, "No local VRM avatar model is configured on this PC.");
    }
    let size: number;
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size <= 0) {
        await handle.close().catch(() => undefined);
        throw new Refusal(404, "No local VRM avatar model is configured on this PC.");
      }
      size = info.size;
    } catch (error) {
      await handle.close().catch(() => undefined);
      if (error instanceof Refusal) throw error;
      throw new Refusal(404, "No local VRM avatar model is configured on this PC.");
    }
    response.writeHead(200, {
      ...PLAIN_HEADERS,
      "Content-Type": "model/gltf-binary",
      "Content-Length": size,
      "X-Avatar-Name": vrm.name.replace(/[^\x20-\x7e]/g, "").slice(0, 64),
    });
    await new Promise<void>((resolve) => {
      const file = handle.createReadStream({ start: 0, end: size - 1 });
      file.on("error", () => {
        response.destroy();
        resolve();
      });
      response.on("close", () => {
        file.destroy();
        resolve();
      });
      file.pipe(response);
    });
  }

  private resolveCrossDevice(): CrossDeviceDispatcher {
    const configured =
      typeof this.deps.crossDevice === "function"
        ? this.deps.crossDevice()
        : this.deps.crossDevice;
    return configured ?? this.defaultCrossDevice;
  }

  private claimCommandNonce(deviceId: string, rawNonce: unknown, now: number): void {
    if (rawNonce === undefined || rawNonce === null || rawNonce === "") return;
    if (typeof rawNonce !== "string" || !COMMAND_NONCE_RE.test(rawNonce.trim())) {
      throw new Refusal(400, "Command nonce must be 8-128 safe characters.");
    }
    for (const [k, exp] of this.commandNonces) {
      if (exp <= now) this.commandNonces.delete(k);
    }
    const key = `${deviceId}:${rawNonce.trim()}`;
    if (this.commandNonces.has(key)) {
      throw new Refusal(409, "Duplicate command nonce rejected.");
    }
    while (this.commandNonces.size >= MAX_COMMAND_NONCES) {
      const oldest = this.commandNonces.keys().next().value;
      if (oldest) this.commandNonces.delete(oldest);
      else break;
    }
    this.commandNonces.set(key, now + COMMAND_NONCE_TTL_MS);
  }

  private async handleCommand(
    request: IncomingMessage,
    response: ServerResponse,
    device: StoredDevice,
  ): Promise<void> {
    this.requireOwnerRole(device);
    this.requireFreshAuth(request, device);
    const now = this.now();
    if (this.says.over(device.id, now)) {
      throw new Refusal(429, "That is a lot of commands. Give her a minute.");
    }
    this.says.add(device.id, now);

    const body = await readJson(request);
    if (exceedsJsonDepth(body)) {
      throw new Refusal(400, "Command payload exceeds maximum nesting depth.");
    }
    const rawCommand = field(body, "command");
    const command = typeof rawCommand === "string" ? rawCommand.trim() : "";
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(command)) {
      throw new Refusal(400, "Give a valid cross-device command name.");
    }
    const rawArgs = field(body, "args") ?? field(body, "params");
    if (rawArgs !== undefined && (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))) {
      throw new Refusal(400, "Command args must be a plain object.");
    }
    const args = (rawArgs as Record<string, unknown> | undefined) ?? {};
    this.claimCommandNonce(
      device.id,
      field(body, "nonce") ?? field(body, "idempotencyKey"),
      now,
    );

    if (this.deps.onCommand) {
      const outcome = await this.deps.onCommand({
        command,
        args,
        device: publicView(device),
      });
      if (!outcome.ok) {
        throw new Refusal(
          400,
          withoutSecrets(redactDataImageUris(outcome.error ?? "Command failed.")),
        );
      }
      const commandId = outcome.commandId ?? randomUUID();
      this.broadcastToTarget(
        {
          type: "command-progress",
          commandId,
          command,
          status: "completed",
        },
        undefined,
        true,
      );
      const sanitizedResult =
        outcome.result !== undefined ? sanitizeOutboundPayload(outcome.result) : undefined;
      sendJson(response, 202, {
        ok: true,
        commandId,
        command,
        status: "completed",
        ...(sanitizedResult !== undefined ? { result: sanitizedResult } : {}),
      });
      return;
    }

    const rawApprovalToken = field(body, "approvalToken");
    const approvalToken =
      rawApprovalToken !== undefined
        ? (rawApprovalToken as CrossDeviceApprovalToken)
        : undefined;
    const rawTaskId = field(body, "taskId");
    const taskId = typeof rawTaskId === "string" && rawTaskId.trim() ? rawTaskId.trim() : undefined;
    const rawGrantId = field(body, "grantId");
    const grantId =
      typeof rawGrantId === "string" && rawGrantId.trim() ? rawGrantId.trim() : undefined;

    const dispatcher = this.resolveCrossDevice();
    try {
      const receipt = await dispatcher.dispatchCommand({
        command,
        params: args,
        deviceId: device.id,
        deviceName: device.name,
        role: device.role ?? "owner",
        userId: device.userId,
        authSource: "paired_device",
        ...(approvalToken !== undefined ? { approvalToken } : {}),
        ...(taskId ? { taskId } : {}),
        ...(grantId ? { grantId } : {}),
      });
      if ((command === "chat" || command === "say") && typeof args["text"] === "string") {
        const spokenText = args["text"].trim();
        if (spokenText) {
          this.broadcast({ type: "said", text: spokenText, from: device.name });
        }
      }
      this.broadcastToTarget(
        {
          type: "command-progress",
          commandId: receipt.commandId,
          command: receipt.command,
          status: "completed",
        },
        undefined,
        true,
      );
      sendJson(response, 202, {
        ok: true,
        commandId: receipt.commandId,
        command: receipt.command,
        status: receipt.status,
        ...(receipt.result !== undefined ? { result: receipt.result } : {}),
      });
    } catch (error) {
      if (error instanceof CrossDeviceConfirmationRequiredError) {
        sendJson(response, 409, {
          ok: false,
          confirmationRequired: true,
          approvalToken: error.approvalToken,
          approvalId: error.approvalId,
          actionDigest: error.actionDigest,
          command: error.command,
          summary: error.summary,
          expiresAt: error.expiresAt,
          error: error.message,
        });
        return;
      }
      if (error instanceof CrossDeviceNotImplementedError) {
        throw new Refusal(501, error.message);
      }
      if (error instanceof CrossDevicePolicyError) {
        throw new Refusal(403, error.message);
      }
      if (error instanceof CrossDeviceValidationError) {
        throw new Refusal(400, error.message);
      }
      throw new Refusal(
        400,
        withoutSecrets(redactDataImageUris(error instanceof Error ? error.message : String(error))),
      );
    }
  }

  private broadcastToTarget(event: StationEvent, targetDeviceId?: string, ownerOnly = false): void {
    const moodAllowed = this.isMoodStreamEvent(event);
    for (const stream of [...this.streams]) {
      if (!this.account.alive(stream.deviceId, stream.session)) {
        this.write(stream, { type: "signed-out" });
        this.closeStream(stream);
        continue;
      }
      if (stream.kind === "mood" && !moodAllowed) continue;
      if (ownerOnly) {
        const stored = this.stored.find((d) => d.id === stream.deviceId);
        if (!stored || !this.isOwnerDevice(stored)) continue;
      }
      if (!targetDeviceId || targetDeviceId === "local" || stream.deviceId === targetDeviceId) {
        this.write(stream, event);
      }
    }
  }

  /** Returns active, non-expired camera borrow requests visible to `deviceId`. */
  pendingCameraRequestsFor(deviceId: string): {
    requestId: string;
    nonce: string;
    purpose: CameraBorrowPurpose;
    facing?: "back" | "front";
    expiresAt: number;
  }[] {
    const now = this.now();
    const visible: {
      requestId: string;
      nonce: string;
      purpose: CameraBorrowPurpose;
      facing?: "back" | "front";
      expiresAt: number;
    }[] = [];
    for (const [id, entry] of this.pendingCameraRequests) {
      if (entry.expiresAt <= now) {
        this.pendingCameraRequests.delete(id);
        continue;
      }
      if (entry.deviceId === "local" || entry.deviceId === deviceId) {
        visible.push({
          requestId: entry.requestId,
          nonce: entry.nonce,
          purpose: entry.purpose,
          ...(entry.facing ? { facing: entry.facing } : {}),
          expiresAt: entry.expiresAt,
        });
      }
    }
    return visible;
  }

  /** Creates a single-use, bounded-TTL camera borrow request and broadcasts it over SSE. */
  createCameraRequest(input: {
    purpose: CameraBorrowPurpose;
    facing?: "back" | "front";
    timeoutMs?: number;
    deviceId?: string;
  }): {
    requestId: string;
    nonce: string;
    purpose: CameraBorrowPurpose;
    facing?: "back" | "front";
    expiresAt: number;
  } {
    const now = this.now();
    for (const [id, entry] of this.pendingCameraRequests) {
      if (entry.expiresAt <= now) this.pendingCameraRequests.delete(id);
    }
    while (this.pendingCameraRequests.size >= MAX_PENDING_CAMERA_REQUESTS) {
      const oldest = this.pendingCameraRequests.keys().next().value;
      if (oldest) this.pendingCameraRequests.delete(oldest);
      else break;
    }
    const timeoutMs =
      input.timeoutMs !== undefined && Number.isFinite(input.timeoutMs)
        ? Math.max(5_000, Math.min(120_000, Math.trunc(input.timeoutMs)))
        : 60_000;
    const requestId = randomBytes(16).toString("base64url");
    const nonce = randomBytes(16).toString("base64url");
    const expiresAt = now + timeoutMs;
    const entry = {
      requestId,
      nonce,
      deviceId: input.deviceId ?? "local",
      purpose: input.purpose,
      ...(input.facing ? { facing: input.facing } : {}),
      expiresAt,
    };
    this.pendingCameraRequests.set(requestId, entry);
    this.broadcastToTarget(
      {
        type: "camera-request",
        requestId,
        nonce,
        purpose: entry.purpose,
        ...(entry.facing ? { facing: entry.facing } : {}),
        expiresAt,
      },
      entry.deviceId,
      true,
    );
    return {
      requestId,
      nonce,
      purpose: entry.purpose,
      ...(entry.facing ? { facing: entry.facing } : {}),
      expiresAt,
    };
  }

  /** Cancels a pending camera borrow request and settles any desktop waiter cleanly. */
  cancelCameraRequest(requestId: string, reason = "Cancelled on phone."): boolean {
    const pending = this.pendingCameraRequests.get(requestId);
    if (!pending) return false;
    this.pendingCameraRequests.delete(requestId);
    const waiter = this.cameraWaiters.get(requestId);
    if (waiter) {
      this.cameraWaiters.delete(requestId);
      clearTimeout(waiter.timer);
      waiter.cleanup?.();
      waiter.resolve({ cancelled: true, requestId, reason });
    }
    this.broadcastToTarget({ type: "camera-gone", requestId, reason: "cancelled" }, undefined, true);
    return true;
  }

  /** Awaits an uploaded camera frame (or cancellation) for `requestId` up to `timeoutMs`. */
  waitForCameraUpload(
    requestId: string,
    timeoutMs = 30_000,
    signal?: AbortSignal,
  ): Promise<CameraUploadWaitResult> {
    if (signal?.aborted) {
      this.pendingCameraRequests.delete(requestId);
      this.broadcastToTarget({ type: "camera-gone", requestId, reason: "cancelled" }, undefined, true);
      return Promise.resolve({ cancelled: true, requestId, reason: "Aborted on desktop." });
    }
    return new Promise((resolve, reject) => {
      const clamped = Math.max(1000, Math.min(120_000, Math.trunc(timeoutMs)));
      const onAbort = (): void => {
        this.cameraWaiters.delete(requestId);
        clearTimeout(timer);
        this.pendingCameraRequests.delete(requestId);
        this.broadcastToTarget({ type: "camera-gone", requestId, reason: "cancelled" }, undefined, true);
        resolve({ cancelled: true, requestId, reason: "Aborted on desktop." });
      };
      const cleanup = (): void => {
        signal?.removeEventListener("abort", onAbort);
      };
      const timer = setTimeout(() => {
        cleanup();
        this.cameraWaiters.delete(requestId);
        this.pendingCameraRequests.delete(requestId);
        this.broadcastToTarget({ type: "camera-gone", requestId, reason: "expired" }, undefined, true);
        reject(new Error(`Timed out waiting for phone camera upload (${requestId}).`));
      }, clamped);
      timer.unref();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.cameraWaiters.set(requestId, { resolve, reject, timer, cleanup });
    });
  }

  private handleCameraPending(response: ServerResponse, device: StoredDevice): void {
    this.requireOwnerRole(device);
    sendJson(response, 200, {
      requests: this.pendingCameraRequestsFor(device.id),
    });
  }

  private async handleCameraCancel(
    request: IncomingMessage,
    response: ServerResponse,
    device: StoredDevice,
  ): Promise<void> {
    this.requireOwnerRole(device);
    const body = await readJson(request);
    const requestId = String(field(body, "requestId") ?? "").trim();
    const rawReason = field(body, "reason");
    const reason =
      typeof rawReason === "string" && rawReason.trim()
        ? withoutSecrets(redactDataImageUris(rawReason.trim())).slice(0, 160)
        : "Declined on phone.";
    const pending = requestId ? this.pendingCameraRequests.get(requestId) : undefined;
    if (
      !pending ||
      !CAMERA_REQUEST_ID_RE.test(requestId) ||
      (pending.deviceId !== device.id && pending.deviceId !== "local")
    ) {
      throw new Refusal(404, "That camera request is no longer waiting.");
    }
    this.cancelCameraRequest(requestId, reason);
    sendJson(response, 200, { ok: true, requestId, cancelled: true });
  }

  private async handleCameraRequest(
    request: IncomingMessage,
    response: ServerResponse,
    device: StoredDevice,
  ): Promise<void> {
    this.requireOwnerRole(device);
    const body = await readJson(request);
    const purpose = String(field(body, "purpose") ?? "").trim();
    if (!CAMERA_PURPOSES.has(purpose)) {
      throw new Refusal(400, "Camera request purpose must be document_scan, two_factor_qr, or snapshot.");
    }
    const rawFacing = field(body, "facing");
    if (rawFacing !== undefined && rawFacing !== "back" && rawFacing !== "front") {
      throw new Refusal(400, "Camera facing must be back or front.");
    }
    const rawTimeout = field(body, "timeoutMs");
    const created = this.createCameraRequest({
      purpose: purpose as CameraBorrowPurpose,
      ...(rawFacing ? { facing: rawFacing } : {}),
      ...(typeof rawTimeout === "number" ? { timeoutMs: rawTimeout } : {}),
      deviceId: device.id,
    });
    sendJson(response, 202, {
      ok: true,
      requestId: created.requestId,
      nonce: created.nonce,
      purpose: created.purpose,
      expiresAt: created.expiresAt,
    });
  }

  private async handleCameraUpload(
    request: IncomingMessage,
    response: ServerResponse,
    device: StoredDevice,
  ): Promise<void> {
    this.requireOwnerRole(device);
    const contentType = (request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    let requestId: string;
    let suppliedNonce: string | undefined;
    let mimeType: string;
    let imageBytes: Buffer;

    if (contentType === "application/json") {
      const body = await readJsonWithLimit(request, MAX_CAMERA_JSON_BYTES);
      requestId = String(field(body, "requestId") ?? "").trim();
      const rawNonce = field(body, "nonce");
      if (rawNonce !== undefined && rawNonce !== null && rawNonce !== "") {
        suppliedNonce = typeof rawNonce === "string" ? rawNonce.trim() : "__invalid__";
      }
      mimeType = String(field(body, "mimeType") ?? "").trim().toLowerCase();
      if (mimeType !== "image/jpeg" && mimeType !== "image/png") {
        throw new Refusal(415, "Only image/jpeg and image/png camera uploads are allowed.");
      }
      const rawB64 = field(body, "dataBase64");
      if (typeof rawB64 !== "string" || !rawB64.trim()) {
        throw new Refusal(400, "Missing camera image dataBase64 payload.");
      }
      const cleanedB64 = rawB64.replace(/\s+/g, "");
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleanedB64) || cleanedB64.length % 4 === 1) {
        throw new Refusal(400, "Malformed base64 camera payload.");
      }
      imageBytes = Buffer.from(cleanedB64, "base64");
    } else if (contentType === "image/jpeg" || contentType === "image/png") {
      const headerId = request.headers["x-camera-request-id"];
      requestId = typeof headerId === "string" ? headerId.trim() : "";
      const headerNonce = request.headers["x-camera-nonce"];
      if (typeof headerNonce === "string" && headerNonce.trim()) {
        suppliedNonce = headerNonce.trim();
      }
      mimeType = contentType;
      imageBytes = await readBinary(request, MAX_CAMERA_UPLOAD_BYTES);
    } else {
      throw new Refusal(415, "Camera upload requires application/json, image/jpeg, or image/png.");
    }

    if (imageBytes.length === 0) {
      throw new Refusal(400, "Camera upload payload is empty.");
    }
    if (imageBytes.length > MAX_CAMERA_UPLOAD_BYTES) {
      throw new Refusal(413, "Camera image exceeds the 4 MiB upload limit.");
    }

    const isJpeg =
      mimeType === "image/jpeg" &&
      imageBytes.length >= 3 &&
      imageBytes[0] === 0xff &&
      imageBytes[1] === 0xd8 &&
      imageBytes[2] === 0xff;
    const isPng =
      mimeType === "image/png" &&
      imageBytes.length >= 8 &&
      imageBytes.subarray(0, 8).equals(PNG_MAGIC);
    if (!isJpeg && !isPng) {
      throw new Refusal(415, "Uploaded camera bytes do not match image/jpeg or image/png.");
    }

    const now = this.now();
    const pending =
      requestId && CAMERA_REQUEST_ID_RE.test(requestId)
        ? this.pendingCameraRequests.get(requestId)
        : undefined;
    if (
      !pending ||
      pending.expiresAt <= now ||
      (pending.deviceId !== device.id && pending.deviceId !== "local")
    ) {
      if (pending && pending.expiresAt <= now) {
        this.pendingCameraRequests.delete(requestId);
      }
      throw new Refusal(400, "Unknown, expired, or already-used camera requestId.");
    }
    if (suppliedNonce !== undefined) {
      const expectedBuf = Buffer.from(pending.nonce, "utf8");
      const actualBuf = CAMERA_NONCE_RE.test(suppliedNonce)
        ? Buffer.from(suppliedNonce, "utf8")
        : Buffer.alloc(0);
      if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
        throw new Refusal(400, "Camera request nonce mismatch.");
      }
    }

    // Consume single-use request atomically before dispatching to listeners.
    this.pendingCameraRequests.delete(requestId);
    const typedMime = mimeType as "image/jpeg" | "image/png";

    const waiter = this.cameraWaiters.get(requestId);
    if (waiter) {
      this.cameraWaiters.delete(requestId);
      clearTimeout(waiter.timer);
      waiter.cleanup?.();
      waiter.resolve({
        cancelled: false,
        requestId,
        mimeType: typedMime,
        data: imageBytes,
        deviceId: device.id,
        deviceName: device.name,
      });
    }

    await this.deps.onCameraUpload?.({
      requestId,
      mimeType: typedMime,
      data: imageBytes,
      device: publicView(device),
    });

    this.broadcastToTarget(
      {
        type: "camera-ready",
        requestId,
        mimeType: typedMime,
        bytes: imageBytes.length,
      },
      undefined,
      true,
    );
    this.broadcastToTarget(
      {
        type: "camera-gone",
        requestId,
        reason: "completed",
      },
      undefined,
      true,
    );

    sendJson(response, 200, {
      ok: true,
      requestId,
      mimeType: typedMime,
      bytes: imageBytes.length,
    });
  }

  private handleHandoffPending(response: ServerResponse): void {
    const tickets = this.handoffContinuityInstance.pendingFor("mobile");
    sendJson(response, 200, {
      ok: true,
      pending: tickets[0] ?? null,
      tickets,
    });
  }

  private handleHandoffThread(response: ServerResponse): void {
    const snap = this.handoffContinuityInstance.getThreadSnapshot();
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
      pinnedMission: snap.pinnedMission ?? this.deps.pinnedMission?.current() ?? null,
      pendingHandoff: snap.pendingHandoff,
    });
  }

  private async handleHandoff(
    request: IncomingMessage,
    response: ServerResponse,
    device: StoredDevice,
  ): Promise<void> {
    this.requireOwnerRole(device);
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
      const summary =
        typeof rawSummary === "string" ? scrubHandoffText(rawSummary).trim() : "";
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
      const activePinned = this.deps.pinnedMission?.current() ?? null;
      const missionTitle =
        typeof rawMissionTitle === "string" && rawMissionTitle.trim()
          ? scrubHandoffText(rawMissionTitle).trim()
          : activePinned?.title;
      const allowMinimal = field(body, "allowMinimalPinnedMissionOnly") === true;
      const isPrivacyBlocked =
        this.handoffContinuityInstance.isSessionBlocked().blocked ||
        evaluateHandoffPrivacy(bodyObj).blocked;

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
          const ticket = this.handoffContinuityInstance.createHandoff({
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
        const ticket = this.handoffContinuityInstance.createHandoff({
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
        claimed = this.handoffContinuityInstance.claimHandoff(ticketId, endpoint);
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
        pinnedMission: claimed.pinnedMission ?? this.deps.pinnedMission?.current() ?? null,
        thread: claimed.thread,
      });
      return;
    }

    throw new Refusal(400, 'Handoff action must be "create" or "claim".');
  }

  private async steerMission(
    request: IncomingMessage,
    response: ServerResponse,
    device: StoredDevice,
  ): Promise<void> {
    this.requireOwnerRole(device);
    const now = this.now();
    if (this.says.over(device.id, now)) {
      throw new Refusal(429, "That is a lot of messages. Give her a minute.");
    }
    this.says.add(device.id, now);
    const body = await readJson(request);
    const missionId = String(field(body, "missionId") ?? "").trim();
    const rawNote = field(body, "note");
    const note = typeof rawNote === "string" ? rawNote.trim() : "";
    if (!/^m-[a-f0-9]{6}$/.test(missionId) || note.length === 0 || note.length > 600) {
      throw new Refusal(400, "Give a valid mission id and a note of 1 to 600 characters.");
    }
    const updated = await this.deps.pinnedMission?.steer(missionId, note, publicView(device));
    if (!updated) {
      throw new Refusal(409, "That mission is not pinned to devices or has already ended.");
    }
    sendJson(response, 200, { mission: updated });
  }

  private async stopPinnedMission(
    request: IncomingMessage,
    response: ServerResponse,
    device: StoredDevice,
  ): Promise<void> {
    this.requireOwnerRole(device);
    const body = await readJson(request);
    const missionId = String(field(body, "missionId") ?? "").trim();
    if (!/^m-[a-f0-9]{6}$/.test(missionId)) {
      throw new Refusal(400, "Give a valid mission id.");
    }
    const stopped = await this.deps.pinnedMission?.stop(missionId, publicView(device));
    if (!stopped) {
      throw new Refusal(409, "That mission is not pinned to devices or has already ended.");
    }
    sendJson(response, 200, { ok: true });
  }

  private async signInRoute(
    route: string,
    request: IncomingMessage,
    response: ServerResponse,
    device: StoredDevice,
  ): Promise<void> {
    const { account } = this;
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
      for (const [ticket, entry] of this.voiceTickets) {
        if (entry.deviceId === device.id) this.voiceTickets.delete(ticket);
      }
      this.voiceStreamServer.dropDevice(device.id, "signed-out", VOICE_WS_CLOSE_UNAUTHORIZED);
      for (const stream of [...this.streams]) {
        if (stream.deviceId === device.id) this.closeStream(stream);
      }
      return sendJson(response, 200, { ok: true });
    }
    if (route === "POST /reset") {
      if (!account.askForReset(device.id)) {
        throw new Refusal(
          429,
          "A reset has been asked for several times already. Change the password on the PC, in her settings under Devices.",
        );
      }
      this.deps.onResetAsked?.(publicView(device));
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
        freshAuthAt: info?.freshAuthAt ?? this.now(),
        freshAuthMaxAgeMs: FRESH_AUTH_MAX_AGE_MS,
      });
    }
    // What is left changes how this device signs in: only from a signed-in session.
    const session = this.requireSession(request, device);
    if (route === "POST /unlock-key") {
      const key = await account.issueUnlock(device.id, session);
      if (!key) throw new Refusal(403, KEY_NEEDS_THE_PASSWORD, "password");
      return sendJson(response, 200, { key });
    }
    await account.dropUnlock(device.id);
    return sendJson(response, 200, { ok: true });
  }

  private sendPage(response: ServerResponse): void {
    const nonce = randomBytes(18).toString("base64");
    response.writeHead(200, {
      ...PLAIN_HEADERS,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": [
        "default-src 'none'",
        `script-src 'nonce-${nonce}' 'self'`,
        "script-src-attr 'none'",
        `style-src 'nonce-${nonce}' 'self'`,
        "connect-src 'self' wss:",
        "manifest-src 'self'",
        "img-src 'self' blob:",
        "media-src 'self' blob:",
        "worker-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join("; "),
      "X-Frame-Options": "DENY",
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Resource-Policy": "same-origin",
      Link: '</manifest.webmanifest>; rel="manifest", </apple-touch-icon.png>; rel="apple-touch-icon", </station-app.css>; rel="stylesheet", </station-app.js>; rel="preload"; as="script"',
    });
    response.end(stationPage(nonce));
  }

  private sendManifest(response: ServerResponse): void {
    const body = JSON.stringify({
      name: "Astra Navi Station",
      short_name: "Astra Station",
      description: "Local-first encrypted companion relay for phones on your home network.",
      start_url: "/",
      scope: "/",
      display: "standalone",
      background_color: "#1b1f3b",
      theme_color: "#1b1f3b",
      icons: [
        {
          src: "/apple-touch-icon.png",
          sizes: "180x180",
          type: "image/png",
          purpose: "any",
        },
      ],
    });
    response.writeHead(200, {
      ...PLAIN_HEADERS,
      "Content-Type": "application/manifest+json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
    });
    response.end(body);
  }

  private async sendTouchIcon(response: ServerResponse): Promise<void> {
    let iconBytes: Buffer;
    try {
      iconBytes = await readFile(join(import.meta.dirname, "..", "..", "assets", "icon.png"));
    } catch {
      // Valid 1x1 dark slate PNG fallback when packaged assets directory is absent in test harnesses.
      iconBytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
        "base64",
      );
    }
    response.writeHead(200, {
      ...PLAIN_HEADERS,
      "Content-Type": "image/png",
      "Content-Length": iconBytes.byteLength,
    });
    response.end(iconBytes);
  }

  private sendStationScript(response: ServerResponse): void {
    response.writeHead(200, {
      ...PLAIN_HEADERS,
      "Cache-Control": "no-cache",
      "Content-Type": "application/javascript; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Length": Buffer.byteLength(STATION_SCRIPT),
    });
    response.end(STATION_SCRIPT);
  }

  private sendStationStyle(response: ServerResponse): void {
    response.writeHead(200, {
      ...PLAIN_HEADERS,
      "Cache-Control": "no-cache",
      "Content-Type": "text/css; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Length": Buffer.byteLength(STATION_STYLE),
    });
    response.end(STATION_STYLE);
  }

  private async readSample2dRigAssetBytes(relPath: Sample2dRigAssetPath): Promise<Buffer | null> {
    const segments = relPath.split("/");
    const candidates = [
      join(import.meta.dirname, "..", "..", "assets", "models", "sample-2d-rig", ...segments),
      join(process.cwd(), "assets", "models", "sample-2d-rig", ...segments),
    ];
    for (const candidate of candidates) {
      try {
        return await readFileNoFollow(candidate);
      } catch {
        // try next lookup root
      }
    }
    return null;
  }

  private async sendSample2dRigAsset(response: ServerResponse, rawRelPath: string): Promise<void> {
    if (!isAllowlistedSample2dRigAsset(rawRelPath)) {
      response.writeHead(404, {
        ...PLAIN_HEADERS,
        "Content-Type": "text/plain; charset=utf-8",
        "Cross-Origin-Resource-Policy": "same-origin",
      });
      response.end("Not found");
      return;
    }

    const bytes = await this.readSample2dRigAssetBytes(rawRelPath);
    if (rawRelPath === "rig.json") {
      let parsed: unknown = undefined;
      if (bytes) {
        try {
          parsed = JSON.parse(bytes.toString("utf8")) as unknown;
        } catch {
          parsed = undefined;
        }
      }
      const manifest = normalizeSample2dRigManifest(parsed ?? SAMPLE_2D_RIG_MANIFEST);
      const body = JSON.stringify(manifest);
      response.writeHead(200, {
        ...PLAIN_HEADERS,
        "Cache-Control": "no-cache",
        "Content-Type": "application/json; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Content-Length": Buffer.byteLength(body),
      });
      response.end(body);
      return;
    }

    if (!bytes) {
      response.writeHead(404, {
        ...PLAIN_HEADERS,
        "Content-Type": "text/plain; charset=utf-8",
        "Cross-Origin-Resource-Policy": "same-origin",
      });
      response.end("Not found");
      return;
    }

    response.writeHead(200, {
      ...PLAIN_HEADERS,
      "Cache-Control": "no-cache",
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Content-Security-Policy": STATION_SVG_SANDBOX_CSP,
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Length": bytes.byteLength,
    });
    response.end(bytes);
  }

  private sendServiceWorker(response: ServerResponse): void {
    const swScript = buildStationServiceWorkerScript();
    response.writeHead(200, {
      ...PLAIN_HEADERS,
      "Cache-Control": "no-cache",
      "Content-Type": "application/javascript; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Service-Worker-Allowed": "/",
      "Content-Length": Buffer.byteLength(swScript),
    });
    response.end(swScript);
  }

  private sendAudioWorklet(response: ServerResponse): void {
    response.writeHead(200, {
      ...PLAIN_HEADERS,
      "Content-Type": "application/javascript; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Length": Buffer.byteLength(AUDIO_WORKLET_SCRIPT),
    });
    response.end(AUDIO_WORKLET_SCRIPT);
  }

  private enforceMinCompanionProtocolVersion(request: IncomingMessage): void {
    const raw = request.headers["x-companion-protocol-version"];
    if (raw === undefined) return;
    const text = Array.isArray(raw) ? (raw[0] ?? "") : raw;
    const trimmed = text.trim();
    if (!trimmed) return;
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed < MIN_COMPANION_PROTOCOL_VERSION) {
      throw new Refusal(426, "Companion protocol version below minimum supported.", null, {
        protocolVersion: COMPANION_PROTOCOL_VERSION,
        minCompanionProtocolVersion: MIN_COMPANION_PROTOCOL_VERSION,
      });
    }
  }

  private verifyDeviceClientCert(
    socket: unknown,
    device: StoredDevice,
    address: string,
    now: number,
  ): void {
    if (!device.certSha256) return;
    const maybeTls = socket as Partial<TLSSocket>;
    const peerCert =
      typeof maybeTls.getPeerCertificate === "function"
        ? maybeTls.getPeerCertificate(false)
        : undefined;
    const rawCert =
      peerCert && Buffer.isBuffer(peerCert.raw) && peerCert.raw.byteLength > 0
        ? peerCert.raw
        : null;
    const expectedBuf = /^[0-9a-f]{64}$/i.test(device.certSha256)
      ? Buffer.from(device.certSha256, "hex")
      : Buffer.alloc(0);
    const actualBuf = rawCert ? createHash("sha256").update(rawCert).digest() : Buffer.alloc(0);
    if (
      expectedBuf.length !== 32 ||
      actualBuf.length !== expectedBuf.length ||
      !timingSafeEqual(actualBuf, expectedBuf)
    ) {
      this.failedAuth.add(address, now);
      throw new Refusal(401, "Device certificate pin mismatch.");
    }
  }

  private issueVoiceTicket(
    response: ServerResponse,
    device: StoredDevice,
    session: string,
  ): void {
    const now = this.now();
    for (const [key, entry] of this.voiceTickets) {
      if (entry.expiresAt <= now) this.voiceTickets.delete(key);
    }
    while (this.voiceTickets.size >= MAX_VOICE_TICKETS) {
      const oldest = this.voiceTickets.keys().next().value;
      if (oldest) this.voiceTickets.delete(oldest);
      else break;
    }
    const ticket = randomBytes(24).toString("base64url");
    const expiresAt = now + VOICE_TICKET_MS;
    this.voiceTickets.set(ticket, { deviceId: device.id, session, expiresAt });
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

  private authenticateVoiceUpgrade(
    request: IncomingMessage,
    socket: Duplex,
  ): VoiceUpgradeAuthResult {
    const caller = request.socket.remoteAddress;
    if (!isAllowedClient(caller)) {
      return { ok: false, status: 403, body: { error: "Only local or private mesh clients are allowed." } };
    }
    if (!namesAnAddress(request.headers.host)) {
      return { ok: false, status: 421, body: { error: "Reach her by the address shown on the PC." } };
    }
    const address = plainAddress(caller ?? "");
    const now = this.now();

    const offeredProtocols = String(request.headers["sec-websocket-protocol"] ?? "")
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    const negotiatedProtocol = offeredProtocols.includes(VOICE_WS_PROTOCOL)
      ? VOICE_WS_PROTOCOL
      : undefined;

    try {
      this.enforceMinCompanionProtocolVersion(request);
      let device: StoredDevice;
      let session: string;

      if (typeof request.headers.authorization === "string" && request.headers.authorization.trim()) {
        device = this.authenticate(request, address);
        session = this.requireSession(request, device, false);
      } else {
        const ticketProto = offeredProtocols.find((p) => p.startsWith(VOICE_WS_TICKET_PREFIX));
        const rawTicket = ticketProto ? ticketProto.slice(VOICE_WS_TICKET_PREFIX.length).trim() : "";
        if (this.failedAuth.over(address, now)) {
          throw new Refusal(429, TOO_MANY_TRIES);
        }
        const entry = rawTicket ? this.voiceTickets.get(rawTicket) : undefined;
        if (rawTicket) this.voiceTickets.delete(rawTicket);
        if (!entry || entry.expiresAt <= now) {
          this.failedAuth.add(address, now);
          throw new Refusal(401, NOT_PAIRED);
        }
        const found = this.stored.find((candidate) => candidate.id === entry.deviceId);
        if (!found) {
          this.failedAuth.add(address, now);
          throw new Refusal(401, NOT_PAIRED);
        }
        // Always re-verify real TLS peer certificate pin on the live upgraded TLSSocket.
        this.verifyDeviceClientCert(socket, found, address, now);
        if (!this.account.exists) throw new Refusal(403, NO_ACCOUNT, "account");
        if (!this.account.alive(found.id, entry.session)) {
          throw new Refusal(401, SIGN_IN_FIRST, "sign-in");
        }
        this.markSeen(found, now);
        device = found;
        session = entry.session;
      }

      if (this.isHandsOff()) {
        return { ok: false, status: 403, body: { error: "hands-off" } };
      }
      // Strictly owner-only: reject household members BEFORE sending 101 Switching Protocols.
      if (!this.isOwnerDevice(device)) {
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

  private authenticateContinuityUpgrade(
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
      const device = this.authenticate(request, address);
      const session = this.requireSession(request, device, false);
      if (!this.isOwnerDevice(device)) {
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

  private async handleContinuityPresencePost(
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

    const resolved = this.continuityHubInstance.leaseLedger.recordPresence({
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
      snapshot: this.continuityHubInstance.snapshot(),
    });
  }

  private async handleContinuityDismissPost(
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
    const event = this.continuityHubInstance.leaseLedger.dismissNotification(
      notificationId,
      byEndpoint,
      this.now(),
    );
    sendJson(response, 200, { ok: true, event });
  }

  private async handleContinuityApproveChallengePost(
    request: IncomingMessage,
    response: ServerResponse,
    device: StoredDevice,
  ): Promise<void> {
    this.requireFreshAuth(request, device);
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
    const result = this.continuityHubInstance.mintApprovalChallenge({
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

  private async handleContinuityApprovePost(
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
    const result = this.continuityHubInstance.verifyAndExecuteTokenApproval({
      id,
      allow,
      approvalToken: field(body, "approvalToken"),
      device: publicView(device),
      isOwner: this.isOwnerDevice(device),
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

  /**
   * Releases the unauthenticated `DOOR_PLACES_PER_ADDRESS` flood slot and clears any door
   * inactivity timeout once a TLS connection has authenticated and upgraded to `/api/voice/stream`.
   */
  private releaseDoorSlotForUpgradedSocket(upgraded: Duplex): void {
    const netSock = upgraded as Socket;
    for (const caller of [...this.callers]) {
      if (
        caller === netSock ||
        (caller.remotePort !== undefined &&
          netSock.remotePort !== undefined &&
          caller.remotePort === netSock.remotePort &&
          caller.remoteAddress === netSock.remoteAddress &&
          caller.localPort === netSock.localPort)
      ) {
        caller.setTimeout(0);
        this.callers.delete(caller);
      }
    }
  }

  private async handleVoiceStreamTurn(
    turn: VoiceStreamTurnContext,
  ): Promise<VoiceStreamTurnResult | undefined> {
    if (this.deps.onVoiceStreamTurn) {
      const handled = await this.deps.onVoiceStreamTurn(turn);
      return handled ?? undefined;
    }
    let transcript = turn.transcript?.trim() ?? "";
    if (!transcript && turn.frames.length > 0 && this.deps.onVoice) {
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
        const decodeOpus = this.deps.decodeOpusFrames ?? decodeOpusFramesTo16kMono;
        const packets = turn.frames.map((frame) => frame.payload);
        samples = await decodeOpus(packets, {
          sampleRate: turn.sampleRate,
          frameMs: turn.frameMs,
          signal: turn.signal,
        });
      }
      if (samples && samples.length > 0) {
        if (turn.signal.aborted) return;
        transcript = (await this.deps.onVoice(samples, turn.device))
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, MAX_SAY_CHARS);
      }
    }
    if (!transcript || turn.signal.aborted) return;

    const synthesizeReply = async (replyText: string) => {
      if (!replyText || !this.deps.synthesizeVoiceReply || turn.signal.aborted) return null;
      return this.deps.synthesizeVoiceReply(replyText, {
        codec: turn.codec,
        sampleRate: turn.sampleRate,
        frameMs: turn.frameMs,
        preferZeroVramTts: turn.preferZeroVramTts,
        signal: turn.signal,
      });
    };

    if (this.deps.onFastVoiceCommand) {
      const fast = await this.deps.onFastVoiceCommand({
        transcript,
        device: turn.device,
        eosAtMs: performance.now(),
      });
      if (fast.matched) {
        const reply = withoutSecrets(redactDataImageUris(fast.reply)).slice(0, MAX_REPLY_KEPT_CHARS);
        this.broadcastToTarget({ type: "said", text: transcript, from: turn.device.name }, undefined, true);
        this.broadcastToTarget({ type: "reply-start" }, undefined, true);
        if (reply) this.broadcastToTarget({ type: "text", delta: reply }, undefined, true);
        this.broadcastToTarget({ type: "reply-end" }, undefined, true);
        const audioChunks = await synthesizeReply(reply);
        return {
          transcript,
          reply,
          ...(audioChunks ? { audioChunks, codec: turn.codec } : {}),
        };
      }
    }
    if (this.deps.onPtt) {
      this.broadcast({ type: "said", text: transcript, from: turn.device.name });
      const res = await this.deps.onPtt({
        transcript,
        device: turn.device,
        audioTaint: turn.auth.audioTaint,
      });
      const reply = withoutSecrets(redactDataImageUris(res.reply)).slice(0, MAX_REPLY_KEPT_CHARS);
      this.broadcast({ type: "reply-start" });
      if (reply) this.broadcast({ type: "text", delta: reply });
      this.broadcast({ type: "reply-end" });
      const audioChunks = await synthesizeReply(reply);
      return {
        transcript,
        reply,
        ...(audioChunks ? { audioChunks, codec: turn.codec } : {}),
      };
    }
    if (this.deps.onSay(transcript, turn.device, { audioTaint: turn.auth.audioTaint })) {
      this.broadcast({ type: "said", text: transcript, from: turn.device.name });
    }
    return { transcript };
  }

  /** Finds the paired device a request comes from, or refuses it. */
  private authenticate(request: IncomingMessage, address: string): StoredDevice {
    const now = this.now();
    if (this.failedAuth.over(address, now)) throw new Refusal(429, TOO_MANY_TRIES);
    const token = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(request.headers.authorization ?? "")?.[1];
    let found: StoredDevice | null = null;
    if (token) {
      const offered = hashOf(token);
      // Every device is compared, in time that does not depend on how close a guess was.
      for (const device of this.stored) {
        const known = Buffer.from(device.tokenHash, "hex");
        if (known.length === offered.length && timingSafeEqual(known, offered)) found = device;
        const waiting = this.takeovers.get(device.id);
        if (
          waiting &&
          waiting.expiresAt > now &&
          waiting.hash.length === offered.length &&
          timingSafeEqual(waiting.hash, offered)
        ) {
          found = device;
          this.completeTakeover(device, waiting.hash);
        }
      }
    }
    if (!found) {
      this.failedAuth.add(address, now);
      throw new Refusal(401, NOT_PAIRED);
    }
    this.verifyDeviceClientCert(request.socket, found, address, now);
    this.markSeen(found, now);
    return found;
  }

  private markSeen(device: StoredDevice, now: number): void {
    const last = device.lastSeenAt ? Date.parse(device.lastSeenAt) : 0;
    if (now - last < SEEN_EVERY_MS) return;
    device.lastSeenAt = new Date(now).toISOString();
    this.saveDevices().catch((error: unknown) => console.warn("[station]", error));
  }

  private async pair(
    request: IncomingMessage,
    response: ServerResponse,
    address: string,
  ): Promise<void> {
    if (this.failedAuth.over(address, this.now())) throw new Refusal(429, TOO_MANY_TRIES);
    const body = await readJson(request);
    const now = this.now();
    const offered = String(field(body, "code") ?? "").replace(/\s+/g, "");
    if (HANDOVER_CODE.test(offered)) return this.takeHandover(response, offered, address, now);
    const pairing = this.pairing;
    const open = pairing !== null && now < pairing.expiresAt;
    // Compared at full length whatever was sent, so the answer's timing says nothing.
    const wanted = Buffer.from(open ? pairing.code : "------");
    const given = Buffer.from(offered.padEnd(6, " ").slice(0, 6));
    const matches =
      open && offered.length === 6 && given.length === 6 && timingSafeEqual(wanted, given);
    if (!matches) {
      this.failedAuth.add(address, now);
      if (pairing && !open) this.pairing = null;
      else if (pairing && (pairing.wrong += 1) >= WRONG_CODES_ALLOWED) this.pairing = null;
      throw new Refusal(403, WRONG_CODE);
    }
    if (this.stored.length >= MAX_DEVICES) {
      throw new Refusal(
        409,
        `${MAX_DEVICES} devices are already paired. Remove one in her settings on the PC first.`,
      );
    }
    this.pairing = null;
    const token = randomBytes(32).toString("base64url");
    const device: StoredDevice = {
      id: randomUUID(),
      name: tidyDeviceName(field(body, "name")),
      pairedAt: new Date(now).toISOString(),
      lastSeenAt: new Date(now).toISOString(),
      tokenHash: hashOf(token).toString("hex"),
    };
    this.stored.push(device);
    await this.saveDevices();
    this.deps.onDevicesChanged?.();
    sendJson(response, 200, { token, device: publicView(device) });
  }

  // ---------- the phone app ----------

  /**
   * Gives a paired device a pass to download the phone app. A download cannot carry the
   * device's token (the phone's download manager fetches it by plain address), so it
   * gets an address of its own that works for two minutes.
   */
  private issueAppPass(response: ServerResponse): void {
    const app = this.deps.phoneApp?.();
    if (!app) throw new Refusal(404, "The phone app has not been built on the PC yet.");
    const now = this.now();
    for (const [pass, until] of this.appPasses) if (until <= now) this.appPasses.delete(pass);
    if (this.appPasses.size >= 20) throw new Refusal(429, "Try again in a couple of minutes.");
    const pass = randomBytes(24).toString("base64url");
    this.appPasses.set(pass, now + APP_PASS_MS);
    sendJson(response, 200, { path: `/app/${pass}/astra-navi.apk`, version: app.version });
  }

  private async sendApp(response: ServerResponse, pass: string, address: string): Promise<void> {
    const now = this.now();
    if (this.failedAuth.over(address, now)) throw new Refusal(429, TOO_MANY_TRIES);
    const until = this.appPasses.get(pass);
    const app = this.deps.phoneApp?.();
    if (until === undefined || until <= now || !app) {
      this.failedAuth.add(address, now);
      throw new Refusal(404, "That download link has run out. Ask for the app again.");
    }
    // Opened once, so the length promised and the bytes sent are of the same file even
    // if the app is rebuilt while it is being fetched.
    const handle = await open(app.file, "r");
    const { size } = await handle.stat();
    response.writeHead(200, {
      ...PLAIN_HEADERS,
      "Content-Type": "application/vnd.android.package-archive",
      "Content-Length": size,
      "Content-Disposition": 'attachment; filename="astra-navi.apk"',
    });
    await new Promise<void>((resolve) => {
      const file = handle.createReadStream({ start: 0, end: Math.max(0, size - 1) });
      file.on("error", () => {
        response.destroy();
        resolve();
      });
      response.on("close", () => {
        file.destroy();
        resolve();
      });
      file.pipe(response);
    });
  }

  /**
   * Makes a code with which the phone app can take over this device's pairing. Nothing
   * new is paired: when the code is used, the device's old token stops working and the
   * app holds the new one. So a paired device can move, but cannot multiply.
   */
  private issueHandover(
    request: IncomingMessage,
    response: ServerResponse,
    device: StoredDevice,
  ): void {
    const now = this.now();
    for (const [code, entry] of this.handovers) {
      if (entry.expiresAt <= now || entry.deviceId === device.id) this.handovers.delete(code);
    }
    const code = randomBytes(18).toString("base64url");
    this.handovers.set(code, { deviceId: device.id, expiresAt: now + HANDOVER_MS });
    sendJson(response, 200, {
      code,
      // The address as this device reached her, which the Host check has already vetted.
      at: request.headers.host ?? "",
      fingerprint: (this.fingerprint() ?? "").replaceAll(":", ""),
    });
  }

  private takeHandover(response: ServerResponse, code: string, address: string, now: number): void {
    const entry = this.handovers.get(code);
    const device = entry ? this.stored.find((known) => known.id === entry.deviceId) : undefined;
    if (!entry || entry.expiresAt <= now || !device) {
      if (entry) this.handovers.delete(code);
      this.failedAuth.add(address, now);
      throw new Refusal(403, WRONG_CODE);
    }
    this.handovers.delete(code);
    const token = randomBytes(32).toString("base64url");
    // Not yet the device's token: it becomes that the first time the app uses it.
    this.takeovers.set(device.id, { hash: hashOf(token), expiresAt: now + TAKEOVER_MS });
    sendJson(response, 200, { token, device: publicView(device) });
  }

  /** The app has used its new token: it is now the device's only one, and the browser's is gone. */
  private completeTakeover(device: StoredDevice, hash: Buffer): void {
    this.takeovers.delete(device.id);
    device.tokenHash = hash.toString("hex");
    // Whatever was connected with the old token is the browser being left behind, and
    // so is whatever it was signed in as: the new holder signs in with the password, and
    // a key the old one was given opens nothing.
    for (const stream of [...this.streams]) {
      if (stream.deviceId === device.id) this.closeStream(stream);
    }
    for (const [ticket, entry] of this.voiceTickets) {
      if (entry.deviceId === device.id) this.voiceTickets.delete(ticket);
    }
    this.voiceStreamServer.dropDevice(device.id, "takeover", VOICE_WS_CLOSE_UNAUTHORIZED);
    this.account.endAccess(device.id).catch((error: unknown) => console.warn("[station]", error));
    this.saveDevices().catch((error: unknown) => console.warn("[station]", error));
  }

  private async say(
    request: IncomingMessage,
    response: ServerResponse,
    device: StoredDevice,
  ): Promise<void> {
    const now = this.now();
    if (this.says.over(device.id, now)) {
      throw new Refusal(429, "That is a lot of messages. Give her a minute.");
    }
    // Counted before the body is read: many requests sent at once must not all slip past
    // the check while their bodies are still arriving.
    this.says.add(device.id, now);
    const body = await readJson(request);
    const raw = field(body, "text");
    const text = typeof raw === "string" ? raw.trim() : "";
    if (text.length === 0 || text.length > MAX_SAY_CHARS) {
      throw new Refusal(400, `A message needs 1 to ${MAX_SAY_CHARS} characters.`);
    }
    // Still paired? It could have been removed on the PC while the message was arriving.
    if (!this.stored.includes(device)) throw new Refusal(401, NOT_PAIRED);
    if (!this.deps.onSay(text, publicView(device))) {
      throw new Refusal(429, "She already has a few messages waiting. Give her a moment.");
    }
    // Her reply arrives after this, so it lands beneath the message it answers.
    if (this.isOwnerDevice(device)) {
      this.handoffContinuityInstance.recordThreadTurn({
        role: "user",
        source: "mobile",
        from: device.name,
        text,
        emit: false,
      });
    }
    this.broadcast({ type: "said", text, from: device.name });
    sendJson(response, 202, { ok: true });
  }

  private async voice(
    request: IncomingMessage,
    response: ServerResponse,
    device: StoredDevice,
  ): Promise<void> {
    if (!this.deps.onVoice) {
      throw new Refusal(503, "Voice notes are not available right now.");
    }
    const now = this.now();
    if (this.says.over(device.id, now)) {
      throw new Refusal(429, "That is a lot of messages. Give her a minute.");
    }
    this.says.add(device.id, now);
    const contentType = (request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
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
    if (!this.stored.includes(device)) throw new Refusal(401, NOT_PAIRED);
    const heard = await this.deps.onVoice(samples, publicView(device)).catch((error: unknown) => {
      // The recogniser is fetched only once the user allows it at the PC; never from here.
      if (error instanceof Error && error.name === "HelperModelNotDownloadedError") {
        throw new Refusal(
          503,
          'Voice notes need a speech model that has not been downloaded to the PC yet. It can be allowed at the PC, in Settings under "Helper models". You can still type.',
        );
      }
      throw error;
    });
    const transcribed = heard.replace(/\s+/g, " ").trim();
    if (!transcribed) {
      throw new Refusal(422, "I could not make out any words in that voice note.");
    }
    const text = transcribed.slice(0, MAX_SAY_CHARS);
    if (!this.deps.onSay(text, publicView(device), { audioTaint: true })) {
      throw new Refusal(429, "She already has a few messages waiting. Give her a moment.");
    }
    this.broadcast({ type: "said", text, from: device.name });
    sendJson(response, 202, { ok: true, transcript: text });
  }

  private async receiveFederation(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!this.deps.federation?.enabled) {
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
    const verdict = this.deps.federation.receiveIncoming(envelope, this.now());
    if (!verdict.accepted || !verdict.payload) {
      throw new Refusal(
        403,
        withoutSecrets(redactDataImageUris(verdict.reason ?? "Rejected federation envelope.")),
      );
    }
    const reply = await this.deps.onFederationPayload?.(verdict.payload, envelope.senderId);
    const safeReply = reply
      ? (sanitizeFederationPayload(reply as unknown as Record<string, unknown>) ?? undefined)
      : undefined;
    sendJson(response, 200, {
      ok: true,
      accepted: verdict.payload.kind,
      ...(safeReply ? { reply: safeReply } : {}),
    });
  }

  private async webhook(
    request: IncomingMessage,
    response: ServerResponse,
    device: StoredDevice,
  ): Promise<void> {
    this.requireOwnerRole(device);
    if (!this.deps.onWebhook) {
      throw new Refusal(503, "Local webhooks are switched off.");
    }
    const now = this.now();
    if (this.says.over(device.id, now)) {
      throw new Refusal(429, "Too many webhook events. Slow down.");
    }
    this.says.add(device.id, now);
    const body = await readJson(request);
    const topic = String(field(body, "topic") ?? "").trim();
    if (!/^[A-Za-z0-9._/-]{1,80}$/.test(topic)) {
      throw new Refusal(400, "Give a valid webhook topic (1-80 characters of letters, digits, ., _, /, -).");
    }
    const rawData = field(body, "data");
    const data =
      typeof rawData === "object" && rawData !== null && !Array.isArray(rawData)
        ? (rawData as Record<string, unknown>)
        : {};
    if (!this.deps.onWebhook({ topic, data, device: publicView(device) })) {
      throw new Refusal(429, "Event bus is busy.");
    }
    sendJson(response, 202, { ok: true });
  }

  // ---------- the stream of events to a device ----------

  private openStream(
    response: ServerResponse,
    device: StoredDevice,
    session: string,
    kind: "events" | "mood" = "events",
    meshContext?: CompanionRequestContext,
  ): void {
    const own = [...this.streams].filter(
      (stream) => stream.deviceId === device.id && stream.kind === kind,
    );
    // The oldest gives way: a page reloaded on a phone leaves its old connection behind.
    while (own.length >= MAX_STREAMS_PER_DEVICE) {
      const oldest = own.shift();
      if (oldest) this.closeStream(oldest);
    }
    while (this.streams.size >= MAX_STREAMS * 2) {
      const [oldest] = this.streams;
      if (!oldest) break;
      this.closeStream(oldest);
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
      heartbeat: setInterval(() => {
        // An open page is not use of the session. When the session is over (unused for
        // half an hour, half a day old, the password changed), the page is told and
        // the connection ends.
        if (!this.account.alive(device.id, session)) {
          this.write(stream, { type: "signed-out" });
          this.closeStream(stream);
          return;
        }
        if (!response.writableEnded) response.write(": still here\n\n");
      }, HEARTBEAT_MS),
    };
    stream.heartbeat.unref();
    this.streams.add(stream);
    response.on("close", () => this.closeStream(stream));

    const isOwner = this.isOwnerDevice(device);
    const snap = this.companionState(isOwner, isOwner, meshContext);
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
      this.write(stream, moodSnapshotFrame);
      this.write(stream, { type: "status", state: this.lastStatus });
      if (isOwner) {
        try {
          for (const card of this.deps.approvals?.cards() ?? []) {
            this.write(stream, { type: "approval", card: annotateApprovalCard(card) });
          }
        } catch (error) {
          console.warn("[station] the open questions could not be read:", error);
        }
        if (this.deps.missionInbox) {
          try {
            this.write(stream, {
              type: "mission-inbox",
              inbox: this.annotateInboxSnapshot(this.deps.missionInbox.snapshot()),
            });
          } catch (error) {
            console.warn("[station] the mission inbox could not be read:", error);
          }
        }
        const pendingHandoff = this.handoffContinuityInstance.pendingFor("mobile")[0];
        if (pendingHandoff) {
          this.write(stream, { type: "handoff-ready", ticket: pendingHandoff });
        }
      }
      try {
        this.write(stream, {
          type: "pinned-mission",
          mission: this.redactPinnedMissionForRole(
            this.deps.pinnedMission?.current() ?? null,
            isOwner,
          ),
        });
      } catch (error) {
        console.warn("[station] the pinned mission could not be read:", error);
      }
      return;
    }

    this.write(stream, {
      type: "hello",
      device: device.name,
      app: Boolean(this.deps.phoneApp?.()),
      vrmAvailable: snap.vrmAvailable,
    });
    this.write(stream, moodSnapshotFrame);
    let exchanges: { said: string; reply: string; at: string }[] = [];
    try {
      exchanges = (this.deps.recent?.() ?? []).slice(-RECENT_SHOWN);
    } catch (error) {
      console.warn("[station] the recent conversation could not be read:", error);
    }
    this.write(stream, { type: "recent", exchanges });
    this.write(stream, { type: "status", state: this.lastStatus });
    // Questions that were put while this device was away are waiting for it (owner devices only).
    if (isOwner) {
      try {
        for (const card of this.deps.approvals?.cards() ?? []) {
          this.write(stream, { type: "approval", card: annotateApprovalCard(card) });
        }
      } catch (error) {
        console.warn("[station] the open questions could not be read:", error);
      }
      if (this.deps.missionInbox) {
        try {
          this.write(stream, {
            type: "mission-inbox",
            inbox: this.annotateInboxSnapshot(this.deps.missionInbox.snapshot()),
          });
        } catch (error) {
          console.warn("[station] the mission inbox could not be read:", error);
        }
      }
      const pendingHandoff = this.handoffContinuityInstance.pendingFor("mobile")[0];
      if (pendingHandoff) {
        this.write(stream, { type: "handoff-ready", ticket: pendingHandoff });
      }
    }
    // Active camera-borrow requests targeting this owner device (or any owner device) are replayed immediately.
    if (this.isOwnerDevice(device)) {
      for (const camReq of this.pendingCameraRequestsFor(device.id)) {
        this.write(stream, {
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
      this.write(stream, {
        type: "pinned-mission",
        mission: this.redactPinnedMissionForRole(
          this.deps.pinnedMission?.current() ?? null,
          isOwner,
        ),
      });
    } catch (error) {
      console.warn("[station] the pinned mission could not be read:", error);
    }
    if (this.replySoFar !== null) {
      this.write(stream, { type: "reply-start" });
      if (this.replySoFar) this.write(stream, { type: "text", delta: this.replySoFar });
    }
  }

  private write(stream: OpenStream, message: Wire): void {
    const { response } = stream;
    if (response.writableEnded || response.destroyed) return;
    if (response.writableLength > MAX_UNSENT_BYTES) {
      this.closeStream(stream);
      return;
    }
    response.write(`data: ${JSON.stringify(message)}\n\n`);
  }

  private closeStream(stream: OpenStream): void {
    if (!this.streams.delete(stream)) return;
    clearInterval(stream.heartbeat);
    if (!stream.response.writableEnded) stream.response.end();
    stream.response.socket?.destroy();
  }
}
