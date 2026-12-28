import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { app } from "electron";
import type { Config } from "../../core/config.ts";
import {
  isHelperModelNotDownloaded,
  type HelperModelKey,
  type MayDownloadHelper,
} from "../../core/helperModels.ts";
import { LANGUAGES } from "../../core/languages.ts";
import { scrubAudioBuffer } from "../../core/omniAudioInput.ts";
import { modelsDir, resolveBundledRoot, voiceEnvPython } from "../../core/paths.ts";
import type { ResourceGovernor } from "../../core/resourceGovernor.ts";
import type {
  BargeInController,
  BargeInEvent,
  NlmsEchoCanceller,
} from "../../core/voice/aec.ts";
import { Aec3EchoCanceller, PolyphaseFirDecimator } from "../../core/voice/aec3.ts";
import type { ProsodyHints, VoiceBackend } from "../../core/voice/backend.ts";
import { Qwen3StreamingTtsBackend } from "../../core/voice/experimentalMultilingualVoice.ts";
import type { UserVocalTone } from "../../core/voice/expressiveAudio.ts";
import {
  detectCachedLocalQwen3Tts,
  ExpressiveGpuTtsBackend,
  type StreamingTtsTierSelectionOptions,
} from "../../core/voice/expressiveGpuTts.ts";
import { FullVoice } from "../../core/voice/fullVoice.ts";
import {
  Listener,
  MoonshineV2StreamingGate,
  SmartTurnV3EndpointDetector,
  type ListenerUtteranceAudioStats,
  type MoonshineStreamingEvent,
} from "../../core/voice/listener.ts";
import { OnnxVoice } from "../../core/voice/onnxVoice.ts";
import { createSmartTurnV3OnnxSessionLoader } from "../../core/voice/smartTurnOnnx.ts";
import type { SelfEchoDetector } from "../../core/voice/selfEcho.ts";
import type { SelfEcho } from "../../core/voice/selfEchoWords.ts";
import { Speaker, type SpeakerAudioOnsetEvent } from "../../core/voice/speaker.ts";
import {
  SpeculativeReadOnlyPrefetcher,
  StreamingVoiceCascade,
} from "../../core/voice/streamingVoiceCascade.ts";
import type { HoldListenerState, VoiceEvent, VoiceHoldRelease } from "../../shared/ipc.ts";
import type {
  BargeInSnapshot,
  StreamingVoiceRuntimeConfig,
  VoiceControllerDeps,
} from "../voiceControl.ts";
import {
  FILLER_ABORT_CROSSFADE_MS,
  PlaybackReferenceRing,
  REF_SAMPLE_RATE,
  type VoiceMicroFillerCache,
} from "./microFillerCache.ts";
import type { UtteranceRoute } from "./utteranceRouter.ts";

