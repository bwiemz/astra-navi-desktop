import { join } from "node:path";
import { performance } from "node:perf_hooks";
import type { DesktopApp } from "../../core/apps.ts";
import type { Brain } from "../../core/brain.ts";
import type { BuildWatchSupervisor } from "../../core/buildWatchSupervisor.ts";
import type { ConfigStore } from "../../core/config.ts";
import type { FastFollowUps } from "../../core/fastFollowUps.ts";
import {
  tryHandleFastVoiceCommand,
  type FastVoiceAudioFrame,
  type FastVoiceCommandResult,
  type FastVoiceLatencyTelemetry,
  type FastVoiceTimerManager,
} from "../../core/fastVoiceCommands.ts";
import type { GameWatch } from "../../core/gameWatch.ts";
import type { MayDownloadHelper } from "../../core/helperModels.ts";
import type { MissionInboxSource, MissionInboxStore } from "../../core/missionInbox.ts";
import { modelsDir } from "../../core/paths.ts";
import type { ShmemControlPlane } from "../../core/platform/nativeSubstrate.ts";
import {
  ReceiptBoundUtteranceBus,
  registerFastVoiceVerifiedReceipts,
  type UtteranceBusTelemetrySnapshot,
} from "../../core/receiptUtteranceBus.ts";
import { AudioRuntimeTierManager } from "../../core/audioRuntimeTiers.ts";
import type { StandingOrders } from "../../core/standingOrders.ts";
import type { ResourceGovernor } from "../../core/resourceGovernor.ts";
import {
  isPauseOnlySentinelAbortReason,
  isSpeechOnlySentinelAbortReason,
  type Tier1SentinelPlane,
} from "../../core/sentinelPlane.ts";
import { ClipTranscriber } from "../../core/transcriber.ts";
import type {
  DaemonVoice,
  DaemonVoiceStatus,
  ShippedVoice,
  Speech,
  SpeechRequest,
} from "../../core/voice/daemonVoice.ts";
import {
  MAX_WAITING_TO_BE_HEARD,
  MIN_HEARD_SAMPLES,
  pcm16leTo16kMono,
  type HeardAudioFormat,
} from "../../core/voice/heardAudio.ts";
import type { KokoroLikeEngine } from "../../core/voice/onnxVoice.ts";
import { OsSpeechVoice } from "../../core/voice/osSpeechVoice.ts";
import type { VoiceBackend } from "../../core/voice/backend.ts";
import { hasAudiblePcmSamples } from "../../core/voice/speaker.ts";
import { floatToPcm16le } from "../../core/voice/pcm16.ts";
import { ThinkerTalkerDuplexCoordinator } from "../../core/voice/thinkerTalkerDuplex.ts";
import type {
  DuplexTaskResolveRequest,
  DuplexTaskResolveResult,
  DuplexVoiceConfigureRequest,
  DuplexVoiceProbeResult,
  DuplexVoiceStatusView,
} from "../../shared/nativeVoiceIpc.ts";
import { classifyError, type ErrorClass } from "../../core/selfRepair/signature.ts";
import {
  TEST_PHRASE,
  type HearingRepairApi,
  type VoiceRepairApi,
} from "../../core/selfRepair/targets/voiceAndHearing.ts";
import type { DaemonIpcServer, DaemonRpcHandler } from "../ipcServer.ts";

/** What turns sound into words for the daemon: the Whisper model, or a test's stand-in. */
export interface HearingTranscriber {
  /** The words in the sound (16 kHz, one channel), or "" when there are none. */
  transcribe(samples: Float32Array): Promise<string>;
  /** True while the model is neither on this computer nor allowed to be downloaded. */
  modelMissing(): boolean;
  /** Lets the loaded model go. */
  rest(): Promise<void>;
}

/** What `voice.say` may be given; anything else (a recording to imitate, say) is refused. */
const VOICE_SAY_PARAMS: readonly string[] = ["text", "voice", "language"];
/** The most sound one `voice.say` returns, as 16-bit PCM (about six minutes of speech). */
const VOICE_SAY_MAX_AUDIO_BYTES = 16 * 1024 * 1024;
/** The size of each piece of sound `voice.say` sends, well under the IPC frame limit. */
const VOICE_SAY_PIECE_BYTES = 256 * 1024;

export interface VoiceStopSpeakingOptions {
  preserveActiveTurn?: boolean;
  bargeInReason?: string;
  suppressBargeIn?: boolean;
}

export interface VoiceAudioHandlerDeps {
  config: ConfigStore;
  dataPath: string;
  workspacePath: string;
  getPrivateDirs: () => string[];
  mayDownloadHelper: MayDownloadHelper;
  voiceOverrides?: {
    loadEngine?: (cacheDir: string) => Promise<KokoroLikeEngine>;
    mayDownload?: () => boolean;
    idleRestMs?: number;
  };
  hearingOverrides?: {
    transcriber?: HearingTranscriber;
  };
  getBrain: () => Brain | null;
  getFastVoiceTimers: () => FastVoiceTimerManager | null;
  /** The daemon's one memory of her last fast timer action, shared by every route here. */
  getFastFollowUps: () => FastFollowUps | null;
  getMissionInbox: () => MissionInboxStore | null;
  getGameWatch: () => GameWatch | null;
  getBuildWatch: () => BuildWatchSupervisor | null;
  getStandingOrders: () => StandingOrders | null;
  getResourceGovernor?: () => ResourceGovernor | null;
  getShmemControlPlane?: () => ShmemControlPlane | null;
  getIpcServer: () => DaemonIpcServer | null;
  setHandsOff?: (off: boolean) => Promise<void> | void;
  isScreenLocked?: () => boolean;
  onVoiceStopSpeaking?: (options?: VoiceStopSpeakingOptions) => void;
  onVoiceMuteChanged?: (state: { mic: boolean; voice: boolean }) => void;
}

