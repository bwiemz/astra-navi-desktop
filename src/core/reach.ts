import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BrainEvent } from "../shared/ipc.ts";
import type { MissionInboxSnapshot } from "../shared/missionInbox.ts";
import type { ActionTransactionRunner } from "./actionTransaction.ts";
import type { AntiCheatBoundaryGuard } from "./antiCheatGuard.ts";
import { replaceInternalCaptain } from "./characterLayer.ts";
import type { ConfigStore } from "./config.ts";
import { reportFrontWindow } from "./desktop.ts";
import type { DesktopServices } from "./desktopTools.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { Hands, type HandsAbilities, type WindowSeen } from "./hands.ts";
import type { HandsServices } from "./handsTools.ts";
import type { PinnedMissionView } from "./missionPlan.ts";
import { listPhones, pingPhone } from "./phone.ts";
import type { PlatformAdapter } from "./platform/adapter.ts";
import type { OsContextEventBus } from "./osEventBus.ts";
import type { ResourceGovernor } from "./resourceGovernor.ts";
import type { VisualCaptureTarget } from "./riskRules.ts";
import type { PriorityTier, SemanticResolver, TierTraceEntry } from "./semanticBridge.ts";
import { ShipEars } from "./shipEars.ts";
import type { Sight } from "./sight.ts";
import type { HybridVisualGrounder } from "./visualGrounder.ts";
import {
  Station,
  type PairedDevice,
  type StationAlert,
  type StationDeps,
  type StationEvent,
  type StationSayOptions,
} from "./station.ts";
import {
  isHelperModelNotDownloaded,
  type HelperModelKey,
  type MayDownloadHelper,
} from "./helperModels.ts";
import { ClipTranscriber } from "./transcriber.ts";
import { programName, ScreenWatch, type WatchNotice } from "./watch.ts";
import { listOfWords, type WordsKept } from "./wordsKept.ts";

/**
 * Her reach beyond her own window: her hands in other programs, her standing watch on
 * the screen, her memory of what the PC played, and the station through which the
 * user's other devices talk to her. Each is off until the user switches it on, and this
 * is the one place that starts and stops them.
 */