export interface VoiceBuilderContext {
  deps: VoiceControllerDeps;
  mayDownloadHelper: MayDownloadHelper;
  fillerCache: VoiceMicroFillerCache;
  selfEcho: SelfEcho;
  selfEchoDetector: SelfEchoDetector;
  bargeIn: BargeInController;
  legacyAec: NlmsEchoCanceller | null;
  legacyRefRing: PlaybackReferenceRing | null;
  nowMs: () => number;
  busNowMs: () => number;
  isVoiceMuted: () => boolean;
  onSpeakerAudioOnset: (event: SpeakerAudioOnsetEvent) => void;
  builtInVoiceFor: (voice: Config["voice"]) => string;
  resolveResourceGovernor: () => ResourceGovernor | null;
  isGameModeActive: () => boolean;
  resolveCoResidentBrainParamsB: () => number | undefined;
  currentProsody: () => ProsodyHints;
  getLastUserVocalTone: () => UserVocalTone;
  noteVoiceOk: () => void;
  noteHearingOk: () => void;
  cancelVoicedActivityFiller: () => void;
  setHasEmittedAudioForTurn: (on: boolean) => void;
  getActiveFillerEndMs: () => number;
  setActiveFillerEndMs: (ms: number) => void;
  sendVoice: (event: VoiceEvent) => void;
  setLastBargeInSnapshot: (snap: BargeInSnapshot | null) => void;
  isTrackTts: () => boolean;
  tellVoiceNeedsDownload: (keys: readonly HelperModelKey[]) => void;
  noteRepairError: (kind: "voice-error" | "hearing-error", error: unknown) => void;
  resolveStreamingConfig: () => StreamingVoiceRuntimeConfig;
  handleStreamingPartial: (ev: MoonshineStreamingEvent) => void;
  resolveStreamingTtsTierOptions: () => StreamingTtsTierSelectionOptions;
  triggerSpeechInterruption: (bargeEvent?: BargeInEvent) => void;
  isListening: () => boolean;
  captureSpatialForTurn: () => Promise<unknown>;
  clearCalledTimer: () => void;
  reportListener: (state: HoldListenerState) => void;
  setPendingVadTrimmedAudio: (audio: Float32Array | null) => void;
  getPendingVadTrimmedAudio: () => Float32Array | null;
  handleUtterance: (
    text: string,
    sttMs?: number,
    audioStats?: ListenerUtteranceAudioStats,
    speechEndAt?: number,
    speechStartAt?: number,
  ) => Promise<UtteranceRoute>;
  decrementRoutingUtterances: () => void;
  getRoutingUtterances: () => number;
  afterRouting: (route: UtteranceRoute) => void;
  isCalledWait: () => boolean;
  heldNow: () => boolean;
  startCalledTimer: () => void;
  release: (how: VoiceHoldRelease) => void;
  incrementNoWordResumes: () => number;
  stopSpeaking: (options?: {
    preserveActiveTurn?: boolean;
    suppressBargeIn?: boolean;
    bargeInReason?: string;
  }) => void;
  resumeSpeaking: () => void;
  getListener: () => Listener | null;
  isRebuildingVoice: () => boolean;
  getPreviousStreamingCascade: () => StreamingVoiceCascade | null;
  getPreviousPrefetcher: () => SpeculativeReadOnlyPrefetcher | null;
  getPreviousAec3: () => Aec3EchoCanceller | null;
  getPreviousAec3RefRing: () => PlaybackReferenceRing | null;
  getPreviousDecimator: () => PolyphaseFirDecimator | null;
  wrapVoiceBackend?: (backend: VoiceBackend) => VoiceBackend;
}

export interface BuiltVoiceStack {
  designedVoices: string[];
  /** Whether a designed voice would speak if it were chosen: its program and its model are here. */
  fullVoiceReady: boolean;
  voiceBackend: VoiceBackend;
  speaker: Speaker;
  listener: Listener;
  endpointDetector: SmartTurnV3EndpointDetector;
  streamingCascade: StreamingVoiceCascade | null;
  prefetcher: SpeculativeReadOnlyPrefetcher | null;
  aec3: Aec3EchoCanceller | null;
  aec3RefRing: PlaybackReferenceRing | null;
  decimator: PolyphaseFirDecimator | null;
  streamingAsrGate: MoonshineV2StreamingGate | null;
}