export interface VoiceAudioController {
  open(): void;
  interruptSpeaking(): void;
  beginClose(): { voiceClosed: Promise<void>; earsClosed: Promise<void> };
  getFastVoiceTelemetry(): readonly FastVoiceLatencyTelemetry[];
  getUtteranceBus(): ReceiptBoundUtteranceBus;
  /** Lets go of what was said and is over. */
  forgetSpoken(): void;
  getUtteranceBusTelemetry(): UtteranceBusTelemetrySnapshot;
  getVoiceMuteState(): { mic: boolean; voice: boolean };
  setVoiceMuteState(patch: { mic?: boolean; voice?: boolean }): { mic: boolean; voice: boolean };
  speak(request: SpeechRequest): Promise<Speech>;
  voiceStatus(): Promise<DaemonVoiceStatus>;
  speechVoices(): Promise<ShippedVoice[]>;
  handleFastVoiceUtterance(
    utterance: string,
    options?: {
      eosAtMs?: number;
      source?: MissionInboxSource;
      deviceName?: string;
      dryRun?: boolean;
      overReadOut?: boolean;
      onAudioFrame?: (frame: FastVoiceAudioFrame) => void;
      listApps?: () => Promise<DesktopApp[]>;
      openApp?: (id: string) => Promise<DesktopApp>;
    },
  ): Promise<FastVoiceCommandResult>;
  hearSpeech(pcm: Buffer, format: HeardAudioFormat): Promise<{ text: string }>;
  canHearSpeech(): boolean;
  getDuplexCoordinator(): ThinkerTalkerDuplexCoordinator;
  getDuplexVoiceStatus(): DuplexVoiceStatusView;
  configureDuplexVoice(patch: DuplexVoiceConfigureRequest): Promise<DuplexVoiceStatusView>;
  probeDuplexSpeechEndpoint(endpointUrl?: string): Promise<DuplexVoiceProbeResult>;
  resolveDuplexTask(req: DuplexTaskResolveRequest): DuplexTaskResolveResult;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
  /** What the self-repair supervisor uses to look at, test and rebuild her voice and ears. */
  repair: {
    voice: VoiceRepairApi;
    hearing: HearingRepairApi;
    onError(listener: (kind: "voice-error" | "hearing-error") => void): () => void;
  };
}

/** Voice errors that say the request was wrong or the voice was busy, not that the voice is broken. */
const NOT_BREAKAGE_CODES: readonly string[] = [
  "unknown_voice",
  "unsupported_language",
  "empty_text",
  "text_too_long",
  "audio_too_long",
  "busy",
  "cancelled",
  "stopped",
];