export interface ReachDeps {
  config: ConfigStore;
  sight: Sight;
  /** A private folder for the small scripts handed to the window manager. */
  scriptDir: string;
  /** Where downloaded models are kept (the speech recogniser is one). */
  modelsCacheDir: string;
  /**
   * Whether a helper model may be fetched from Hugging Face: the user's own yes for that one.
   * Without it (the default) the speech recogniser is used only when it is already on disk.
   */
  mayDownloadHelper?: MayDownloadHelper;
  /** A clip went unheard because the recogniser is not here and may not be fetched. */
  onHelperModelNeeded?(keys: readonly HelperModelKey[]): void;
  /** Full path of hands.py. */
  handsScript: string;
  /** Optional cross-platform adapter replacing Linux Python/KWin helpers. */
  adapter?: PlatformAdapter;
  /** Optional shared Anti-Cheat Safe Game Mode boundary guard wired into Hands and tools. */
  antiCheatGuard?: AntiCheatBoundaryGuard;
  /** The app's own windows, by program name. */
  ownApps: readonly string[];
  stationDir: string;
  /**
   * Seals what the station keeps (its certificate and key, the paired devices, the sign-in
   * account). The daemon always gives one; without it (her test rigs) they are plain files
   * in `stationDir`.
   */
  encryptedStore?: EncryptedStore | null;
  /** How the station finds this machine's addresses, announces itself and hashes passwords. */
  stationOptions?: Pick<StationDeps, "mdns" | "localAddresses" | "passwordCost">;
  /** Where the built phone app is, if it has been built: phone-app/build/astra-navi.apk. */
  phoneAppFile?: string;
  /**
   * Something she saw while watching is worth telling; `plain` is the same for his own eyes.
   * `seen` names the window when the text was read off a picture of it.
   */
  onNotice(text: string, plain: string, seen?: VisualCaptureTarget): void;
  /** A message typed or spoken on another device. False when it could not be taken. */
  onAwayMessage(text: string, device: PairedDevice, options?: StationSayOptions): boolean;
  /** A message is being written, or said, on another device. */
  onAwayTyping?(): void;
  onAwayStop(): void;
  /** A problem the user should hear about, in plain words. */
  onProblem(message: string): void;
  /** The station opened or closed, or a device was paired or unpaired. */
  onStationChanged?(): void;
  /** Whoever holds a paired device asked for the sign-in password to be reset. Nothing was changed. */
  onResetAsked?(device: PairedDevice): void;
  /** A watch may talk to her from now on; the owner said so on the phone `by`. */
  onTalkAllowed?(watch: PairedDevice, by: PairedDevice): void;
  /** Questions about mission steps that a signed-in device may answer; see the station. */
  approvals?: StationDeps["approvals"];
  /** Single mission explicitly pinned at the PC for signed-in devices to follow and steer. */
  pinnedMission?: StationDeps["pinnedMission"];
  /** Unified Mission Inbox forwarded into Station (owner-only). */
  missionInbox?: StationDeps["missionInbox"];
  /** Away-only turn traces shown in the station's collapsible inspector drawer. */
  traces?: StationDeps["traces"];
  /** Multi-user household isolation manager forwarded into Station. */
  household?: StationDeps["household"];
  /** Station-to-station LAN/VPN federation manager forwarded into Station. */
  federation?: StationDeps["federation"];
  /** Optional handler invoked after accepting a signed federation envelope. */
  onFederationPayload?: StationDeps["onFederationPayload"];
  /** Session continuity manager forwarded into Station `/api/handoff`. */
  continuity?: StationDeps["continuity"];
  /** High-level PC-lock handoff & live thread mirror coordinator forwarded into Station. */
  handoffContinuity?: StationDeps["handoffContinuity"];
  /** Cross-device dispatcher forwarded into Station `/api/command`. */
  crossDevice?: StationDeps["crossDevice"];
  /** Optional command override forwarded into Station `/api/command`. */
  onCommand?: StationDeps["onCommand"];
  /** Optional camera upload callback forwarded into Station `/api/camera/upload`. */
  onCameraUpload?: StationDeps["onCameraUpload"];
  /** Optional Companion Senses manager forwarded into Station. */
  companionSenses?: StationDeps["companionSenses"];
  /** Optional live mood state broadcaster shared with Station `/api/mood/stream`. */
  moodChannel?: StationDeps["moodChannel"];
  /** Optional `MemorySyncBridge` or lazy getter for `/api/sync/offline-turns`. */
  memorySyncBridge?: StationDeps["memorySyncBridge"];
  getMemorySyncBridge?: StationDeps["getMemorySyncBridge"];
  /** Optional Push-to-Talk handler forwarded into Station `/api/companion/ptt`. */
  onPtt?: StationDeps["onPtt"];
  /** Optional zero-LLM fast voice command hook forwarded into Station `/api/companion/ptt`. */
  onFastVoiceCommand?: StationDeps["onFastVoiceCommand"];
  /** Optional streaming voice turn override forwarded into Station `/api/voice/stream`. */
  onVoiceStreamTurn?: StationDeps["onVoiceStreamTurn"];
  /** Optional Opus frame decoder forwarded into Station `/api/voice/stream`. */
  decodeOpusFrames?: StationDeps["decodeOpusFrames"];
  /** Optional voice reply synthesizer forwarded into Station `/api/voice/stream`. */
  synthesizeVoiceReply?: StationDeps["synthesizeVoiceReply"];
  /** Optional local VRM model provider forwarded into Station `/api/avatar/vrm`. */
  vrmModel?: StationDeps["vrmModel"];
  /** Where the still pictures of the bundled character are, while she is the one shown. */
  characterPictures?: StationDeps["characterPictures"];
  /** What she calls the owner, for the greeting on the owner's own devices. */
  callsUser?: StationDeps["callsUser"];
  /** Optional Phase v9.3 Track 1 Room Digital Twin & Stereo AR endpoints forwarded into Station. */
  roomTwinAr?: StationDeps["roomTwinAr"];
  /** Optional strict-priority semantic resolver forwarded to desktop and hands tools. */
  semanticResolver?: SemanticResolver;
  /** Optional shared `OsContextEventBus` for `V-6b` acoustic event OS-context fusion. */
  osEventBus?: OsContextEventBus;
  /** Optional `ResourceGovernor` registering `ClipTranscriber` in `onnxPool`. */
  resourceGovernor?: ResourceGovernor;
  /** Optional GameWatch predicate forwarded into Station `/api/voice/stream`. */
  isGameActive?: StationDeps["isGameActive"];
  /** Optional revocation hook forwarded into Station `revokeDeviceEverywhere()` for peer gossip. */
  onDeviceRevoked?: StationDeps["onDeviceRevoked"];
  /** Optional sidecar-backed `HybridVisualGrounder` forwarded into `HandsServices` (`O-4`). */
  visualGrounder?: HybridVisualGrounder;
  /** Optional Phase v7.2 closed-loop `ActionTransactionRunner` forwarded into `HandsServices`. */
  actionTransactionRunner?: ActionTransactionRunner;
  /** Optional telemetry callback recording which priority tier resolved a desktop/hands tool call. */
  onTierResolved?: (event: {
    tool: string;
    tier: PriorityTier;
    trace: readonly TierTraceEntry[];
  }) => void;
}

