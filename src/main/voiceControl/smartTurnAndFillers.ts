import { join } from "node:path";
import type { ConfigStore } from "../../core/config.ts";
import { SMART_TURN_V3_PIN } from "../../core/hubModelPins.ts";
import { modelsDir } from "../../core/paths.ts";
import type { ProsodyHints, VoiceBackend } from "../../core/voice/backend.ts";
import type { SmartTurnV3EndpointDetector } from "../../core/voice/listener.ts";
import { floatToPcm16le, wavFromPcm16le } from "../../core/voice/pcm16.ts";
import type { SelfEchoDetector } from "../../core/voice/selfEcho.ts";
import { echoWords, START_GRACE_MS, type SelfEcho } from "../../core/voice/selfEchoWords.ts";
import { resolveSmartTurnV3ModelPath } from "../../core/voice/smartTurnOnnx.ts";
import type { Speaker } from "../../core/voice/speaker.ts";
import type { StreamingVoiceCascade } from "../../core/voice/streamingVoiceCascade.ts";
import type { VoiceEvent } from "../../shared/ipc.ts";
import type {
  CallHushingSignal,
  SmartTurnConfigureRequest,
  SmartTurnStatusView,
} from "../../shared/nativeVoiceIpc.ts";
import {
  VOICED_FILLER_COOLDOWN_MS,
  type MicroFillerKind,
  type VoiceMicroFillerCache,
  type VoicedFillerKind,
} from "../voice/microFillerCache.ts";

const EARCON_COOLDOWN_MS = 1_600;

export interface SmartTurnStatusInput {
  config: ConfigStore;
  activeStreamingCascade: StreamingVoiceCascade | null;
  activeEndpointDetector: SmartTurnV3EndpointDetector | null;
}

export function readSmartTurnStatus(input: SmartTurnStatusInput): SmartTurnStatusView {
  const speechCacheDir = join(modelsDir(), "speech");
  const onnxOnDisk = resolveSmartTurnV3ModelPath({ cacheDir: speechCacheDir }) !== null;
  const cascadeTel = input.activeStreamingCascade?.getSmartTurnTelemetry();
  const detectorTel = input.activeEndpointDetector?.getTelemetry();
  const primary =
    cascadeTel &&
    (cascadeTel.onnxSessionLoaded || cascadeTel.inferenceCount > (detectorTel?.inferenceCount ?? 0))
      ? cascadeTel
      : detectorTel;
  if (primary) {
    return {
      modelId: primary.modelId,
      revision: primary.revision,
      spdxLicense: primary.spdxLicense,
      onnxOnDisk,
      onnxSessionLoaded: primary.onnxSessionLoaded,
      activeSource: primary.activeSource,
      p50CpuMs: primary.p50CpuMs,
      p95CpuMs: primary.p95CpuMs,
      lastInferenceMs: primary.lastInferenceMs,
      inferenceCount: primary.inferenceCount,
      completeThreshold: primary.completeThreshold,
      hesitationThreshold: primary.hesitationThreshold,
      holdNodEnabled: primary.holdNodEnabled,
      holdNodTriggerMs: primary.holdNodTriggerMs,
      holdEventsCount: primary.holdEventsCount,
      commitCount: primary.commitCount,
      lastDecision: primary.lastDecision,
      lastProbability: primary.lastProbability,
    };
  }
  return {
    modelId: SMART_TURN_V3_PIN.hfRepo,
    revision: SMART_TURN_V3_PIN.hfRevision,
    spdxLicense: SMART_TURN_V3_PIN.spdxLicense,
    onnxOnDisk,
    onnxSessionLoaded: false,
    activeSource: "prosody-lexical-fallback",
    p50CpuMs: null,
    p95CpuMs: null,
    lastInferenceMs: null,
    inferenceCount: 0,
    completeThreshold: input.config.value.voice.smartTurnThreshold ?? 0.65,
    hesitationThreshold: 0.4,
    holdNodEnabled: input.config.value.voice.smartTurnHoldNod !== false,
    holdNodTriggerMs: 600,
    holdEventsCount: 0,
    commitCount: 0,
    lastDecision: null,
    lastProbability: null,
  };
}

