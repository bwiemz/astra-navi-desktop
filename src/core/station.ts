import { randomInt, X509Certificate } from "node:crypto";
import { chmod, mkdir, rmdir } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import { createServer as createDoor, isIP, type Server as Door, type Socket } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import type { TLSSocket } from "node:tls";
import type { Mood } from "../shared/ipc.ts";
import type { MissionInboxSnapshot } from "../shared/missionInbox.ts";
import { SAMPLE_2D_RIG_ASSET_PREFIX } from "../shared/sample2dRig.ts";
import { CompanionSenses } from "./companionSenses.ts";
import {
  SessionContinuityManager,
  type ContinuityEndpoint,
  type FourDeviceLeaseLedger,
  type PendingHandoffCard,
} from "./continuity.ts";
import { CrossDeviceDispatcher } from "./crossDevice.ts";
import { HandoffContinuityManager, type MirroredThreadTurn } from "./handoffContinuity.ts";
import type { HouseholdRole } from "./household.ts";
import { startMdnsAdvertiser, type MdnsAdvertiserHandle } from "./mdns.ts";
import type { PinnedMissionView } from "./missionPlan.ts";
import { MoodStateChannel, type LiveMoodSnapshot } from "./moodStream.ts";
import type { PostureHint } from "./multimodal.ts";
import type { CameraBorrowPurpose } from "./phone.ts";
import {
  assertPqcTlsHandshake,
  buildHybridCompatibleTlsServerOptions,
  buildPqcTlsServerOptions,
  parseClientHelloOfferedGroups,
  PQC_TLS_HYBRID_COMPAT_GROUPS,
  PQC_TLS_HYBRID_GROUP,
  PQC_TLS_MIN_VERSION,
  resolveServerNegotiatedGroup,
} from "./pqcTls.ts";
import { SealedDocument } from "./sealedFile.ts";
import { StationAccount } from "./stationAccount.ts";
import {
  CONTINUITY_STREAM_PATH,
  queuedActionToApprovalCard,
  StationContinuityHub,
  type QueuedContinuityAction,
} from "./stationContinuityWs.ts";
import {
  COMPANION_CAPABILITIES,
  COMPANION_PROTOCOL_VERSION,
  createRemoteVoiceAuthContext,
  isRemoteVoiceToolAllowed,
  MAX_VOICE_WS_FRAME_BYTES,
  MIN_COMPANION_PROTOCOL_VERSION,
  StationVoiceStreamServer,
  VOICE_WS_CLOSE_UNAUTHORIZED,
  type CompanionCapability,
  type RemoteVoiceTurnAuthContext,
  type VoiceStreamAudioFrame,
  type VoiceStreamTurnContext,
  type VoiceStreamTurnHandler,
  type VoiceStreamTurnResult,
} from "./stationVoiceStream.ts";
import type { OfflinePhoneTurnRecord } from "./sync/memorySyncBridge.ts";
import {
  annotateInboxSnapshot,
  findApprovalCardById,
  handleApproveRoute,
  handleMissionInboxActRoute,
  handleMissionInboxGetRoute,
  handleSteerMissionRoute,
  handleStopPinnedMissionRoute,
  pendingRecoveryProposals,
  type ApprovalsInboxHost,
} from "./station/approvalsAndInbox.ts";
import {
  buildStationServiceWorkerScript,
  sendApp,
  sendAudioWorklet,
  sendManifest,
  sendPage,
  sendSample2dRigAsset,
  sendServiceWorker,
  sendTouchIcon,
  sendVrmModel,
  STATION_SVG_SANDBOX_CSP,
  STATION_SW_BYPASS_PREFIXES,
  STATION_SW_CACHE_NAME,
  STATION_SW_CACHE_PREFIX,
  STATION_SW_SHELL_ASSETS,
} from "./station/assets.ts";
import {
  authenticateDevice,
  broadcastEventToTarget,
  closeSseStream,
  deliverEventToStreams,
  handlePairRoute,
  handleSignInRoute,
  issueAppPassRoute,
  issueHandoverRoute,
  markDeviceSeen,
  openSseStream,
  requireFreshAuth,
  requireSession,
  requireSessionOrTalk,
  writeSseStream,
  type AuthStreamsHost,
  type PairingWindow,
} from "./station/authAndStreams.ts";
import { CHARACTER_PICTURES_PREFIX, sendCharacterPicture } from "./station/characterPictures.ts";
import {
  cancelCameraRequest,
  createCameraRequest,
  handleCameraCancelRoute,
  handleCameraPendingRoute,
  handleCameraRequestRoute,
  handleCameraUploadRoute,
  handleCommandRoute,
  pendingCameraRequestsFor,
  waitForCameraUpload,
  type CommandCameraHost,
} from "./station/commandAndCamera.ts";
import {
  buildCompanionState,
  forwardCompanionEvent,
  handleCompanionDndRoute,
  handleCompanionPttRoute,
  handlePhoneNotificationAckRoute,
  handlePhoneNotificationGetRoute,
  handlePhoneNotificationPostRoute,
  handlePhonePresencePostRoute,
  handleReceiveFederationRoute,
  handleSayRoute,
  handleSyncOfflineTurnsGetRoute,
  handleSyncOfflineTurnsPostRoute,
  handleVoiceRoute,
  handleWebhookRoute,
  type CompanionRoutesHost,
  type CompanionStateSnapshot,
  type TakenMessage,
} from "./station/companionRoutes.ts";
import {
  authenticateContinuityUpgrade,
  authenticateVoiceUpgrade,
  handleContinuityApproveChallengePostRoute,
  handleContinuityApprovePostRoute,
  handleContinuityDismissPostRoute,
  handleContinuityGesturePostRoute,
  handleContinuityPresencePostRoute,
  handleRoomTwinAnchorPostRoute,
  handleRoomTwinPinsGetRoute,
  handleHandoffPendingRoute,
  handleHandoffRoute,
  handleHandoffThreadRoute,
  handleVoiceStreamTurn,
  issueVoiceTicketRoute,
  type HandoffContinuityHost,
} from "./station/handoffAndContinuity.ts";
import {
  answerFailure,
  classifyCompanionTransport,
  enforceMinCompanionProtocolVersion,
  field,
  isAllowedClient as isAllowedClientImpl,
  isOwnerDeviceForHousehold,
  namesAnAddress,
  PLAIN_HEADERS,
  plainAddress,
  privateAddresses,
  publicView,
  readJson,
  redactPinnedMissionForRole,
  Refusal,
  requireOwnerRoleForHousehold,
  sendJson,
  sessionIn,
  Taken,
  Tally,
  tidyDeviceName,
} from "./station/httpShared.ts";
import {
  loadStationCertificate,
  loadStationDevices,
  sealLegacyStationFiles,
  writeStationDevicesSnapshot,
} from "./station/tlsStorage.ts";
import {
  ACCOUNT_ROUTES,
  annotateApprovalCard,
  DEVICES_FILE,
  DOOR_PLACES_PER_ADDRESS,
  FAILED_AUTH_PER_MINUTE,
  isPcOnlyApprovalCard,
  MAX_DEVICES,
  MAX_REPLY_KEPT_CHARS,
  MAX_SAY_CHARS,
  MINUTE_MS,
  PAIRING_MS,
  PC_ONLY_APPROVAL_REASON,
  SAYS_PER_MINUTE,
  STATION_DEVICES_FILE,
  STATION_TLS_FILE,
  TALK_ASKS_PER_HOUR,
  TALK_ASKS_PER_MINUTE,
  TALK_COLLECTS_PER_MINUTE,
  TALK_ROUTES,
  TALK_YESES_PER_MINUTE,
  type CameraUploadWaitResult,
  type CameraWaiter,
  type CompanionMeshStatus,
  type CompanionMeshTransport,
  type CompanionRequestContext,
  type DeviceRevokedEvent,
  type HandoverEntry,
  type OpenStream,
  type PairedDevice,
  type PendingCameraRequest,
  type PttWaiter,
  type RevokeDeviceEverywhereOptions,
  type RevokeDeviceEverywhereResult,
  type StationAlert,
  type StationApprovalCard,
  type StationDeps,
  type StationEvent,
  type StationSayOptions,
  type StationTlsTelemetry,
  type StoredDevice,
  type TakeoverEntry,
  type VoiceTicketEntry,
} from "./station/types.ts";
import { watchTalkEvent, type TalkAllowed } from "./station/talkPermissions.ts";
import { handleWatchTalkRoute, type WatchTalkHost } from "./station/watchTalk.ts";