export interface ReachStatus {
  hands: HandsAbilities | null;
  watching: boolean;
  /** The program the user is in, when she is watching. */
  front: string | null;
  hearing: boolean;
  station: { running: boolean; addresses: string[]; devices: number };
}

interface Exchange {
  said: string;
  reply: string;
  at: string;
}

const KEPT_EXCHANGES = 10;
const KEPT_ALERTS = 50;

export class Reach {
  private readonly deps: ReachDeps;
  readonly hands: Hands;
  private readonly transcriber: ClipTranscriber;
  private watch: ScreenWatch | null = null;
  private ears: ShipEars | null = null;
  private readonly hearingReasons = new Set<"pcAudio" | "liveSubtitles">();
  private stationServer: Station | null = null;
  private watchRestarts = 0;
  private lastWatchRestartAt = 0;
  /** Switching things on and off happens one change at a time, in the order asked. */
  private changes: Promise<unknown> = Promise.resolve();
  /** The reply being written is one a device may see: it answers a device, or she spoke first. */
  private forwarding = false;
  /** Messages from devices that are waiting for her answer, oldest first. */
  private readonly awaySaid: string[] = [];
  /** The last few exchanges, for a device that has just connected. Memory only. */
  private readonly exchanges: Exchange[] = [];
  /** Standing-order alerts kept for background polling by paired mobile clients. */
  private readonly alertsList: StationAlert[] = [];
  private said = "";
  /** Which message her reply answers: null when nobody's, undefined when that is not known. */
  private answersTo: string | null | undefined = null;
  private reply = "";

  constructor(deps: ReachDeps) {
    this.deps = deps;
    this.hands = new Hands({
      script: deps.handsScript,
      adapter: deps.adapter,
      ...(deps.antiCheatGuard ? { antiCheatGuard: deps.antiCheatGuard } : {}),
    });
    this.transcriber = new ClipTranscriber(deps.modelsCacheDir, {
      ...(deps.mayDownloadHelper ? { mayDownload: deps.mayDownloadHelper } : {}),
      ...(deps.resourceGovernor ? { resourceGovernor: deps.resourceGovernor } : {}),
    });
  }

  /** Turns a clip into words; a refusal for want of the model is also told to the user. */
  transcribeAudio(samples: Float32Array): Promise<string> {
    return this.transcribe(samples);
  }

  /** Turns a clip into words; a refusal for want of the model is also told to the user. */
  private async transcribe(samples: Float32Array): Promise<string> {
    try {
      return await this.transcriber.transcribe(samples);
    } catch (error) {
      if (isHelperModelNotDownloaded(error)) this.deps.onHelperModelNeeded?.(error.keys);
      throw error;
    }
  }

  /** What the tools need to work inside other programs. */
  get handsServices(): HandsServices {
    return {
      hands: this.hands,
      ...(this.deps.adapter ? { adapter: this.deps.adapter } : {}),
      ...(this.deps.antiCheatGuard ? { antiCheatGuard: this.deps.antiCheatGuard } : {}),
      sight: this.deps.sight,
      scriptDir: this.deps.scriptDir,
      ownApps: this.deps.ownApps,
      ...(this.deps.semanticResolver ? { semanticResolver: this.deps.semanticResolver } : {}),
      ...(this.deps.visualGrounder ? { visualGrounder: this.deps.visualGrounder } : {}),
      ...(this.deps.actionTransactionRunner
        ? { actionTransactionRunner: this.deps.actionTransactionRunner }
        : {}),
      ...(this.deps.onTierResolved ? { onTierResolved: this.deps.onTierResolved } : {}),
    };
  }