export function applySmartTurnPatch(
  patch: SmartTurnConfigureRequest,
  activeEndpointDetector: SmartTurnV3EndpointDetector | null,
  activeStreamingCascade: StreamingVoiceCascade | null,
  getStatus: () => SmartTurnStatusView,
): SmartTurnStatusView {
  if (typeof patch.completeThreshold === "number" && Number.isFinite(patch.completeThreshold)) {
    activeEndpointDetector?.setCompleteThreshold(patch.completeThreshold);
    activeStreamingCascade?.setSmartTurnThreshold(patch.completeThreshold);
  }
  if (typeof patch.holdNodEnabled === "boolean") {
    activeEndpointDetector?.setHoldNodEnabled(patch.holdNodEnabled);
    activeStreamingCascade?.setHoldNodEnabled(patch.holdNodEnabled);
  }
  return getStatus();
}

export interface FillerAndWordPlayerDeps {
  config: ConfigStore;
  fillerCache: VoiceMicroFillerCache;
  selfEcho: SelfEcho;
  selfEchoDetector: SelfEchoDetector;
  voicedGraceMs: number;
  nowMs: () => number;
  currentProsody: () => ProsodyHints;
  sendVoice: (event: VoiceEvent) => void;
  isVoiceMuted: () => boolean;
  isSpeakThisReply: () => boolean;
  isHasEmittedAudioForTurn: () => boolean;
  isSpeakerPlaying: () => boolean;
  isExplicitPushToTalk: () => boolean;
  getCallHushingSignalState: () => CallHushingSignal;
  getSpeaker: () => Speaker | null;
  getVoiceBackend: () => VoiceBackend | null;
}