export function createVoiceAudioHandlers(deps: VoiceAudioHandlerDeps): VoiceAudioController {
  let voice: Promise<DaemonVoice> | null = null;
  let voiceOpen = false;
  let ears: HearingTranscriber | null = null;
  const initialDuplexCfg = deps.config.value.voice.duplexVoice;
  const audioRuntimeManager = new AudioRuntimeTierManager();
  const hydrateAudioRuntimeFromConfig = (): void => {
    const persisted = deps.config.value.computeAudio;
    if (!persisted) return;
    audioRuntimeManager.hydrateFromPersisted({
      audioTier: persisted.audioTier,
      byoEndpoints: persisted.byoEndpoints,
      consents: persisted.consents,
    });
  };
  hydrateAudioRuntimeFromConfig();
  let cachedDaemonOsVoice: OsSpeechVoice | null | undefined;
  let inDuplexDaemonStop = false;
  const resolveDaemonDuplexBackend = (): VoiceBackend | null => {
    const liveStatus = builtVoice?.status();
    if (builtVoice && liveStatus && liveStatus.enabled && liveStatus.onDisk) {
      const liveVoice = builtVoice;
      return {
        label: "Kokoro ONNX",
        kind: "onnx-cpu",
        isGpuBacked: false,
        supports: () => true,
        warm: () => Promise.resolve(),
        synthesize: async (sentence, language) => {
          const spoken = await liveVoice.speak({ text: sentence, language }).catch((error: unknown) => {
            if ((error as { code?: unknown } | null)?.code !== "empty_text") throw error;
            return { samples: new Float32Array(0), sampleRate: 24_000 };
          });
          return { samples: spoken.samples, sampleRate: spoken.sampleRate };
        },
        synthesizeStream: async function* (sentence, language, _prosody, context) {
          let chunkIndex = 0;
          const parts = liveVoice.speakInParts({
            text: sentence,
            language,
            ...(context?.soundAheadMs ? { soundAheadMs: context.soundAheadMs } : {}),
            ...(context?.continues ? { continues: true } : {}),
            ...(context?.signal ? { signal: context.signal } : {}),
          });
          try {
            for await (const part of parts) {
              yield { chunkIndex, ...part };
              chunkIndex += 1;
            }
          } catch (error) {
            // A sentence that this voice cannot read (Japanese for the English one) is only shown.
            if ((error as { code?: unknown } | null)?.code !== "empty_text") throw error;
          }
        },
        rest: () => Promise.resolve(),
        dispose: () => Promise.resolve(),
      };
    }
    if (cachedDaemonOsVoice === undefined) {
      cachedDaemonOsVoice = OsSpeechVoice.detect();
    }
    return cachedDaemonOsVoice;
  };
  const duplexCoordinator = new ThinkerTalkerDuplexCoordinator({
    enabled: initialDuplexCfg?.enabled ?? true,
    bargeIn: initialDuplexCfg?.bargeIn !== false,
    speechEndpointUrl: initialDuplexCfg?.speechEndpointUrl ?? "",
    hibikiMimiByoOptIn: initialDuplexCfg?.hibikiMimiByoOptIn === true,
    noisyRoomAutoFallback: initialDuplexCfg?.noisyRoomAutoFallback !== false,
    preferredTalkerMode: initialDuplexCfg?.preferredTalkerMode ?? "auto",
    getVoiceBackend: resolveDaemonDuplexBackend,
    onStopSpeaker: () => {
      if (inDuplexDaemonStop) return;
      inDuplexDaemonStop = true;
      try {
        interruptDaemonAudioOnly();
      } finally {
        inDuplexDaemonStop = false;
      }
    },
    getShmemControlPlane: deps.getShmemControlPlane,
  });
  /** Ends without what was heard: his words are not kept beyond their turn. */
  let hearingTurn: Promise<void> = Promise.resolve();
  const over = (): void => undefined;
  let waitingToBeHeard = 0;
  const voiceMuteState: { mic: boolean; voice: boolean } = { mic: false, voice: false };
  const fastVoiceTelemetry: FastVoiceLatencyTelemetry[] = [];
  const repairListeners = new Set<(kind: "voice-error" | "hearing-error") => void>();
  const noted = new WeakSet<object>();
  let voiceBroken = false;
  let voiceNeedsModel = false;
  let voiceErrorClass: ErrorClass | null = null;
  /** Whether the voice last ran on the graphics card, ignoring a game yield; kept across a rebuild. */
  let voiceGpuLastSeen = false;
  /** The built voice once it has built, so `usesGpu` reads its live state. */
  let builtVoice: DaemonVoice | null = null;
  let utteranceBus: ReceiptBoundUtteranceBus | null = null;
  let boundBusSentinel: Tier1SentinelPlane | null = null;
  let daemonVoiceTurnSeq = 0;
  let activeDaemonVoiceTurnId: string | null = null;
  let inReflexiveAbort = false;

  function getUtteranceBus(): ReceiptBoundUtteranceBus {
    const sentinel = tier1Sentinel();
    if (!utteranceBus || boundBusSentinel !== sentinel) {
      utteranceBus?.dispose();
      boundBusSentinel = sentinel;
      utteranceBus = new ReceiptBoundUtteranceBus({
        sentinelPlane: sentinel ?? undefined,
        unreceiptedPolicy: "block",
      });
    }
    return utteranceBus;
  }

  function gpuBackendActive(built: DaemonVoice): { active: boolean; yielded: boolean } {
    const expressive = built.status().expressiveTts;
    return {
      active: expressive?.enabled === true && expressive.activeBackend === "expressive-gpu",
      yielded: expressive?.gameModeYielded === true,
    };
  }
  let hearingBroken = false;
  let hearingErrorClass: ErrorClass | null = null;

  function emitRepair(kind: "voice-error" | "hearing-error"): void {
    for (const listener of [...repairListeners]) {
      try {
        listener(kind);
      } catch {
        // A listener's fault must not reach the speaking path.
      }
    }
  }

  /** Records a failure of the voice once (the same error seen twice counts once). */
  function noteVoiceError(error: unknown): void {
    if (!voiceOpen) return;
    if (typeof error === "object" && error !== null) {
      if (noted.has(error)) return;
      noted.add(error);
    }
    const code = (error as { code?: unknown } | null)?.code;
    const isVoiceError = (error as { name?: unknown } | null)?.name === "DaemonVoiceError";
    if (isVoiceError && typeof code === "string") {
      if (code === "model_not_downloaded") voiceNeedsModel = true;
      if (code === "voice_off" || code === "model_not_downloaded") return;
      if (NOT_BREAKAGE_CODES.includes(code)) return;
    }
    voiceBroken = true;
    voiceErrorClass = classifyError(error);
    emitRepair("voice-error");
  }

  function noteVoiceOk(built: DaemonVoice): void {
    voiceBroken = false;
    voiceNeedsModel = false;
    voiceErrorClass = null;
    const { active, yielded } = gpuBackendActive(built);
    // A game yield is not evidence the voice stopped being a GPU voice.
    if (!yielded) voiceGpuLastSeen = active;
  }

  /** True while her speech may use the card: live once built, else what it last did. */
  function voiceUsesGpu(): boolean {
    if (builtVoice === null) return voiceGpuLastSeen;
    const { active, yielded } = gpuBackendActive(builtVoice);
    return active && !yielded;
  }

  function herVoice(): Promise<DaemonVoice> {
    if (!voiceOpen) {
      return Promise.reject(new Error("The daemon is not running, so she cannot speak."));
    }
    if (!voice) {
      const building = import("../../core/voice/daemonVoice.ts").then(
        ({ DaemonVoice: Voice }) =>
          new Voice({
            cacheDir: join(modelsDir(deps.dataPath), "speech"),
            settings: () => deps.config.value.voice,
            language: () => deps.config.value.language,
            mayDownload:
              deps.voiceOverrides?.mayDownload ?? (() => deps.mayDownloadHelper("kokoro")),
            idleRestMs: () =>
              deps.voiceOverrides?.idleRestMs ?? deps.config.value.idleUnloadMinutes * 60_000,
            loadEngine: deps.voiceOverrides?.loadEngine,
          }),
      );
      voice = building;
      building.then(
        (built) => {
          if (voice === building) builtVoice = built;
        },
        () => undefined,
      );
      building.catch((error: unknown) => {
        if (voice === building) voice = null;
        noteVoiceError(error);
      });
    }
    return voice;
  }

  function herEars(): HearingTranscriber {
    if (!voiceOpen) {
      throw new Error("The daemon is not running, so she cannot listen.");
    }
    ears ??=
      deps.hearingOverrides?.transcriber ??
      new ClipTranscriber(join(modelsDir(deps.dataPath), "speech"), {
        mayDownload: deps.mayDownloadHelper,
      });
    return ears;
  }

  function tier1Sentinel(): Tier1SentinelPlane | null {
    return deps.getResourceGovernor?.()?.tier1Sentinel ?? null;
  }

  function interruptDaemonAudioOnly(): void {
    activeDaemonVoiceTurnId = null;
    if (!inDuplexDaemonStop) {
      inDuplexDaemonStop = true;
      try {
        duplexCoordinator.stopSpeechImmediately("daemon_audio_interrupt");
      } finally {
        inDuplexDaemonStop = false;
      }
    }
    if (voice) {
      void voice.then((built) => built.interrupt()).catch(() => undefined);
    }
  }

  function interruptSpeaking(reason = "voice_interrupt"): void {
    const turnId = activeDaemonVoiceTurnId;
    activeDaemonVoiceTurnId = null;
    if (turnId && !inReflexiveAbort) {
      inReflexiveAbort = true;
      try {
        getUtteranceBus().triggerBargeIn(turnId, reason);
      } finally {
        inReflexiveAbort = false;
      }
    }
    if (!inDuplexDaemonStop) {
      inDuplexDaemonStop = true;
      try {
        duplexCoordinator.stopSpeechImmediately(reason);
      } finally {
        inDuplexDaemonStop = false;
      }
    }
    if (voice) {
      void voice.then((built) => built.interrupt()).catch(() => undefined);
    }
  }

  function setVoiceMuteState(patch: { mic?: boolean; voice?: boolean }): {
    mic: boolean;
    voice: boolean;
  } {
    if (typeof patch.mic === "boolean") {
      voiceMuteState.mic = patch.mic;
      if (patch.mic) {
        tier1Sentinel()?.scrubAudioRingBuffer("mic_muted");
      }
    }
    if (typeof patch.voice === "boolean") {
      voiceMuteState.voice = patch.voice;
      if (patch.voice) {
        const prevInAbort = inReflexiveAbort;
        inReflexiveAbort = true;
        try {
          deps.onVoiceStopSpeaking?.({ preserveActiveTurn: true, suppressBargeIn: true });
          const turnId = activeDaemonVoiceTurnId;
          activeDaemonVoiceTurnId = null;
          if (turnId && !prevInAbort) {
            getUtteranceBus().triggerBargeIn(turnId, "voice_mute");
          }
        } finally {
          inReflexiveAbort = prevInAbort;
        }
        if (voice) {
          void voice.then((built) => built.interrupt()).catch(() => undefined);
        }
      }
    }
    const snapshot = { ...voiceMuteState };
    deps.onVoiceMuteChanged?.(snapshot);
    deps.getIpcServer()?.broadcastEvent("voice:muteChanged", snapshot);
    return snapshot;
  }

  async function speak(request: SpeechRequest): Promise<Speech> {
    if (voiceMuteState.voice) {
      return {
        samples: new Float32Array(0),
        sampleRate: 24_000,
        voice: request.voice ?? deps.config.value.voice.name,
      };
    }
    const built = await herVoice();
    const trimmed = request.text.trim();
    // Preserve DaemonVoice validation error codes for empty/whitespace or over-length payloads.
    if (trimmed.length === 0 || request.text.length > 2_000) {
      try {
        const spoken = await built.speak(request);
        noteVoiceOk(built);
        return spoken;
      } catch (error) {
        noteVoiceError(error);
        throw error;
      }
    }
    const bus = getUtteranceBus();
    const turnId = `daemon-voice-${++daemonVoiceTurnSeq}`;
    const t0 = performance.now();
    activeDaemonVoiceTurnId = turnId;
    bus.beginTurn(turnId);
    try {
      const decision = bus.emitChunk({
        turnId,
        text: request.text,
        speechInputEndedAtMs: t0,
        textDispatchedAtMs: performance.now(),
        // Standalone daemon TTS (`voice.say`, `astra say`, Wyoming `synthesize`) speaks caller-
        // supplied text outside any Brain turn unless `enforceToolReceipts: true` is requested.
        skipReceiptClaimCheck: request.enforceToolReceipts !== true,
      });
      if (!decision.emitted || !decision.text) {
        return {
          samples: new Float32Array(0),
          sampleRate: 24_000,
          voice: request.voice ?? deps.config.value.voice.name,
        };
      }
      let heard = false;
      const noteFirstAudio = (samples: Float32Array, sampleRate: number): void => {
        if (heard || voiceMuteState.voice || !hasAudiblePcmSamples(samples)) return;
        heard = true;
        bus.recordFirstAudioOut(turnId, performance.now(), {
          sampleRate,
          sampleCount: samples.length,
          hasAudibleAudio: true,
          source: "pcm_synthesized",
        });
      };
      const { onPart } = request;
      const spoken = await built.speak({
        ...request,
        text: decision.text,
        ...(onPart
          ? {
              onPart: (samples: Float32Array, sampleRate: number) => {
                noteFirstAudio(samples, sampleRate);
                onPart(samples, sampleRate);
              },
            }
          : {}),
      });
      noteFirstAudio(spoken.samples, spoken.sampleRate);
      noteVoiceOk(built);
      return spoken;
    } catch (error) {
      noteVoiceError(error);
      throw error;
    } finally {
      bus.finalizeTurn(turnId);
      if (activeDaemonVoiceTurnId === turnId) {
        activeDaemonVoiceTurnId = null;
      }
    }
  }

  async function voiceStatus(): Promise<DaemonVoiceStatus> {
    return (await herVoice()).status();
  }

  async function speechVoices(): Promise<ShippedVoice[]> {
    const { shippedVoicePresets } = await import("../../core/voice/daemonVoice.ts");
    return shippedVoicePresets();
  }

  async function handleFastVoiceUtterance(
    utterance: string,
    options: {
      eosAtMs?: number;
      source?: MissionInboxSource;
      deviceName?: string;
      dryRun?: boolean;
      overReadOut?: boolean;
      onAudioFrame?: (frame: FastVoiceAudioFrame) => void;
      listApps?: () => Promise<DesktopApp[]>;
      openApp?: (id: string) => Promise<DesktopApp>;
    } = {},
  ): Promise<FastVoiceCommandResult> {
    const effectiveDryRun =
      options.dryRun === true || deps.getBrain()?.isDryRunMode() === true;
    const t0 = options.eosAtMs ?? performance.now();
    const result = await tryHandleFastVoiceCommand(utterance, {
      eosAtMs: options.eosAtMs,
      source: options.source ?? "voice",
      dryRun: effectiveDryRun,
      ...(options.overReadOut === true ? { overReadOut: true } : {}),
      isScreenLocked: () => deps.isScreenLocked?.() === true,
      ...(deps.setHandsOff ? { setHandsOff: (enabled) => deps.setHandsOff?.(enabled) } : {}),
      ...(options.deviceName ? { deviceName: options.deviceName } : {}),
      timers: deps.getFastVoiceTimers(),
      followUps: deps.getFastFollowUps(),
      missionInbox: deps.getMissionInbox(),
      gameWatch: deps.getGameWatch(),
      buildWatch: deps.getBuildWatch(),
      standingOrders: deps.getStandingOrders(),
      setMuted: (muted, target) => {
        setVoiceMuteState({
          ...(target === "mic" || target === "all" ? { mic: muted } : {}),
          ...(target === "voice" || target === "all" ? { voice: muted } : {}),
        });
      },
      stopSpeaking: () => {
        const turnId = activeDaemonVoiceTurnId;
        activeDaemonVoiceTurnId = null;
        const bus = getUtteranceBus();
        const prevInAbort = inReflexiveAbort;
        inReflexiveAbort = true;
        try {
          deps.onVoiceStopSpeaking?.({ suppressBargeIn: true });
          if (!prevInAbort) {
            bus.triggerBargeIn(turnId ?? undefined, "voice_stop");
          }
        } finally {
          inReflexiveAbort = prevInAbort;
        }
        if (voice) {
          void voice.then((built) => built.interrupt()).catch(() => undefined);
        }
      },
      interruptTurn: () => {
        deps.getBrain()?.interrupt();
      },
      policyContext: () =>
        deps.getBrain()?.standingPolicy() ?? {
          workspace: deps.workspacePath,
          privateDirs: deps.getPrivateDirs(),
          handsOff: deps.config.value.handsOff,
        },
      ...(options.listApps ? { listApps: options.listApps } : {}),
      ...(options.openApp ? { openApp: options.openApp } : {}),
      ...(options.onAudioFrame ? { onAudioFrame: options.onAudioFrame } : {}),
      onTelemetry: (telemetry) => {
        fastVoiceTelemetry.push(telemetry);
        if (fastVoiceTelemetry.length > 200) fastVoiceTelemetry.shift();
      },
    });
    if (result.matched && result.reply) {
      const bus = getUtteranceBus();
      const turnId = `daemon-fast-${++daemonVoiceTurnSeq}`;
      bus.beginTurn(turnId);
      registerFastVoiceVerifiedReceipts(bus, {
        turnId,
        sessionId: "daemon-fast-voice",
        commandKind: result.commandKind,
        utterance,
        ok: result.ok,
        dryRun: effectiveDryRun,
        reply: result.reply,
        verifiedOutcomes: result.whereWereWe?.verified,
        undoReport: result.inboxResult?.undo ?? null,
      });
      const decision = bus.emitChunk({
        turnId,
        text: result.reply,
        speechInputEndedAtMs: t0,
        textDispatchedAtMs: performance.now(),
      });
      bus.finalizeTurn(turnId);
      if (!decision.emitted) {
        return { ...result, reply: "" };
      }
      if (decision.text !== result.reply) {
        return { ...result, reply: decision.text };
      }
    }
    return result;
  }

  async function hearSpeech(pcm: Buffer, format: HeardAudioFormat): Promise<{ text: string }> {
    if (voiceMuteState.mic) return { text: "" };
    tier1Sentinel()?.ingestAudioFrame(pcm);
    const builtEars = herEars();
    if (waitingToBeHeard > MAX_WAITING_TO_BE_HEARD) {
      throw new Error(
        "She is still working through what she was already sent to hear. Try again in a moment.",
      );
    }
    const samples = pcm16leTo16kMono(pcm, format);
    if (samples.length < MIN_HEARD_SAMPLES) return { text: "" };
    waitingToBeHeard += 1;
    const heard = hearingTurn.then(() => {
      if (!voiceOpen) throw new Error("The daemon is not running, so she cannot listen.");
      return transcribeNoting(builtEars, samples);
    });
    hearingTurn = heard.then(over, over);
    try {
      return { text: await heard };
    } finally {
      waitingToBeHeard -= 1;
    }
  }

  /** Transcribes and records whether the ears worked, for the repair supervisor. */
  async function transcribeNoting(
    builtEars: HearingTranscriber,
    samples: Float32Array,
  ): Promise<string> {
    try {
      const text = await builtEars.transcribe(samples);
      hearingBroken = false;
      hearingErrorClass = null;
      return text;
    } catch (error) {
      hearingBroken = true;
      hearingErrorClass = classifyError(error);
      emitRepair("hearing-error");
      throw error;
    }
  }

  /** Waits its turn behind what is already being heard, like `hearSpeech`. */
  async function repairTranscribe(samples16k: Float32Array): Promise<string> {
    const builtEars = herEars();
    const heard = hearingTurn.then(() => {
      if (!voiceOpen) throw new Error("The daemon is not running, so she cannot listen.");
      return transcribeNoting(builtEars, samples16k);
    });
    hearingTurn = heard.then(over, over);
    return heard;
  }

  const repair: VoiceAudioController["repair"] = {
    voice: {
      async rebuild(): Promise<void> {
        const current = voice;
        voice = null;
        builtVoice = null;
        if (current) await current.then((built) => built.dispose()).catch(() => undefined);
      },
      async synthTest(): Promise<{ samples: Float32Array; sampleRate: number }> {
        // Straight on the voice: not through the muted `speak`, never broadcast, never played.
        const built = await herVoice();
        try {
          const spoken = await built.speak({ text: TEST_PHRASE });
          noteVoiceOk(built);
          return { samples: spoken.samples, sampleRate: spoken.sampleRate };
        } catch (error) {
          noteVoiceError(error);
          throw error;
        }
      },
      state(): "off" | "ok" | "broken" {
        if (deps.config.value.voice.speak === "never") return "off";
        if (voiceMuteState.voice) return "off";
        const mayDownload =
          deps.voiceOverrides?.mayDownload ?? (() => deps.mayDownloadHelper("kokoro"));
        if (voiceNeedsModel && !mayDownload()) return "off";
        return voiceBroken ? "broken" : "ok";
      },
      lastErrorClass: () => voiceErrorClass,
      usesGpu: voiceUsesGpu,
      async cpuFallback(): Promise<void> {
        // In memory only: no setting changes, and it ends with the next rebuild or after a game.
        const built = await herVoice();
        built.yieldForGame();
      },
    },
    hearing: {
      async rebuild(): Promise<void> {
        const current = ears;
        ears = null;
        if (current) await hearingTurn.then(() => current.rest()).catch(() => undefined);
      },
      transcribe: repairTranscribe,
      state(): "off" | "ok" | "broken" {
        if (voiceMuteState.mic) return "off";
        if (voiceOpen && herEars().modelMissing()) return "off";
        return hearingBroken ? "broken" : "ok";
      },
      lastErrorClass: () => hearingErrorClass,
    },
    onError(listener): () => void {
      repairListeners.add(listener);
      return () => {
        repairListeners.delete(listener);
      };
    },
  };

  function canHearSpeech(): boolean {
    try {
      return !herEars().modelMissing();
    } catch {
      return false;
    }
  }

  function beginClose(): { voiceClosed: Promise<void>; earsClosed: Promise<void> } {
    voiceOpen = false;
    activeDaemonVoiceTurnId = null;
    duplexCoordinator.dispose();
    utteranceBus?.dispose();
    utteranceBus = null;
    boundBusSentinel = null;
    const sentinel = tier1Sentinel();
    sentinel?.unregisterAbortHook("voice-audio-reflex");
    sentinel?.scrubAudioRingBuffer("daemon_close");
    const currentVoice = voice;
    voice = null;
    builtVoice = null;
    const voiceClosed = currentVoice
      ? currentVoice.then((built) => built.dispose()).catch(() => undefined)
      : Promise.resolve();
    const currentEars = ears;
    ears = null;
    const earsClosed = currentEars
      ? hearingTurn.then(() => currentEars.rest()).catch(() => undefined)
      : Promise.resolve();
    return { voiceClosed, earsClosed };
  }

  function getDuplexVoiceStatus(): DuplexVoiceStatusView {
    return duplexCoordinator.getStatus();
  }

  async function configureDuplexVoice(
    patch: DuplexVoiceConfigureRequest,
  ): Promise<DuplexVoiceStatusView> {
    const next = duplexCoordinator.configure(patch);
    await deps.config.update({
      voice: {
        ...deps.config.value.voice,
        duplexVoice: {
          enabled: next.enabled,
          bargeIn: next.bargeInEnabled,
          speechEndpointUrl: next.speechEndpointUrl,
          hibikiMimiByoOptIn: next.hibikiMimiByoOptIn,
          noisyRoomAutoFallback: next.noisyRoomAutoFallback,
          preferredTalkerMode: next.preferredTalkerMode,
        },
      },
    });
    return duplexCoordinator.getStatus();
  }

  async function probeDuplexSpeechEndpoint(
    endpointUrl?: string,
  ): Promise<DuplexVoiceProbeResult> {
    return duplexCoordinator.probeSpeechEndpoint(endpointUrl);
  }

  function resolveDuplexTask(req: DuplexTaskResolveRequest): DuplexTaskResolveResult {
    return duplexCoordinator.resolveTask(req);
  }

  function buildRpcHandlers(): Record<string, DaemonRpcHandler> {
    return {
      "voice.status": () => voiceStatus(),
      "voice.utteranceBus.status": () => getUtteranceBus().getTelemetry(),
      "voice.duplex.status": () => getDuplexVoiceStatus(),
      "voice.duplex.configure": async (params) => {
        if (deps.isScreenLocked?.() === true) {
          throw new Error("Vault is locked; unlock before changing Full-Duplex Thinker-Talker Voice settings.");
        }
        const patch: DuplexVoiceConfigureRequest = {};
        if (typeof params["enabled"] === "boolean") patch.enabled = params["enabled"];
        if (typeof params["bargeIn"] === "boolean") patch.bargeIn = params["bargeIn"];
        if (typeof params["speechEndpointUrl"] === "string") {
          patch.speechEndpointUrl = params["speechEndpointUrl"].trim().slice(0, 240);
        }
        if (typeof params["hibikiMimiByoOptIn"] === "boolean") {
          patch.hibikiMimiByoOptIn = params["hibikiMimiByoOptIn"];
        }
        if (typeof params["noisyRoomAutoFallback"] === "boolean") {
          patch.noisyRoomAutoFallback = params["noisyRoomAutoFallback"];
        }
        if (
          params["preferredTalkerMode"] === "auto" ||
          params["preferredTalkerMode"] === "http-audio-speech" ||
          params["preferredTalkerMode"] === "apache2-pcm-cascade"
        ) {
          patch.preferredTalkerMode = params["preferredTalkerMode"];
        }
        return configureDuplexVoice(patch);
      },
      "voice.duplex.probe": async (params) => {
        if (deps.isScreenLocked?.() === true) {
          throw new Error("Vault is locked; unlock before probing /v1/audio/speech endpoints.");
        }
        const endpointUrl =
          typeof params["endpointUrl"] === "string"
            ? params["endpointUrl"].trim().slice(0, 240)
            : undefined;
        return probeDuplexSpeechEndpoint(endpointUrl);
      },
      "voice.duplex.taskResolve": (params) => {
        if (deps.isScreenLocked?.() === true) {
          throw new Error("Vault is locked; unlock before invoking voice.duplex.taskResolve.");
        }
        const rawAction = params["action"];
        const action =
          rawAction === "cancel" || rawAction === "supersede" || rawAction === "keep_reflex"
            ? rawAction
            : "keep_reflex";
        const reason =
          typeof params["reason"] === "string" ? params["reason"].trim().slice(0, 160) : undefined;
        const supersedeReflex = params["supersedeReflex"] === true;
        return resolveDuplexTask({ action, reason, supersedeReflex });
      },
      "voice.say": async (params, ctx) => {
        const unknown = Object.keys(params).filter((key) => !VOICE_SAY_PARAMS.includes(key));
        if (unknown.length > 0) {
          throw new Error(
            `voice.say takes "text", "voice" and "language" only (not ${unknown.map((key) => `"${key.slice(0, 40)}"`).join(", ")}).`,
          );
        }
        const { text, voice: voiceName, language } = params;
        if (typeof text !== "string") throw new Error('voice.say requires "text".');
        if (voiceName !== undefined && typeof voiceName !== "string") {
          throw new Error('voice.say: "voice" must be the name of one of her voices.');
        }
        if (language !== undefined && typeof language !== "string") {
          throw new Error('voice.say: "language" must be a language code such as "en".');
        }
        if (voiceMuteState.voice) {
          return {
            muted: true,
            text,
            sampleRate: 24_000,
            channels: 1,
            width: 2,
            bytes: 0,
            durationMs: 0,
            voice: voiceName ?? deps.config.value.voice.name,
          };
        }
        const spoken = await speak({
          text,
          voice: voiceName,
          language,
          maxAudioBytes: VOICE_SAY_MAX_AUDIO_BYTES,
          onPart: (samples) => {
            const pcm = floatToPcm16le(samples);
            for (let from = 0; from < pcm.length; from += VOICE_SAY_PIECE_BYTES) {
              ctx.emitEvent("voice.audio", {
                pcm16le: pcm.subarray(from, from + VOICE_SAY_PIECE_BYTES).toString("base64"),
              });
            }
          },
        });
        return {
          sampleRate: spoken.sampleRate,
          channels: 1,
          width: 2,
          bytes: spoken.samples.length * 2,
          durationMs: Math.round((spoken.samples.length / spoken.sampleRate) * 1000),
          voice: spoken.voice,
        };
      },
      "sentinel.status": () => tier1Sentinel()?.snapshot() ?? null,
      "sentinel.reflexiveAbort": (params) => {
        const sentinel = tier1Sentinel();
        if (!sentinel) throw new Error("Tier-1 SentinelPlane is not initialized.");
        const reason = typeof params["reason"] === "string" ? params["reason"] : "rpc_abort";
        const scrubAudio = params["scrubAudio"] === true;
        return sentinel.triggerReflexiveAbort(reason, { scrubAudio });
      },
      "sentinel.scrubAudio": (params) => {
        const sentinel = tier1Sentinel();
        if (!sentinel) throw new Error("Tier-1 SentinelPlane is not initialized.");
        const reason = typeof params["reason"] === "string" ? params["reason"] : "rpc_audio_scrub";
        return sentinel.scrubAudioRingBuffer(reason);
      },
      "sentinel.triage": async (params) => {
        const sentinel = tier1Sentinel();
        if (!sentinel) throw new Error("Tier-1 SentinelPlane is not initialized.");
        const text = typeof params["text"] === "string" ? params["text"] : "";
        return sentinel.triage({
          text,
          isVoiceUtterance: params["isVoiceUtterance"] === true,
          gameModeActive: (deps.getGameWatch()?.current()?.game ?? null) !== null,
          screenLocked: deps.isScreenLocked?.() === true,
        });
      },
      "voice.fastCommand": async (params, ctx) => {
        const utterance = typeof params["utterance"] === "string" ? params["utterance"] : "";
        if (!utterance.trim()) throw new Error('voice.fastCommand requires "utterance".');
        const eosAtMs = typeof params["eosAtMs"] === "number" ? params["eosAtMs"] : undefined;
        const dryRun = params["dryRun"] === true;
        const result = await handleFastVoiceUtterance(utterance, {
          eosAtMs,
          dryRun,
          source: "voice",
          onAudioFrame: (frame) => {
            ctx.emitEvent("voice.audio", {
              earcon: frame.earcon,
              sampleRate: frame.sampleRate,
              channels: frame.channels,
              pcm16le: frame.pcm16le.toString("base64"),
            });
          },
        });
        if (!result.matched) return { matched: false };
        return {
          matched: true,
          ok: result.ok,
          commandKind: result.commandKind,
          reply: result.reply,
          earcon: result.earcon,
          telemetry: result.telemetry,
          ...(result.dryRun ? { dryRun: true } : {}),
        };
      },
      // An attached desktop carried out a fast command itself (a stop is the desktop's, and on a
      // locked PC or with an approval waiting it reaches no other route here): the memory drops
      // what it held, as it does for a command carried out here. A preview changes nothing.
      "voice.clearFollowUps": () => {
        if (deps.getBrain()?.isDryRunMode() !== true) deps.getFastFollowUps()?.clear();
        return { ok: true };
      },
      "voice.audioRuntimeStatus": () => {
        hydrateAudioRuntimeFromConfig();
        return audioRuntimeManager.snapshot();
      },
    };
  }

  return {
    open: () => {
      voiceOpen = true;
      tier1Sentinel()?.registerAbortHook("voice-audio-reflex", (reason) => {
        if (inReflexiveAbort) return;
        if (isPauseOnlySentinelAbortReason(reason)) {
          // Pause-only barge-in must never destroy paused speech or interrupt active Brain work.
          return;
        }
        const speechOnly = isSpeechOnlySentinelAbortReason(reason);
        inReflexiveAbort = true;
        try {
          deps.onVoiceStopSpeaking?.({
            preserveActiveTurn: speechOnly,
            suppressBargeIn: true,
          });
          interruptDaemonAudioOnly();
          if (!speechOnly) {
            deps.getBrain()?.interrupt();
          }
        } finally {
          inReflexiveAbort = false;
        }
      });
    },
    interruptSpeaking,
    beginClose,
    getFastVoiceTelemetry: () => [...fastVoiceTelemetry],
    getUtteranceBus,
    forgetSpoken: () => utteranceBus?.forgetTurns(),
    getUtteranceBusTelemetry: () => getUtteranceBus().getTelemetry(),
    getVoiceMuteState: () => ({ ...voiceMuteState }),
    setVoiceMuteState,
    speak,
    voiceStatus,
    speechVoices,
    handleFastVoiceUtterance,
    hearSpeech,
    canHearSpeech,
    getDuplexCoordinator: () => duplexCoordinator,
    getDuplexVoiceStatus,
    configureDuplexVoice,
    probeDuplexSpeechEndpoint,
    resolveDuplexTask,
    buildRpcHandlers,
    repair,
  };
}