  get actionTransactionRunner(): ActionTransactionRunner | null {
    return this.deps.actionTransactionRunner ?? null;
  }

  /** True when `ShipEars` is active for PC-audio recall (never when leased solely for Live Subtitles). */
  private isPcAudioHearingActive(): boolean {
    if (!this.ears) return false;
    if (this.hearingReasons.has("pcAudio")) return true;
    return this.hearingReasons.size === 0 && this.deps.config.value.hearing.pcAudio;
  }

  /** The parts of her desktop tools that depend on what is switched on right now. */
  get desktopExtras(): Pick<
    DesktopServices,
    "watch" | "ears" | "antiCheatGuard" | "semanticResolver" | "onTierResolved"
  > {
    return {
      watch: () => this.watch,
      ears: () =>
        this.ears && this.isPcAudioHearingActive()
          ? { heard: this.ears, transcribe: (samples) => this.transcribe(samples) }
          : null,
      ...(this.deps.antiCheatGuard ? { antiCheatGuard: this.deps.antiCheatGuard } : {}),
      ...(this.deps.semanticResolver ? { semanticResolver: this.deps.semanticResolver } : {}),
      ...(this.deps.onTierResolved ? { onTierResolved: this.deps.onTierResolved } : {}),
    };
  }

  /** Tells her which program the user is in, beside their next message. */
  get screen(): { next(): string; reset(): void } {
    return {
      next: () => this.watch?.next() ?? "",
      reset: () => this.watch?.reset(),
    };
  }

  get station(): Station | null {
    return this.stationServer;
  }

  /** Starts whatever the settings say should be running. Failures are reported, not thrown. */
  async start(): Promise<void> {
    const { sight, hearing, devices } = this.deps.config.value;
    if (sight.watch) await this.setWatching(true).catch(() => undefined);
    if (hearing.pcAudio) this.setHearing(true);
    if (devices.station) await this.setStation(true).catch(() => undefined);
  }

  /** Switches her standing watch on the screen on or off. Throws, in plain words, when it cannot start. */
  setWatching(on: boolean): Promise<void> {
    return this.inTurn(() => this.changeWatching(on));
  }

  /** Runs one change after the ones before it have finished, whether or not they worked. */
  private inTurn<T>(change: () => Promise<T>): Promise<T> {
    const next = this.changes.catch(() => undefined).then(change);
    this.changes = next;
    return next;
  }

  private async changeWatching(on: boolean): Promise<void> {
    if (!on) {
      const watch = this.watch;
      this.watch = null;
      await watch?.stop();
      if (!this.deps.adapter) await this.hands.unfollowWindows();
      return;
    }
    if (this.watch) return;
    const { deps, hands } = this;
    const adapter = deps.adapter;
    const watch = new ScreenWatch({
      userAddress: () => deps.config.value.character.userAddress,
      follow: adapter
        ? async (listener) => {
            let stopped = false;
            let lastKey = "";
            let failures = 0;
            let polling = false;
            const emitActive = (
              layout: Awaited<ReturnType<typeof adapter.windowManager.layout>>,
            ): void => {
              const chosen =
                layout.windows.find((win) => win.active && !win.minimized) ??
                layout.windows.find((win) => !win.minimized);
              if (!chosen) return;
              const key = `${chosen.id}|${chosen.app}|${chosen.title}|${chosen.fullScreen}`;
              if (key === lastKey) return;
              lastKey = key;
              const seen: WindowSeen = {
                id: chosen.id,
                app: chosen.app,
                title: chosen.title,
                pid: chosen.pid,
                fullScreen: chosen.fullScreen,
                dialog: chosen.dialog,
                width: chosen.width,
                height: chosen.height,
              };
              listener(seen);
            };
            const initial = await adapter.windowManager.layout();
            emitActive(initial);
            const timer = setInterval(() => {
              if (stopped || polling) return;
              polling = true;
              void adapter.windowManager
                .layout()
                .then((layout) => {
                  failures = 0;
                  if (!stopped) emitActive(layout);
                })
                .catch(() => {
                  failures += 1;
                  if (!stopped && failures >= 5) {
                    stopped = true;
                    clearInterval(timer);
                    this.watchLost(watch);
                  }
                })
                .finally(() => {
                  polling = false;
                });
            }, 1200);
            timer.unref();
            return async () => {
              stopped = true;
              clearInterval(timer);
            };
          }
        : async (listener) => {
            const address = await hands.followWindows(listener, () => this.watchLost(watch));
            return reportFrontWindow(deps.scriptDir, address);
          },
      read: (signal) => deps.sight.readFrontWindow(signal),
      ownApps: deps.ownApps,
      skip: () => deps.config.value.sight.watchSkip,
      onNotice: (notice) =>
        deps.onNotice(
          describeNotice(notice, deps.config.value.character.userAddress),
          `A small window in ${programName(notice.app)} looks like trouble. It reads: "${notice.line}"`,
          notice.readOffScreen
            ? { source: "front_window", app: notice.app, title: notice.title }
            : undefined,
        ),
    });
    this.watch = watch;
    try {
      await watch.start();
    } catch (error) {
      this.watch = null;
      if (!adapter) await hands.unfollowWindows();
      const message = `She cannot keep watch on the screen: ${error instanceof Error ? error.message : String(error)}`;
      deps.onProblem(message);
      throw new Error(message, { cause: error });
    }
  }