export async function buildDesktopVoiceStack(ctx: VoiceBuilderContext): Promise<BuiltVoiceStack> {
  const { deps, mayDownloadHelper, fillerCache, selfEcho, selfEchoDetector, bargeIn } = ctx;
  const { voice, language } = deps.config.value;
  const bundledRoot = resolveBundledRoot(app.getAppPath());
  const cacheDir = join(modelsDir(), "speech");
  const voiceDir = join(bundledRoot, "assets", "voice");
  let designedVoices: string[];
  try {
    designedVoices = (await readdir(voiceDir))
      .filter((name) => name.endsWith(".wav"))
      .map((name) => name.slice(0, -".wav".length))
      .sort();
  } catch {
    designedVoices = [];
  }
  const design = designedVoices.includes(voice.design) ? voice.design : designedVoices[0];
  const full = design
    ? {
        python: voiceEnvPython(),
        serverScript: join(bundledRoot, "voice-server", "server.py"),
        referenceAudio: join(voiceDir, `${design}.wav`),
        referenceText: join(voiceDir, `${design}.txt`),
        modelCache: join(modelsDir(), "voice-hf"),
        idleStopMs: deps.config.value.idleUnloadMinutes * 60_000,
      }
    : null;
  const programReady = full !== null && (await FullVoice.isSetUp(full));
  const useLegacyPython =
    full !== null &&
    programReady &&
    voice.engine === "full" &&
    process.env["ASTRA_NAVI_LEGACY_PYTHON_VOICE"] === "1";
  const qwenTtsUrl = process.env["ASTRA_NAVI_QWEN3_TTS_URL"]?.trim();
  const cachedLocalQwen3 = detectCachedLocalQwen3Tts(modelsDir());
  const fullVoiceReady =
    designedVoices.length > 0 &&
    (Boolean(qwenTtsUrl) ||
      (programReady &&
        (cachedLocalQwen3.found || process.env["ASTRA_NAVI_LEGACY_PYTHON_VOICE"] === "1")));
  const createLocalCachedQwen3Backend = (): FullVoice | null => {
    if (!full || !programReady || !cachedLocalQwen3.found) return null;
    return new FullVoice({
      ...full,
      ...(cachedLocalQwen3.modelDir ? { modelDir: cachedLocalQwen3.modelDir } : {}),
      mayDownload: mayDownloadHelper,
      resourceGovernor: ctx.resolveResourceGovernor() ?? undefined,
    });
  };
  const createOnnxFallback = (): OnnxVoice =>
    new OnnxVoice({
      cacheDir,
      voice: ctx.builtInVoiceFor(voice),
      speed: voice.speed,
      mayDownload: mayDownloadHelper,
      resourceGovernor: ctx.resolveResourceGovernor,
    });
  const configExpressive = voice.expressiveGpuTts;
  const effectiveExpressiveGetter =
    deps.expressiveGpuTtsConfig ??
    (configExpressive?.enabled ? () => deps.config.value.voice.expressiveGpuTts : undefined);
  const useCachedLocalQwen3FullVoice =
    !useLegacyPython &&
    !qwenTtsUrl &&
    !effectiveExpressiveGetter &&
    voice.engine === "full" &&
    full !== null &&
    programReady &&
    cachedLocalQwen3.found;
  const voiceBackend: VoiceBackend = deps.createBackendOverride
    ? deps.createBackendOverride()
    : useLegacyPython
      ? new FullVoice({
          ...full,
          ...(cachedLocalQwen3.modelDir ? { modelDir: cachedLocalQwen3.modelDir } : {}),
          mayDownload: mayDownloadHelper,
          resourceGovernor: ctx.resolveResourceGovernor() ?? undefined,
        })
      : qwenTtsUrl && voice.engine === "full"
        ? new Qwen3StreamingTtsBackend({
            endpointUrl: qwenTtsUrl,
            speaker: voice.design || voice.name,
            yieldFallbackBackend: createOnnxFallback(),
          })
        : effectiveExpressiveGetter
          ? new ExpressiveGpuTtsBackend({
              config: effectiveExpressiveGetter,
              fallbackBackend: createOnnxFallback(),
              localGpuBackend: createLocalCachedQwen3Backend(),
              resourceGovernor: ctx.resolveResourceGovernor,
              getFreeVramBytes: deps.getFreeVramBytes,
              isGameModeActive: () => ctx.isGameModeActive() || deps.isGameModeActive?.() === true,
              isOffline: deps.isOffline,
              isHandsOff: () =>
                deps.config.value.handsOff === true || deps.isScreenLocked?.() === true,
              getCoResidentBrainParamsB: ctx.resolveCoResidentBrainParamsB,
              authToken: deps.expressiveAuthToken,
              onStatusChange: deps.onExpressiveTtsStatusChange,
            })
          : useCachedLocalQwen3FullVoice
            ? new ExpressiveGpuTtsBackend({
                config: {
                  enabled: true,
                  userConsented: true,
                  mode: "local-gpu",
                  engine: "qwen3-tts",
                  endpointUrl: "local-cached",
                  model: "qwen3-tts-0.6b",
                  voice: voice.design || voice.name || "astra",
                  minVramGb: 16,
                  minFreeVramGb: 2.0,
                },
                fallbackBackend: createOnnxFallback(),
                localGpuBackend: createLocalCachedQwen3Backend(),
                resourceGovernor: ctx.resolveResourceGovernor,
                getFreeVramBytes: deps.getFreeVramBytes,
                isGameModeActive: () =>
                  ctx.isGameModeActive() || deps.isGameModeActive?.() === true,
                isOffline: deps.isOffline,
                isHandsOff: () =>
                  deps.config.value.handsOff === true || deps.isScreenLocked?.() === true,
                getCoResidentBrainParamsB: ctx.resolveCoResidentBrainParamsB,
                onStatusChange: deps.onExpressiveTtsStatusChange,
              })
            : createOnnxFallback();

  fillerCache.refreshCharacter({
    language,
    userAddress: deps.config.value.character?.userAddress,
    displayName: deps.config.value.character?.displayName,
  });

  // Tear down any previous streaming cascade resources cleanly on rebuild.
  await ctx.getPreviousStreamingCascade()?.dispose().catch(() => undefined);
  ctx.getPreviousPrefetcher()?.dispose();
  ctx.getPreviousAec3()?.reset();
  ctx.getPreviousAec3RefRing()?.clear();
  ctx.getPreviousDecimator()?.reset();

  let activeStreamingCascade: StreamingVoiceCascade | null = null;
  let activePrefetcher: SpeculativeReadOnlyPrefetcher | null = null;
  let activeAec3: Aec3EchoCanceller | null = null;
  let activeAec3RefRing: PlaybackReferenceRing | null = null;
  let activeDecimator: PolyphaseFirDecimator | null = null;

  const speakerBackend = ctx.wrapVoiceBackend ? ctx.wrapVoiceBackend(voiceBackend) : voiceBackend;
  const speaker = new Speaker({
    backend: speakerBackend,
    language,
    firstClauseFlush: true,
    getProsody: ctx.currentProsody,
    getCompanionState: deps.companionState,
    getUserVocalTone: ctx.getLastUserVocalTone,
    vocabulary: () => deps.config.value.voice.vocabulary,
    audioOnsetNowMs: ctx.busNowMs,
    onAudio: (samples, sampleRate, meta) => {
      ctx.noteVoiceOk();
      ctx.cancelVoicedActivityFiller();
      ctx.setHasEmittedAudioForTurn(true);
      if (ctx.getActiveFillerEndMs() > 0 && ctx.nowMs() < ctx.getActiveFillerEndMs()) {
        ctx.setActiveFillerEndMs(0);
        ctx.sendVoice({ type: "stop", fadeOutMs: FILLER_ABORT_CROSSFADE_MS });
      } else {
        ctx.setActiveFillerEndMs(0);
      }
      const durationMs = (samples.length / Math.max(1, sampleRate)) * 1000;
      selfEchoDetector.pushPlaybackReference(samples, sampleRate);
      if (meta?.text) {
        selfEchoDetector.recordSpokenText(meta.text, ctx.nowMs(), meta.chunkId, meta.sayText);
      }
      ctx.legacyRefRing?.push(samples, sampleRate);
      if (meta?.chunkId !== undefined && meta.text) {
        selfEcho.noteSent(meta.chunkId, meta.text, durationMs, {
          ...(meta.outsideText ? { outsideText: true } : {}),
          ...(meta.sayText ? { alsoSaid: meta.sayText } : {}),
        });
      }
      activeAec3RefRing?.push(samples, sampleRate);
      if (activeStreamingCascade) {
        activeStreamingCascade.pushPlaybackReference(samples, sampleRate, {
          skipSelfEcho: true,
        });
      }
      if (meta?.text) {
        bargeIn.enqueueSpeaking({
          chunkId: meta.chunkId,
          text: meta.text,
          durationMs,
          gapMs: meta.isStreamingChunk ? 15 : 120,
        });
      }
      ctx.sendVoice({
        type: "audio",
        samples,
        sampleRate,
        ...(meta?.visemes ? { visemes: meta.visemes } : {}),
        ...(meta?.cues ? { cues: meta.cues } : {}),
        ...(meta?.text ? { text: meta.text } : {}),
        ...(meta?.chunkId !== undefined ? { chunkId: meta.chunkId } : {}),
        ...(meta?.isStreamingChunk ? { streaming: true } : {}),
        ...(meta?.gainScale !== undefined ? { gainScale: meta.gainScale } : {}),
      });
    },
    onFirstAudioFrame: (event) => {
      if (!ctx.isVoiceMuted()) {
        ctx.onSpeakerAudioOnset(event);
      }
    },
    onAudioPlaybackStart: (event) => {
      if (!ctx.isVoiceMuted()) {
        ctx.onSpeakerAudioOnset(event);
      }
    },
    onBargeIn: (report) => {
      ctx.setLastBargeInSnapshot({
        ...report,
        atMs: Date.now(),
      });
    },
    onUnspoken: (reply) => ctx.sendVoice({ type: "unspoken", reply }),
    onSynthesized: (ms) => {
      if (ctx.isTrackTts()) deps.onTtsMs?.(ms);
    },
    onError: (message, error) => {
      if (isHelperModelNotDownloaded(error)) ctx.tellVoiceNeedsDownload(error.keys);
      else ctx.sendVoice({ type: "error", message: `She could not speak: ${message}` });
      ctx.noteRepairError("voice-error", error);
    },
  });

  const recogniseLang = LANGUAGES[language].recognise;
  const smartTurnLoader = createSmartTurnV3OnnxSessionLoader({ cacheDir });
  const smartTurnCompleteThreshold = voice.smartTurnThreshold ?? 0.65;
  const smartTurnHoldNod = voice.smartTurnHoldNod !== false;
  const activeEndpointDetector =
    deps.endpointDetector ??
    new SmartTurnV3EndpointDetector({
      optInOnnx: true,
      loadOnnxSession: smartTurnLoader,
      completeThreshold: smartTurnCompleteThreshold,
      holdNodEnabled: smartTurnHoldNod,
      resourceGovernor: ctx.resolveResourceGovernor,
    });

  const streamCfg = ctx.resolveStreamingConfig();
  if (streamCfg.enabled) {
    const inputRate = streamCfg.inputSampleRate ?? REF_SAMPLE_RATE;
    if (inputRate > REF_SAMPLE_RATE && inputRate % REF_SAMPLE_RATE === 0) {
      activeDecimator = new PolyphaseFirDecimator({
        inputSampleRate: inputRate,
        outputSampleRate: REF_SAMPLE_RATE,
      });
    }
    if (streamCfg.softwareAec3 !== false) {
      activeAec3 = new Aec3EchoCanceller({
        sampleRate: REF_SAMPLE_RATE,
        blockSize: 128,
        numPartitions: 16,
        enableRes: true,
        ...(deps.aec3Options ?? {}),
      });
      activeAec3RefRing = new PlaybackReferenceRing();
    }
    if (streamCfg.speculativePrefetch !== false) {
      activePrefetcher = new SpeculativeReadOnlyPrefetcher({
        executors: deps.speculativePrefetchExecutors,
      });
      activePrefetcher.setHandsOff(
        deps.config.value.handsOff === true || deps.isScreenLocked?.() === true,
      );
    }
  }

  let earsRef: Listener | null = null;
  const activeStreamingAsrGate =
    deps.streamingAsrGate ??
    (streamCfg.enabled && streamCfg.moonshineStreaming !== false && recogniseLang === null
      ? new MoonshineV2StreamingGate({
          tier: "small",
          hopMs: 160,
          stabilityWindow: 2,
          resourceGovernor: ctx.resolveResourceGovernor,
          decodeWindow:
            deps.streamingDecodeWindow ??
            ((audio16k) => earsRef?.transcribeWindowIfLoaded(audio16k) ?? Promise.resolve("")),
          onPartial: (partialEvent) => ctx.handleStreamingPartial(partialEvent),
        })
      : null);

  if (streamCfg.enabled) {
    activeStreamingCascade = new StreamingVoiceCascade({
      inputSampleRate: streamCfg.inputSampleRate ?? REF_SAMPLE_RATE,
      aec3Options: deps.aec3Options,
      selfEcho: selfEchoDetector,
      moonshine: {
        tier: "small",
        hopMs: 160,
        stabilityWindow: 1,
        resourceGovernor: ctx.resolveResourceGovernor,
        decodeWindow:
          deps.streamingDecodeWindow ??
          ((audio16k) => earsRef?.transcribeWindowIfLoaded(audio16k) ?? Promise.resolve("")),
      },
      smartTurn: {
        optInOnnx: true,
        loadOnnxSession: smartTurnLoader,
        completeThreshold: smartTurnCompleteThreshold,
        holdNodEnabled: smartTurnHoldNod,
        resourceGovernor: ctx.resolveResourceGovernor,
      },
      holdNodEnabled: smartTurnHoldNod,
      prefetcher: {
        executors: deps.speculativePrefetchExecutors,
      },
      ttsBackend: voiceBackend ?? undefined,
      language,
      ttsTierOptions: ctx.resolveStreamingTtsTierOptions(),
      onBargeIn: () => ctx.triggerSpeechInterruption(),
      onHoldHesitation: (ev) => {
        ctx.sendVoice({
          type: "hold-nod",
          silenceMs: ev.silenceMs,
          probability: ev.completenessProbability,
          amplitude: ev.cue.amplitude,
        });
      },
      nowMs: ctx.nowMs,
    });
    activeStreamingCascade.setHandsOff(deps.config.value.handsOff === true);
    activeStreamingCascade.setLocked(deps.isScreenLocked?.() === true);
  }

  const ears: Listener = new Listener({
    cacheDir,
    mayDownload: mayDownloadHelper,
    language: recogniseLang,
    resourceGovernor: ctx.resolveResourceGovernor,
    endpointDetector: activeEndpointDetector,
    ...(activeStreamingAsrGate ? { streamingAsrGate: activeStreamingAsrGate } : {}),
    ...(ctx.legacyAec && ctx.legacyRefRing
      ? {
          aec: ctx.legacyAec,
          getRefFrame: ((ring) => (sampleCount: number) => ring.pull(sampleCount))(ctx.legacyRefRing),
        }
      : {}),
    bargeIn,
    selfEcho: selfEchoDetector,
    onBargeIn: (event) => {
      if (!ctx.isListening()) return;
      void ctx.captureSpatialForTurn();
      ctx.triggerSpeechInterruption(event);
    },
    onHoldHesitation: (ev) => {
      if (!ctx.isListening()) return;
      ctx.sendVoice({
        type: "hold-nod",
        silenceMs: ev.silenceMs,
        probability: ev.completenessProbability,
        amplitude: ev.cue.amplitude,
      });
    },
    onState: (state) => {
      if (ctx.isListening()) ctx.sendVoice({ type: "state", state });
      if (state === "hearing") ctx.clearCalledTimer();
      if (state === "hearing" || state === "transcribing") ctx.reportListener("busy");
    },
    onSpeechStart: () => {
      ctx.setPendingVadTrimmedAudio(null);
      ctx.clearCalledTimer();
      void ctx.captureSpatialForTurn();
      ctx.triggerSpeechInterruption();
      ctx.reportListener("busy");
    },
    onUtteranceAudio: async (audio) => {
      const prev = ctx.getPendingVadTrimmedAudio();
      if (prev) scrubAudioBuffer(prev);
      ctx.setPendingVadTrimmedAudio(audio.slice());
      return false;
    },
    onUtterance: (text, sttMs, _speaker, audioStats, meta) => {
      ctx.noteHearingOk();
      void ctx
        .handleUtterance(text, sttMs, audioStats, meta?.speechEndAt, meta?.speechStartAt)
        .then(
          (route) => {
            ctx.decrementRoutingUtterances();
            ctx.afterRouting(route);
          },
          (error: unknown) => {
            ctx.decrementRoutingUtterances();
            ctx.reportListener("idle");
            console.error("[voice] routing failed:", error);
          },
        );
    },
    onEndedWithoutWords: () => {
      if (ctx.isCalledWait()) {
        ctx.reportListener("called");
        if (!ctx.heldNow()) ctx.startCalledTimer();
        return;
      }
      const routing = ctx.getRoutingUtterances() > 0;
      if (!routing) ctx.release("no-words");
      if (speaker.paused) {
        const resumes = ctx.incrementNoWordResumes();
        ctx.setLastBargeInSnapshot(null);
        if (resumes >= 2) {
          ctx.stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true });
        } else {
          ctx.resumeSpeaking();
        }
      }
      if (!routing) ctx.reportListener("idle");
    },
    onError: (message, error) => {
      if (speaker.paused) ctx.stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true });
      ctx.sendVoice({ type: "error", message: `Listening failed: ${message}` });
      if (ctx.getListener() === ears && !ctx.isRebuildingVoice()) {
        ctx.noteRepairError("hearing-error", error ?? new Error(message));
      }
      if (ctx.getRoutingUtterances() === 0) ctx.reportListener("idle");
    },
  });
  earsRef = ears;

  return {
    designedVoices,
    fullVoiceReady,
    voiceBackend,
    speaker,
    listener: ears,
    endpointDetector: activeEndpointDetector,
    streamingCascade: activeStreamingCascade,
    prefetcher: activePrefetcher,
    aec3: activeAec3,
    aec3RefRing: activeAec3RefRing,
    decimator: activeDecimator,
    streamingAsrGate: activeStreamingAsrGate,
  };
}
