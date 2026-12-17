import { join } from "node:path";
import { performance } from "node:perf_hooks";
import type { DesktopApp } from "../../core/apps.ts";
import type { Brain } from "../../core/brain.ts";
import type { ConfigStore } from "../../core/config.ts";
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
import {
  ReceiptBoundUtteranceBus,
  registerFastVoiceVerifiedReceipts,
  type UtteranceBusTelemetrySnapshot,
} from "../../core/receiptUtteranceBus.ts";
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
import { floatToPcm16le } from "../../core/voice/pcm16.ts";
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
  getMissionInbox: () => MissionInboxStore | null;
  getGameWatch: () => GameWatch | null;
  getResourceGovernor?: () => ResourceGovernor | null;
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
      onAudioFrame?: (frame: FastVoiceAudioFrame) => void;
      listApps?: () => Promise<DesktopApp[]>;
      openApp?: (id: string) => Promise<DesktopApp>;
    },
  ): Promise<FastVoiceCommandResult>;
  hearSpeech(pcm: Buffer, format: HeardAudioFormat): Promise<{ text: string }>;
  canHearSpeech(): boolean;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

export function createVoiceAudioHandlers(deps: VoiceAudioHandlerDeps): VoiceAudioController {
  let voice: Promise<DaemonVoice> | null = null;
  let voiceOpen = false;
  let ears: HearingTranscriber | null = null;
  let hearingTurn: Promise<unknown> = Promise.resolve();
  let waitingToBeHeard = 0;
  const voiceMuteState: { mic: boolean; voice: boolean } = { mic: false, voice: false };
  const fastVoiceTelemetry: FastVoiceLatencyTelemetry[] = [];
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
      building.catch(() => {
        if (voice === building) voice = null;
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
    const builtVoice = await herVoice();
    const trimmed = request.text.trim();
    // Preserve DaemonVoice validation error codes for empty/whitespace or over-length payloads.
    if (trimmed.length === 0 || request.text.length > 2_000) {
      return builtVoice.speak(request);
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
        firstAudioOutAtMs: performance.now(),
      });
      if (!decision.emitted || !decision.text) {
        return {
          samples: new Float32Array(0),
          sampleRate: 24_000,
          voice: request.voice ?? deps.config.value.voice.name,
        };
      }
      return await builtVoice.speak({ ...request, text: decision.text });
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
      isScreenLocked: () => deps.isScreenLocked?.() === true,
      ...(deps.setHandsOff ? { setHandsOff: (enabled) => deps.setHandsOff?.(enabled) } : {}),
      ...(options.deviceName ? { deviceName: options.deviceName } : {}),
      timers: deps.getFastVoiceTimers(),
      missionInbox: deps.getMissionInbox(),
      gameWatch: deps.getGameWatch(),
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
        firstAudioOutAtMs: performance.now(),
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
      return builtEars.transcribe(samples);
    });
    hearingTurn = heard.catch(() => undefined);
    try {
      return { text: await heard };
    } finally {
      waitingToBeHeard -= 1;
    }
  }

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
    utteranceBus?.dispose();
    utteranceBus = null;
    boundBusSentinel = null;
    const sentinel = tier1Sentinel();
    sentinel?.unregisterAbortHook("voice-audio-reflex");
    sentinel?.scrubAudioRingBuffer("daemon_close");
    const currentVoice = voice;
    voice = null;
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

  function buildRpcHandlers(): Record<string, DaemonRpcHandler> {
    return {
      "voice.status": () => voiceStatus(),
      "voice.utteranceBus.status": () => getUtteranceBus().getTelemetry(),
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
        });
        const pcm = floatToPcm16le(spoken.samples);
        for (let from = 0; from < pcm.length; from += VOICE_SAY_PIECE_BYTES) {
          ctx.emitEvent("voice.audio", {
            pcm16le: pcm.subarray(from, from + VOICE_SAY_PIECE_BYTES).toString("base64"),
          });
        }
        return {
          sampleRate: spoken.sampleRate,
          channels: 1,
          width: 2,
          bytes: pcm.length,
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
    getUtteranceBusTelemetry: () => getUtteranceBus().getTelemetry(),
    getVoiceMuteState: () => ({ ...voiceMuteState }),
    setVoiceMuteState,
    speak,
    voiceStatus,
    speechVoices,
    handleFastVoiceUtterance,
    hearSpeech,
    canHearSpeech,
    buildRpcHandlers,
  };
}