  /**
   * The helper behind the watch died. The watch is set up again, a few times at most: a
   * helper that keeps dying is reported instead of being restarted for ever.
   */
  private watchLost(watch: ScreenWatch): void {
    if (this.watch !== watch) return;
    this.watch = null;
    // Counted over a short stretch: three failures in ten minutes, not three in a year.
    if (Date.now() - this.lastWatchRestartAt > 10 * 60_000) this.watchRestarts = 0;
    this.lastWatchRestartAt = Date.now();
    this.watchRestarts += 1;
    const again = this.watchRestarts <= 3 && this.deps.config.value.sight.watch;
    void watch
      .stop()
      .then(() => new Promise((resolve) => setTimeout(resolve, 3000)))
      .then(() => {
        if (again) return this.setWatching(true);
        this.deps.onProblem(
          "She has stopped keeping watch on the screen: her helper keeps stopping.",
        );
        return undefined;
      })
      .catch(() => undefined);
  }

  /** Shared RAM-only speaker audio ring buffer (active when PC audio recall or live subtitles runs). */
  get liveAudioEars(): ShipEars | null {
    return this.ears;
  }

  /** Shared multilingual Whisper transcriber/translator instance (lazy-loaded on demand). */
  get clipTranscriber(): ClipTranscriber {
    return this.transcriber;
  }

  /** Switches her memory of what the PC plays on or off. */
  setHearing(on: boolean): void {
    this.setHearingReason("pcAudio", on);
  }

  /**
   * Acquires or releases a shared RAM-only `ShipEars` capture lease for `"pcAudio"` or
   * `"liveSubtitles"`. When no consumer holds a lease, capture stops and RAM is wiped at once.
   */
  setHearingReason(reason: "pcAudio" | "liveSubtitles", on: boolean): ShipEars | null {
    if (on) {
      this.hearingReasons.add(reason);
      if (!this.ears) {
        this.ears = new ShipEars({
          adapter: this.deps.adapter,
          ...(this.deps.osEventBus ? { osContextBus: this.deps.osEventBus } : {}),
          narrowedAcousticEvents: true,
          onProblem: (message) => this.deps.onProblem(`She cannot hear the PC: ${message}`),
        });
        this.ears.start();
      }
      return this.ears;
    }
    this.hearingReasons.delete(reason);
    if (this.hearingReasons.size === 0) {
      this.ears?.stop();
      this.ears = null;
      void this.transcriber.rest();
    }
    return this.ears;
  }

  /** Opens or closes the station for the user's other devices. Throws, in plain words, when it cannot open. */
  setStation(on: boolean): Promise<void> {
    return this.inTurn(() => this.changeStation(on));
  }