export const isAllowedClient = isAllowedClientImpl;

export {
  buildStationServiceWorkerScript,
  classifyCompanionTransport,
  COMPANION_CAPABILITIES,
  COMPANION_PROTOCOL_VERSION,
  createRemoteVoiceAuthContext,
  isPcOnlyApprovalCard,
  isRemoteVoiceToolAllowed,
  MAX_DEVICES,
  MAX_SAY_CHARS,
  MAX_VOICE_WS_FRAME_BYTES,
  MIN_COMPANION_PROTOCOL_VERSION,
  namesAnAddress,
  PC_ONLY_APPROVAL_REASON,
  sealLegacyStationFiles,
  STATION_DEVICES_FILE,
  STATION_SVG_SANDBOX_CSP,
  STATION_SW_BYPASS_PREFIXES,
  STATION_SW_CACHE_NAME,
  STATION_SW_CACHE_PREFIX,
  STATION_SW_SHELL_ASSETS,
  STATION_TLS_FILE,
  tidyDeviceName,
  type CameraUploadWaitResult,
  type CompanionCapability,
  type CompanionMeshStatus,
  type CompanionMeshTransport,
  type DeviceRevokedEvent,
  type PairedDevice,
  type RemoteVoiceTurnAuthContext,
  type RevokeDeviceEverywhereOptions,
  type RevokeDeviceEverywhereResult,
  type StationAlert,
  type StationApprovalCard,
  type StationDeps,
  type StationEvent,
  type StationSayOptions,
  type StationTlsTelemetry,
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
  private pairing: PairingWindow | null = null;
  private readonly streams = new Set<OpenStream>();
  /** Who may use her once a device is paired: the name and password, and who is signed in. */
  readonly account: StationAccount;
  /** Short-lived passes for downloading the phone app, each with when it runs out. */
  private readonly appPasses = new Map<string, number>();
  /** Codes that carry a device's pairing over to the phone app, by code. */
  private readonly handovers = new Map<string, HandoverEntry>();
  /**
   * Tokens given to the app that it has not used yet, by device. Until the app's first
   * request with it, the browser's token goes on working: a hand-over whose answer got
   * lost on the way leaves the pairing where it was.
   */
  private readonly takeovers = new Map<string, TakeoverEntry>();
  private readonly says = new Tally(SAYS_PER_MINUTE, MINUTE_MS);
  private readonly takenSays = new Taken<TakenMessage>(500);
  private readonly failedAuth = new Tally(FAILED_AUTH_PER_MINUTE, MINUTE_MS);
  private saveChain: Promise<void> = Promise.resolve();
  /** What a device connecting in the middle of things needs to catch up. */
  private lastStatus: "idle" | "thinking" = "idle";
  private replySoFar: string | null = null;
  /** The message that reply answers; see `broadcast`. */
  private replyTo: string | null | undefined = undefined;
  private mdnsHandle: MdnsAdvertiserHandle | null = null;
  private readonly defaultCrossDevice: CrossDeviceDispatcher;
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
  private readonly pttWaiters: PttWaiter[] = [];
  private readonly pendingCameraRequests = new Map<string, PendingCameraRequest>();
  private readonly cameraWaiters = new Map<string, CameraWaiter>();
  /** Bounded replay-protection set for client-supplied `/api/command` nonces. */
  private readonly commandNonces = new Map<string, number>();
  /** Local hands-off flag enforced synchronously on voice stream upgrades and live sockets. */
  private handsOffActive = false;
  /** Short-lived single-use browser WebSocket tickets minted by `POST /api/voice/ticket`. */
  private readonly voiceTickets = new Map<string, VoiceTicketEntry>();
  /** Zero-dep RFC 6455 20 ms Opus/PCM16 voice stream server sharing Station's TLS listener. */
  private readonly voiceStreamServer: StationVoiceStreamServer;
  /** Phase v6.3: Live 4-device continuity WS/HTTP hub + cryptographic `CrossDeviceApprovalToken` verifier. */
  private readonly continuityHubInstance: StationContinuityHub;
  /** The paired devices: sealed when there is a store, otherwise `devices.json` in `dir`. */
  private readonly devicesDocument: SealedDocument;
  private readonly strictPqcOnly: boolean;
  private readonly clientHelloGroupsBySocket = new WeakMap<object, string[]>();
  private tlsPqcConnections = 0;
  private tlsClassical13Connections = 0;
  private tlsRejectedConnections = 0;
  private tlsLastNegotiatedGroup: string | null = null;

  private readonly approvalsHost: ApprovalsInboxHost;
  private readonly companionHost: CompanionRoutesHost;
  private readonly commandCameraHost: CommandCameraHost;
  private readonly handoffHost: HandoffContinuityHost;
  private readonly authStreamsHost: AuthStreamsHost;
  private readonly watchTalkHost: WatchTalkHost;

  constructor(deps: StationDeps) {
    this.deps = deps;
    this.handsOffActive = deps.handsOff === true;
    this.strictPqcOnly = deps.strictPqcOnly === true;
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
    const continuity =
      deps.continuity ?? new SessionContinuityManager({ enabled: true, now: () => this.now() });
    this.handoffContinuityInstance =
      deps.handoffContinuity ??
      new HandoffContinuityManager({
        continuity,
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
      authenticateUpgrade: (request, socket) =>
        authenticateVoiceUpgrade(this.handoffHost, request, socket),
      onUpgraded: (socket) => this.releaseDoorSlotForUpgradedSocket(socket),
      isSessionAlive: (deviceId, session) =>
        this.stored.some((d) => d.id === deviceId) && this.account.alive(deviceId, session),
      isHandsOff: () => this.isHandsOff(),
      isGameActive: () => this.isGameActive(),
      onTurn: (turn) => handleVoiceStreamTurn(this.handoffHost, turn),
      onFrame: (frame, meta) => this.deps.onVoiceStreamFrame?.(frame, meta),
      heartbeatMs: deps.voiceStreamHeartbeatMs,
      now: () => this.now(),
    });
    this.continuityHubInstance = new StationContinuityHub({
      leaseLedger: deps.leaseLedger ?? continuity.leaseLedger,
      ...(deps.approvalSecret !== undefined ? { approvalSecret: deps.approvalSecret } : {}),
      authenticateUpgrade: (request) => authenticateContinuityUpgrade(this.handoffHost, request),
      onUpgraded: (socket) => this.releaseDoorSlotForUpgradedSocket(socket),
      isSessionAlive: (deviceId, session) =>
        this.stored.some((d) => d.id === deviceId) && this.account.alive(deviceId, session),
      externalApprovals: {
        findApprovalCard: (id) => {
          const card = findApprovalCardById(this.approvalsHost, id);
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
      onQueuedActionChanged: (action, kind) => {
        if (kind === "queued") {
          this.offerApproval(queuedActionToApprovalCard(action));
        } else {
          this.withdrawApproval(action.approvalId);
        }
      },
      onDismissalBroadcast: (event) => {
        this.broadcastToTarget({ type: "notification-dismissed", event }, undefined, true);
      },
      now: () => this.now(),
    });

    this.approvalsHost = {
      deps: this.deps,
      knownPcOnlyApprovalIds: this.knownPcOnlyApprovalIds,
      knownPcOnlyRecoveryIds: this.knownPcOnlyRecoveryIds,
      continuityHub: this.continuityHubInstance,
      says: this.says,
      hasMissionInboxSubscription: () => Boolean(this.unsubMissionInbox),
      now: () => this.now(),
      requireOwnerRole: (device) => requireOwnerRoleForHousehold(device, this.deps.household),
      requireFreshAuth: (request, device) => requireFreshAuth(this.authStreamsHost, request, device),
      pushMissionInbox: (inbox) => this.pushMissionInbox(inbox),
    };
    this.companionHost = {
      deps: this.deps,
      companionSenses: this.companionSensesInstance,
      moodChannel: this.moodStateChannel,
      continuityHub: this.continuityHubInstance,
      getHandoffContinuity: () => this.handoffContinuityInstance,
      says: this.says,
      takenSays: this.takenSays,
      pttWaiters: this.pttWaiters,
      talk: this.account.talk,
      fallbackOfflineTurns: this.fallbackOfflineTurns,
      fallbackOfflineTurnIds: this.fallbackOfflineTurnIds,
      getLastStatus: () => this.lastStatus,
      replySoFarTo: (said) => this.replySoFarTo(said),
      getStoredDevices: () => this.stored,
      fingerprint: () => this.fingerprint(),
      isRunning: () => this.running,
      now: () => this.now(),
      setMood: (mood, postureHint) => this.setMood(mood, postureHint),
      isOwnerDevice: (device) => isOwnerDeviceForHousehold(device, this.deps.household),
      requireOwnerRole: (device) => requireOwnerRoleForHousehold(device, this.deps.household),
      pendingRecoveryProposals: () => pendingRecoveryProposals(this.approvalsHost),
      broadcast: (event) => this.broadcast(event),
      broadcastToTarget: (event, targetDeviceId, ownerOnly) =>
        this.broadcastToTarget(event, targetDeviceId, ownerOnly),
    };
    this.commandCameraHost = {
      deps: this.deps,
      defaultCrossDevice: this.defaultCrossDevice,
      says: this.says,
      commandNonces: this.commandNonces,
      pendingCameraRequests: this.pendingCameraRequests,
      cameraWaiters: this.cameraWaiters,
      now: () => this.now(),
      requireOwnerRole: (device) => requireOwnerRoleForHousehold(device, this.deps.household),
      requireFreshAuth: (request, device) => requireFreshAuth(this.authStreamsHost, request, device),
      broadcast: (event) => this.broadcast(event),
      broadcastToTarget: (event, targetDeviceId, ownerOnly) =>
        this.broadcastToTarget(event, targetDeviceId, ownerOnly),
    };
    this.authStreamsHost = {
      deps: this.deps,
      account: this.account,
      streams: this.streams,
      appPasses: this.appPasses,
      handovers: this.handovers,
      takeovers: this.takeovers,
      voiceTickets: this.voiceTickets,
      failedAuth: this.failedAuth,
      voiceStreamServer: this.voiceStreamServer,
      dropContinuityDevice: (deviceId, reason) =>
        this.continuityHubInstance.dropDevice(deviceId, reason),
      getStoredDevices: () => this.stored,
      pushStoredDevice: (device) => {
        this.stored.push(device);
      },
      getPairing: () => this.pairing,
      setPairing: (pairing) => {
        this.pairing = pairing;
      },
      getHandoffContinuity: () => this.handoffContinuityInstance,
      getLastStatus: () => this.lastStatus,
      getReplySoFar: () => this.replySoFar,
      fingerprint: () => this.fingerprint(),
      now: () => this.now(),
      saveDevices: () => this.saveDevices(),
      isOwnerDevice: (device) => isOwnerDeviceForHousehold(device, this.deps.household),
      annotateInboxSnapshot: (inbox) => annotateInboxSnapshot(this.approvalsHost, inbox),
      companionState: (includePrivate, isOwner, context) =>
        this.companionState(includePrivate, isOwner, context),
      pendingQueuedApprovalCards: () => this.continuityHubInstance.pendingApprovalCards(),
      pendingCameraRequestsFor: (deviceId) => this.pendingCameraRequestsFor(deviceId),
    };
    this.watchTalkHost = {
      deps: this.deps,
      account: this.account,
      asksAMinute: new Tally(TALK_ASKS_PER_MINUTE, MINUTE_MS),
      asksAnHour: new Tally(TALK_ASKS_PER_HOUR, 60 * MINUTE_MS),
      collects: new Tally(TALK_COLLECTS_PER_MINUTE, MINUTE_MS),
      yeses: new Tally(TALK_YESES_PER_MINUTE, MINUTE_MS),
      now: () => this.now(),
      getStoredDevices: () => this.stored,
      requireOwnerRole: (device) => requireOwnerRoleForHousehold(device, this.deps.household),
    };
    this.account.talk.onChanged = () => {
      this.broadcastToTarget(watchTalkEvent(this.account.talk, this.stored), undefined, true);
      this.deps.onDevicesChanged?.();
    };
    this.handoffHost = {
      deps: this.deps,
      account: this.account,
      continuityHub: this.continuityHubInstance,
      failedAuth: this.failedAuth,
      voiceTickets: this.voiceTickets,
      getHandoffContinuity: () => this.handoffContinuityInstance,
      getStoredDevices: () => this.stored,
      now: () => this.now(),
      isHandsOff: () => this.isHandsOff(),
      isOwnerDevice: (device) => isOwnerDeviceForHousehold(device, this.deps.household),
      requireOwnerRole: (device) => requireOwnerRoleForHousehold(device, this.deps.household),
      requireSession: (request, device, isUse) =>
        requireSession(this.authStreamsHost, request, device, isUse),
      requireFreshAuth: (request, device) => requireFreshAuth(this.authStreamsHost, request, device),
      authenticate: (request, address) => authenticateDevice(this.authStreamsHost, request, address),
      markSeen: (device, now) => markDeviceSeen(this.authStreamsHost, device, now),
      broadcast: (event) => this.broadcast(event),
      broadcastToTarget: (event, targetDeviceId, ownerOnly) =>
        this.broadcastToTarget(event, targetDeviceId, ownerOnly),
    };
    this.bindCompanionListeners();
  }

  private bindCompanionListeners(): void {
    this.unsubSenses ??= this.companionSensesInstance.subscribe((ev) => {
      forwardCompanionEvent(this.companionHost, ev);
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

  private broadcastMoodSnapshot(snap: LiveMoodSnapshot): void {
    const frame: StationEvent = {
      type: "mood",
      mood: snap.mood,
      expression: snap.expression,
      posture: snap.posture,
      postureHint: snap.postureHint,
      at: snap.updatedAt,
    };
    deliverEventToStreams(this.authStreamsHost, frame);
  }

  /** Structured state snapshot served on `/api/companion/state` and `/api/mood/stream`. */
  companionState(
    includePrivate: boolean,
    isOwner = includePrivate,
    context?: CompanionRequestContext,
  ): CompanionStateSnapshot {
    return buildCompanionState(this.companionHost, includePrivate, isOwner, context);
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
    this.continuityHubInstance.dropAll("signed-out");
    for (const stream of [...this.streams]) {
      writeSseStream(this.streams, stream, { type: "signed-out" });
      closeSseStream(this.streams, stream);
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

  /** Live per-connection TLS 1.3 compatibility mode and negotiated key-exchange telemetry. */
  tlsTelemetry(): StationTlsTelemetry {
    return {
      mode: this.strictPqcOnly ? "strict-pqc-only" : "hybrid-compatible",
      modeLabel: this.strictPqcOnly
        ? "Strict PQC-only (X25519MLKEM768 exclusively; older phones without ML-KEM cannot connect)"
        : "TLS 1.3 Hybrid PQC Preferred (X25519MLKEM768 + phone-compatible X25519/P-256 fallback)",
      strictPqcOnly: this.strictPqcOnly,
      minVersion: PQC_TLS_MIN_VERSION,
      ecdhCurve: this.strictPqcOnly ? PQC_TLS_HYBRID_GROUP : PQC_TLS_HYBRID_COMPAT_GROUPS,
      pqcConnections: this.tlsPqcConnections,
      classicalTls13Connections: this.tlsClassical13Connections,
      rejectedConnections: this.tlsRejectedConnections,
      lastNegotiatedGroup: this.tlsLastNegotiatedGroup,
    };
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
    const { cert, key } = await loadStationCertificate({
      dir,
      encryptedStore: this.deps.encryptedStore,
      makeCertificate: this.deps.makeCertificate,
      localAddresses: () => this.localAddresses(),
    });
    this.stored = await loadStationDevices(dir, this.devicesDocument);
    await this.account.load();
    if (sealed) await rmdir(dir).catch(() => undefined);

    const tlsBase = {
      cert,
      key,
      handshakeTimeout: 10_000,
      requestCert: true,
      rejectUnauthorized: false,
    };
    const server = createServer(
      this.strictPqcOnly
        ? buildPqcTlsServerOptions(tlsBase)
        : buildHybridCompatibleTlsServerOptions(tlsBase),
      (request, response) => {
        this.handle(request, response)
          .catch((error: unknown) => answerFailure(request, response, error))
          .catch(() => request.socket.destroy());
      },
    );
    server.on("secureConnection", (tlsSocket: TLSSocket) => {
      try {
        const info = assertPqcTlsHandshake(tlsSocket, {
          role: "server",
          requireHybridGroup: this.strictPqcOnly,
          context: "Station",
        });
        const parentSocket = (tlsSocket as unknown as { _parent?: object })._parent;
        const offeredGroups = parentSocket
          ? this.clientHelloGroupsBySocket.get(parentSocket)
          : undefined;
        const negotiatedGroup =
          info.groupName ?? resolveServerNegotiatedGroup(offeredGroups, this.strictPqcOnly);
        if (negotiatedGroup) {
          this.tlsLastNegotiatedGroup = negotiatedGroup;
        }
        if (negotiatedGroup === PQC_TLS_HYBRID_GROUP) {
          this.tlsPqcConnections += 1;
        } else {
          if (this.strictPqcOnly) {
            this.tlsRejectedConnections += 1;
            tlsSocket.destroy();
            return;
          }
          this.tlsClassical13Connections += 1;
        }
      } catch {
        this.tlsRejectedConnections += 1;
        tlsSocket.destroy();
      }
    });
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
        const offered = parseClientHelloOfferedGroups(first);
        if (offered.length > 0) {
          this.clientHelloGroupsBySocket.set(socket, offered);
        }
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
      waiter.resolve({
        reply: this.replySoFarTo(waiter.said),
        mood: this.moodStateChannel.snapshot().mood,
      });
    }
    this.account.signEveryoneOut();
    for (const stream of [...this.streams]) closeSseStream(this.streams, stream);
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

  /** The devices that may talk to her without a sign-in of their own (a watch; see talkPermissions.ts). */
  talkAllowed(): TalkAllowed[] {
    return this.account.talk.allowed();
  }

  /** Ends that for one device, at the PC. True when it might talk until now. */
  endTalk(deviceId: string): boolean {
    return this.account.talk.end(deviceId);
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
      if (stream.deviceId === id) closeSseStream(this.streams, stream);
    }
    this.voiceStreamServer.dropDevice(id, "revoked", VOICE_WS_CLOSE_UNAUTHORIZED);
    this.continuityHubInstance.dropDevice(id, "revoked");
    const notSaved = await this.saveWithout(id, this.stored.length !== before);
    if (notSaved) throw notSaved.reason;
  }

  /**
   * Ends the sessions and the unlock key of a device that is no longer in the list, and writes both
   * files. Each is written whatever becomes of the other: with a key that could not be saved, the
   * pairing of a lost phone would otherwise still be on the disk and count again after a restart.
   */
  private async saveWithout(deviceId: string, wasPaired: boolean): Promise<PromiseRejectedResult | undefined> {
    const saves = await Promise.allSettled([
      this.account.forgetDevice(deviceId),
      ...(wasPaired ? [this.saveDevices()] : []),
    ]);
    if (wasPaired) this.deps.onDevicesChanged?.();
    return saves.find((save) => save.status === "rejected");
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
        closeSseStream(this.streams, stream);
        droppedSseStreams += 1;
      }
    }
    const droppedVoiceStreams = this.voiceStreamServer.dropDevice(
      deviceId,
      "revoked",
      VOICE_WS_CLOSE_UNAUTHORIZED,
    );
    this.continuityHubInstance.dropDevice(deviceId, "revoked");

    // 2. Purge all StationAccount sessions + biometric unlock keys for this device (at once, in
    //    memory), persist both removals and notify local listeners.
    const notSaved = await this.saveWithout(deviceId, existed);

    // 3. Invoke optional revocation gossip hook (never rolls back local revocation on failure).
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
    // Told last: her other PCs refuse the device by now, and this one does until it is restarted.
    if (notSaved) throw notSaved.reason;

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
    this.broadcast({
      type: "mission-inbox",
      inbox: annotateInboxSnapshot(this.approvalsHost, inbox),
    });
  }

  /** Pushes a triggered standing-order alert to connected signed-in devices. */
  pushAlert(alert: StationAlert): void {
    this.broadcast({ type: "alert", alert });
  }

  /**
   * Sends something that happened to every connected device. `answersTo` is the message her reply
   * answers: null when nobody's, left out when that is not known and the oldest one is meant.
   */
  broadcast(event: StationEvent, answersTo?: string | null): void {
    if (event.type === "mood") {
      this.moodStateChannel.update(event.mood, event.postureHint);
      return;
    }
    if (event.type === "status") {
      this.lastStatus = event.state;
      if (event.state === "idle") this.replySoFar = null;
    } else if (event.type === "reply-start") {
      this.replySoFar = "";
      this.replyTo = answersTo;
    } else if (event.type === "reply-end") {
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
      const waiter = this.pttWaiters.findIndex(({ said }) => this.isReplyTo(said));
      // Answered: his words are not kept beyond it.
      if (this.replyTo !== undefined) this.replyTo = null;
      for (const { timer, resolve } of waiter < 0 ? [] : this.pttWaiters.splice(waiter, 1)) {
        clearTimeout(timer);
        resolve({ reply: completed, mood: this.moodStateChannel.snapshot().mood });
      }
    } else if (event.type === "text" && this.replySoFar !== null) {
      this.replySoFar = (this.replySoFar + event.delta).slice(-MAX_REPLY_KEPT_CHARS);
    }
    deliverEventToStreams(this.authStreamsHost, event);
  }

  private isReplyTo(said: string): boolean {
    return this.replyTo === undefined || this.replyTo === said;
  }

  private replySoFarTo(said: string): string {
    return (this.isReplyTo(said) ? this.replySoFar : null) ?? "";
  }

  private broadcastToTarget(event: StationEvent, targetDeviceId?: string, ownerOnly = false): void {
    broadcastEventToTarget(this.authStreamsHost, event, targetDeviceId, ownerOnly);
  }

  /** Returns active, non-expired camera borrow requests visible to `deviceId`. */
  pendingCameraRequestsFor(deviceId: string): {
    requestId: string;
    nonce: string;
    purpose: CameraBorrowPurpose;
    facing?: "back" | "front";
    expiresAt: number;
  }[] {
    return pendingCameraRequestsFor(this.commandCameraHost, deviceId);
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
    return createCameraRequest(this.commandCameraHost, input);
  }

  /** Cancels a pending camera borrow request and settles any desktop waiter cleanly. */
  cancelCameraRequest(requestId: string, reason = "Cancelled on phone."): boolean {
    return cancelCameraRequest(this.commandCameraHost, requestId, reason);
  }

  /** Awaits an uploaded camera frame (or cancellation) for `requestId` up to `timeoutMs`. */
  waitForCameraUpload(
    requestId: string,
    timeoutMs = 30_000,
    signal?: AbortSignal,
  ): Promise<CameraUploadWaitResult> {
    return waitForCameraUpload(this.commandCameraHost, requestId, timeoutMs, signal);
  }

  private saveDevices(): Promise<void> {
    const snapshot = JSON.stringify({ devices: this.stored }, null, 2);
    this.saveChain = this.saveChain
      .catch(() => undefined)
      .then(() => writeStationDevicesSnapshot(this.deps.dir, this.devicesDocument, snapshot));
    return this.saveChain;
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

    if (route === "GET /") return sendPage(request, response);
    if (route === "GET /manifest.webmanifest") return sendManifest(response);
    if (route === "GET /apple-touch-icon.png") return await sendTouchIcon(response);
    if (route === "GET /sw.js") return sendServiceWorker(response);
    if (route === "GET /audio-worklet.js") return sendAudioWorklet(response);
    if (request.method === "GET" && path.startsWith(SAMPLE_2D_RIG_ASSET_PREFIX)) {
      return await sendSample2dRigAsset(response, path.slice(SAMPLE_2D_RIG_ASSET_PREFIX.length));
    }
    if (route === "POST /pair") {
      return handlePairRoute(this.authStreamsHost, request, response, address);
    }
    if (route === "POST /api/federation") {
      return handleReceiveFederationRoute(this.companionHost, request, response);
    }
    const pass = /^\/app\/([A-Za-z0-9_-]{20,64})\/(?:astra-navi|ai-chan)\.apk$/.exec(path)?.[1];
    if (request.method === "GET" && pass) {
      return sendApp(response, pass, address, {
        now: this.now(),
        failedAuth: this.failedAuth,
        appPasses: this.appPasses,
        app: this.deps.phoneApp?.(),
      });
    }
    if (ACCOUNT_ROUTES.has(route)) {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      return handleSignInRoute(this.authStreamsHost, route, request, response, device);
    }
    if (route === "POST /app-pass" || route === "POST /handover") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device);
      await readJson(request);
      return route === "POST /app-pass"
        ? issueAppPassRoute(this.authStreamsHost, response)
        : issueHandoverRoute(this.authStreamsHost, request, response, device);
    }
    if (route === "POST /approve" || route === "POST /api/companion/approve") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device);
      return handleApproveRoute(this.approvalsHost, request, response, device);
    }
    if (route === "GET /api/companion/state") {
      enforceMinCompanionProtocolVersion(request);
      const device = authenticateDevice(this.authStreamsHost, request, address);
      const isOwner = isOwnerDeviceForHousehold(device, this.deps.household);
      const hasSession = this.account.alive(device.id, sessionIn(request));
      const includePrivate = hasSession && isOwner;
      return sendJson(response, 200, {
        ...this.companionState(includePrivate, isOwner, {
          callerAddress: address,
          localAddress: request.socket.localAddress,
          hostHeader: request.headers.host,
          tlsEncrypted: Boolean((request.socket as Partial<TLSSocket>).encrypted),
          clientCertPinned: Boolean(device.certSha256),
        }),
        // A device that may only talk sees no more than any paired one.
        mayTalk: hasSession || this.account.talk.alive(device.id, sessionIn(request)),
      });
    }
    if (route === "POST /api/voice/ticket") {
      enforceMinCompanionProtocolVersion(request);
      const device = authenticateDevice(this.authStreamsHost, request, address);
      const session = requireSession(this.authStreamsHost, request, device);
      requireOwnerRoleForHousehold(device, this.deps.household);
      if (this.isHandsOff()) {
        throw new Refusal(403, "hands-off");
      }
      await readJson(request);
      return issueVoiceTicketRoute(this.handoffHost, response, device, session);
    }
    if (route === "GET /api/mood/stream") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      const session = requireSession(this.authStreamsHost, request, device, false);
      return openSseStream(this.authStreamsHost, response, device, session, "mood", {
        callerAddress: address,
        localAddress: request.socket.localAddress,
        hostHeader: request.headers.host,
        tlsEncrypted: Boolean((request.socket as Partial<TLSSocket>).encrypted),
        clientCertPinned: Boolean(device.certSha256),
      });
    }
    if (route === "POST /api/companion/ptt") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      const pass = requireSessionOrTalk(this.authStreamsHost, request, device);
      return handleCompanionPttRoute(this.companionHost, request, response, device, pass);
    }
    if (TALK_ROUTES.has(route)) {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      return handleWatchTalkRoute(this.watchTalkHost, route, request, response, device);
    }
    if (route === "GET /api/companion/dnd") {
      authenticateDevice(this.authStreamsHost, request, address);
      return sendJson(response, 200, { ok: true, ...this.companionSensesInstance.dndState() });
    }
    if (route === "POST /api/companion/dnd") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device);
      return handleCompanionDndRoute(this.companionHost, request, response, device);
    }
    if (route === "POST /api/phone/notifications") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      return handlePhoneNotificationPostRoute(this.companionHost, request, response, device);
    }
    if (route === "GET /api/phone/notifications") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device, false);
      requireOwnerRoleForHousehold(device, this.deps.household);
      return handlePhoneNotificationGetRoute(this.companionHost, response);
    }
    if (route === "POST /api/phone/notifications/ack") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device);
      requireOwnerRoleForHousehold(device, this.deps.household);
      return handlePhoneNotificationAckRoute(this.companionHost, request, response);
    }
    if (route === "POST /api/phone/presence") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      return handlePhonePresencePostRoute(this.companionHost, request, response, device);
    }
    if (route === "GET /api/phone/presence") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      const hasSession = this.account.alive(device.id, sessionIn(request));
      const includePrivate = hasSession && isOwnerDeviceForHousehold(device, this.deps.household);
      const snap = this.companionSensesInstance.presenceSnapshot();
      return sendJson(response, 200, {
        ok: true,
        ...snap,
        lastWelcomeBack: includePrivate ? snap.lastWelcomeBack : null,
        lockAuditCount: this.companionSensesInstance.lockAudit().length,
      });
    }
    if (route === "POST /api/sync/offline-turns") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device);
      return handleSyncOfflineTurnsPostRoute(this.companionHost, request, response, device);
    }
    if (route === "GET /api/sync/offline-turns") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device, false);
      requireOwnerRoleForHousehold(device, this.deps.household);
      return handleSyncOfflineTurnsGetRoute(this.companionHost, response);
    }
    if (route === "GET /api/avatar/vrm") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device, false);
      return sendVrmModel(response, this.deps.vrmModel?.());
    }
    if (request.method === "GET" && path.startsWith(CHARACTER_PICTURES_PREFIX)) {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device, false);
      return sendCharacterPicture(
        response,
        path.slice(CHARACTER_PICTURES_PREFIX.length),
        this.deps.characterPictures?.(),
      );
    }
    if (route === "POST /api/command") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device);
      return handleCommandRoute(this.commandCameraHost, request, response, device);
    }
    if (route === "POST /api/camera/request") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device);
      return handleCameraRequestRoute(this.commandCameraHost, request, response, device);
    }
    if (route === "GET /api/camera/pending") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device, false);
      return handleCameraPendingRoute(this.commandCameraHost, response, device);
    }
    if (route === "POST /api/camera/cancel") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device);
      return handleCameraCancelRoute(this.commandCameraHost, request, response, device);
    }
    if (route === "POST /api/camera/upload") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device);
      return handleCameraUploadRoute(this.commandCameraHost, request, response, device);
    }
    if (route === "GET /api/handoff/pending") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireOwnerRoleForHousehold(device, this.deps.household);
      return handleHandoffPendingRoute(this.handoffHost, response);
    }
    if (route === "GET /api/handoff/thread") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device, false);
      requireOwnerRoleForHousehold(device, this.deps.household);
      return handleHandoffThreadRoute(this.handoffHost, response);
    }
    if (route === "POST /api/handoff") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device);
      return handleHandoffRoute(this.handoffHost, request, response, device);
    }
    if (route === "GET /api/continuity/state") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      const isOwner = isOwnerDeviceForHousehold(device, this.deps.household);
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
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireOwnerRoleForHousehold(device, this.deps.household);
      return handleContinuityPresencePostRoute(this.handoffHost, request, response, device);
    }
    if (route === "POST /api/continuity/dismiss") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireOwnerRoleForHousehold(device, this.deps.household);
      return handleContinuityDismissPostRoute(this.handoffHost, request, response);
    }
    if (route === "POST /api/continuity/approve/challenge") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device);
      requireOwnerRoleForHousehold(device, this.deps.household);
      return handleContinuityApproveChallengePostRoute(this.handoffHost, request, response, device);
    }
    if (route === "POST /api/continuity/approve") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device);
      requireOwnerRoleForHousehold(device, this.deps.household);
      return handleContinuityApprovePostRoute(this.handoffHost, request, response, device);
    }
    if (route === "POST /api/continuity/gesture") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device);
      requireOwnerRoleForHousehold(device, this.deps.household);
      return handleContinuityGesturePostRoute(this.handoffHost, request, response, device);
    }
    if (route === "GET /api/room-twin/pins") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device, false);
      requireOwnerRoleForHousehold(device, this.deps.household);
      return handleRoomTwinPinsGetRoute(this.handoffHost, request, response);
    }
    if (route === "POST /api/room-twin/anchor") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device);
      requireOwnerRoleForHousehold(device, this.deps.household);
      return handleRoomTwinAnchorPostRoute(this.handoffHost, request, response);
    }
    if (route === "GET /api/mission/inbox") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device, false);
      requireOwnerRoleForHousehold(device, this.deps.household);
      return handleMissionInboxGetRoute(this.approvalsHost, request, response);
    }
    if (route === "POST /api/mission/inbox/act") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device);
      requireOwnerRoleForHousehold(device, this.deps.household);
      return handleMissionInboxActRoute(this.approvalsHost, request, response, device);
    }
    if (route === "GET /mission") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device, false);
      const mission = redactPinnedMissionForRole(
        this.deps.pinnedMission?.current() ?? null,
        isOwnerDeviceForHousehold(device, this.deps.household),
      );
      return sendJson(response, 200, { mission });
    }
    if (route === "POST /mission/steer") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device);
      return handleSteerMissionRoute(this.approvalsHost, request, response, device);
    }
    if (route === "POST /mission/stop") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device);
      return handleStopPinnedMissionRoute(this.approvalsHost, request, response, device);
    }
    if (route === "GET /traces") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device);
      return sendJson(response, 200, { traces: this.deps.traces?.() ?? [] });
    }
    if (route === "GET /alerts") {
      authenticateDevice(this.authStreamsHost, request, address);
      const since =
        new URL(request.url ?? "/alerts", "https://local").searchParams.get("since") ?? undefined;
      if (since && since.length > 64) {
        throw new Refusal(400, "That alert cursor is not valid.");
      }
      return sendJson(response, 200, { alerts: this.deps.alerts?.(since) ?? [] });
    }
    if (route === "POST /voice") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device);
      return handleVoiceRoute(this.companionHost, request, response, device);
    }
    if (route === "POST /webhook") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      return handleWebhookRoute(this.companionHost, request, response, device);
    }
    if (route === "POST /active") {
      // The page says its user is there (a tap, a key): that is use, as a request is.
      const device = authenticateDevice(this.authStreamsHost, request, address);
      requireSession(this.authStreamsHost, request, device);
      if (field(await readJson(request), "typing") === true) {
        this.deps.onTyping?.(publicView(device));
      }
      return sendJson(response, 200, { ok: true });
    }
    if (route === "GET /events" || route === "POST /say" || route === "POST /stop") {
      const device = authenticateDevice(this.authStreamsHost, request, address);
      // The page opens its connection by itself, and again whenever the network drops
      // it: that is not use, or a phone asleep on a table would keep itself signed in.
      const session = requireSession(this.authStreamsHost, request, device, route !== "GET /events");
      if (route === "GET /events") {
        return openSseStream(this.authStreamsHost, response, device, session, "events", {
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
      return handleSayRoute(this.companionHost, request, response, device);
    }
    throw new Refusal(404, "There is nothing here.");
  }
}