export function createFillerAndWordPlayer(deps: FillerAndWordPlayerDeps) {
  let lastEarconAtMs = 0;
  let lastVoicedFillerAtMs = Number.NEGATIVE_INFINITY;
  let activeFillerEndMs = 0;
  let voicedFillerTimer: ReturnType<typeof setTimeout> | null = null;
  let fillersFit = true;
  /** Chunk ids for Listen clips count down from -1: her Speaker only numbers chunks 1, 2, 3, ... */
  let listenChunkId = 0;
  /** The newest Listen clip's window and the forms of its word, as echo words. One at a time. */
  let listenWindow: { from: number; to: number; forms: Set<string> } | null = null;

  function cancelVoicedActivityFiller(): void {
    if (voicedFillerTimer !== null) {
      clearTimeout(voicedFillerTimer);
      voicedFillerTimer = null;
    }
  }

  function playMicroFiller(kind: MicroFillerKind): boolean {
    if (deps.isVoiceMuted()) return false;
    if (
      deps.getCallHushingSignalState().active &&
      !deps.isExplicitPushToTalk() &&
      (kind === "wake" || kind === "activity" || kind === "wakeup")
    ) {
      return false;
    }
    if (deps.config.value.voice.speak === "never") return false;
    if (deps.config.value.doNotDisturb && kind === "activity") return false;
    if (deps.isSpeakerPlaying() && kind !== "wake") return false;
    const currentTime = deps.nowMs();
    if (kind !== "wakeup" && currentTime - lastEarconAtMs < EARCON_COOLDOWN_MS) return false;
    const clip = deps.fillerCache.get(kind);
    if (!clip) return false;
    lastEarconAtMs = currentTime;
    const { gainScale } = deps.currentProsody();
    deps.sendVoice({
      type: "audio",
      samples: clip.samples,
      sampleRate: clip.sampleRate,
      cues: clip.cues,
      gainScale,
      isFiller: true,
      voiced: false,
    });
    return true;
  }

  /** Her fillers were made in the language she is set to. Before an answer in another one she says none. */
  function fitFillersTo(otherLanguage: boolean): void {
    fillersFit = !otherLanguage;
  }

  function playVoicedFiller(kind: VoicedFillerKind): boolean {
    if (!fillersFit && kind === "activity-voiced") return false;
    if (deps.isVoiceMuted()) return false;
    if (deps.getCallHushingSignalState().active && !deps.isExplicitPushToTalk()) return false;
    if (deps.config.value.voice.speak === "never") return false;
    if (deps.config.value.doNotDisturb && kind === "activity-voiced") return false;
    if (deps.isSpeakerPlaying() && kind !== "wake-voiced") return false;
    const currentTime = deps.nowMs();
    if (currentTime - lastVoicedFillerAtMs < VOICED_FILLER_COOLDOWN_MS) return false;
    const clip = deps.fillerCache.nextVoiced(kind);
    if (!clip) return false;
    lastVoicedFillerAtMs = currentTime;
    const durationMs = (clip.samples.length / Math.max(1, clip.sampleRate)) * 1000;
    activeFillerEndMs = currentTime + durationMs;
    if (clip.text) deps.selfEcho.noteHeardNow(clip.text, durationMs);
    const { gainScale } = deps.currentProsody();
    deps.sendVoice({
      type: "audio",
      samples: clip.samples,
      sampleRate: clip.sampleRate,
      cues: clip.cues,
      ...(clip.text ? { text: clip.text } : {}),
      gainScale,
      isFiller: true,
      voiced: true,
      ...(clip.variantId ? { fillerVariantId: clip.variantId } : {}),
    });
    return true;
  }

  function scheduleVoicedActivityFiller(): void {
    if (voicedFillerTimer !== null) return;
    if (!deps.isSpeakThisReply() || deps.isVoiceMuted() || deps.isHasEmittedAudioForTurn()) return;
    if (deps.config.value.voice.speak === "never" || deps.config.value.doNotDisturb) return;
    if (deps.getCallHushingSignalState().active && !deps.isExplicitPushToTalk()) return;
    voicedFillerTimer = setTimeout(() => {
      voicedFillerTimer = null;
      if (!deps.isSpeakThisReply() || deps.isVoiceMuted() || deps.isHasEmittedAudioForTurn()) return;
      const speaker = deps.getSpeaker();
      if (deps.isSpeakerPlaying() || (speaker && !speaker.quiet)) return;
      playVoicedFiller("activity-voiced");
    }, deps.voicedGraceMs);
    if (typeof voicedFillerTimer === "object" && "unref" in voicedFillerTimer) {
      voicedFillerTimer.unref();
    }
  }

  /** True when his whole utterance is a form of the word she is saying, inside its window. */
  function isListenEcho(text: string, speechStartAt: number | undefined): boolean {
    const window = listenWindow;
    if (window === null || speechStartAt === undefined) return false;
    if (speechStartAt < window.from || speechStartAt > window.to) return false;
    return window.forms.has(echoWords(text).join(" "));
  }

  async function sayWord(
    shown: string,
    voiceText: string,
    heardAs: readonly string[] = [],
  ): Promise<string | null> {
    const backend = deps.getVoiceBackend();
    const { language } = deps.config.value;
    if (backend === null || !backend.supports(language)) return null;
    const { samples, sampleRate } = await backend.synthesize(voiceText, language);
    if (samples.length === 0 || sampleRate <= 0) return null;
    // The page plays this through the speakers the mic hears: note it as her own line, under an id
    // her Speaker never uses, so no other line of hers is re-timed.
    listenChunkId -= 1;
    const chunkId = listenChunkId;
    const durationMs = (samples.length / sampleRate) * 1000;
    const startedAtMs = deps.nowMs();
    deps.selfEchoDetector.recordSpokenText(shown, startedAtMs, chunkId, voiceText);
    deps.selfEchoDetector.notePlaybackStarted({ chunkId, startedAtMs, durationMs });
    deps.selfEcho.noteSent(chunkId, shown, durationMs, { alsoSaid: voiceText });
    deps.selfEcho.ack({ chunkId, startedAtMs, durationMs, phase: "started" });
    // The same echo tail her lines get (both echo checks use 250 ms).
    listenWindow = {
      from: startedAtMs,
      to: startedAtMs + durationMs + START_GRACE_MS,
      forms: new Set(
        [shown, voiceText, ...heardAs].map((form) => echoWords(form).join(" ")).filter(Boolean),
      ),
    };
    return `data:audio/wav;base64,${wavFromPcm16le(floatToPcm16le(samples), sampleRate).toString("base64")}`;
  }

  return {
    fitFillersTo,
    cancelVoicedActivityFiller,
    playMicroFiller,
    playVoicedFiller,
    scheduleVoicedActivityFiller,
    isListenEcho,
    sayWord,
    getActiveFillerEndMs: () => activeFillerEndMs,
    setActiveFillerEndMs: (ms: number) => {
      activeFillerEndMs = ms;
    },
  };
}