  private async changeStation(on: boolean): Promise<void> {
    if (!on) {
      const station = this.stationServer;
      this.stationServer = null;
      await station?.stop();
      if (station) this.deps.onStationChanged?.();
      return;
    }
    if (this.stationServer) return;
    const station = new Station({
      dir: this.deps.stationDir,
      port: this.deps.config.value.devices.stationPort,
      strictPqcOnly: this.deps.config.value.devices.stationStrictPqcOnly === true,
      encryptedStore: this.deps.encryptedStore ?? null,
      ...this.deps.stationOptions,
      onSay: (text, device, options) => {
        // Noted before she gets it: she may begin with it before this returns.
        this.awaySaid.push(text);
        const taken = this.deps.onAwayMessage(text, device, options);
        if (!taken) this.awaySaid.pop();
        return taken;
      },
      onTyping: () => this.deps.onAwayTyping?.(),
      onStop: () => this.deps.onAwayStop(),
      phoneApp: () => builtPhoneApp(this.deps.phoneAppFile),
      recent: () => [...this.exchanges],
      alerts: (sinceId) => this.alertsSince(sinceId),
      onVoice: (samples) => this.transcribe(samples),
      onDevicesChanged: () => this.deps.onStationChanged?.(),
      onResetAsked: (device) => this.deps.onResetAsked?.(device),
      onTalkAllowed: (watch, by) => this.deps.onTalkAllowed?.(watch, by),
      ...(this.deps.approvals ? { approvals: this.deps.approvals } : {}),
      ...(this.deps.pinnedMission ? { pinnedMission: this.deps.pinnedMission } : {}),
      ...(this.deps.missionInbox ? { missionInbox: this.deps.missionInbox } : {}),
      ...(this.deps.traces ? { traces: this.deps.traces } : {}),
      ...(this.deps.household ? { household: this.deps.household } : {}),
      ...(this.deps.federation ? { federation: this.deps.federation } : {}),
      ...(this.deps.onFederationPayload
        ? { onFederationPayload: this.deps.onFederationPayload }
        : {}),
      ...(this.deps.continuity ? { continuity: this.deps.continuity } : {}),
      ...(this.deps.handoffContinuity ? { handoffContinuity: this.deps.handoffContinuity } : {}),
      ...(this.deps.crossDevice ? { crossDevice: this.deps.crossDevice } : {}),
      ...(this.deps.onCommand ? { onCommand: this.deps.onCommand } : {}),
      ...(this.deps.onCameraUpload ? { onCameraUpload: this.deps.onCameraUpload } : {}),
      ...(this.deps.companionSenses ? { companionSenses: this.deps.companionSenses } : {}),
      ...(this.deps.moodChannel ? { moodChannel: this.deps.moodChannel } : {}),
      ...(this.deps.memorySyncBridge ? { memorySyncBridge: this.deps.memorySyncBridge } : {}),
      ...(this.deps.getMemorySyncBridge
        ? { getMemorySyncBridge: this.deps.getMemorySyncBridge }
        : {}),
      ...(this.deps.onPtt ? { onPtt: this.deps.onPtt } : {}),
      ...(this.deps.onFastVoiceCommand ? { onFastVoiceCommand: this.deps.onFastVoiceCommand } : {}),
      ...(this.deps.onVoiceStreamTurn ? { onVoiceStreamTurn: this.deps.onVoiceStreamTurn } : {}),
      ...(this.deps.decodeOpusFrames ? { decodeOpusFrames: this.deps.decodeOpusFrames } : {}),
      ...(this.deps.synthesizeVoiceReply
        ? { synthesizeVoiceReply: this.deps.synthesizeVoiceReply }
        : {}),
      ...(this.deps.vrmModel ? { vrmModel: this.deps.vrmModel } : {}),
      ...(this.deps.characterPictures ? { characterPictures: this.deps.characterPictures } : {}),
      ...(this.deps.callsUser ? { callsUser: this.deps.callsUser } : {}),
      ...(this.deps.roomTwinAr ? { roomTwinAr: this.deps.roomTwinAr } : {}),
      handsOff: this.deps.config.value.handsOff,
      isHandsOff: () => this.deps.config.value.handsOff,
      ...(this.deps.isGameActive ? { isGameActive: this.deps.isGameActive } : {}),
      ...(this.deps.onDeviceRevoked ? { onDeviceRevoked: this.deps.onDeviceRevoked } : {}),
    });
    try {
      await station.start();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.onProblem(`The station for other devices could not open: ${message}`);
      throw error;
    }
    this.stationServer = station;
    this.deps.onStationChanged?.();
  }

  /** Broadcasts the updated pinned mission view (or null) to connected devices, if open. */
  updatePinnedMission(mission: PinnedMissionView | null): void {
    this.stationServer?.updatePinnedMission?.(mission);
  }

  /** Broadcasts the updated unified Mission Inbox snapshot to connected owner devices. */
  updateMissionInbox(inbox: MissionInboxSnapshot): void {
    this.stationServer?.pushMissionInbox?.(inbox);
  }

  /** Requests a single-use phone camera frame via the running Station, if open. */
  requestPhoneCamera(input: {
    purpose: "document_scan" | "two_factor_qr" | "snapshot";
    facing?: "back" | "front";
    timeoutMs?: number;
    deviceId?: string;
  }): {
    requestId: string;
    nonce: string;
    purpose: "document_scan" | "two_factor_qr" | "snapshot";
    facing?: "back" | "front";
    expiresAt: number;
  } | null {
    if (!this.stationServer?.running) return null;
    return this.stationServer.createCameraRequest(input);
  }

  /** Records a standing-order alert and broadcasts it to connected devices when open. */
  recordAlert(alert: { title: string; body: string; kind?: "order"; at?: string }): StationAlert {
    const entry: StationAlert = {
      id: randomUUID(),
      kind: alert.kind ?? "order",
      title: alert.title.slice(0, 120),
      body: alert.body.slice(0, 500),
      at: alert.at ?? new Date().toISOString(),
    };
    this.alertsList.push(entry);
    while (this.alertsList.length > KEPT_ALERTS) this.alertsList.shift();
    this.stationServer?.pushAlert(entry);
    return entry;
  }

  /** Returns standing-order alerts newer than `sinceId` (or recent ones when unknown). */
  alertsSince(sinceId?: string): StationAlert[] {
    if (!sinceId) return [...this.alertsList];
    const index = this.alertsList.findIndex((entry) => entry.id === sinceId);
    if (index === -1) return this.alertsList.slice(-10);
    return this.alertsList.slice(index + 1);
  }

  /**
   * Passes on to the devices on the station what they may see: her answers to messages
   * sent from a device, and things she brings up herself (a reminder coming due). What
   * is said between her and whoever is at the PC stays at the PC.
   */
  onBrainEvent(event: BrainEvent): void {
    if (event.type === "mood") {
      this.deps.moodChannel?.update(event.mood);
    }
    if (event.type === "status" && event.state === "thinking") {
      // Her putting right a reply belongs wherever that reply went: to the devices only
      // when the message it answered came from one.
      this.forwarding = event.away === true || (event.initiated && event.correction !== true);
      // Messages from devices are answered in the order they were taken.
      const own = event.away === true && !event.initiated;
      const next = own ? this.awaySaid.shift() : undefined;
      this.said = next ?? "";
      // Going on with an answer, or putting it right, answers the same message still.
      if (event.correction !== true) this.answersTo = own ? next : null;
    }
    // Nothing waits any more: a message still noted here was dropped when a reply was stopped.
    if (event.type === "status" && event.state === "idle") this.awaySaid.length = 0;
    if (!this.forwarding) return;
    switch (event.type) {
      case "reply-start":
        this.reply = "";
        break;
      case "text":
        this.reply += event.delta;
        break;
      case "reply-end":
        if (this.reply.trim()) {
          this.exchanges.push({
            said: this.said.slice(0, 2000),
            reply: this.reply.slice(0, 6000),
            at: new Date().toISOString(),
          });
          if (this.exchanges.length > KEPT_EXCHANGES) this.exchanges.shift();
        }
        this.said = "";
        this.reply = "";
        break;
      default:
        break;
    }
    const forward = toStationEvent(event);
    if (forward) this.stationServer?.broadcast(forward, this.answersTo);
  }

  /** A reminder came due: it is also sent to the phone, when the user asked for that. */
  async remindPhone(text: string): Promise<void> {
    if (!this.deps.config.value.devices.pingPhone) return;
    try {
      const phone = (await listPhones()).find((entry) => entry.reachable);
      if (phone) await pingPhone(phone.id, `Reminder: ${text}`);
    } catch (error) {
      console.warn("[reach] the reminder could not be sent to the phone:", error);
    }
  }

  async status(): Promise<ReachStatus> {
    const station = this.stationServer;
    const front = this.watch?.glance(Number.MAX_SAFE_INTEGER);
    return {
      hands: await this.hands.abilities().catch(() => null),
      watching: this.watch?.running ?? false,
      front: front ? programName(front.app) : null,
      hearing: this.isPcAudioHearingActive() && (this.ears?.running ?? false),
      station: {
        running: station?.running ?? false,
        addresses: station?.addresses() ?? [],
        devices: station?.devices().length ?? 0,
      },
    };
  }

  /** The exchanges kept for connecting devices, and the alerts kept for them. */
  readonly words: WordsKept = listOfWords<Exchange | StationAlert | { away: string }>({
    all: () => [
      ...this.exchanges,
      ...this.alertsList,
      ...[...this.awaySaid, this.said, this.reply].map((away) => ({ away })),
    ],
    words: (kept) => {
      if ("away" in kept) return [kept.away];
      return "body" in kept ? [kept.title, kept.body] : [kept.said, kept.reply];
    },
    // What waits for an answer, and an alert, is no part of the last exchange.
    at: (kept) => ("reply" in kept ? kept.at : null),
    remove: (gone) => {
      const going = new Set([...gone].flatMap((kept) => ("away" in kept ? [kept.away] : [])));
      const left = <T>(list: T[], stays: (entry: T) => boolean): void => {
        list.splice(0, list.length, ...list.filter(stays));
      };
      left(this.exchanges, (exchange) => !gone.has(exchange));
      left(this.alertsList, (alert) => !gone.has(alert));
      left(this.awaySaid, (said) => !going.has(said));
      if (going.has(this.said)) this.said = "";
      if (going.has(this.reply)) this.reply = "";
    },
  });

  /** Forgets the conversation kept for connecting devices (a new conversation was started). */
  forgetExchanges(): void {
    this.exchanges.length = 0;
    this.awaySaid.length = 0;
    this.said = "";
    this.reply = "";
  }

  async dispose(): Promise<void> {
    const watch = this.watch;
    this.watch = null;
    this.hearingReasons.clear();
    this.ears?.stop();
    this.ears = null;
    await Promise.allSettled([watch?.stop(), this.stationServer?.stop(), this.transcriber.rest()]);
    this.stationServer = null;
    await this.hands.dispose();
  }
}

/** The phone app as built on this computer, or null when it has not been built. */
export function builtPhoneApp(file: string | undefined): { file: string; version: string } | null {
  if (!file) return null;
  let resolved = file;
  if (!existsSync(resolved)) {
    const legacy = join(dirname(file), "ai-chan.apk");
    if (!existsSync(legacy)) return null;
    resolved = legacy;
  }
  let version = "";
  try {
    version = readFileSync(join(dirname(resolved), "version"), "utf8")
      .trim()
      .slice(0, 40);
  } catch {
    // an app built without its version note is still an app
  }
  return { file: resolved, version };
}

/** How something she noticed on screen is put to her, to tell in her own words. */
export function describeNotice(
  notice: Pick<WatchNotice, "app" | "title" | "line">,
  userAddress?: string,
): string {
  const tell = replaceInternalCaptain("Tell Captain you saw it and offer to help.", userAddress);
  return `While keeping watch on the screen you noticed a small window in ${programName(notice.app)} that looks like trouble. It reads: "${notice.line}". ${tell} You cannot check or fix anything in this reply, so do not say you are doing so, and do not assume what caused it.`;
}

/** What a device on the station is shown of an event in her brain. */
export function toStationEvent(event: BrainEvent): StationEvent | null {
  switch (event.type) {
    case "reply-start":
    case "reply-end":
      return { type: event.type };
    case "text":
      return { type: "text", delta: event.delta };
    case "mood":
      return { type: "mood", mood: event.mood };
    case "activity":
      return { type: "activity", label: event.label };
    case "status":
      return { type: "status", state: event.state };
    case "caution":
      return { type: "caution", message: event.message };
    case "error":
      return { type: "caution", message: event.message };
    // The question itself stays on the PC: only that one is waiting is passed on.
    case "permission":
      return { type: "needs-captain", title: event.request.title };
    // What her tools read word for word, with paths on this computer, is for the PC's card only.
    case "detail":
      return null;
    // His marks ("these two") hold text he selected on this PC: never sent to the phone or station.
    case "marks":
      return null;
    default:
      return null;
  }
}
