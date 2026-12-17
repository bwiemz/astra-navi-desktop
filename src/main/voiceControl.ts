import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { app, type BaseWindow } from "electron";
import type { DesktopApp } from "../core/apps.ts";
import type { Brain } from "../core/brain.ts";
import type { CompanionStateData } from "../core/companionState.ts";
import type { Config, ConfigStore } from "../core/config.ts";
import {
  classifyControlCommand,
  ControlSeparationController,
  hasDisqualifyingControlModifier,
  type ControlDispatchReceipt,
} from "../core/controlSeparation.ts";
import {
  actsOverReadOut,
  classifyVoiceCommandOwnership,
  isLockScreenRefusal,
  parseFastVoiceCommand,
  tryHandleFastVoiceCommand,
  warmFastVoiceEarcons,
  type FastVoiceAudioFrame,
  type FastVoiceCommandContext,
  type FastVoiceCommandResult,
  type FastVoiceLatencyTelemetry,
  type FastVoiceTimerManager,
} from "../core/fastVoiceCommands.ts";
import { isTimerEditShape, type FastFollowUps } from "../core/fastFollowUps.ts";
import type { GameWatch } from "../core/gameWatch.ts";
import {
  dispatchVoiceCommand,
  type CoachOverlayPayload,
  type CoachPractice,
  type GuidedCoach,
  type VoiceCommandHandlers,
} from "../core/guidedCoach.ts";
import {
  HelperModelNotDownloadedError,
  isHelperModelNotDownloaded,
  type HelperModelKey,
  type MayDownloadHelper,
} from "../core/helperModels.ts";
import { HOLD_CALLED_LIMIT_MS } from "../core/talkOverHold.ts";
import { LANGUAGES, type LanguageCode } from "../core/languages.ts";
import { createOmniAudioEnvelope, isOmniAudioCapableModel } from "../core/llamaServerBackend.ts";
import type { MissionInboxActionContext, MissionInboxStore } from "../core/missionInbox.ts";
import {
  buildAudioTaintContext,
  scrubAudioBuffer,
  withLiveUtteranceOmniEar,
  type AudioTaintContext,
  type LiveUtteranceOmniEarOptions,
  type OmniAudioInputPayload,
  type QuarantinedAudioTurn,
} from "../core/omniAudioInput.ts";
import type { MissionInboxActResult } from "../shared/missionInbox.ts";
import { modelsDir, resolveBundledRoot, voiceEnvPython, workspaceDir } from "../core/paths.ts";
import { TOOLS, toolVerdict } from "../core/permissions.ts";
import { ANSWER_WINDOW_MS, type PracticeAction, type PracticeRuns } from "../core/practiceRun.ts";
import {
  buildToolExecutionReceiptFromVerified,
  ReceiptBoundUtteranceBus,
  registerFastVoiceVerifiedReceipts,
  type UtteranceBusTelemetrySnapshot,
} from "../core/receiptUtteranceBus.ts";
import { GIB, type ResourceGovernor } from "../core/resourceGovernor.ts";
import { withoutSecrets } from "../core/secrets.ts";
import { classifyError, isOfflineRefusal, type ErrorClass } from "../core/selfRepair/signature.ts";
import {
  TEST_PHRASE,
  type HearingRepairApi,
  type VoiceRepairApi,
} from "../core/selfRepair/targets/voiceAndHearing.ts";
import {
  isPauseOnlySentinelAbortReason,
  isSpeechOnlySentinelAbortReason,
} from "../core/sentinelPlane.ts";
import {
  isDeicticUtterance,
  SpatialContextBinder,
  type SpatialContext,
  type SpatialCoordinates,
} from "../core/spatialBinding.ts";
import {
  createProductionTalkerReasonerExecutor,
  detectDelegatableSpokenIntent,
  evaluateTalkerReasonerEligibility,
  formatVerifiedDelegatedReply,
  TalkerReasonerOrchestrator,
  type DelegatedToolCallOutcome,
  type ProductionTalkerCustomHandler,
  type System2ToolExecutor,
  type TalkerReasonerEligibility,
  type TalkerReasonerEligibilityOptions,
} from "../core/talkerReasoner.ts";
import {
  BargeInController,
  evaluateWakeRoomGate,
  type BargeInEvent,
  type NlmsEchoCanceller,
} from "../core/voice/aec.ts";
import {
  Aec3EchoCanceller,
  PolyphaseFirDecimator,
  type Aec3EchoCancellerOptions,
} from "../core/voice/aec3.ts";
import type { ProsodyHints, VoiceBackend } from "../core/voice/backend.ts";
import type { CallHushingMonitor } from "../core/voice/callHushing.ts";
import { Qwen3StreamingTtsBackend } from "../core/voice/experimentalMultilingualVoice.ts";
import {
  classifyUserVocalTone,
  extractExpressiveCues,
  type UserVocalTone,
} from "../core/voice/expressiveAudio.ts";
import {
  detectCachedLocalQwen3Tts,
  evaluateExpressiveGpuEligibility,
  ExpressiveGpuTtsBackend,
  resolveStreamingTtsProfile,
  selectStreamingTtsTier,
  STREAMING_TTS_PROFILES,
  type StreamingTtsProfileId,
  type StreamingTtsTierSelectionOptions,
  type StreamingTtsTierSelectionResult,
} from "../core/voice/expressiveGpuTts.ts";
import { FullVoice } from "../core/voice/fullVoice.ts";
import {
  Listener,
  MoonshineV2StreamingGate,
  SmartTurnV3EndpointDetector,
  type ListenerUtteranceAudioStats,
  type MoonshineStreamingEvent,
} from "../core/voice/listener.ts";
import { configuredVoice } from "../core/voice/daemonVoice.ts";
import { OnnxVoice } from "../core/voice/onnxVoice.ts";
import { floatToPcm16le, wavFromPcm16le } from "../core/voice/pcm16.ts";
import { ReadBackMemory, readBackAsk } from "../core/voice/readBack.ts";
import { SelfEchoDetector } from "../core/voice/selfEcho.ts";
import { correctTranscript, type VocabularyEntry } from "../core/vocabulary.ts";
import { echoWords, SelfEcho, START_GRACE_MS } from "../core/voice/selfEchoWords.ts";
import { Speaker, ThinkBlockStripper } from "../core/voice/speaker.ts";
import { SentenceSplitter, writtenOutLineFor } from "../core/voice/speechText.ts";
import {
  inferSpeculativeReadOnlyKind,
  SpeculativeReadOnlyPrefetcher,
  StreamingVoiceCascade,
  type SpeculativePrefetchKind,
  type SpeculativeReadOnlyExecutor,
  type StreamingVoiceMicStepResult,
} from "../core/voice/streamingVoiceCascade.ts";
import { afterWakeName } from "../core/wakeName.ts";
import type { HearingTimeline } from "./hearingTimeline.ts";
import {
  herFullName,
  isNegatedCancelPhrase,
  isSpeechPhrase,
  isWorkPhrase,
  opensWithPhrase,
} from "../shared/interruptionPhrases.ts";
import type {
  BrainEvent,
  HoldForWordsResult,
  HoldListenerState,
  Mood,
  VoiceEvent,
  VoiceHoldRelease,
  VoicePlaybackAck,
} from "../shared/ipc.ts";
import type {
  CallHushingSignal,
  CallHushingState,
  ExpressiveGpuTtsConfig,
  ExpressiveGpuTtsStatus,
} from "../shared/nativeVoiceIpc.ts";
import type { ExpressiveCueFrame } from "../shared/visemes.ts";

/**
 * Everything about speaking and listening in the main process: the voice backends,
 * wake-word windowing, interruption (barge-in), and audio frames from the renderer.
 */

const CONVERSATION_WINDOW_MS = 25_000;
/**
 * With her name required, how long a conversation may run on follow-ups alone. Without a
 * limit, a television talking after one exchange would keep being answered for ever.
 */
const NAMELESS_FOLLOW_UPS_MS = 90_000;
const SPATIAL_CAPTURE_FRESH_MS = 10_000;
const BARGE_IN_FRESH_MS = 60_000;
const REF_SAMPLE_RATE = 16_000;
const MAX_REF_SAMPLES = REF_SAMPLE_RATE * 4;
const FILLER_SAMPLE_RATE = 24_000;
/** Hard RAM ceiling for pre-cached `<50ms` character micro-fillers & earcons (`V-4a`). */
export const MAX_FILLER_CACHE_BYTES = 2 * 1024 * 1024;
const EARCON_COOLDOWN_MS = 1_600;
/** Error codes that say the request was wrong or the voice was busy, not that it is broken. */
const NOT_BREAKAGE_CODES: ReadonlySet<string> = new Set([
  "unknown_voice",
  "unsupported_language",
  "empty_text",
  "text_too_long",
  "audio_too_long",
  "busy",
  "cancelled",
  "stopped",
  "voice_off",
  "model_not_downloaded",
]);
/** Why a voice repair stops when offline mode bars a file her voice wanted (item 7). */
const VOICE_OFFLINE_NOTE =
  "Her voice needs a file it may not fetch while offline, so nothing more was tried.";
/** Strict Panel UX Rule (Trap #2): tool/cold-KV wait must cross >= 650 ms before a voiced filler fires. */
export const VOICED_FILLER_GRACE_MS = 650;
/** Strict Panel UX Rule (Trap #2): >= 15 s cooldown between voiced micro-fillers. */
export const VOICED_FILLER_COOLDOWN_MS = 15_000;
/** Strict Panel UX Rule (Trap #2): 25 ms clickless crossfade abort the instant TTS frame 0 arrives. */
export const FILLER_ABORT_CROSSFADE_MS = 25;

export type MicroFillerKind = "wake" | "activity" | "ack" | "wakeup";
export type VoicedFillerKind = "wake-voiced" | "activity-voiced";

export interface PreCachedMicroFiller {
  kind: MicroFillerKind | VoicedFillerKind;
  samples: Float32Array;
  sampleRate: number;
  cues: ExpressiveCueFrame[];
  byteLength: number;
  voiced?: boolean;
  variantId?: string;
  text?: string;
}

function synthesizeHarmonicEarcon(
  notesHz: readonly number[],
  noteSec: number,
  gain: number,
  sampleRate = FILLER_SAMPLE_RATE,
): Float32Array {
  const noteSamples = Math.max(256, Math.round(sampleRate * noteSec));
  const totalSamples = noteSamples * notesHz.length;
  const out = new Float32Array(totalSamples);
  for (let n = 0; n < notesHz.length; n += 1) {
    const freq = notesHz[n] ?? 520;
    const base = n * noteSamples;
    for (let i = 0; i < noteSamples; i += 1) {
      const p = i / noteSamples;
      const env = Math.sin(Math.PI * p) * Math.exp(-2.2 * p);
      const t = i / sampleRate;
      const s =
        0.72 * Math.sin(2 * Math.PI * freq * t) +
        0.22 * Math.sin(2 * Math.PI * freq * 2 * t) +
        0.06 * Math.sin(2 * Math.PI * freq * 3 * t);
      out[base + i] = s * env * gain;
    }
  }
  return out;
}

/** Synthesizes a compact `<25 KB` voiced formant micro-utterance fallback (upgradable via TTS). */
function synthesizeCompactVoicedFiller(
  f0StartHz: number,
  f0EndHz: number,
  durationSec: number,
  gain = 0.14,
  sampleRate = FILLER_SAMPLE_RATE,
): Float32Array {
  const totalSamples = Math.max(512, Math.round(sampleRate * durationSec));
  const out = new Float32Array(totalSamples);
  let phase = 0;
  for (let i = 0; i < totalSamples; i += 1) {
    const p = i / totalSamples;
    const f0 = f0StartHz + (f0EndHz - f0StartHz) * p;
    phase += (2 * Math.PI * f0) / sampleRate;
    const env = Math.sin(Math.PI * Math.pow(p, 0.75)) * Math.exp(-0.9 * p);
    const voice =
      0.58 * Math.sin(phase) +
      0.27 * Math.sin(phase * 2.02) +
      0.15 * Math.sin(phase * 3.05);
    out[i] = voice * env * gain;
  }
  return out;
}

export function buildCharacterVoicedFillerPhrases(options: {
  language?: LanguageCode;
  userAddress?: string;
  displayName?: string;
} = {}): Record<VoicedFillerKind, readonly string[]> {
  const lang = options.language ?? "en";
  const addr = (options.userAddress ?? "").trim();
  if (lang === "ja") {
    const call = addr ? (addr === "Captain" ? "艦長" : addr) : "";
    return {
      "wake-voiced": [
        call ? `はい、${call}？` : "はい？",
        "聞いてるよ。",
        "ここだよ？",
        "ん、どうしたの？",
      ],
      "activity-voiced": [
        "ちょっと待ってね…",
        "今確認するね…",
        "見てみるよ…",
        "すぐ調べるね…",
      ],
    };
  }
  if (lang === "zh") {
    const call = addr ? (addr === "Captain" ? "舰长" : addr) : "";
    return {
      "wake-voiced": [
        call ? `在呢，${call}？` : "在呢？",
        "我在听呢。",
        "嗯，怎么啦？",
        "随时待命。",
      ],
      "activity-voiced": [
        "稍等一下…",
        "我查一下…",
        "正在看哦…",
        "马上就好…",
      ],
    };
  }
  return {
    "wake-voiced": [
      addr ? `Yes, ${addr}?` : "Yes?",
      addr ? `I'm listening, ${addr}.` : "I'm listening.",
      "Right here.",
      "Mm-hm?",
    ],
    "activity-voiced": [
      "One second...",
      "Let me check...",
      "Looking into that...",
      "Checking now...",
    ],
  };
}

/**
 * Pre-cached `<2 MB` RAM character micro-fillers & soft earcons (`V-4a` / `VO-2`):
 * - Soft harmonic earcons (`"wake"`, `"activity"`, `"ack"`, `"wakeup"`) for inline wake & fast acks.
 * - `>= 4` character-matched voiced variants per category (`"wake-voiced"`, `"activity-voiced"`)
 *   with non-repeating rotation and strict `< 2 MB` RAM ceiling.
 */
export class VoiceMicroFillerCache {
  private readonly clips = new Map<MicroFillerKind, PreCachedMicroFiller>();
  private readonly voicedClips = new Map<VoicedFillerKind, PreCachedMicroFiller[]>();
  private readonly lastVariantIdx = new Map<VoicedFillerKind, number>();
  private cachedBytes = 0;

  constructor(options: { language?: LanguageCode; userAddress?: string; displayName?: string } = {}) {
    const defs: Record<MicroFillerKind, { notes: readonly number[]; sec: number; gain: number }> = {
      wake: { notes: [587.33, 783.99], sec: 0.085, gain: 0.14 },
      activity: { notes: [440, 523.25], sec: 0.075, gain: 0.1 },
      ack: { notes: [523.25, 659.25], sec: 0.07, gain: 0.11 },
      wakeup: { notes: [523.25, 659.25, 783.99], sec: 0.1, gain: 0.15 },
    };
    for (const [kind, def] of Object.entries(defs) as [
      MicroFillerKind,
      { notes: readonly number[]; sec: number; gain: number },
    ][]) {
      const samples = synthesizeHarmonicEarcon(def.notes, def.sec, def.gain, FILLER_SAMPLE_RATE);
      const cues = extractExpressiveCues(samples, FILLER_SAMPLE_RATE);
      this.clips.set(kind, {
        kind,
        samples,
        sampleRate: FILLER_SAMPLE_RATE,
        cues,
        byteLength: samples.byteLength,
        voiced: false,
      });
    }
    this.refreshCharacter(options);
  }

  get totalBytes(): number {
    return this.cachedBytes;
  }

  private recomputeTotalBytes(): void {
    let bytes = 0;
    for (const clip of this.clips.values()) bytes += clip.byteLength;
    for (const list of this.voicedClips.values()) {
      for (const clip of list) bytes += clip.byteLength;
    }
    this.cachedBytes = bytes;
  }

  /** Rebuilds character-matched voiced filler variants (`>= 4` each) strictly within `MAX_FILLER_CACHE_BYTES`. */
  refreshCharacter(options: {
    language?: LanguageCode;
    userAddress?: string;
    displayName?: string;
  } = {}): void {
    const phrases = buildCharacterVoicedFillerPhrases(options);
    const contours: Record<VoicedFillerKind, readonly [number, number, number][]> = {
      "wake-voiced": [
        [235, 310, 0.19],
        [220, 275, 0.21],
        [245, 295, 0.18],
        [215, 290, 0.17],
      ],
      "activity-voiced": [
        [215, 195, 0.22],
        [225, 200, 0.23],
        [210, 190, 0.22],
        [230, 205, 0.2],
      ],
    };

    for (const kind of ["wake-voiced", "activity-voiced"] as const) {
      const list: PreCachedMicroFiller[] = [];
      const texts = phrases[kind];
      const shapes = contours[kind];
      for (let i = 0; i < texts.length; i += 1) {
        const shape = shapes[i % shapes.length] ?? [220, 240, 0.2];
        const samples = synthesizeCompactVoicedFiller(
          shape[0],
          shape[1],
          shape[2],
          kind === "wake-voiced" ? 0.15 : 0.12,
          FILLER_SAMPLE_RATE,
        );
        const cues = extractExpressiveCues(samples, FILLER_SAMPLE_RATE);
        list.push({
          kind,
          samples,
          sampleRate: FILLER_SAMPLE_RATE,
          cues,
          byteLength: samples.byteLength,
          voiced: true,
          variantId: `${kind}-${i}`,
          text: texts[i] ?? "",
        });
      }
      this.voicedClips.set(kind, list);
      this.lastVariantIdx.delete(kind);
    }
    this.recomputeTotalBytes();
  }

  /**
   * Optionally upgrades pre-cached voiced variants using a warmed TTS backend while staying
   * strictly under `MAX_FILLER_CACHE_BYTES`. Never throws on failure.
   */
  async warmVoicedFromBackend(backend: VoiceBackend, language: LanguageCode): Promise<void> {
    if (!backend.supports(language) || (backend.modelsMissing?.().length ?? 0) > 0) return;
    for (const kind of ["wake-voiced", "activity-voiced"] as const) {
      const list = this.voicedClips.get(kind);
      if (!list) continue;
      for (let i = 0; i < list.length; i += 1) {
        const entry = list[i];
        if (!entry?.text) continue;
        try {
          const audio = await backend.synthesize(entry.text, language);
          if (audio.samples.length === 0) continue;
          const projected = this.cachedBytes - entry.byteLength + audio.samples.byteLength;
          if (projected > MAX_FILLER_CACHE_BYTES) continue;
          list[i] = {
            ...entry,
            samples: audio.samples,
            sampleRate: audio.sampleRate,
            cues: extractExpressiveCues(audio.samples, audio.sampleRate),
            byteLength: audio.samples.byteLength,
          };
          this.recomputeTotalBytes();
        } catch {
          // Keep compact fallback variant on synthesis failure.
        }
      }
    }
  }

  get(kind: MicroFillerKind): PreCachedMicroFiller | null {
    return this.clips.get(kind) ?? null;
  }

  getVoicedVariants(kind: VoicedFillerKind): readonly PreCachedMicroFiller[] {
    return this.voicedClips.get(kind) ?? [];
  }

  /** Returns the next character-matched voiced variant without repeating back-to-back. */
  nextVoiced(kind: VoicedFillerKind): PreCachedMicroFiller | null {
    const list = this.voicedClips.get(kind);
    if (!list || list.length === 0) return null;
    const prev = this.lastVariantIdx.get(kind) ?? -1;
    const nextIdx = (prev + 1) % list.length;
    this.lastVariantIdx.set(kind, nextIdx);
    return list[nextIdx] ?? null;
  }
}

/** Computes mood + late-night speed/gain prosody modulation (`V-4a`). */
export function computeProsodyModulation(
  mood: Mood,
  options: { lateNight?: boolean } = {},
): { speedScale: number; gainScale: number } {
  let speedScale = 1.0;
  let gainScale = 1.0;
  switch (mood) {
    case "excited":
      speedScale = 1.07;
      gainScale = 1.04;
      break;
    case "happy":
      speedScale = 1.03;
      gainScale = 1.0;
      break;
    case "surprised":
      speedScale = 1.06;
      gainScale = 1.02;
      break;
    case "thinking":
      speedScale = 0.94;
      gainScale = 0.94;
      break;
    case "smug":
      speedScale = 0.97;
      gainScale = 0.98;
      break;
    case "worried":
    case "sad":
      speedScale = 0.91;
      gainScale = 0.88;
      break;
    case "neutral":
    default:
      break;
  }
  if (options.lateNight) {
    speedScale = Number((speedScale * 0.95).toFixed(3));
    gainScale = Number(Math.min(0.65, gainScale * 0.62).toFixed(3));
  }
  return { speedScale, gainScale };
}

function isLateNightHour(now: Date): boolean {
  const hour = now.getHours();
  return hour >= 22 || hour < 6;
}

/**
 * Bounded 16 kHz mono playback reference ring buffer retained for explicit legacy NLMS test
 * overrides; the default desktop hot path uses single-`AudioContext` WebRTC APM instead.
 */
export class PlaybackReferenceRing {
  private buffer = new Float32Array(0);

  push(samples: Float32Array, sampleRate: number): void {
    if (samples.length === 0 || sampleRate <= 0) return;
    let resampled: Float32Array;
    if (sampleRate === REF_SAMPLE_RATE) {
      resampled = samples;
    } else {
      const targetLen = Math.max(1, Math.round((samples.length * REF_SAMPLE_RATE) / sampleRate));
      resampled = new Float32Array(targetLen);
      const ratio = samples.length / targetLen;
      for (let i = 0; i < targetLen; i += 1) {
        const idx = Math.min(samples.length - 1, Math.floor(i * ratio));
        resampled[i] = samples[idx] ?? 0;
      }
    }
    const combined = new Float32Array(this.buffer.length + resampled.length);
    combined.set(this.buffer);
    combined.set(resampled, this.buffer.length);
    this.buffer =
      combined.length > MAX_REF_SAMPLES
        ? combined.slice(combined.length - MAX_REF_SAMPLES)
        : combined;
  }

  pull(sampleCount: number): Float32Array | null {
    if (sampleCount <= 0 || this.buffer.length === 0) return null;
    const take = Math.min(sampleCount, this.buffer.length);
    const out = new Float32Array(sampleCount);
    out.set(this.buffer.subarray(0, take));
    this.buffer = this.buffer.slice(take);
    return out;
  }

  clear(): void {
    scrubAudioBuffer(this.buffer);
    this.buffer = new Float32Array(0);
  }
}

const STREAMING_PARALINGUISTIC_TAG_RE = /\[(?:laughs|chuckle|sigh|gasp|cough)\]/gi;

/**
 * Strips paralinguistic stage tags from a streaming LLM token delta when the active TTS tier
 * does not support them, while preserving inter-token spacing for `SentenceSplitter`.
 */
function sanitizeStreamingTtsDelta(delta: string, profileId: StreamingTtsProfileId): string {
  if (STREAMING_TTS_PROFILES[profileId].supportsParalinguisticTags) return delta;
  return delta.replace(STREAMING_PARALINGUISTIC_TAG_RE, "");
}

/** Standalone-safe reader for `@int-evo-daemon` PR 1 additive `config.voice` opt-in booleans. */
function readVoiceRuntimeFlags(voice: Config["voice"]): {
  streamingCascade: boolean;
  omniAudioEar: boolean;
  talkerReasoner: boolean;
} {
  const rec = voice as unknown as Record<string, unknown>;
  return {
    streamingCascade: rec["streamingCascade"] === true,
    omniAudioEar: rec["omniAudioEar"] === true,
    talkerReasoner: rec["talkerReasoner"] === true,
  };
}

/** Extracts an approximate parameter count in billions (e.g. `4`, `9`, `27`, `30`) from a model key. */
function inferModelParamsB(modelId: string | undefined): number | undefined {
  if (!modelId) return undefined;
  const match = /\b(\d+(?:\.\d+)?)\s*b\b/i.exec(modelId) ?? /(\d+(?:\.\d+)?)b(?:[-_.]|$)/i.exec(modelId);
  if (!match?.[1]) return undefined;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export interface StreamingVoiceRuntimeConfig {
  enabled: boolean;
  inputSampleRate?: number;
  softwareAec3?: boolean;
  speculativePrefetch?: boolean;
  moonshineStreaming?: boolean;
  requestedTtsProfile?: StreamingTtsProfileId;
}

export interface OmniAudioEarRuntimeConfig {
  enabled: boolean;
  modelId?: string;
  totalVramGb?: number;
  hostRamGb?: number;
  coLoadedBrainActive?: boolean;
  activeBrainParamsB?: number;
  nCpuMoe?: number;
  coLoadGpuTts?: boolean;
  gpuTtsModelId?: string;
  talkerAudioTokenMode?: boolean;
  endpointUrl?: string;
  pinnedCertSha256?: string;
  mtlsClientCertConfigured?: boolean;
  servedModelId?: string;
}

export interface TalkerReasonerRuntimeConfig {
  enabled: boolean;
  totalVramGb?: number;
  transport?: "local" | "byo-pinned-mtls-lan" | "cloud";
  pinnedMtlsVerified?: boolean;
  talkerModelId?: string;
  reasonerModelId?: string;
  requestTalkerAudioTokens?: boolean;
}

export interface OmniEarRoutingSnapshot {
  ok: boolean;
  code: string;
  modelId: string;
  reason: string;
  scrubbed: true;
  dispatchedToBrain: boolean;
  taint?: AudioTaintContext;
  atMs: number;
}

export interface TalkerBackchannelSnapshot {
  turnId: string;
  text: string;
  eligibility: TalkerReasonerEligibility;
  verifiedAgainstLedger: boolean;
  atMs: number;
}

export interface TalkerAutoDelegationSnapshot {
  turnId: string;
  toolName: string;
  input: Record<string, unknown>;
  outcome: DelegatedToolCallOutcome;
  replyText: string;
  verifiedAgainstLedger: boolean;
  atMs: number;
}

async function readElectronCursorPosition(): Promise<SpatialCoordinates | null> {
  try {
    const mod = (await import("electron")) as {
      screen?: { getCursorScreenPoint?: () => { x: number; y: number } };
    };
    if (typeof mod.screen?.getCursorScreenPoint === "function") {
      const pt = mod.screen.getCursorScreenPoint();
      if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
        return { x: pt.x, y: pt.y };
      }
    }
  } catch {
    // Headless Vitest mocks or non-Electron hosts omit `screen`.
  }
  return null;
}

export interface BargeInSnapshot {
  fullText: string;
  heardText: string;
  spokenWordOffset: number;
  elapsedMs: number;
  atMs: number;
}

/**
 * Where his words went (8B-1): to the brain, answered here, not meant for her, her name alone,
 * or a speech phrase ("stop reading") that only silences her.
 */
type UtteranceRoute = "to-brain" | "answered-here" | "not-for-her" | "called" | "speech-phrase";

/** What she says when only her name is called, adapting to the configured user address. */
export function wakeReplyFor(language: LanguageCode, userAddress: string): string {
  const addr = userAddress.trim();
  if (language === "ja") return addr ? `はい、${addr === "Captain" ? "艦長" : addr}？` : "はい？";
  if (language === "zh") return addr ? `在呢，${addr === "Captain" ? "舰长" : addr}？` : "在呢？";
  return addr ? `Yes, ${addr}?` : "Yes?";
}

export function voiceSampleFor(language: LanguageCode, userAddress: string, displayName: string): string {
  const addr = userAddress.trim();
  const shortName = displayName.trim() || "Astra";
  if (language === "ja") {
    const prefix = addr ? `${addr === "Captain" ? "艦長" : addr}！` : "";
    const who = shortName === "Astra" || shortName === "Astra Navi" ? "アストラ" : shortName;
    return `${prefix}${who}の声はこんな感じだよ。どうかな？`;
  }
  if (language === "zh") {
    const prefix = addr ? `${addr === "Captain" ? "舰长" : addr}！` : "";
    const who = shortName === "Astra" || shortName === "Astra Navi" ? "阿斯特拉" : shortName;
    return `${prefix}${who}现在的声音是这样的。你觉得怎么样？`;
  }
  const prefix = addr ? `${addr}! ` : "";
  const who = shortName === "Astra Navi" ? "Astra" : shortName;
  return `${prefix}This is how ${who} sounds now. What do you think?`;
}

export function toSamples(value: unknown): Float32Array | null {
  if (value instanceof Float32Array) return value;
  // Depending on how the message was carried, a typed array can arrive as raw bytes.
  // Copied rather than viewed in place, because the bytes may not start on a 4-byte boundary.
  if (value instanceof Uint8Array && value.byteLength % 4 === 0) {
    return new Float32Array(value.slice().buffer);
  }
  return null;
}

/** One event of the stream her daemon answers forwarded words with, as the attached client gives it. */
export interface ForwardedStreamEvent {
  event: string;
  params: unknown;
}

/**
 * Plays the fast-path cues her daemon streams back for words this desktop forwarded to it, with one
 * exception. While this PC is locked, the "stopped" cue that comes with the daemon's lock-screen
 * refusal is dropped: the PC swallows the explicit form of such a command without a sound, and a
 * follow-up it cannot read ("make that fifteen") must not make one either. The refusal's reply
 * follows its cue on the stream, so while locked a "stopped" cue waits for that reply. "Hands
 * off", allowed on a locked screen, has the same cue. Every other cue, and every cue while
 * unlocked, plays at once.
 */
export function forwardedCuePlayer(
  isScreenLocked: () => boolean,
  play: (cue: VoiceEvent) => void,
): (ev: ForwardedStreamEvent) => void {
  let held: VoiceEvent | null = null;
  return (ev) => {
    if (ev.event === "text") {
      const cue = held;
      held = null;
      const delta = (ev.params as { delta?: unknown } | null)?.delta;
      if (cue && !(typeof delta === "string" && isLockScreenRefusal(delta))) play(cue);
      return;
    }
    if (ev.event !== "voice.audio" || !ev.params || typeof ev.params !== "object") return;
    const p = ev.params as { pcm16le?: unknown; sampleRate?: unknown; earcon?: unknown };
    if (typeof p.pcm16le !== "string" || typeof p.sampleRate !== "number") return;
    const buf = Buffer.from(p.pcm16le, "base64");
    const samples = new Float32Array(Math.floor(buf.byteLength / 2));
    for (let i = 0; i < samples.length; i += 1) {
      samples[i] = buf.readInt16LE(i * 2) / 32768;
    }
    const cue: VoiceEvent = {
      type: "audio",
      samples,
      sampleRate: p.sampleRate,
      cues: [],
      isFiller: true,
    };
    if (p.earcon === "stopped" && isScreenLocked()) held = cue;
    else play(cue);
  };
}

/** What his words mean to a practice he runs (phase 9 E1): a command, or his answer to its question. */
export type PracticeWord = "next" | "hint" | "again" | "done" | "yes" | "no";

/**
 * A practice's words, each a whole utterance. None is, holds or is held in a stop, cancel, quiet,
 * takeover, hands-off, wake or fast-command phrase (tests/practiceVoice.test.ts checks both ways).
 */
const PRACTICE_WORDS: ReadonlyMap<string, PracticeWord> = new Map<string, PracticeWord>([
  ["next", "next"],
  ["next step", "next"],
  ["hint", "hint"],
  ["show me that part again", "again"],
  ["show me again", "again"],
  ["show me that again", "again"],
  ["show me that part", "again"],
  ["done", "done"],
  ["i'm done", "done"],
  ["finished", "done"],
  ["yes", "yes"],
  ["yeah", "yes"],
  ["yep", "yes"],
  ["it did", "yes"],
  ["it worked", "yes"],
  ["no", "no"],
  ["nope", "no"],
  ["it didn't", "no"],
  ["it didn't work", "no"],
]);

/** The longest pick her daemon takes (`lessons.command`): longer words are no part's name. */
const PRACTICE_PICK_MAX = 200;

/**
 * The practice word his whole utterance is, or null: "next week" and "done with that email" are
 * none. Case, outer spaces, curly apostrophes and closing punctuation do not count. Only the
 * caller knows whether a practice runs, and whether "yes" or "no" answers anything.
 */
export function parsePracticeWord(said: string): PracticeWord | null {
  const clean = said
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(?<![.!?,;:])[.!?,;:]+$/, "")
    .trim();
  return PRACTICE_WORDS.get(clean) ?? null;
}

/**
 * Speaks a practice's fixed line once (made by code, never the brain). index.ts hands it every coach
 * payload, embedded and attached: the coach sends one again on every change of the card, so a line
 * already said for the same practice and session is not said again. A payload with no line, or an
 * empty one, says nothing. A line marked as naming a file in his folder goes as outside text.
 */
export function practiceLineSpeaker(
  say: (line: string, outsideText: boolean) => void,
): (payload: Pick<CoachOverlayPayload, "sessionId" | "practice"> | null | undefined) => void {
  let lastSaid: string | null = null;
  return (payload) => {
    const practice = payload?.practice;
    const line = practice?.say;
    if (!payload || !practice || typeof line !== "string" || line.trim().length === 0) return;
    const key = JSON.stringify([practice.lessonId, payload.sessionId, line]);
    if (key === lastSaid) return;
    lastSaid = key;
    say(line, practice.sayNamesFile === true);
  };
}

/** A practice running now, as his voice drives it: in her daemon in this process, or attached. */
interface RunningPractice {
  /** The question on its card. */
  asking: "which-part" | "did-it-work" | null;
  /** While "Did it work?" is asked, when it was (epoch ms); null when not asked or not known. */
  askedAt: number | null;
  /**
   * Sends it a command, and resolves whether his words were taken: embedded at once, without
   * waiting for the command; attached once her daemon answers whether it acted and still runs.
   */
  command(action: PracticeAction, pick?: string): Promise<boolean>;
  /** Ends it as stopped, or closes its question unanswered, without waiting for it. */
  end(): void;
}

function extractAudioPayload(value: unknown): { samples: Float32Array; sampleRate: number } | null {
  const direct = toSamples(value);
  if (direct) return { samples: direct, sampleRate: REF_SAMPLE_RATE };
  if (typeof value === "object" && value !== null && "samples" in value) {
    const rec = value as { samples?: unknown; sampleRate?: unknown };
    const samples = toSamples(rec.samples);
    if (!samples) return null;
    const rawRate = typeof rec.sampleRate === "number" && Number.isFinite(rec.sampleRate)
      ? Math.round(rec.sampleRate)
      : REF_SAMPLE_RATE;
    const sampleRate = rawRate >= 8_000 && rawRate <= 96_000 ? rawRate : REF_SAMPLE_RATE;
    return { samples, sampleRate };
  }
  return null;
}

export interface VoiceControllerDeps {
  config: ConfigStore;
  /** What she said and when, to spot her own voice heard back; defaults to one on this clock. */
  selfEcho?: SelfEcho;
  mainWindow(): BaseWindow | null;
  brain(): Brain | null;
  /** Optional fallback when Electron is attached to a headless AstraDaemon over IPC. */
  onSpokenSend?(
    text: string,
    options: {
      spoken: true;
      dryRun?: boolean;
      sttMs?: number;
      vocalTone?: UserVocalTone;
      vocalToneConfidence?: number;
      /** His speech started while she read text aloud: the words may be that text heard back. */
      overReadOut?: true;
      /**
       * The message as it would read without the words he taught, when they changed it. Checks that
       * act without the model read this; she never does.
       */
      heardRaw?: string;
      /** Spoken at the PC, whose window draws the detail card (8B-3b). */
      showsCards?: true;
    },
  ): void;
  /** Explicit predicate indicating desktop is attached to an external AstraDaemon over IPC. */
  isAttachedToDaemon?: () => boolean;
  /** Optional preview / dry-run mode predicate resolved BEFORE any voice command acts. */
  isDryRunMode?: () => boolean;
  sendToWindow(channel: string, payload?: unknown): void;
  interruptBrain(): void;
  /**
   * He talked over her (8B-1): asks the brain to hold its work until his words are known, and
   * answers whether it did. Absent, a barge-in interrupts the brain (`interruptBrain`).
   */
  holdBrain?: () => Promise<HoldForWordsResult>;
  /** Ends the brain's hold the way his words came out. */
  releaseHold?: (how: VoiceHoldRelease) => void;
  /** What the listener is doing while the brain holds: it sets the hold's limits. */
  holdListenerState?: (state: HoldListenerState) => void;
  rebuildTrayMenu(): void;
  /** Records per-sentence TTS synthesis time for the active reply's turn trace. */
  onTtsMs?(ms: number): void;
  /** Optional point-and-talk spatial context binder (lazy Electron screen fallback when omitted). */
  spatialBinder?: SpatialContextBinder | (() => SpatialContextBinder | null);
  /** Optional cursor probe override for tests. */
  getCursorPosition?: () => Promise<SpatialCoordinates | null>;
  /** Optional guided coach for voice-controlled walkthrough commands. */
  guidedCoach?: GuidedCoach | (() => GuidedCoach | null);
  /**
   * The practice runs of her daemon in this process (phase 9 E1), read when he speaks: his practice
   * words drive them, and a safety stop ends one. Null while attached, where her daemon runs them.
   */
  practiceRuns?: () => Pick<PracticeRuns, "active" | "command" | "endAsStopped"> | null;
  /**
   * Attached: drives the practice her daemon runs (`lessons.command`), and answers whether it
   * acted and whether a practice still runs after it. Asked only while the last coach payload
   * (`notePracticePayload`) shows a practice.
   */
  commandAttachedPractice?: (
    action: PracticeAction,
    pick?: string,
  ) => Promise<{ acted: boolean; running: boolean }>;
  /** Optional custom voice command handlers merged into `dispatchVoiceCommand`. */
  voiceCommandHandlers?: Partial<VoiceCommandHandlers>;
  /** Optional durable timer manager for zero-LLM fast voice timer commands. */
  fastVoiceTimers?: FastVoiceTimerManager | (() => FastVoiceTimerManager | null);
  /**
   * The fast path's short memory of its last timer action, which reads "make that fifteen".
   * Embedded it is her daemon's own; attached it is null, and the daemon reads its own.
   */
  fastFollowUps?: FastFollowUps | (() => FastFollowUps | null);
  /**
   * Attached: a fast command was carried out here (a stop is this desktop's), so her daemon's
   * fast memory drops what it held, as it does for one carried out in her own process: "never
   * mind" ends her "which one?". Not called for a preview.
   */
  clearAttachedFollowUps?: () => void;
  /** Optional Mission Inbox store for zero-LLM fast voice status/stop/undo commands. */
  missionInbox?: MissionInboxStore | (() => MissionInboxStore | null);
  /**
   * Attached to her daemon, which keeps the Mission Inbox: asks it to stop its active task, as
   * "stop" does with `missionInbox` where she runs in this process. Its answer says what the
   * stop came to; a rejection means it is not known.
   */
  stopAttachedTask?: (actionCtx: MissionInboxActionContext) => Promise<MissionInboxActResult>;
  /** Optional GameWatch instance for fast-voice latency telemetry. */
  gameWatch?: Pick<GameWatch, "current"> | (() => Pick<GameWatch, "current"> | null);
  /** Optional build-watch supervisor for fast-voice "what are you watching?" / "stop watching". */
  buildWatch?: () => FastVoiceCommandContext["buildWatch"];
  /** Optional standing orders, which "stop watching" can also end. */
  standingOrders?: () => FastVoiceCommandContext["standingOrders"];
  /** His marks ("these two", 8A), for "mark this", "forget A" and "re-anchor A". */
  marks?: () => FastVoiceCommandContext["marks"];
  /** Optional lock-screen predicate preserving locked-screen security invariants on voice commands. */
  isScreenLocked?: () => boolean;
  /** Optional pending-approval predicate preserving approval invariants on voice commands. */
  hasPendingApproval?: () => boolean;
  /** Timing-only record of when he heard her; absent in tests and when not wired. */
  hearing?: HearingTimeline;
  /**
   * What "read me the exact …" reads: the latest reply's blocks, fed here from every reply,
   * spoken or typed. Absent, one of its own on `now`.
   */
  readBack?: ReadBackMemory;
  /** Optional overrides and observers for desktop `tryHandleFastVoiceCommand` wiring. */
  fastVoice?: {
    listApps?: () => Promise<DesktopApp[]>;
    openApp?: (id: string) => Promise<DesktopApp>;
    checkAppPermission?: FastVoiceCommandContext["checkAppPermission"];
    onAudioFrame?: (frame: FastVoiceAudioFrame) => void;
    onResult?: (result: FastVoiceCommandResult) => void;
    onTelemetry?: (telemetry: FastVoiceLatencyTelemetry) => void;
  };
  /** Optional legacy software NLMS AEC override for tests (unused on default WebRTC-APM hot path). */
  aec?: NlmsEchoCanceller;
  /** Optional BargeInController override for tests. */
  bargeInController?: BargeInController;
  /** Optional clock override for deterministic late-night prosody testing. */
  now?: () => Date;
  /** Optional minimum wake-room SNR dB override (default 6 dB). */
  minWakeSnrDb?: number;
  /** Optional voice backend factory override for deterministic unit testing. */
  createBackendOverride?: () => VoiceBackend;
  /** Optional `A-3b` OS-mic call-hushing monitor (auto-hushes proactive speech & wake interruptions). */
  callHushingMonitor?: CallHushingMonitor;
  /** Optional observer called whenever `CallHushingSignal` changes (ready for `OsContextEventBus`). */
  onCallHushingChange?: (signal: CallHushingSignal, state: CallHushingState | null) => void;
  /** Optional `V-4b` Expressive GPU TTS config getter (default-OFF, R-2 consent-gated). */
  expressiveGpuTtsConfig?: () => Partial<ExpressiveGpuTtsConfig> | undefined;
  /** Optional `ResourceGovernor` (or lazy getter) consulted for `>= 16 GB` GPU TTS & `onnxPool`. */
  resourceGovernor?: ResourceGovernor | (() => ResourceGovernor | null);
  /** Optional live free GPU VRAM probe (bytes) for local expressive GPU TTS. */
  getFreeVramBytes?: () => Promise<number | null> | number | null;
  /** Optional Game Mode predicate (forces clean fallback to CPU Kokoro-82M). */
  isGameModeActive?: () => boolean;
  /** Optional offline predicate (skips LAN expressive GPU TTS with zero network calls). */
  isOffline?: () => boolean;
  /** Optional explicit auth token for expressive GPU TTS (never surfaced in status/errors). */
  expressiveAuthToken?: string;
  /** Optional status observer for `V-4b` Expressive GPU TTS transitions. */
  onExpressiveTtsStatusChange?: (status: ExpressiveGpuTtsStatus) => void;
  /** Optional local `CompanionState` getter modulating `parseProsodyScript()` delivery. */
  companionState?: () => Pick<CompanionStateData, "mood" | "energy"> | null;
  /** Optional `SmartTurnV3EndpointDetector` override for semantic end-of-turn detection. */
  endpointDetector?: SmartTurnV3EndpointDetector;
  /** Optional `MoonshineV2StreamingGate` override for stateful sliding-window ASR. */
  streamingAsrGate?: MoonshineV2StreamingGate;
  /** Optional voiced activity/wait grace timer in ms (clamped `>= 650 ms` per Panel UX Rule). */
  voicedFillerGraceMs?: number;
  /** Optional `H1.4b` Streaming Voice Cascade runtime config override (defaults to `config.voice.streamingCascade`). */
  streamingCascadeConfig?: () => Partial<StreamingVoiceRuntimeConfig> | undefined;
  /** Optional AEC3 options applied when Streaming Voice Cascade / software AEC3 is enabled. */
  aec3Options?: Aec3EchoCancellerOptions;
  /** Optional Moonshine v2 incremental decode callback override (defaults to `listener.transcribeWindowIfLoaded`). */
  streamingDecodeWindow?: (audio16k: Float32Array) => Promise<string>;
  /** Strictly allowlisted read-only speculative prefetcher executors (`memory_recall`, `calendar_read`, etc.). */
  speculativePrefetchExecutors?: Partial<Record<SpeculativePrefetchKind, SpeculativeReadOnlyExecutor>>;
  /** Optional observer invoked whenever a live spatial context is captured on speech onset. */
  onSpatialCaptured?: (ctx: SpatialContext | null) => void;
  /** Optional active local brain parameter size in B (e.g. `4`, `9`, `27`) for VRAM co-residency checks. */
  getCoResidentBrainParamsB?: () => number | undefined;
  /** Optional active local brain model identifier (for Omni Ear / Chatterbox co-residency checks). */
  getActiveBrainModelId?: () => string | undefined;
  /** Optional `VO-8a`/`VO-8b` opt-in Omni Audio Ear runtime config override (defaults to `config.voice.omniAudioEar`). */
  omniAudioConfig?: () => Partial<OmniAudioEarRuntimeConfig> | undefined;
  /** Optional custom live Omni Audio Ear dispatch hook (defaults to `brain.send(..., { audioTaint: true, omniAudio })`). */
  onOmniAudioDispatch?: (ctx: {
    payload: OmniAudioInputPayload;
    quarantinedTurn: QuarantinedAudioTurn;
    promptText: string;
    sttMs?: number;
    vocalTone?: UserVocalTone;
    vocalToneConfidence?: number;
    /** His speech started while she read text aloud: the words may be that text heard back. */
    overReadOut?: true;
    /**
     * The message as it would read without the words he taught, when they changed it. Checks that
     * act without the model read this; she never does.
     */
    heardRaw?: string;
  }) => Promise<{ dispatchedToBrain: boolean; reason?: string }> | { dispatchedToBrain: boolean; reason?: string };
  /** Optional `H2.3a` opt-in Talker–Reasoner runtime config override (defaults to `config.voice.talkerReasoner`). */
  talkerReasonerConfig?: () => Partial<TalkerReasonerRuntimeConfig> | undefined;
  /** Optional live workspace root getter for System-2 Talker-Reasoner read-only tools. */
  getWorkspaceDir?: () => string;
  /** Optional System-2 delegated tool executor for `TalkerReasonerOrchestrator` (always gated by ToolSequenceGuard + OutcomeLedger). */
  talkerReasonerExecutor?: System2ToolExecutor;
  /** Optional observer invoked when opt-in System-1 Talker emits a ledger-verified backchannel. */
  onTalkerBackchannel?: (snapshot: TalkerBackchannelSnapshot) => void;
  /**
   * Tells her daemon his mouse and keyboard are his (true, "leave my mouse alone") or hers to use
   * again (false, "resume hands"); resolves true when her daemon now holds it so.
   */
  holdHands?: (held: boolean) => Promise<boolean> | boolean;
  /** Optional observer invoked when ordinary desktop voice automatically delegates through System-2. */
  onTalkerAutoDelegation?: (snapshot: TalkerAutoDelegationSnapshot) => void;
  /** Optional unified 3-way `ControlSeparationController` (`silence_voice` | `pointer_takeover` | `cancel_task`). */
  controlSeparation?: ControlSeparationController | (() => ControlSeparationController | null);
  /** Optional observer invoked whenever a spoken control command dispatches via `ControlSeparationController`. */
  onControlCommandReceipt?: (receipt: ControlDispatchReceipt) => void;
  /** Optional shared `ReceiptBoundUtteranceBus` gating every spoken output & barge-in (auto-created if omitted). */
  utteranceBus?: ReceiptBoundUtteranceBus;
  /**
   * A voice or listening error that may mean the part is broken: a hint for her self-repair. It
   * carries the kind only, never the error's words; an error that is not breakage sends none.
   */
  onRepairHint?(kind: "voice-error" | "hearing-error"): void;
}

/** The desktop voice and listener as her self-repair sees them (Task 8's API, plus `inUse`). */
export interface DesktopVoiceRepair {
  voice: VoiceRepairApi;
  hearing: HearingRepairApi;
  /**
   * True while a rebuild would cut something off: she is speaking (a sentence being made, queued
   * or played), his speech is being captured or turned into words, or a repair check runs.
   */
  inUse(): boolean;
  /**
   * True while her brain holds its work for his words (8B-1), or is being asked to: a listener
   * rebuilt now would lose them.
   */
  held(): boolean;
  /** True while her speech is paused for his barge-in (8B-1), to go on or be dropped. */
  speakerPaused(): boolean;
}

export interface VoiceController {
  setListening(on: boolean): void;
  setMuted(state: { mic?: boolean; voice?: boolean }): void;
  muteState(): { mic: boolean; voice: boolean };
  /** Applies an OS-mic `CallHushingSignal` (e.g. from `NativeSubstrateSupervisor` or `CallHushingMonitor`). */
  setCallHushing(signal: CallHushingSignal): void;
  /** Attaches (or detaches) a live `CallHushingMonitor` once `AstraDaemon` has started. */
  attachCallHushingMonitor(monitor: CallHushingMonitor | null): void;
  /** True while another OS app holds an active mic capture stream (Discord, Zoom, Meet, Teams, etc.). */
  isCallHushed(): boolean;
  /** Latest `CallHushingSignal` snapshot. */
  callHushingSignal(): CallHushingSignal;
  /** Latest full `CallHushingState` when backed by a `CallHushingMonitor`, else `null`. */
  callHushingState(): CallHushingState | null;
  /** Explicitly marks user push-to-talk / click-to-talk active so manual speech still works during calls. */
  setExplicitPushToTalk(active: boolean): void;
  /** Live `V-4b` Expressive GPU TTS status when `ExpressiveGpuTtsBackend` is active, else `null`. */
  expressiveTtsStatus(): ExpressiveGpuTtsStatus | null;
  stopSpeaking(options?: {
    preserveActiveTurn?: boolean;
    bargeInReason?: string;
    suppressBargeIn?: boolean;
  }): void;
  /** Shared `ReceiptBoundUtteranceBus` gating all spoken output and reflexive barge-in. */
  getUtteranceBus(): ReceiptBoundUtteranceBus;
  /** Alias for `getUtteranceBus()`. */
  utteranceBus(): ReceiptBoundUtteranceBus;
  /** Live `ReceiptBoundUtteranceBus` telemetry (`submissions`, `emissions`, `blockedUnreceipted`, `bargeIns`, `latencyMs`). */
  getUtteranceBusTelemetry(): UtteranceBusTelemetrySnapshot;
  /**
   * Speaks a practice's fixed line, made by code, never the brain. A line naming a file found in
   * his folder (`outsideText`) is marked as outside text; muted, locked, or set never to speak,
   * she says nothing.
   */
  sayPracticeLine(text: string, outsideText?: boolean): void;
  /**
   * Attached: the practice in the latest coach payload from her daemon, or null when none runs. It
   * tells the voice whether his practice words go to her daemon, and which question is asked.
   */
  notePracticePayload(practice: CoachPractice | null): void;
  /** Active unified `ControlSeparationController` routing `silence_voice` / `pointer_takeover` / `cancel_task`. */
  controlSeparation(): ControlSeparationController | null;
  /** Most recent control-separation dispatch receipt emitted from spoken routing, if any. */
  lastControlReceipt(): ControlDispatchReceipt | null;
  sendVoice(event: VoiceEvent): void;
  createVoice(): Promise<void>;
  chooseVoice(engine: "full" | "light", design: string): void;
  feedAudio(payload: unknown): void;
  setSpeakerPlaying(speaking: boolean): void;
  /** Locks `BargeInController` and `Speaker` playback timelines to renderer `source.start()` ACKs. */
  ackPlaybackStart(ack: VoicePlaybackAck): void;
  /** Her audio went silent at `at` (epoch ms); pairs with a barge-in in the hearing record. */
  playbackStopped(at: number): void;
  /** Says her line about his marks ("these two", 8A) as a read-out (G26): heard over, it is not his. */
  sayReadOut(line: string): void;
  /** Plays a pre-cached `<50ms` soft harmonic earcon from RAM (`V-4a`). */
  playMicroFiller(kind: MicroFillerKind): boolean;
  /** Plays a character-matched voiced micro-filler variant subject to `>= 15 s` cooldown (`VO-2`). */
  playVoicedFiller(kind: VoicedFillerKind): boolean;
  onBrainEvent(event: BrainEvent): void;
  nameRequired(): boolean;
  listening(): boolean;
  audioBlocks(): number;
  speaker(): Speaker | null;
  listener(): Listener | null;
  voiceBackend(): VoiceBackend | null;
  endpointDetector(): SmartTurnV3EndpointDetector | null;
  streamingAsrGate(): MoonshineV2StreamingGate | null;
  /** Active `Aec3EchoCanceller` when Streaming Voice Cascade / software AEC3 is enabled, else `null`. */
  aec3(): Aec3EchoCanceller | null;
  /** Active `SpeculativeReadOnlyPrefetcher` when Streaming Voice Cascade is enabled, else `null`. */
  speculativePrefetcher(): SpeculativeReadOnlyPrefetcher | null;
  /** Active `StreamingVoiceCascade` instance when Streaming Voice Cascade is enabled, else `null`. */
  streamingCascade(): StreamingVoiceCascade | null;
  /** Evaluates the active streaming TTS tier (`kokoro-82m` CPU default, `qwen3-tts-0.6b`, or opt-in `chatterbox-turbo`). */
  streamingTtsTier(): StreamingTtsTierSelectionResult;
  /** Active opt-in `TalkerReasonerOrchestrator` (null when not opted in or ineligible). */
  talkerReasoner(): TalkerReasonerOrchestrator | null;
  /** Acoustic & lexical self-echo detector guarding barge-in against Astra's own TTS playback. */
  selfEchoDetector(): SelfEchoDetector;
  /**
   * Makes a clip of her saying `voiceText` for Settings to play ("Listen"), as a WAV data address,
   * and notes `shown` and `voiceText` as her own line for the clip's length. Null when no voice
   * is loaded or it cannot speak her language. While the clip plays (and the echo tail after it),
   * an utterance that is wholly `shown`, `voiceText` or one of `heardAs` is her echo, at any length.
   */
  sayWord(shown: string, voiceText: string, heardAs?: readonly string[]): Promise<string | null>;
  /**
   * AbortSignal for the currently active spoken reply turn: aborted on a barge-in the brain can't
   * hold, or when a held pause becomes a real stop.
   */
  activeReplySignal(): AbortSignal | null;
  /** Executes a delegated System-2 tool call through the active desktop Talker-Reasoner orchestrator. */
  delegateTalkerReasonerTool(params: {
    toolName: string;
    input?: unknown;
    turnId?: string;
    sessionId?: string;
    audioTaint?: AudioTaintContext | null;
    stepUpApproved?: boolean;
    isPrivileged?: boolean;
  }): Promise<DelegatedToolCallOutcome>;
  /** Latest automatic desktop Talker–Reasoner delegation outcome & verified reply, if any. */
  lastTalkerDelegation(): TalkerAutoDelegationSnapshot | null;
  /** Latest opt-in Talker–Reasoner eligibility & status snapshot. */
  talkerReasonerStatus(): {
    optedIn: boolean;
    eligibility: TalkerReasonerEligibility;
    lastBackchannel: TalkerBackchannelSnapshot | null;
    lastDelegation: TalkerAutoDelegationSnapshot | null;
    utteranceBus: UtteranceBusTelemetrySnapshot;
  };
  /** Latest opt-in Omni Audio Ear live routing snapshot (secret-scrubbed, zero raw PCM). */
  lastOmniEarStatus(): OmniEarRoutingSnapshot | null;
  /**
   * Processes one live streaming microphone frame directly through the integrated
   * `StreamingVoiceCascade` (`PolyphaseFirDecimator` -> `Aec3EchoCanceller` ->
   * `MoonshineV2StreamingGate` -> `SmartTurnV3EndpointDetector` -> `SpeculativeReadOnlyPrefetcher`),
   * forwarding any committed utterance through `handleUtterance` (including Omni Ear & Talker–Reasoner).
   */
  processStreamingMicFrame(
    samples: Float32Array,
    options?: {
      sampleRate?: number;
      vadProbability?: number;
      prefetchKindHint?: SpeculativePrefetchKind;
    },
  ): Promise<StreamingVoiceMicStepResult | null>;
  fillerCache(): VoiceMicroFillerCache;
  designedVoices(): string[];
  fullVoiceReady(): boolean;
  lastBargeIn(): BargeInSnapshot | null;
  captureSpatialForTurn(): Promise<SpatialContext | null>;
  beginShutdown(): void;
  releaseIdleMemory(): Promise<void>;
  yieldForGame(game: string): Promise<void>;
  resumeAfterGame(): Promise<void>;
  dispose(): Promise<void>;
  /** What her self-repair uses to look at, test and rebuild this voice and listener. */
  readonly repair: DesktopVoiceRepair;
}

/**
 * The voice her built-in (Kokoro) engine speaks in. `voice.design` names a reference clip of
 * the designed voice ("perky" by default), which the built-in engine does not have: handed
 * that name it refuses every sentence. So the design counts only when it is also one of the
 * built-in voices ("bright" is); otherwise `voice.name`, and failing that the default voice.
 */
export function builtInVoiceFor(voice: Config["voice"]): string {
  return configuredVoice(voice) ?? "af_heart";
}

export function createVoiceController(deps: VoiceControllerDeps): VoiceController {
  let speaker: Speaker | null = null;
  let listener: Listener | null = null;
  let voiceBackend: VoiceBackend | null = null;
  let activeEndpointDetector: SmartTurnV3EndpointDetector | null = null;
  let activeStreamingAsrGate: MoonshineV2StreamingGate | null = null;
  let activeDecimator: PolyphaseFirDecimator | null = null;
  let activeAec3: Aec3EchoCanceller | null = null;
  let activeAec3RefRing: PlaybackReferenceRing | null = null;
  let activePrefetcher: SpeculativeReadOnlyPrefetcher | null = null;
  let activeStreamingCascade: StreamingVoiceCascade | null = null;
  let activeTalkerReasoner: TalkerReasonerOrchestrator | null = null;
  let activeTalkerTurnId: string | null = null;
  let talkerTurnSeq = 0;
  let lastTalkerBackchannel: TalkerBackchannelSnapshot | null = null;
  let lastTalkerAutoDelegation: TalkerAutoDelegationSnapshot | null = null;
  let lastOmniEarSnapshot: OmniEarRoutingSnapshot | null = null;
  let fallbackControlSeparation: ControlSeparationController | null = null;
  let lastControlReceiptState: ControlDispatchReceipt | null = null;
  const selfEchoDetector = new SelfEchoDetector({ nowMs: () => deps.now?.().getTime() ?? Date.now() });
  let activeReplyAbort: AbortController | null = null;
  let designedVoices: string[] = [];
  let fullVoiceReady = false;
  let rebuildingVoice = false;
  let listening = false;
  let micMuted = false;
  let voiceMuted = false;
  let listeningBeforeMicMute = false;
  let speakThisReply = false;
  let trackTts = false;
  let speakerPlaying = false;
  let conversationOpenUntil = 0;
  let lastNamedAt = 0;
  let replyWasInitiated = false;
  let debugAudioBlocks = 0;
  let lastBargeInSnapshot: BargeInSnapshot | null = null;
  let interruptedForCurrentSpeech = false;
  /** How often this reply's paused speech picked up again after a sound with no words. */
  let noWordResumes = 0;
  /** The brain holds its work for his words (8B-1), as its answer and its `hold` events say. */
  let brainHeld = false;
  /** A hold asked of the brain and not answered yet: it may be holding. */
  let holdInFlight = false;
  /** The hold settled before the brain's answer came: an answer of "held" is out of date. */
  let settledWhileInFlight = false;
  /** Counts hold asks, so the answer to an earlier one changes nothing. */
  let holdAsks = 0;
  /** The listener state last told to the hold, so a repeat is not told again. */
  let toldListenerState: HoldListenerState | null = null;
  /** Ends a pause kept for her name alone when nothing holds, as a hold's called limit would. */
  let calledTimer: ReturnType<typeof setTimeout> | null = null;
  /** Her name alone was the last thing routed, and nothing has ended the wait for his words. */
  let calledWait = false;
  /** His words being routed: they settle the hold themselves, so no sound without words does. */
  let routingUtterances = 0;
  let pendingSpatialContext: SpatialContext | null = null;
  let pendingSpatialPromise: Promise<SpatialContext | null> | null = null;
  let spatialCaptureGen = 0;
  let currentMood: Mood = "neutral";
  let lastUserVocalTone: UserVocalTone = "neutral";
  let lastEarconAtMs = 0;
  let lastVoicedFillerAtMs = Number.NEGATIVE_INFINITY;
  let activeFillerEndMs = 0;
  let hasEmittedAudioForTurn = false;
  /** Whether this reply's long read has had its one soft earcon. */
  let waitingEarconPlayed = false;
  let voicedFillerTimer: ReturnType<typeof setTimeout> | null = null;
  let explicitPushToTalk = false;
  let gameModeActive = false;
  // Her self-repair's view: whether each part last failed, and how (a fixed class, never words).
  let voiceBroken = false;
  let voiceErrorClass: ErrorClass | null = null;
  /** Her voice last failed because offline mode barred a file it wanted: off, not broken. */
  let voiceOffline = false;
  let hearingBroken = false;
  let hearingErrorClass: ErrorClass | null = null;
  /** Listening stopped because it broke, not because he turned it off: a repair turns it back on. */
  let resumeListening = false;
  /** Repair checks (the test phrase made or heard) running now: a rebuild would cut them off. */
  let repairChecks = 0;
  /** Bumped by each listening or mic choice of his, so a repair can tell one came. */
  let listenChoices = 0;
  /** Listening paused while the voice is rebuilt, to come back after: still his listening. */
  let pausedForRebuild = false;
  /** A reply is being written (from "thinking" to the next status): gaps in it are not silence. */
  let replyOpen = false;
  const voicedGraceMs = Math.max(
    VOICED_FILLER_GRACE_MS,
    Math.round(deps.voicedFillerGraceMs ?? VOICED_FILLER_GRACE_MS),
  );
  const pendingPermissionIds = new Set<string>();
  const MAX_TONE_PCM_SAMPLES = 16_000 * 5;
  let utterancePcmChunks: Float32Array[] = [];
  let utterancePcmSamples = 0;
  let pendingVadTrimmedAudio: Float32Array | null = null;
  let activeCallHushingMonitor: CallHushingMonitor | null = deps.callHushingMonitor ?? null;
  let callHushingSignalState: CallHushingSignal = activeCallHushingMonitor
    ? activeCallHushingMonitor.getSignal()
    : { active: false, source: "none", streamCount: 0, detectedAtMs: Date.now() };
  // Default hot path uses clock-locked single-AudioContext WebRTC APM (zero JS NLMS overhead).
  // Legacy software NLMS + PlaybackReferenceRing activate ONLY when explicitly injected via `deps.aec`.
  const legacyAec = deps.aec;
  const legacyRefRing = legacyAec ? new PlaybackReferenceRing() : null;
  const bargeIn = deps.bargeInController ?? new BargeInController();
  const fillerCache = new VoiceMicroFillerCache({
    language: deps.config.value.language,
    userAddress: deps.config.value.character?.userAddress,
    displayName: deps.config.value.character?.displayName,
  });
  warmFastVoiceEarcons();
  const nowDate = deps.now ?? (() => new Date());
  const nowMs = (): number => nowDate().getTime();
  const busNowMs = (): number => (deps.now ? deps.now().getTime() : performance.now());
  const readBack = deps.readBack ?? new ReadBackMemory({ now: nowMs });
  const selfEcho = deps.selfEcho ?? new SelfEcho({ now: nowMs });
  // Read at each utterance, so a word he just taught applies to the next one.
  const vocabularyNow = (): readonly VocabularyEntry[] => deps.config.value.voice.vocabulary;
  const languageNow = (): string => deps.config.value.language;
  /** His words as the words he taught would write them, when that differs: for echo checks only. */
  const correctedEchoCopy = (text: string): string | null => {
    const fixed = correctTranscript(text, vocabularyNow(), languageNow());
    return fixed.changed ? fixed.text : null;
  };
  const resolveResourceGovernor = (): ResourceGovernor | null =>
    (typeof deps.resourceGovernor === "function"
      ? deps.resourceGovernor()
      : deps.resourceGovernor) ?? null;
  const ownsUtteranceBus = !deps.utteranceBus;
  const utteranceBus =
    deps.utteranceBus ??
    new ReceiptBoundUtteranceBus({
      sentinelPlane: resolveResourceGovernor()?.tier1Sentinel,
      unreceiptedPolicy: "block",
      nowMs: busNowMs,
    });
  const createBusSentenceSplitter = (): SentenceSplitter =>
    new SentenceSplitter({ firstClauseFlush: false, preserveProsodyTags: true });
  const busThinkStripper = new ThinkBlockStripper();
  let busSentenceSplitter = createBusSentenceSplitter();
  let activeVoiceBusTurnId: string | null = null;
  let inBusBargeIn = false;
  let voiceBusTurnSeq = 0;
  let lastSpeechInputEndedAtMs: number | null = null;
  let activeTurnSpeechInputEndedAtMs: number | null = null;

  const nextVoiceBusTurnId = (): string => `voice-bus-turn-${++voiceBusTurnSeq}`;

  const ensureActiveVoiceBusTurn = (): string => {
    if (activeVoiceBusTurnId) return activeVoiceBusTurnId;
    if (activeTalkerTurnId) {
      activeVoiceBusTurnId = activeTalkerTurnId;
      return activeVoiceBusTurnId;
    }
    const turnId = nextVoiceBusTurnId();
    activeVoiceBusTurnId = turnId;
    utteranceBus.beginTurn(turnId);
    return turnId;
  };

  const emitGatedReplySentence = (sentence: string): void => {
    const clean = sentence.trim();
    if (!clean || !speakThisReply || !speaker) return;
    const turnId = ensureActiveVoiceBusTurn();
    const speechEndedAt = activeTurnSpeechInputEndedAtMs ?? busNowMs();
    const decision = utteranceBus.emitChunk({
      turnId,
      text: clean,
      speechInputEndedAtMs: speechEndedAt,
      firstAudioOutAtMs: busNowMs(),
    });
    if (decision.emitted && decision.text) {
      speaker.push(`${decision.text}\n`);
    }
  };

  const flushBusPendingReplyText = (): void => {
    const tail = busThinkStripper.flush();
    if (tail) {
      speaker?.noteReplyText(tail);
      for (const sentence of busSentenceSplitter.push(tail)) {
        emitGatedReplySentence(sentence);
      }
    }
    for (const sentence of busSentenceSplitter.flush()) {
      emitGatedReplySentence(sentence);
    }
    busSentenceSplitter = createBusSentenceSplitter();
  };

  const resetBusTextBuffers = (): void => {
    busThinkStripper.reset();
    busSentenceSplitter = createBusSentenceSplitter();
  };
  const resolveCoResidentBrainParamsB = (): number | undefined => {
    const explicit = deps.getCoResidentBrainParamsB?.();
    if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) return explicit;
    const activeModel = deps.getActiveBrainModelId?.() ?? deps.config.value.brain;
    return inferModelParamsB(activeModel);
  };
  const resolveStreamingConfig = (): StreamingVoiceRuntimeConfig => {
    const flags = readVoiceRuntimeFlags(deps.config.value.voice);
    const override = deps.streamingCascadeConfig?.();
    const enabled =
      override?.enabled ??
      (flags.streamingCascade ||
        Boolean(deps.streamingAsrGate) ||
        Boolean(deps.aec3Options));
    return {
      enabled,
      inputSampleRate: override?.inputSampleRate ?? REF_SAMPLE_RATE,
      softwareAec3: override?.softwareAec3 ?? enabled,
      speculativePrefetch: override?.speculativePrefetch ?? enabled,
      moonshineStreaming: override?.moonshineStreaming ?? enabled,
      ...(override?.requestedTtsProfile ? { requestedTtsProfile: override.requestedTtsProfile } : {}),
    };
  };
  const resolveStreamingTtsTierOptions = (): StreamingTtsTierSelectionOptions => {
    const rawExpressive = deps.expressiveGpuTtsConfig?.() ?? deps.config.value.voice.expressiveGpuTts;
    const streamCfg = resolveStreamingConfig();
    const requestedProfile =
      streamCfg.requestedTtsProfile ??
      (rawExpressive?.enabled
        ? resolveStreamingTtsProfile(String(rawExpressive.engine), rawExpressive.model)
        : "kokoro-82m");
    const gov = resolveResourceGovernor();
    const rec = gov ? gov.recommendProfile() : null;
    return {
      requestedProfile,
      userOptIn: rawExpressive?.enabled === true && rawExpressive.userConsented === true,
      totalVramGb: rec ? rec.profile.nominalVramGb : 0,
      freeVramGb: rec && rec.freeVramBytes > 0 ? rec.freeVramBytes / GIB : null,
      coResidentBrainParamsB: resolveCoResidentBrainParamsB(),
      transport: rawExpressive?.mode === "lan-pinned" ? "lan-pinned" : "local",
      lanPinnedVerified:
        rawExpressive?.mode === "lan-pinned" &&
        (rawExpressive.pinnedCertSha256 ?? "").replace(/[^0-9a-fA-F]/g, "").length === 64,
      gameModeActive: gameModeActive || deps.isGameModeActive?.() === true,
      handsOff: deps.config.value.handsOff === true || deps.isScreenLocked?.() === true,
      offline: deps.isOffline?.() === true,
    };
  };
  const currentStreamingTtsTier = (): StreamingTtsTierSelectionResult =>
    selectStreamingTtsTier(resolveStreamingTtsTierOptions());
  const resolveTalkerEligibilityOptions = (): {
    optedIn: boolean;
    options: TalkerReasonerEligibilityOptions;
  } => {
    const flags = readVoiceRuntimeFlags(deps.config.value.voice);
    const override = deps.talkerReasonerConfig?.();
    const optedIn = override?.enabled ?? flags.talkerReasoner;
    const gov = resolveResourceGovernor();
    const rec = gov ? gov.recommendProfile() : null;
    const totalVramGb =
      typeof override?.totalVramGb === "number" && Number.isFinite(override.totalVramGb)
        ? override.totalVramGb
        : rec
          ? rec.profile.nominalVramGb
          : 0;
    return {
      optedIn,
      options: {
        userOptIn: optedIn,
        totalVramGb,
        ...(rec ? { vramTier: rec.tier } : {}),
        transport: override?.transport ?? "local",
        pinnedMtlsVerified: override?.pinnedMtlsVerified === true,
        talkerModelId: override?.talkerModelId,
        reasonerModelId:
          override?.reasonerModelId ?? deps.getActiveBrainModelId?.() ?? deps.config.value.brain,
        requestTalkerAudioTokens: override?.requestTalkerAudioTokens === true,
        handsOff: deps.config.value.handsOff === true || deps.isScreenLocked?.() === true,
      },
    };
  };
  const ensureTalkerReasoner = (): {
    orchestrator: TalkerReasonerOrchestrator | null;
    eligibility: TalkerReasonerEligibility;
    optedIn: boolean;
  } => {
    const { optedIn, options } = resolveTalkerEligibilityOptions();
    const eligibility = evaluateTalkerReasonerEligibility(options);
    if (!optedIn || !eligibility.allowed) {
      if (activeTalkerReasoner) {
        activeTalkerReasoner.setHandsOff(true);
      }
      return { orchestrator: null, eligibility, optedIn };
    }
    if (!activeTalkerReasoner) {
      const prefetchHandlers: Partial<Record<string, ProductionTalkerCustomHandler>> = {};
      if (deps.speculativePrefetchExecutors) {
        for (const [kind, fn] of Object.entries(deps.speculativePrefetchExecutors)) {
          if (typeof fn !== "function") continue;
          prefetchHandlers[kind] = async (inputRec, ctx) => {
            const query =
              typeof inputRec["query"] === "string"
                ? inputRec["query"]
                : typeof inputRec["path"] === "string"
                  ? inputRec["path"]
                  : "";
            const out = await fn({
              kind: kind as SpeculativePrefetchKind,
              query,
              signal: ctx.signal,
            });
            if (typeof out === "number" || typeof out === "string") return out;
            if (out && typeof out === "object" && !Array.isArray(out)) {
              return out as Record<string, unknown>;
            }
            return { items: out };
          };
        }
      }
      activeTalkerReasoner = new TalkerReasonerOrchestrator({
        eligibility: options,
        sentinelPlane: resolveResourceGovernor()?.tier1Sentinel,
        utteranceBus,
        executor:
          deps.talkerReasonerExecutor ??
          createProductionTalkerReasonerExecutor({
            getWorkspaceDir: () => deps.getWorkspaceDir?.() ?? workspaceDir(),
            now: deps.now,
            handlers: prefetchHandlers,
          }),
      });
    } else {
      activeTalkerReasoner.updateEligibility(options);
      activeTalkerReasoner.setHandsOff(options.handsOff === true);
    }
    activeTalkerReasoner.setLocked(deps.isScreenLocked?.() === true);
    return { orchestrator: activeTalkerReasoner, eligibility, optedIn };
  };
  const delegateTalkerReasonerTool = async (params: {
    toolName: string;
    input?: unknown;
    turnId?: string;
    sessionId?: string;
    audioTaint?: AudioTaintContext | null;
    stepUpApproved?: boolean;
    isPrivileged?: boolean;
  }): Promise<DelegatedToolCallOutcome> => {
    const { orchestrator, eligibility } = ensureTalkerReasoner();
    if (!orchestrator || !eligibility.allowed) {
      return {
        executed: false,
        outcome: "blocked",
        blockedBy:
          deps.config.value.handsOff === true || deps.isScreenLocked?.() === true
            ? "hands-off"
            : "ineligible",
        reason: withoutSecrets(eligibility.reason),
      };
    }
    const turnId = params.turnId?.trim() || activeTalkerTurnId || `desktop-turn-${Date.now()}`;
    const sessionId = params.sessionId?.trim() || "desktop-voice";
    const toolInput = params.input ?? {};
    if (!orchestrator.getLedger(turnId)) {
      orchestrator.beginTurn({ turnId });
    }
    const token = orchestrator.issueDelegationToken({
      turnId,
      sessionId,
      toolName: params.toolName,
      input: toolInput,
      audioTaint: params.audioTaint ?? null,
    });
    return orchestrator.executeDelegatedTool({
      turnId,
      sessionId,
      token,
      toolName: params.toolName,
      input: toolInput,
      audioTaint: params.audioTaint ?? null,
      stepUpApproved: params.stepUpApproved === true,
      isPrivileged: params.isPrivileged === true,
    });
  };
  const handleStreamingPartial = (partialEvent: MoonshineStreamingEvent): void => {
    if (!activePrefetcher) return;
    const isBlocked = deps.config.value.handsOff === true || deps.isScreenLocked?.() === true;
    activePrefetcher.setHandsOff(isBlocked);
    if (isBlocked || partialEvent.isFinal) return;
    const prefix = partialEvent.stablePrefix.trim();
    if (!prefix) return;
    const kind = inferSpeculativeReadOnlyKind(prefix);
    if (!kind) return;
    activePrefetcher.trigger({
      kind,
      query: prefix,
      audioTaint: true,
    });
  };
  const currentProsody = (): ProsodyHints => ({
    ...computeProsodyModulation(currentMood, { lateNight: isLateNightHour(nowDate()) }),
    mood: currentMood,
    ...(lastUserVocalTone !== "neutral" ? { userVocalTone: lastUserVocalTone } : {}),
  });
  const fallbackSpatialBinder = new SpatialContextBinder({
    getCursorPosition: deps.getCursorPosition ?? readElectronCursorPosition,
  });
  const resolveSpatialBinder = (): SpatialContextBinder =>
    (typeof deps.spatialBinder === "function" ? deps.spatialBinder() : deps.spatialBinder) ??
    fallbackSpatialBinder;
  const resolveGuidedCoach = (): GuidedCoach | undefined =>
    (typeof deps.guidedCoach === "function" ? deps.guidedCoach() : deps.guidedCoach) ?? undefined;
  /** Attached: the practice her daemon's last coach payload showed, or null (`notePracticePayload`). */
  let attachedPractice: CoachPractice | null = null;
  /**
   * Attached: when a payload first showed "Did it work?" with this line, by this clock. The
   * question's window runs from then; the same question sent again keeps it.
   */
  let attachedAsk: { key: string; at: number } | null = null;
  const resolveFastVoiceTimers = (): FastVoiceTimerManager | null =>
    (typeof deps.fastVoiceTimers === "function"
      ? deps.fastVoiceTimers()
      : deps.fastVoiceTimers) ?? null;
  const resolveFastFollowUps = (): FastFollowUps | null =>
    (typeof deps.fastFollowUps === "function" ? deps.fastFollowUps() : deps.fastFollowUps) ?? null;
  const resolveMissionInbox = (): MissionInboxStore | null =>
    (typeof deps.missionInbox === "function" ? deps.missionInbox() : deps.missionInbox) ?? null;
  const resolveGameWatch = (): Pick<GameWatch, "current"> | null =>
    (typeof deps.gameWatch === "function" ? deps.gameWatch() : deps.gameWatch) ?? null;
  const resolveControlSeparation = (): ControlSeparationController => {
    const provided =
      typeof deps.controlSeparation === "function"
        ? deps.controlSeparation()
        : deps.controlSeparation;
    if (provided) return provided;
    fallbackControlSeparation ??= new ControlSeparationController({
      stopTtsAudio: () => {
        stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true });
      },
      isHandsOff: () => deps.config.value.handsOff === true,
      isProtectedGameActive: () => gameModeActive || deps.isGameModeActive?.() === true,
    });
    return fallbackControlSeparation;
  };
  /** Rebuilds of the voice wait their turn here, so two never overlap and leave a server behind. */
  let voiceRebuild: Promise<void> = Promise.resolve();

  function sendVoice(event: VoiceEvent): void {
    // Every state says whether speech heard now is for her, so she looks at him only then.
    const out: VoiceEvent =
      event.type === "state" ? { ...event, forHer: !nameRequired() || conversationOpen() } : event;
    if (process.env["AI_CHAN_DEBUG"] && out.type !== "audio") {
      console.log("[voice]", JSON.stringify(out));
    }
    deps.sendToWindow("voice:event", out);
  }

  /**
   * Whether a speech or voice model may be fetched from Hugging Face: the user's own yes for
   * that one (Settings, the setup wizard or the CLI). Switching listening or her voice on is
   * not that yes; a model already on disk is used without asking.
   */
  const mayDownloadHelper: MayDownloadHelper = (key) =>
    deps.config.value.helperModels[key] === true;
  /** The voice models she has already said she is missing, so each reply does not say it again. */
  let toldVoiceModelsMissing = "";

  /** Says once (until the voice or the answer changes) that her voice needs a download. */
  function tellVoiceNeedsDownload(keys: readonly HelperModelKey[]): void {
    const which = [...keys].sort().join(" ");
    if (which === toldVoiceModelsMissing) return;
    toldVoiceModelsMissing = which;
    sendVoice({
      type: "error",
      message: `Her replies are text only for now. ${new HelperModelNotDownloadedError("Speaking aloud", keys).message}`,
    });
  }

  /** Whether speech has to start with her name to count as meant for her. */
  function nameRequired(): boolean {
    return deps.config.value.voice.needsName || deps.config.value.voice.alwaysListening;
  }

  /** True while speech that does not start with her name still counts as said to her. */
  function conversationOpen(): boolean {
    const now = Date.now();
    if (now > conversationOpenUntil) return false;
    return !nameRequired() || now - lastNamedAt < NAMELESS_FOLLOW_UPS_MS;
  }

  function cancelVoicedActivityFiller(): void {
    if (voicedFillerTimer !== null) {
      clearTimeout(voicedFillerTimer);
      voicedFillerTimer = null;
    }
  }

  function scheduleVoicedActivityFiller(): void {
    if (voicedFillerTimer !== null) return;
    if (!speakThisReply || voiceMuted || hasEmittedAudioForTurn) return;
    if (deps.config.value.voice.speak === "never" || deps.config.value.doNotDisturb) return;
    if (callHushingSignalState.active && !explicitPushToTalk) return;
    voicedFillerTimer = setTimeout(() => {
      voicedFillerTimer = null;
      if (!speakThisReply || voiceMuted || hasEmittedAudioForTurn) return;
      if (speakerPlaying || (speaker && !speaker.quiet)) return;
      playVoicedFiller("activity-voiced");
    }, voicedGraceMs);
    if (typeof voicedFillerTimer === "object" && "unref" in voicedFillerTimer) {
      voicedFillerTimer.unref();
    }
  }

  /** Her audio stops now; what she had still to say is not touched (paused or not). */
  function silenceNow(): void {
    cancelVoicedActivityFiller();
    activeFillerEndMs = 0;
    bargeIn.endSpeaking();
    selfEchoDetector.clearAudioRef();
    // What the window had still to play is not heard: a lexical echo can only start before this.
    selfEchoDetector.notePlaybackStopped(nowMs());
    legacyAec?.reset();
    legacyRefRing?.clear();
    activeAec3?.reset();
    activeAec3RefRing?.clear();
    // A real stop: what had not played yet never will.
    selfEcho.cut();
    sendVoice({ type: "stop" });
  }

  function stopSpeaking(options: {
    preserveActiveTurn?: boolean;
    bargeInReason?: string;
    suppressBargeIn?: boolean;
  } = {}): void {
    if (inBusBargeIn) {
      return;
    }
    const activeSentinelAbortReason = utteranceBus.sentinel.getActiveAbortReason();
    const isSpeechOnlySentinelAbort =
      activeSentinelAbortReason !== null &&
      (isSpeechOnlySentinelAbortReason(activeSentinelAbortReason) ||
        isPauseOnlySentinelAbortReason(activeSentinelAbortReason));
    const preserveActiveTurn = options.preserveActiveTurn === true || isSpeechOnlySentinelAbort;
    const suppressBargeIn = options.suppressBargeIn === true || activeSentinelAbortReason !== null;
    const wasSpeakingOrActiveTurn =
      speakerPlaying ||
      bargeIn.speaking ||
      (speakThisReply && speaker !== null && !speaker.quiet) ||
      activeFillerEndMs > nowMs() ||
      activeVoiceBusTurnId !== null ||
      activeTalkerTurnId !== null;
    cancelCalledTimer();
    resetBusTextBuffers();
    // Also for the rest of this reply: text still arriving after a stop must stay unspoken.
    speakThisReply = false;
    trackTts = false;
    speakerPlaying = false;
    listener?.setGuarded(false);
    // Paused speech goes too; a reply left with words unsaid is reported as not read aloud.
    speaker?.discardRest();
    let busBargedIn = false;
    if (!preserveActiveTurn) {
      if (activeReplyAbort && !activeReplyAbort.signal.aborted) {
        activeReplyAbort.abort();
      }
      activeReplyAbort = null;
      activePrefetcher?.abortAll();
      activeStreamingCascade?.cancelActiveReply();
      if (activeTalkerTurnId && activeTalkerReasoner) {
        const talkerTurnId = activeTalkerTurnId;
        const talkerReasoner = activeTalkerReasoner;
        if (activeVoiceBusTurnId === talkerTurnId) {
          activeVoiceBusTurnId = null;
          activeTurnSpeechInputEndedAtMs = null;
        }
        activeTalkerTurnId = null;
        if (!suppressBargeIn) {
          inBusBargeIn = true;
          try {
            talkerReasoner.bargeIn(
              talkerTurnId,
              options.bargeInReason ?? "user_barge_in",
            );
            busBargedIn = true;
          } finally {
            inBusBargeIn = false;
          }
        } else {
          talkerReasoner.completeTurn(talkerTurnId);
        }
      }
    }
    if (
      !busBargedIn &&
      !suppressBargeIn &&
      (options.bargeInReason !== undefined || (!preserveActiveTurn && wasSpeakingOrActiveTurn))
    ) {
      const targetTurnId = activeVoiceBusTurnId ?? activeTalkerTurnId ?? undefined;
      if (!preserveActiveTurn) {
        activeVoiceBusTurnId = null;
        activeTurnSpeechInputEndedAtMs = null;
      }
      inBusBargeIn = true;
      try {
        utteranceBus.triggerBargeIn(targetTurnId, options.bargeInReason ?? "user_barge_in");
      } finally {
        inBusBargeIn = false;
      }
    } else if (!preserveActiveTurn && activeVoiceBusTurnId) {
      const turnToFinalize = activeVoiceBusTurnId;
      activeVoiceBusTurnId = null;
      activeTurnSpeechInputEndedAtMs = null;
      utteranceBus.finalizeTurn(turnToFinalize);
    }
    silenceNow();
  }

  /** Paused speech picks up again from the sentence after the one he cut into. */
  function resumeSpeaking(): void {
    cancelCalledTimer();
    if (!speaker?.paused) return;
    // Talking over her again interrupts her again.
    interruptedForCurrentSpeech = false;
    speaker.resume();
  }

  /** Whether the brain's work waits for his words, or may: a hold still being asked counts. */
  function heldNow(): boolean {
    return brainHeld || holdInFlight;
  }

  /** Tells the brain how his words came out, while it holds (or may hold) its work. */
  function release(how: VoiceHoldRelease): void {
    if (heldNow()) deps.releaseHold?.(how);
  }

  /** Tells the hold what the listener is doing, while there is one, once per change. */
  function reportListener(state: HoldListenerState): void {
    if (!heldNow() || state === toldListenerState) return;
    toldListenerState = state;
    deps.holdListenerState?.(state);
  }

  /** Asks the brain to hold its work until his words are known. */
  function askHold(holdBrain: () => Promise<HoldForWordsResult>): void {
    // A new barge-in: what was said about an earlier ask is not about this one.
    const ask = ++holdAsks;
    holdInFlight = true;
    settledWhileInFlight = false;
    toldListenerState = null;
    let answer: Promise<HoldForWordsResult>;
    try {
      answer = holdBrain();
    } catch (error) {
      answer = Promise.reject(error);
    }
    void answer.then(
      (result) => {
        if (ask !== holdAsks) return;
        holdInFlight = false;
        brainHeld = result === "held" && !settledWhileInFlight;
        timeCalledPause();
      },
      (error: unknown) => {
        console.error("[voice] hold failed:", error);
        // Not known to hold anything: nothing is waited on.
        if (ask !== holdAsks) return;
        holdInFlight = false;
        brainHeld = false;
        timeCalledPause();
      },
    );
  }

  /** His words can no longer come: held work goes on, unless words already said are routed. */
  function noWordsComing(): void {
    if (routingUtterances > 0) return;
    release("no-words");
    reportListener("idle");
  }

  /** The wait after her name alone is over: it is no longer timed. */
  function cancelCalledTimer(): void {
    calledWait = false;
    clearCalledTimer();
  }

  /** He may be starting to speak: the wait after her name alone goes on, untimed for now. */
  function clearCalledTimer(): void {
    if (calledTimer !== null) {
      clearTimeout(calledTimer);
      calledTimer = null;
    }
  }

  /** Her name alone, with nothing held to time out: the pause ends after the called limit. */
  function startCalledTimer(): void {
    if (calledTimer !== null) clearTimeout(calledTimer);
    calledTimer = setTimeout(() => {
      calledTimer = null;
      if (speaker?.paused) stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true });
    }, HOLD_CALLED_LIMIT_MS);
    if (typeof calledTimer === "object" && "unref" in calledTimer) {
      calledTimer.unref();
    }
  }

  /**
   * Her name alone was routed while the hold was still being asked, and the answer holds
   * nothing: no hold's called limit will end the pause, so this one does.
   */
  function timeCalledPause(): void {
    if (calledWait && speaker?.paused && calledTimer === null && !heldNow()) {
      startCalledTimer();
    }
  }

  /** Once his words are routed, the hold hears what the listener is doing now. */
  function afterRouting(route: UtteranceRoute): void {
    if (route !== "called") {
      reportListener("idle");
      return;
    }
    reportListener("called");
    calledWait = true;
    if (!heldNow()) startCalledTimer();
  }

  /** Words that were not for her: paused speech picks up again, and what he heard is spent. */
  function notForHer(): UtteranceRoute {
    clearUtterancePcm();
    release("not-for-her");
    if (speaker?.paused) {
      lastBargeInSnapshot = null;
      resumeSpeaking();
    }
    return "not-for-her";
  }

  function applyCallHushing(signal: CallHushingSignal, state: CallHushingState | null): void {
    const wasActive = callHushingSignalState.active;
    callHushingSignalState = { ...signal };
    if (signal.active && !wasActive) {
      // Immediately hush ongoing proactive or wake-triggered speech when an external call starts.
      if (replyWasInitiated || (nameRequired() && !explicitPushToTalk && speakerPlaying)) {
        stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true });
      }
    }
    deps.onCallHushingChange?.({ ...signal }, state);
  }

  let unsubscribeCallHushing: (() => void) | null = activeCallHushingMonitor
    ? activeCallHushingMonitor.onSignal((signal, state) => applyCallHushing(signal, state))
    : null;

  function attachCallHushingMonitor(monitor: CallHushingMonitor | null): void {
    unsubscribeCallHushing?.();
    unsubscribeCallHushing = null;
    activeCallHushingMonitor = monitor;
    if (monitor) {
      applyCallHushing(monitor.getSignal(), monitor.getState());
      unsubscribeCallHushing = monitor.onSignal((signal, state) => applyCallHushing(signal, state));
    }
  }

  function setCallHushing(signal: CallHushingSignal): void {
    applyCallHushing(signal, activeCallHushingMonitor?.getState() ?? null);
  }

  function clearUtterancePcm(): void {
    for (const chunk of utterancePcmChunks) scrubAudioBuffer(chunk);
    utterancePcmChunks = [];
    utterancePcmSamples = 0;
    if (pendingVadTrimmedAudio) {
      scrubAudioBuffer(pendingVadTrimmedAudio);
      pendingVadTrimmedAudio = null;
    }
  }

  function takeUtteranceTonePcm(): Float32Array {
    // Prefer `Listener`'s VAD-trimmed utterance PCM so pre-speech room noise cannot skew vocal
    // tone classification; fall back to the bounded raw PCM ring only when VAD audio is absent.
    const vadAudio =
      pendingVadTrimmedAudio && pendingVadTrimmedAudio.length > 0
        ? pendingVadTrimmedAudio.slice()
        : null;
    if (vadAudio) {
      clearUtterancePcm();
      return vadAudio;
    }
    if (utterancePcmSamples === 0 || utterancePcmChunks.length === 0) {
      clearUtterancePcm();
      return new Float32Array(0);
    }
    const merged = new Float32Array(utterancePcmSamples);
    let offset = 0;
    for (const chunk of utterancePcmChunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    clearUtterancePcm();
    return merged;
  }

  function setExplicitPushToTalk(active: boolean): void {
    explicitPushToTalk = active;
  }

  function expressiveTtsStatus(): ExpressiveGpuTtsStatus | null {
    if (voiceBackend instanceof ExpressiveGpuTtsBackend) {
      return voiceBackend.status();
    }
    const rawCfg = deps.expressiveGpuTtsConfig?.() ?? deps.config.value.voice.expressiveGpuTts;
    if (!rawCfg) return null;
    const merged: ExpressiveGpuTtsConfig = {
      enabled: false,
      userConsented: false,
      mode: "off",
      engine: "qwen3-tts",
      endpointUrl: "",
      model: "qwen3-tts-0.6b",
      voice: "astra",
      sampleRate: 24_000,
      responseFormat: "pcm_s16le",
      pinnedCertSha256: "",
      timeoutMs: 12_000,
      minVramGb: 16,
      minFreeVramGb: 2.0,
      allowBelow16GbOverride: false,
      ...rawCfg,
    };
    const elig = evaluateExpressiveGpuEligibility({
      config: merged,
      resourceGovernor: resolveResourceGovernor() ?? undefined,
      gameModeActive: gameModeActive || deps.isGameModeActive?.() === true,
      offline: deps.isOffline?.() === true,
    });
    return {
      enabled: merged.enabled,
      userConsented: merged.userConsented,
      mode: merged.mode,
      engine: merged.engine,
      activeBackend: "onnx-fallback",
      endpointHost: elig.endpoint.host,
      endpointScope: elig.endpoint.scope,
      tlsPinned: elig.endpoint.pinnedSha256.length === 64,
      pinPrefix:
        elig.endpoint.pinnedSha256.length === 64 ? elig.endpoint.pinnedSha256.slice(0, 12) : null,
      vramTier: elig.vramTier,
      gpuEligible: elig.eligible,
      gameModeYielded: gameModeActive || deps.isGameModeActive?.() === true,
      lastFallbackReason: elig.reason,
      lastError: null,
      lastLatencyMs: null,
      updatedAtMs: nowMs(),
    };
  }

  function playMicroFiller(kind: MicroFillerKind): boolean {
    if (voiceMuted) return false;
    if (
      callHushingSignalState.active &&
      !explicitPushToTalk &&
      (kind === "wake" || kind === "activity" || kind === "wakeup")
    ) {
      return false;
    }
    if (deps.config.value.voice.speak === "never") return false;
    if (deps.config.value.doNotDisturb && kind === "activity") return false;
    if (speakerPlaying && kind !== "wake") return false;
    const currentTime = nowMs();
    if (kind !== "wakeup" && currentTime - lastEarconAtMs < EARCON_COOLDOWN_MS) return false;
    const clip = fillerCache.get(kind);
    if (!clip) return false;
    lastEarconAtMs = currentTime;
    const { gainScale } = currentProsody();
    sendVoice({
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

  function playVoicedFiller(kind: VoicedFillerKind): boolean {
    if (voiceMuted) return false;
    if (callHushingSignalState.active && !explicitPushToTalk) return false;
    if (deps.config.value.voice.speak === "never") return false;
    if (deps.config.value.doNotDisturb && kind === "activity-voiced") return false;
    if (speakerPlaying && kind !== "wake-voiced") return false;
    const currentTime = nowMs();
    if (currentTime - lastVoicedFillerAtMs < VOICED_FILLER_COOLDOWN_MS) return false;
    const clip = fillerCache.nextVoiced(kind);
    if (!clip) return false;
    lastVoicedFillerAtMs = currentTime;
    const durationMs = (clip.samples.length / Math.max(1, clip.sampleRate)) * 1000;
    activeFillerEndMs = currentTime + durationMs;
    if (clip.text) selfEcho.noteHeardNow(clip.text, durationMs);
    const { gainScale } = currentProsody();
    sendVoice({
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

  /** Chunk ids for Listen clips count down from -1: her Speaker only numbers chunks 1, 2, 3, ... */
  let listenChunkId = 0;

  /** The newest Listen clip's window and the forms of its word, as echo words. One at a time. */
  let listenWindow: { from: number; to: number; forms: Set<string> } | null = null;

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
    const backend = voiceBackend;
    const { language } = deps.config.value;
    if (backend === null || !backend.supports(language)) return null;
    const { samples, sampleRate } = await backend.synthesize(voiceText, language);
    if (samples.length === 0 || sampleRate <= 0) return null;
    // The page plays this through the speakers the mic hears: note it as her own line, under an id
    // her Speaker never uses, so no other line of hers is re-timed.
    listenChunkId -= 1;
    const chunkId = listenChunkId;
    const durationMs = (samples.length / sampleRate) * 1000;
    const startedAtMs = nowMs();
    selfEchoDetector.recordSpokenText(shown, startedAtMs, chunkId, voiceText);
    selfEchoDetector.notePlaybackStarted({ chunkId, startedAtMs, durationMs });
    selfEcho.noteSent(chunkId, shown, durationMs, { alsoSaid: voiceText });
    selfEcho.ack({ chunkId, startedAtMs, durationMs, phase: "started" });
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

  function ackPlaybackStart(ack: VoicePlaybackAck): void {
    selfEcho.ack(ack);
    if (ack.chunkId !== undefined) {
      speaker?.ackChunkPlaybackStart(ack.chunkId, ack.startedAtMs, ack.durationMs);
    }
    const turnStart = deps.hearing?.transcriptAt();
    if (ack.chunkId !== undefined && turnStart !== undefined && ack.startedAtMs >= turnStart) {
      deps.hearing?.mark(
        ack.phase === "started" ? "answerStarted" : "answerScheduled",
        ack.startedAtMs,
      );
    }
    bargeIn.ackPlaybackStart(ack);
    selfEchoDetector.notePlaybackStarted(ack);
  }

  function captureSpatialForTurn(): Promise<SpatialContext | null> {
    const gen = ++spatialCaptureGen;
    const captureTask = resolveSpatialBinder()
      .capture()
      .then((ctx) => {
        if (gen === spatialCaptureGen) {
          pendingSpatialContext = ctx;
        }
        deps.onSpatialCaptured?.(ctx);
        return ctx;
      })
      .catch(() => null);
    pendingSpatialPromise = captureTask;
    return captureTask;
  }

  function triggerSpeechInterruption(bargeEvent?: BargeInEvent): void {
    if (interruptedForCurrentSpeech) return;
    const activelySpeaking =
      speakerPlaying ||
      bargeIn.speaking ||
      (speakThisReply && speaker !== null && !speaker.quiet && !speaker.paused) ||
      activeFillerEndMs > nowMs();
    if (!activelySpeaking) return;
    // Permit interrupting active replies (both proactive/initiated AND long replies answering
    // the user whose follow-up window expired while she was still speaking!).
    const answeringUserRightNow = !replyWasInitiated && (speakerPlaying || bargeIn.speaking || speakThisReply);
    if (nameRequired() && !conversationOpen() && !replyWasInitiated && !answeringUserRightNow) {
      return;
    }
    interruptedForCurrentSpeech = true;
    // A pause of its own: a wait after her name alone, from before this speech, is over.
    cancelCalledTimer();
    deps.hearing?.interrupted(Date.now());
    // Paused, not dropped: his words, once known, pick her speech up again or discard it.
    const report = speaker?.pauseForBargeIn();
    const chosen = report ?? bargeEvent;
    if (chosen) {
      lastBargeInSnapshot = {
        fullText: chosen.fullText,
        heardText: chosen.heardText,
        spokenWordOffset: chosen.spokenWordOffset,
        elapsedMs: chosen.elapsedMs,
        atMs: Date.now(),
      };
    }
    // Keep the follow-up window open for the user's interrupting utterance so it isn't dropped
    // by the wake-word gate after a long reply to him. Not after a line she started: that opens
    // no conversation (8B), so a nameless talk-over may be meant for someone else (#184 on main
    // opens it for both; on next, his call of 2026-12-15).
    if (!replyWasInitiated) {
      const interruptedAt = Date.now();
      conversationOpenUntil = interruptedAt + CONVERSATION_WINDOW_MS;
      lastNamedAt = interruptedAt;
    }
    // Her work waits for his words too, where the brain can hold it. A held reply may resume, so
    // its signal is aborted only here, where nothing holds it, or when stopSpeaking() ends it.
    if (deps.holdBrain) askHold(deps.holdBrain);
    else {
      if (activeReplyAbort && !activeReplyAbort.signal.aborted) {
        activeReplyAbort.abort();
      }
      deps.interruptBrain();
    }
    const pausedForWords = speaker?.paused === true;
    if (!deps.holdBrain && activeTalkerTurnId && activeTalkerReasoner) {
      const talkerTurnId = activeTalkerTurnId;
      const talkerReasoner = activeTalkerReasoner;
      if (activeVoiceBusTurnId === talkerTurnId) {
        activeVoiceBusTurnId = null;
        activeTurnSpeechInputEndedAtMs = null;
      }
      activeTalkerTurnId = null;
      inBusBargeIn = true;
      try {
        talkerReasoner.bargeIn(talkerTurnId, "user_barge_in");
      } finally {
        inBusBargeIn = false;
      }
    } else {
      const targetTurnId = activeVoiceBusTurnId ?? activeTalkerTurnId ?? undefined;
      if (!pausedForWords) {
        activeVoiceBusTurnId = null;
        activeTurnSpeechInputEndedAtMs = null;
      }
      inBusBargeIn = true;
      try {
        utteranceBus.triggerBargeIn(
          targetTurnId,
          deps.holdBrain ? "user_barge_in_pause" : "user_barge_in",
          pausedForWords ? { preserveTurnForPause: true } : undefined,
        );
      } finally {
        inBusBargeIn = false;
      }
    }
    silenceNow();
  }

  /** Whether an answer given here, without the brain, may make a sound (an earcon) now. */
  function canEmitHereAudio(isLocked: boolean): boolean {
    return (
      !voiceMuted &&
      !isLocked &&
      deps.config.value.voice.speak !== "never" &&
      !(callHushingSignalState.active && !explicitPushToTalk)
    );
  }

  /** Whether an answer given here, without the brain, may be spoken now. */
  function canSpeakHere(isLocked: boolean): boolean {
    return (
      canEmitHereAudio(isLocked) &&
      speaker?.canSpeak === true &&
      (voiceBackend?.modelsMissing?.().length ?? 0) === 0
    );
  }

  /**
   * Reads out the exact text "read me the exact …" asked for: the reader's only way to speak. The
   * text may be anyone's (a tool's own words), so its audio is marked as outside text.
   */
  function speakReadOut(line: string): void {
    speaker?.say(line, { outsideText: true });
  }

  /**
   * Speaks a practice's fixed line (phase 9 E1), only where an answer given here may be (not
   * muted, not locked, not set never to speak). A line naming a file found in his folder
   * (`outsideText`) is marked as outside text, as a read-out is; every other line is hers.
   */
  function sayPracticeLine(text: string, outsideText = false): void {
    if (text.trim().length === 0 || !canSpeakHere(deps.isScreenLocked?.() === true)) return;
    speaker?.say(text, { outsideText });
  }

  /** Practice work failed where it runs: his words were answered already, so it is only logged. */
  function warnPractice(error: unknown): void {
    console.warn("[voice] practice:", error instanceof Error ? error.message : String(error));
  }

  /**
   * Starts practice work without waiting for it: "done" runs the outcome check, which waits on
   * his folder for seconds, and no voice path waits on that. It neither throws nor rejects.
   */
  function fireAndForget(work: () => unknown): void {
    try {
      void Promise.resolve(work()).catch(warnPractice);
    } catch (error) {
      warnPractice(error);
    }
  }

  /**
   * The practice running now: embedded, her daemon's own (`active()`); attached, the one in the
   * last coach payload, reached through `commandAttachedPractice`. Null when none runs.
   */
  function runningPractice(isAttached: boolean): RunningPractice | null {
    const runs = deps.practiceRuns?.() ?? null;
    if (runs) {
      const active = runs.active();
      if (!active) return null;
      return {
        asking: active.asking,
        askedAt: active.askedAt ?? null,
        command: (action, pick) => {
          fireAndForget(() => runs.command(action, pick));
          return Promise.resolve(true);
        },
        end: () => fireAndForget(() => runs.endAsStopped()),
      };
    }
    const shown = isAttached ? attachedPractice : null;
    const remote = deps.commandAttachedPractice;
    if (!shown || !remote) return null;
    // A card showing its end line, with no question on it, is over, as embedded, where `active()`
    // is null then.
    if (shown.asking === undefined && typeof shown.say === "string" && shown.say.length > 0) {
      return null;
    }
    return {
      asking: shown.asking ?? null,
      askedAt: shown.asking === "did-it-work" ? (attachedAsk?.at ?? null) : null,
      command: async (action, pick) => {
        try {
          const { acted, running } = await remote(action, pick);
          // A practice still running took his words even when they did nothing (a second "done"
          // during the check, a hint already shown): answered here, as embedded.
          if (acted || running) return true;
        } catch (error) {
          // Her daemon did not answer: what the card showed is forgotten, and his words are taken
          // here all the same. Her brain runs in that daemon, so words sent on would reach
          // nothing, and a "done" sent on while its check may still run there could be praised.
          warnPractice(error);
          if (attachedPractice === shown) attachedPractice = null;
          return true;
        }
        // No practice runs there now (it ended, or its question closed): what the card showed is
        // stale, so it is forgotten, and his words go on.
        if (attachedPractice === shown) attachedPractice = null;
        return false;
      },
      end: () => fireAndForget(() => remote("stop")),
    };
  }

  /** Attached: notes the practice in her daemon's latest coach payload (see `VoiceController`). */
  function notePracticePayload(practice: CoachPractice | null): void {
    attachedPractice = practice;
    if (practice?.asking !== "did-it-work") {
      attachedAsk = null;
      return;
    }
    const key = JSON.stringify([practice.lessonId, practice.say ?? ""]);
    if (attachedAsk?.key !== key) attachedAsk = { key, at: nowMs() };
  }

  /**
   * A safety stop also ends a practice he runs, as stopped (D-15): a plain "stop", a cancel, his
   * takeover and hands-off, never "stop talking". Embedded, her daemon's runs end whatever they
   * hold, a card left up after its line included; attached, her daemon is asked while the last
   * payload shows a practice. Nothing here waits or throws: the stop goes on as before.
   */
  function endPracticeAsStopped(isAttached: boolean): void {
    fireAndForget(() => {
      const runs = deps.practiceRuns?.() ?? null;
      if (runs) return runs.endAsStopped();
      const remote = deps.commandAttachedPractice;
      return isAttached && attachedPractice && remote ? remote("stop") : undefined;
    });
  }

  /**
   * His words were answered here, without the brain: a fast or voice command, or one refused
   * here. What she was saying when they cut her off is spent with them. Kept, it would go with
   * his next sentence as though that one had interrupted her. `how` releases a hold on her work;
   * null for a stop, which ends the work instead.
   */
  function answeredWithoutBrain(said: string, how: VoiceHoldRelease | null): void {
    if (how !== null) release(how);
    spatialCaptureGen += 1;
    pendingSpatialPromise = null;
    pendingSpatialContext = null;
    lastBargeInSnapshot = null;
    sendVoice({ type: "heard", text: said, noReply: true });
  }

  /**
   * A timer follow-up as the gate that acts on it would read it. In-process, her fast memory reads
   * it against the bound timer; attached, the desktop holds no memory (her daemon reads his raw
   * words), so the shape alone counts.
   */
  function followUpAsHeard(text: string): boolean {
    const followUps = resolveFastFollowUps();
    if (followUps === null) return isTimerEditShape(text);
    return followUps.read(text, resolveFastVoiceTimers())?.parsed !== undefined;
  }

  /**
   * True when his words, as heard, are something a gate in `handleUtterance` acts on without the
   * model: her name, "stop reading", a fast command or a follow-up to one, a voice command, a
   * stop, silence, takeover or cancel, or a read-back. Each is asked with that gate's own helper
   * and arguments. Words opening with her name count at once; any others reach the gates whole,
   * as `said`. No word he taught may make such words her echo (anti-goal 1): for them only the
   * raw echo checks run, as before D1.
   */
  async function commandAsHeard(text: string): Promise<boolean> {
    const { character, voice } = deps.config.value;
    if (afterWakeName(text, voice.otherNames, character.displayName) !== null) return true;
    const wakeNames = [character.displayName, ...voice.otherNames].filter(
      (name) => name.trim().length > 0,
    );
    return (
      isSpeechPhrase(text, herFullName(character)) ||
      parseFastVoiceCommand(text) !== null ||
      followUpAsHeard(text) ||
      classifyControlCommand(text, { wakeNames }) !== null ||
      readBackAsk(text) !== null ||
      // Nothing is run: no handlers, and a dry run.
      (await dispatchVoiceCommand(text, {}, { dryRun: true })).matched
    );
  }

  /**
   * Whether a practice he runs (phase 9 E1) takes his words here, before the brain. It takes a
   * practice word, under "Which part?" too; while "Which part?" is asked, any other words as his
   * pick; while "Did it work?" is asked, his yes or no within the answer window. Any other words
   * while "Did it work?" is asked close it unanswered (stored as none) and go on. Words a safety
   * gate acts on (a stop, cancel, quiet, takeover, hands-off, a fast command or a follow-up to
   * one) are never taken; her name before his words is read past. The caller never asks about
   * words over a read-out, which may be hers. In preview nothing is sent. Attached, words her
   * daemon did not act on go on as well. It never throws: whatever fails here, his words still
   * reach every gate after it.
   */
  async function practiceTakes(
    said: string,
    fastAsHeard: boolean,
    isAttached: boolean,
    isDryRun: boolean,
  ): Promise<boolean> {
    try {
      const practice = runningPractice(isAttached);
      if (practice === null) return false;
      const { character, voice } = deps.config.value;
      const wakeNames = [character.displayName, ...voice.otherNames].filter(
        (name) => name.trim().length > 0,
      );
      // "Astra, yes" means the same with her name required or not; her name alone is no words.
      const heard = afterWakeName(said, voice.otherNames, character.displayName) ?? said;
      if (heard.trim().length === 0) return false;
      const safety =
        fastAsHeard ||
        classifyControlCommand(said, { wakeNames }) !== null ||
        (heard !== said &&
          (parseFastVoiceCommand(heard) !== null ||
            followUpAsHeard(heard) ||
            classifyControlCommand(heard, { wakeNames }) !== null));
      const word = safety ? null : parsePracticeWord(heard);
      const send = async (action: PracticeAction, pick?: string): Promise<boolean> =>
        isDryRun || (await practice.command(action, pick));
      if (practice.asking === "did-it-work") {
        // Only his next words answer it, and only within the window, as the run counts it: a
        // yes said later is unrelated words.
        const inTime = practice.askedAt !== null && nowMs() - practice.askedAt <= ANSWER_WINDOW_MS;
        if ((word === "yes" || word === "no") && inTime) return await send(word);
        // Any other words close it unanswered, then go on as they would.
        if (!isDryRun) practice.end();
        return false;
      }
      if (safety) return false;
      if (word !== null && word !== "yes" && word !== "no") return await send(word);
      if (practice.asking !== "which-part") return false;
      // Any other words are his pick (a number, or a step's title words), unless another gate
      // answers them without the brain ("stop coaching", "read me the exact command"), or they
      // are longer than any part's name.
      if (heard.length > PRACTICE_PICK_MAX) return false;
      const otherGate =
        readBackAsk(heard) !== null ||
        isSpeechPhrase(heard, herFullName(character)) ||
        (await dispatchVoiceCommand(heard, {}, { dryRun: true })).matched;
      if (otherGate) return false;
      return await send("pick", heard);
    } catch (error) {
      warnPractice(error);
      return false;
    }
  }

  async function handleUtterance(
    text: string,
    sttMs?: number,
    audioStats?: ListenerUtteranceAudioStats,
    speechEndAt?: number,
    speechStartAt?: number,
  ): Promise<UtteranceRoute> {
    // Lowered where `onUtterance` hears the route (or the failure).
    routingUtterances += 1;
    cancelCalledTimer();
    reportListener("busy");
    if (!listening) return "not-for-her";
    // A-3b: During an active OS call (Discord, Zoom, Meet, Teams, etc.), automatically hush
    // always-listening / wake-word interruptions while still allowing explicit push-to-talk / click.
    if (callHushingSignalState.active && nameRequired() && !explicitPushToTalk) {
      return notForHer();
    }
    // Her own voice heard back through the mic is not his: dropped before anything routes it.
    const droppedAsWordEcho = (): UtteranceRoute => {
      console.log(`[voice] self-echo: dropped ${echoWords(text).length} words`);
      if (process.env["AI_CHAN_DEBUG"]) console.log(`[debug] self-echo: ${JSON.stringify(text)}`);
      return notForHer();
    };
    if (isListenEcho(text, speechStartAt) || selfEcho.isEcho(text, speechStartAt, speechEndAt)) {
      return droppedAsWordEcho();
    }
    // Lexical self-echo suppression: if loudspeaker bleed causes STT to transcribe Astra's own
    // just-spoken TTS sentence (not a stop/control imperative and not explicit push-to-talk),
    // drop it cleanly so she never interrupts or answers herself. Only speech that began while
    // her sentence played (or just after) can be that: words he starts after she finished are his.
    if (
      !explicitPushToTalk &&
      selfEchoDetector.isSpokenEchoTranscript(text, nowMs(), speechStartAt).isSelfEcho
    ) {
      return notForHer();
    }
    // Her display text may be what the recognizer wrote as the words he taught, so her line may
    // be his words only as corrected. That copy is for the two checks above only, asked after
    // them, so words with nothing taught in them are judged at once as before. Words that are a
    // command as heard are never dropped on the copy: no entry may mask a command (anti-goal 1).
    const echoCopy = correctedEchoCopy(text);
    if (echoCopy !== null) {
      const copyWordEcho = selfEcho.isEcho(echoCopy, speechStartAt, speechEndAt);
      const copyEcho =
        copyWordEcho ||
        (!explicitPushToTalk &&
          selfEchoDetector.isSpokenEchoTranscript(echoCopy, nowMs(), speechStartAt).isSelfEcho);
      if (copyEcho && !(await commandAsHeard(text))) {
        return copyWordEcho ? droppedAsWordEcho() : notForHer();
      }
    }
    // Speech that starts while she reads outside text aloud may be that text heard back, at any
    // length: it may only stop, quiet or read, and the brain gets it as words that may not be his.
    // Decided here, before anything acts or cuts her audio.
    const overReadOut = selfEcho.startsInOutsideText(speechStartAt);
    if (process.env["AI_CHAN_DEBUG"]) console.log(`[debug] heard: ${JSON.stringify(text)}`);
    let said = text;
    if (nameRequired()) {
      let rest: string | null;
      if (audioStats && !conversationOpen()) {
        // Live room wake-word gate: verify SNR + optional speaker cosine + wake name before waking.
        const gate = evaluateWakeRoomGate({
          text,
          otherNames: deps.config.value.voice.otherNames,
          characterName: deps.config.value.character.displayName,
          signalRms: audioStats.signalRms,
          noiseFloorRms: audioStats.noiseFloorRms,
          ...(audioStats.speakerCosine !== undefined
            ? { speakerCosine: audioStats.speakerCosine }
            : {}),
          ...(deps.minWakeSnrDb !== undefined ? { minSnrDb: deps.minWakeSnrDb } : {}),
        });
        if (!gate.accepted) return notForHer();
        rest = gate.remainder;
      } else {
        rest = afterWakeName(
          text,
          deps.config.value.voice.otherNames,
          deps.config.value.character.displayName,
        );
      }
      // Not addressed to her, and not a follow-up to what she just said: not for her.
      if (rest === null && !conversationOpen()) return notForHer();
      if (rest !== null) {
        // Her name was said: come forward, wherever she was.
        const window = deps.mainWindow();
        if (window && !window.isVisible()) window.showInactive();
        lastNamedAt = Date.now();
        conversationOpenUntil = Date.now() + CONVERSATION_WINDOW_MS;
        // Said to her by name: she turns to look at him (no words go with it).
        sendVoice({ type: "addressed" });
        if (rest.length === 0) {
          // Standalone wake (`"Hey Astra"`): play a pre-cached character-matched voiced filler
          // REPLACING `speaker.say(wakeReplyFor(...))` (NEVER BOTH — zero double-speak!).
          // If voiced cooldown is active, emit only the soft harmonic earcon.
          // Paused speech stays paused, and what he heard stays kept: his words are still to come.
          clearUtterancePcm();
          sendVoice({ type: "heard", text, noReply: true });
          if (!voiceMuted && deps.config.value.voice.speak !== "never") {
            const voicedPlayed = playVoicedFiller("wake-voiced");
            if (!voicedPlayed) {
              playMicroFiller("wake");
            }
          }
          return "called";
        }
        // Inline wake (`"Hey Astra, what time is it?"`): soft harmonic earcon ONLY (never voiced filler).
        playMicroFiller("wake");
        said = rest;
      }
    }
    conversationOpenUntil = Date.now() + CONVERSATION_WINDOW_MS;

    // "Stop reading" silences her voice and nothing else; it is never sent to the brain. Her
    // name is the one the brain reads "keep going" with, so the two never disagree.
    const herName = herFullName(deps.config.value.character);
    if ((speakerPlaying || speaker?.paused) && isSpeechPhrase(said, herName)) {
      clearUtterancePcm();
      stopSpeaking({ preserveActiveTurn: true, bargeInReason: "silence_voice" });
      answeredWithoutBrain(said, "words");
      return "speech-phrase";
    }
    // Pure continuation / negated-cancel while work is held ("keep going", "don't stop
    // everything", "wait, don't abort", "never mind, don't stop everything"): release the hold
    // cleanly and resume paused speech so the original held work finishes uninterrupted instead
    // of falling through into the edit path. Over paused speech alone (nothing held), a pure
    // negated-cancel resumes speech rather than discarding it or forwarding it as a prompt.
    if (
      !overReadOut &&
      ((heldNow() && isWorkPhrase(said, herName)) ||
        (speaker?.paused === true && isNegatedCancelPhrase(said, herName)))
    ) {
      clearUtterancePcm();
      if (speaker?.paused) resumeSpeaking();
      answeredWithoutBrain(said, "words");
      return "answered-here";
    }
    // Whether her voice was out when his words came, read before the pause they end is dropped.
    const voiceWasOut = speakerPlaying || speaker?.paused === true;
    // #229: a stop with a disqualifying modifier ("stop it if…", "don't stop") is no stop.
    const disqualifyingControlUtterance = hasDisqualifyingControlModifier(text);
    const controlWakeNames = [
      deps.config.value.character.displayName,
      ...deps.config.value.voice.otherNames,
    ].filter((name) => name.trim().length > 0);
    const preClassifiedSilence =
      !disqualifyingControlUtterance && !/\b(?:mute|unmute)\b/i.test(said)
        ? classifyControlCommand(said, { wakeNames: controlWakeNames })
        : null;
    const isActiveSilenceCommand =
      preClassifiedSilence?.kind === "silence_voice" &&
      (voiceWasOut || heldNow()) &&
      opensWithPhrase(
        afterWakeName(said, deps.config.value.voice.otherNames, herName) ?? said,
        preClassifiedSilence.matchedPhrase,
        herName,
      );
    // Any other words to her end the pause: what she had still to say is dropped.
    // For a silence-voice directive ("don't stop everything, just quiet down", "stop talking and
    // keep going"), preserve the active turn signal so the held work continues quietly.
    if (speaker?.paused) {
      stopSpeaking(
        isActiveSilenceCommand
          ? { preserveActiveTurn: true, suppressBargeIn: true }
          : { suppressBargeIn: true },
      );
    }

    // Snapshot VAD-trimmed utterance PCM before any await of this turn's own, so a subsequent
    // utterance cannot overwrite or bleed into this turn's vocal tone classification. (The echo
    // step above may await once, when only the corrected copy would drop his words: microtasks
    // only, and the listener's audio arrives in macrotasks.)
    deps.hearing?.begin(speechEndAt !== undefined ? { speechEndAt } : {});
    deps.hearing?.mark("transcript", Date.now());
    const capturedPcm = takeUtteranceTonePcm();
    const utteranceEndedAtMs = busNowMs();
    lastSpeechInputEndedAtMs = utteranceEndedAtMs;

    // O-3a: Do NOT intercept "show me how to ..." before Brain — let Brain answer directly.
    // Only route step navigation commands when an explicit GuidedCoach session is already active.
    const isLocked = deps.isScreenLocked?.() === true;
    const isHandsOff = deps.config.value.handsOff === true;
    // Resolve dry-run / preview mode BEFORE any command dispatches or mutates state.
    const isDryRun = deps.isDryRunMode?.() === true || deps.brain()?.isDryRunMode?.() === true;
    const isAttached =
      deps.isAttachedToDaemon?.() === true ||
      (deps.brain() === null && typeof deps.onSpokenSend === "function");
    const pendingApproval =
      pendingPermissionIds.size > 0 || deps.hasPendingApproval?.() === true;
    const timers = resolveFastVoiceTimers();
    const followUps = resolveFastFollowUps();
    // A bare follow-up ("make that fifteen") parses to nothing. The memory reads it as the command
    // it stands for, so every gate below meets it as that command. Reading changes nothing. Over a
    // read-out it is not read: the words may be hers.
    const rawParsedFast =
      parseFastVoiceCommand(said) ??
      (overReadOut ? null : followUps?.read(said, timers)?.parsed) ??
      null;
    const parsedFast =
      rawParsedFast?.kind === "stop" && disqualifyingControlUtterance ? null : rawParsedFast;
    const fastOwnership = parsedFast ? classifyVoiceCommandOwnership(parsedFast) : null;
    // Answered here, his words release a hold on her work; a stop ends that work instead.
    const stopWord = parsedFast?.kind === "stop";
    const hereRelease = stopWord ? null : "answered-here";

    // Fail-closed lock-screen gate BEFORE either local execution or forwarding to an attached daemon.
    if (parsedFast && fastOwnership && isLocked && !fastOwnership.allowedWhenScreenLocked) {
      deps.hearing?.setRoute("fast");
      answeredWithoutBrain(said, hereRelease);
      return "answered-here";
    }

    // Over a read-out, a command that would do more than stop, quiet or read acts neither here nor
    // at her daemon: the words go to the brain, flagged.
    const actingFast =
      parsedFast !== null && overReadOut && !actsOverReadOut(parsedFast) ? null : parsedFast;

    // Unified Voice Command Contract across standalone & attached modes:
    // When desktop is attached to a running daemon, daemon-owned service commands (timers, undo,
    // task_status, app_launch — plus handsOff if no local unified bridge is wired) MUST NOT be
    // consumed locally; route them cleanly through `onSpokenSend` to the service owning state.
    const routeFastToAttachedDaemon =
      actingFast !== null &&
      fastOwnership !== null &&
      isAttached &&
      fastOwnership.owner === "daemon_service" &&
      (!fastOwnership.requiresDesktopLocalHook ||
        (actingFast.kind === "hands_off" && !deps.voiceCommandHandlers?.setHandsOff));

    // A practice he runs (phase 9 E1): its words and his answers to its questions are answered
    // here, as the coach's commands are below. Every safety phrase is left to its own gate, and
    // words over a read-out, which may be hers, are not looked at.
    if (!overReadOut && (await practiceTakes(said, rawParsedFast !== null, isAttached, isDryRun))) {
      deps.hearing?.setRoute("fast");
      answeredWithoutBrain(said, "answered-here");
      return "answered-here";
    }

    const activeCoach = resolveGuidedCoach();
    const coachActive = activeCoach?.getSession()?.active === true;
    const skipDispatchForFast =
      routeFastToAttachedDaemon || (isDryRun && parsedFast !== null);
    if (!skipDispatchForFast) {
      const handlersHere: VoiceCommandHandlers = {
        ...(activeCoach && coachActive
          ? {
              coachNext: () => activeCoach.nextStep(),
              coachPrev: () => activeCoach.prevStep(),
              coachRepeat: () => activeCoach.repeatStep(),
              coachStop: () => activeCoach.stop(),
            }
          : {}),
        // Route mute/unmute variants to `tryHandleFastVoiceCommand` so `muteState()` and
        // instant earcons stay consistent; keep "stop listening" / "go to sleep" routed here.
        ...(parsedFast?.kind === "mute" ? {} : { stopListening: () => setListening(false) }),
        // Preserve lock-screen security: allow fail-closed "hands off", block "resume hands" while locked.
        setHandsOff: (enabled) => {
          if (isLocked && !enabled) return;
          return deps.config.update({ handsOff: enabled });
        },
        ...deps.voiceCommandHandlers,
      };
      // Hands-off turned on by voice also ends a practice he runs, as stopped (D-15).
      const setHandsOffHere = handlersHere.setHandsOff;
      const commandHandlers: VoiceCommandHandlers = setHandsOffHere
        ? {
            ...handlersHere,
            setHandsOff: (enabled) => {
              if (enabled) endPracticeAsStopped(isAttached);
              return setHandsOffHere(enabled);
            },
          }
        : handlersHere;
      // Over a read-out the dispatcher is first asked, without acting, what the words would do: it
      // runs a command's handler before it names the command, so asking afterwards is too late.
      const overReadOutMatch = overReadOut
        ? await dispatchVoiceCommand(said, commandHandlers, { dryRun: true })
        : null;
      const mayDispatch =
        overReadOutMatch === null ||
        !overReadOutMatch.matched ||
        (overReadOutMatch.command !== undefined && actsOverReadOut(overReadOutMatch.command));
      const cmdResult = mayDispatch
        ? await dispatchVoiceCommand(said, commandHandlers, { dryRun: isDryRun })
        : null;
      if (cmdResult?.handled) {
        deps.hearing?.setRoute("fast");
        answeredWithoutBrain(said, hereRelease);
        return "answered-here";
      }
    }

    // A stop said over held work stops it even in preview, with no preview reply: what it holds
    // must not go on.
    if (isDryRun && stopWord && heldNow()) {
      deps.interruptBrain();
      stopSpeaking();
      deps.hearing?.setRoute("fast");
      answeredWithoutBrain(said, null);
      return "answered-here";
    }

    // Unified 3-way interruption & control separation (`silence_voice` | `pointer_takeover` | `cancel_task`).
    // Explicit persistent mute toggles ("mute voice", "mute mic", "unmute") continue to `tryHandleFastVoiceCommand`,
    // whereas compound silence directives ("Stop talking and keep going", "Stop reading, keep working") silence TTS
    // ONLY without aborting active background jobs or missions!
    // On next (sync 28): each branch answers here the way next's other answered-here paths do (route
    // "answered-here", the hearing route, a hold release). Over a read-out only silence acts, by next's
    // rule that nothing doing more than stop, quiet or read acts there; the rest goes on below.
    // Silence acts only on a voice that was out, and only when the silence words open his: as
    // with "stop reading", words she cannot act on go to the brain, and a name that is not hers
    // ("Kira, stop talking" under an untrusted import) commands nothing.
    const isExplicitMuteToggle = parsedFast?.kind === "mute" && /\b(?:mute|unmute)\b/i.test(said);
    const classified =
      isExplicitMuteToggle || disqualifyingControlUtterance
        ? null
        : classifyControlCommand(said, { wakeNames: controlWakeNames });
    const controlCmd =
      classified?.kind === "silence_voice" &&
      !(
        (voiceWasOut || heldNow()) &&
        opensWithPhrase(
          afterWakeName(said, deps.config.value.voice.otherNames, herName) ?? said,
          classified.matchedPhrase,
          herName,
        )
      )
        ? null
        : classified;
    if (controlCmd && (!overReadOut || controlCmd.kind === "silence_voice")) {
      const sep = resolveControlSeparation();
      if (controlCmd.kind === "silence_voice") {
        const receipt = await sep.silenceVoice(controlCmd.matchedPhrase);
        stopSpeaking({ preserveActiveTurn: true, bargeInReason: "silence_voice" });
        lastControlReceiptState = receipt;
        deps.onControlCommandReceipt?.(receipt);
        // Her work goes on, quietly: his words release a hold on it.
        deps.hearing?.setRoute("fast");
        answeredWithoutBrain(said, "answered-here");
        return "answered-here";
      }
      if (controlCmd.kind === "pointer_takeover") {
        // Her hands read hands-off, not the takeover, so held work let go on could take the mouse
        // from him: a takeover over held work ends that work, as a stop does (in preview too), and
        // before anything is awaited. With nothing held it acts as on main.
        const endHeldWork = heldNow();
        if (endHeldWork) {
          deps.interruptBrain();
          stopSpeaking();
        }
        if (!isDryRun) {
          // His takeover also ends a practice he runs, as stopped (D-15).
          endPracticeAsStopped(isAttached);
          const receipt = await sep.pointerTakeover("voice_command", {
            reason: controlCmd.matchedPhrase,
            alsoSilenceVoice: controlCmd.alsoSilenceVoice,
            // Her hands stop for real: her daemon holds back whatever works his mouse, keyboard
            // or windows. "Resume hands" gives them back (not while the PC is locked).
            stopHands: async () => (await deps.holdHands?.(true)) === true,
          });
          if (controlCmd.alsoSilenceVoice) {
            stopSpeaking({ preserveActiveTurn: true, bargeInReason: "pointer_takeover_silence" });
          }
          lastControlReceiptState = receipt;
          deps.onControlCommandReceipt?.(receipt);
          // Her daemon did not take the hold (it refused, or did not answer): he must not believe
          // her hands stopped.
          if (deps.holdHands && !receipt.handsStopped) {
            sendVoice({
              type: "error",
              message:
                'She could not hold her hands back, so she may still use your mouse and keyboard. To stop her, say "hands off" or switch on "Hands off the controls" in the tray menu.',
            });
          }
        }
        deps.hearing?.setRoute("fast");
        answeredWithoutBrain(said, endHeldWork ? null : "answered-here");
        return "answered-here";
      }
      if (controlCmd.kind === "cancel_task") {
        // A cancel that ran ends her work, so it releases no hold (as a stop does); one withheld by
        // a pending approval or the lock only quiets her, and his words release the hold.
        let cancelled = false;
        if (!isDryRun) {
          // A cancel also ends a practice he runs, as stopped (D-15), withheld or not: a stopped
          // practice counts for nothing, so ending one costs him nothing.
          endPracticeAsStopped(isAttached);
          if (pendingApproval || isLocked) {
            stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true });
          } else {
            const receipt = await sep.cancelTask(controlCmd.matchedPhrase);
            deps.interruptBrain();
            stopSpeaking({ bargeInReason: "cancel_task" });
            const inbox = resolveMissionInbox();
            if (inbox) {
              await inbox.act({ action: "stop" }, { source: "voice" }).catch(() => undefined);
            } else if (isAttached && deps.stopAttachedTask) {
              await deps.stopAttachedTask({ source: "voice" }).catch(() => undefined);
            }
            lastControlReceiptState = receipt;
            deps.onControlCommandReceipt?.(receipt);
            cancelled = true;
          }
        }
        deps.hearing?.setRoute("fast");
        answeredWithoutBrain(said, cancelled ? null : "answered-here");
        return "answered-here";
      }
    }

    // Attached with no hands-off switch here, "hands off" goes to her daemon as words: a practice
    // he runs there ends all the same (D-15).
    if (
      routeFastToAttachedDaemon &&
      actingFast?.kind === "hands_off" &&
      actingFast.enabled &&
      !isDryRun
    ) {
      endPracticeAsStopped(isAttached);
    }

    // Zero-LLM desktop fast voice command path (< 30 ms): handles desktop-local hardware/UI commands
    // (always) and daemon-owned commands (only in standalone mode; attached mode routes them to daemon),
    // with preview / dry-run resolved BEFORE any mutation.
    if (actingFast && !routeFastToAttachedDaemon) {
      const blockedMutation =
        !isDryRun &&
        ((actingFast.kind === "undo" && (isHandsOff || pendingApproval)) ||
          (actingFast.kind === "timer" && fastOwnership?.mutating === true && pendingApproval));
      if (blockedMutation) {
        deps.hearing?.setRoute("fast");
        answeredWithoutBrain(said, hereRelease);
        return "answered-here";
      }

      const inboxWithheld = isLocked || (pendingApproval && actingFast.kind !== "task_status");
      const missionInbox = inboxWithheld ? null : resolveMissionInbox();
      // Attached, the inbox is the daemon's: "stop" asks it there, under the same conditions.
      const stopTaskElsewhere =
        !inboxWithheld && missionInbox === null && isAttached ? deps.stopAttachedTask : undefined;
      const gameWatch = resolveGameWatch();
      const buildWatch = deps.buildWatch?.() ?? null;
      const standingOrders = deps.standingOrders?.() ?? null;
      const canEmitFastAudio = canEmitHereAudio(isLocked);
      const canSpeakFastReply = canSpeakHere(isLocked);
      // A plain stop also ends a practice he runs, as stopped (D-15); a preview ends nothing.
      if (actingFast.kind === "stop" && !isDryRun) endPracticeAsStopped(isAttached);

      // The cue and any short spoken reply play from inside the fast path, so it is this turn's.
      deps.hearing?.arm();
      const fastResult = await tryHandleFastVoiceCommand(said, {
        source: "voice",
        dryRun: isDryRun,
        ...(overReadOut ? { overReadOut: true } : {}),
        nowMs: Date.now,
        ...(speechEndAt !== undefined ? { eosAtMs: speechEndAt } : {}),
        isScreenLocked: () => isLocked,
        setHandsOff: (enabled) => {
          if (isLocked && !enabled) return;
          // Hands-off turned on by voice also ends a practice he runs, as stopped (D-15).
          if (enabled) endPracticeAsStopped(isAttached);
          if (deps.voiceCommandHandlers?.setHandsOff) {
            return deps.voiceCommandHandlers.setHandsOff(enabled);
          }
          return deps.config.update({ handsOff: enabled });
        },
        timers,
        followUps,
        missionInbox,
        ...(stopTaskElsewhere ? { stopTaskElsewhere } : {}),
        gameWatch,
        buildWatch,
        standingOrders,
        marks: deps.marks?.() ?? null,
        setMuted: (muted, target) => {
          setMuted({
            ...(target === "mic" || target === "all" ? { mic: muted } : {}),
            ...(target === "voice" || target === "all" ? { voice: muted } : {}),
          });
          deps.rebuildTrayMenu();
        },
        stopSpeaking: () => {
          if (!heldNow() && (pendingApproval || isLocked)) {
            stopSpeaking({ preserveActiveTurn: true, bargeInReason: "silence_voice" });
          } else {
            stopSpeaking({ bargeInReason: "voice_stop" });
          }
        },
        interruptTurn: () => {
          // Held work always stops: what it holds is his to end, question or lock or not.
          if (heldNow() || (!pendingApproval && !isLocked)) {
            deps.interruptBrain();
          }
        },
        policyContext: () =>
          deps.brain()?.standingPolicy?.() ?? {
            workspace: process.cwd(),
            handsOff: isHandsOff,
          },
        checkAppPermission: async (targetApp) => {
          if (isLocked) {
            return { decision: "refuse", reason: "The screen is locked." };
          }
          if (isHandsOff) {
            return { decision: "refuse", reason: "Hands-off mode is enabled." };
          }
          if (pendingApproval) {
            return {
              decision: "ask",
              reason: "An approval request is already waiting for your decision.",
            };
          }
          if (deps.fastVoice?.checkAppPermission) {
            return deps.fastVoice.checkAppPermission(targetApp);
          }
          const policy = deps.brain()?.standingPolicy?.() ?? {
            workspace: process.cwd(),
            handsOff: isHandsOff,
          };
          const verdict = await toolVerdict(TOOLS.openApp, { id: targetApp.id }, policy);
          return verdict.decision === "allow"
            ? { decision: "allow" }
            : { decision: "ask", reason: verdict.reason };
        },
        ...(deps.fastVoice?.listApps ? { listApps: deps.fastVoice.listApps } : {}),
        ...(deps.fastVoice?.openApp ? { openApp: deps.fastVoice.openApp } : {}),
        onAudioFrame: (frame) => {
          deps.fastVoice?.onAudioFrame?.(frame);
          if (!canEmitFastAudio) return;
          deps.hearing?.mark("firstCue", Date.now());
          sendVoice({
            type: "audio",
            samples: frame.samples,
            sampleRate: frame.sampleRate,
            cues: extractExpressiveCues(frame.samples, frame.sampleRate),
            gainScale: currentProsody().gainScale,
            isFiller: true,
          });
        },
        speakShortPhrase: (reply) => {
          if (!canSpeakFastReply || voiceMuted || !speaker) return;
          const fastTurnId = nextVoiceBusTurnId();
          utteranceBus.beginTurn(fastTurnId);
          const verifiedOutcomes =
            actingFast.kind === "task_status"
              ? resolveMissionInbox()?.whereWereWe().verified
              : undefined;
          registerFastVoiceVerifiedReceipts(utteranceBus, {
            turnId: fastTurnId,
            sessionId: "desktop-voice-fast",
            commandKind: actingFast.kind,
            utterance: said,
            ok: true,
            dryRun: isDryRun,
            reply,
            verifiedOutcomes,
          });
          const decision = utteranceBus.emitChunk({
            turnId: fastTurnId,
            text: reply,
            speechInputEndedAtMs: utteranceEndedAtMs,
            firstAudioOutAtMs: busNowMs(),
          });
          if (decision.emitted && decision.text) {
            speaker.say(decision.text);
          }
          utteranceBus.finalizeTurn(fastTurnId);
        },
        ...(deps.fastVoice?.onTelemetry ? { onTelemetry: deps.fastVoice.onTelemetry } : {}),
      });

      if (!fastResult.matched) {
        deps.hearing?.disarm();
      } else {
        deps.hearing?.setRoute("fast");
        deps.fastVoice?.onResult?.(fastResult);
        // Attached, this desktop holds no fast memory: her daemon's must hear of it too. Over a
        // read-out it is left as it was, as her own process leaves it.
        if (isAttached && !isDryRun && !overReadOut) deps.clearAttachedFollowUps?.();
        answeredWithoutBrain(said, hereRelease);
        return "answered-here";
      }
    }

    // "Read me the exact command": the latest reply's block or card, read word for word here
    // without the brain. Locked, it is answered here and nothing is read. With nothing bound, the
    // brain answers.
    const readBackWant = parsedFast === null ? readBackAsk(said) : null;
    if (readBackWant !== null && isLocked) {
      deps.hearing?.setRoute("fast");
      answeredWithoutBrain(said, "answered-here");
      return "answered-here";
    }
    const readOut =
      readBackWant === null ? null : readBack.lineFor(readBackWant, deps.config.value.language);
    if (readOut !== null) {
      // What she was saying goes first; a reply left with words unsaid is marked so.
      stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true });
      if (canSpeakHere(isLocked)) {
        // The read-out is this turn's answer, so when he heard it is this turn's.
        deps.hearing?.arm();
        speakReadOut(readOut);
      }
      deps.hearing?.setRoute("fast");
      answeredWithoutBrain(said, "answered-here");
      return "answered-here";
    }

    // Check deictic intent BEFORE awaiting slow spatial capture (up to 800 ms) so normal
    // non-deictic voice turns never block on UIA / window-under-cursor probes.
    // Never augment daemon-owned fast commands with multi-line pointer context or barge-in preambles.
    const deictic = !routeFastToAttachedDaemon && isDeicticUtterance(said);
    let spatial: SpatialContext | null = null;
    if (deictic) {
      if (pendingSpatialPromise) {
        let timer: ReturnType<typeof setTimeout> | null = null;
        try {
          const raced = await Promise.race([
            pendingSpatialPromise,
            new Promise<null>((resolve) => {
              timer = setTimeout(() => resolve(null), 800);
            }),
          ]);
          if (raced) pendingSpatialContext = raced;
        } finally {
          if (timer !== null) clearTimeout(timer);
        }
        pendingSpatialPromise = null;
      }
      spatial = pendingSpatialContext;
      pendingSpatialContext = null;
      spatialCaptureGen += 1;
    } else {
      spatialCaptureGen += 1;
      pendingSpatialPromise = null;
      pendingSpatialContext = null;
    }

    const now = Date.now();
    const barge = lastBargeInSnapshot;
    lastBargeInSnapshot = null;

    // The words he taught, in place of what the recognizer wrote: for the brain and the log only.
    // `said` stays raw, so no gate above or below reads the corrected text. Words that may be her
    // own read-out, and a command routed to the daemon, are never corrected.
    const fixed =
      overReadOut || routeFastToAttachedDaemon
        ? null
        : correctTranscript(said, vocabularyNow(), languageNow());
    const heardFixed = fixed?.changed === true ? fixed : null;
    const pointerContext =
      deictic && spatial && !spatial.stale && now - spatial.capturedAtMs <= SPATIAL_CAPTURE_FRESH_MS
        ? resolveSpatialBinder().formatForPrompt(spatial)
        : "";
    // The whole message around his words: one place, so the corrected message and the one
    // without the words he taught (`heardRaw`) cannot drift apart.
    const messageFor = (words: string): string => {
      let message = words;
      if (!routeFastToAttachedDaemon && barge && now - barge.atMs <= BARGE_IN_FRESH_MS) {
        // On one line, so taking the prefix out (`ownerWordsOf`) leaves exactly his words.
        const heard = barge.heardText.replace(/\s+/g, " ");
        message = `[Interrupted mid-sentence at word ${barge.spokenWordOffset}; user heard: "${heard}"]\n${message}`;
      }
      // What the pointer was on goes with the words only when the words point at something
      // ("this", "that", "here", "fix it"). It names a window and what is in it, and with a
      // provider off this computer it would leave with the words: "what is the weather" must
      // not carry the title of whatever happened to be under the pointer.
      return pointerContext ? `${message}\n${pointerContext}` : message;
    };
    const promptText = messageFor(heardFixed?.text ?? said);
    const heardRawMessage = heardFixed === null ? null : messageFor(said);

    // Whether she may answer his words here herself (opt-in `voice.talkerReasoner`). Then the
    // window is told of them only once she knows: as answered here when she answers them, so it
    // waits for no reply from the brain, and as plain words when they go to the brain after all.
    // Told before, it keeps them waiting for a reply that never comes, and captions the next
    // reply, typed or spoken, with them.
    const talkerAtStart = ensureTalkerReasoner();
    const autoIntent =
      talkerAtStart.orchestrator &&
      talkerAtStart.eligibility.allowed &&
      !isDryRun &&
      !isHandsOff &&
      !isLocked &&
      !pendingApproval &&
      // Words begun over a read-out may be her own read-out heard back: they only stop, quiet or
      // read here, and anything else goes to the brain flagged (next's read-out echo rule).
      !overReadOut
        ? detectDelegatableSpokenIntent(said)
        : null;
    const heardLine = (): VoiceEvent =>
      heardFixed === null
        ? { type: "heard", text: said }
        : { type: "heard", text: heardFixed.text, raw: said };
    if (!autoIntent) sendVoice(heardLine());
    // Consume any ready read-only speculative prefetch triggered mid-utterance (never mutating).
    if (activePrefetcher && !isHandsOff && !isLocked) {
      const preferredKind = inferSpeculativeReadOnlyKind(said) ?? undefined;
      await activePrefetcher.consumeForUtterance(said, preferredKind).catch(() => undefined);
    }

    const toneRes =
      capturedPcm.length >= 4_000 ? classifyUserVocalTone(capturedPcm, REF_SAMPLE_RATE) : null;
    lastUserVocalTone =
      toneRes && toneRes.tone !== "neutral" && toneRes.confidence > 0 ? toneRes.tone : "neutral";
    const localBrain = deps.brain();
    const spokenOpts = {
      spoken: true as const,
      ...(isDryRun ? { dryRun: true } : {}),
      ...(sttMs === undefined ? {} : { sttMs }),
      ...(toneRes && toneRes.tone !== "neutral" && toneRes.confidence > 0
        ? { vocalTone: toneRes.tone, vocalToneConfidence: toneRes.confidence }
        : {}),
      ...(overReadOut ? { overReadOut: true as const } : {}),
      ...(heardRawMessage === null ? {} : { heardRaw: heardRawMessage }),
      // Spoken at the PC: the window draws the detail card under her reply (8B-3b).
      showsCards: true as const,
    };
    // His words are the brain's now: what the fast memory held is not what he is talking
    // about. A preview is not his turn, so it leaves the memory, and so do words that may be
    // her read-out heard back.
    if (localBrain && !isDryRun && !overReadOut) followUps?.clear();

    // Opt-in `H2.3a` / `P1-4a` Talker–Reasoner full-duplex turn start & automatic read-only delegation:
    // System-1 emits a ledger-verified backchannel with ZERO direct tool authority, while System-2
    // automatically executes safe deterministic intents (`calculate`, `get_time`, `ship_status`)
    // through single-use HMAC DelegationTokens, ToolSequenceGuard, WhisperInject audioTaint, and
    // OutcomeLedger, speaking the verified result directly without any manual RPC call.
    const talkerState = ensureTalkerReasoner();
    if (talkerState.orchestrator && talkerState.eligibility.allowed) {
      if (activeTalkerTurnId) {
        talkerState.orchestrator.completeTurn(activeTalkerTurnId);
        activeTalkerTurnId = null;
      }
      const turnId = `voice-turn-${++talkerTurnSeq}`;
      activeTalkerTurnId = turnId;
      activeVoiceBusTurnId = turnId;
      activeTurnSpeechInputEndedAtMs = utteranceEndedAtMs;
      const started = talkerState.orchestrator.beginTurn({
        turnId,
        ...(autoIntent ? { backchannelText: autoIntent.backchannelText } : {}),
      });
      if (started.backchannel && started.backchannel.text) {
        const verified = talkerState.orchestrator.verifySpokenReply(
          turnId,
          started.backchannel.text,
        );
        lastTalkerBackchannel = {
          turnId,
          text: verified.replyText,
          eligibility: started.eligibility,
          verifiedAgainstLedger: !verified.guarded,
          atMs: nowMs(),
        };
        deps.onTalkerBackchannel?.(lastTalkerBackchannel);
      }

      if (autoIntent) {
        const audioTaint = buildAudioTaintContext("voice-transcription");
        const token = talkerState.orchestrator.issueDelegationToken({
          turnId,
          sessionId: "desktop-voice",
          toolName: autoIntent.toolName,
          input: autoIntent.input,
          audioTaint,
        });
        const outcome = await talkerState.orchestrator.executeDelegatedTool({
          turnId,
          sessionId: "desktop-voice",
          token,
          toolName: autoIntent.toolName,
          input: autoIntent.input,
          audioTaint,
        });
        if (outcome.blockedBy === "hands-off" || outcome.blockedBy === "aborted") {
          if (activeTalkerTurnId === turnId) {
            talkerState.orchestrator.completeTurn(turnId);
            activeTalkerTurnId = null;
          }
          if (activeVoiceBusTurnId === turnId) activeVoiceBusTurnId = null;
          activeTurnSpeechInputEndedAtMs = null;
          scrubAudioBuffer(capturedPcm);
          // Next's route contract (8B-1): dealt with here, so the hold is released as answered.
          deps.hearing?.setRoute("fast");
          answeredWithoutBrain(said, hereRelease);
          return "answered-here";
        }
        const formattedReply = formatVerifiedDelegatedReply(autoIntent, outcome);
        if (formattedReply && outcome.executed && outcome.outcome === "ok") {
          const verifiedReply = talkerState.orchestrator.verifySpokenReply(turnId, formattedReply);
          const claimedReceiptIds = outcome.outcomeRecord?.receipt
            ? [outcome.outcomeRecord.receipt]
            : undefined;
          const busDecision = talkerState.orchestrator.emitSpokenChunk({
            turnId,
            text: verifiedReply.replyText,
            ...(claimedReceiptIds ? { claimedReceiptIds } : {}),
            speechInputEndedAtMs: utteranceEndedAtMs,
            firstAudioOutAtMs: busNowMs(),
          });
          const replyText = busDecision.emitted ? busDecision.text : "";
          lastTalkerAutoDelegation = {
            turnId,
            toolName: autoIntent.toolName,
            input: { ...autoIntent.input },
            outcome,
            replyText,
            verifiedAgainstLedger:
              !verifiedReply.guarded && !busDecision.guarded && busDecision.emitted,
            atMs: nowMs(),
          };
          deps.onTalkerAutoDelegation?.(lastTalkerAutoDelegation);

          const policy = deps.config.value.voice.speak;
          const canSpeakDelegated =
            !voiceMuted &&
            policy !== "never" &&
            !(callHushingSignalState.active && !explicitPushToTalk) &&
            (voiceBackend?.modelsMissing?.().length ?? 0) === 0;
          if (canSpeakDelegated && speaker && busDecision.emitted && replyText) {
            speakThisReply = true;
            trackTts = true;
            deps.hearing?.arm();
            speaker.say(replyText);
          }
          if (activeTalkerTurnId === turnId) {
            talkerState.orchestrator.completeTurn(turnId);
            activeTalkerTurnId = null;
          }
          if (activeVoiceBusTurnId === turnId) activeVoiceBusTurnId = null;
          activeTurnSpeechInputEndedAtMs = null;
          scrubAudioBuffer(capturedPcm);
          deps.hearing?.setRoute("fast");
          answeredWithoutBrain(said, hereRelease);
          return "answered-here";
        }
      }
    }
    // She did not answer them here (her tool failed, or the auto-answer went off meanwhile):
    // they go to the brain, which will reply.
    if (autoIntent) sendVoice(heardLine());

    // Opt-in `VO-8a`/`VO-8b` live utterance routing through taint-guarded Omni Audio Ear
    // (preserves all 5 commercial-clean bans, WhisperInject audioTaint, and unconditional RAM scrubbing).
    const omniOverride = deps.omniAudioConfig?.();
    const omniOptIn = omniOverride?.enabled ?? readVoiceRuntimeFlags(deps.config.value.voice).omniAudioEar;
    let dispatchedViaOmni = false;
    try {
      if (omniOptIn && capturedPcm.length > 0) {
        const gov = resolveResourceGovernor();
        const rec = gov ? gov.recommendProfile() : null;
        const modelId =
          omniOverride?.modelId ??
          deps.getActiveBrainModelId?.() ??
          deps.config.value.brain ??
          "";
        const totalVramGb =
          typeof omniOverride?.totalVramGb === "number" && Number.isFinite(omniOverride.totalVramGb)
            ? omniOverride.totalVramGb
            : rec
              ? rec.profile.nominalVramGb
              : 0;
        const omniOpts: LiveUtteranceOmniEarOptions = {
          modelId,
          totalVramGb,
          userOptIn: true,
          handsOff: isHandsOff || isLocked,
          ...(omniOverride?.hostRamGb !== undefined ? { hostRamGb: omniOverride.hostRamGb } : {}),
          ...(omniOverride?.coLoadedBrainActive !== undefined
            ? { coLoadedBrainActive: omniOverride.coLoadedBrainActive }
            : {}),
          ...(omniOverride?.activeBrainParamsB !== undefined
            ? { activeBrainParamsB: omniOverride.activeBrainParamsB }
            : resolveCoResidentBrainParamsB() !== undefined
              ? { activeBrainParamsB: resolveCoResidentBrainParamsB() }
              : {}),
          ...(omniOverride?.nCpuMoe !== undefined ? { nCpuMoe: omniOverride.nCpuMoe } : {}),
          ...(omniOverride?.coLoadGpuTts !== undefined
            ? { coLoadGpuTts: omniOverride.coLoadGpuTts }
            : {}),
          ...(omniOverride?.gpuTtsModelId ? { gpuTtsModelId: omniOverride.gpuTtsModelId } : {}),
          ...(omniOverride?.talkerAudioTokenMode === true ? { talkerAudioTokenMode: true } : {}),
          ...(omniOverride?.endpointUrl ? { endpointUrl: omniOverride.endpointUrl } : {}),
          ...(omniOverride?.pinnedCertSha256
            ? { pinnedCertSha256: omniOverride.pinnedCertSha256 }
            : {}),
          ...(omniOverride?.mtlsClientCertConfigured === true
            ? { mtlsClientCertConfigured: true }
            : {}),
          ...(omniOverride?.servedModelId ? { servedModelId: omniOverride.servedModelId } : {}),
          ...(rec ? { vramTier: rec.tier } : {}),
          samples: capturedPcm,
          sampleRate: REF_SAMPLE_RATE,
          transcript: promptText,
          language: deps.config.value.language,
          source: "voice-transcription",
          scrubInputOnFinish: true,
        };
        const omniResult = await withLiveUtteranceOmniEar(
          omniOpts,
          async ({ payload, quarantinedTurn, evaluation }) => {
            if (deps.onOmniAudioDispatch) {
              return await deps.onOmniAudioDispatch({
                payload,
                quarantinedTurn,
                promptText,
                sttMs,
                vocalTone: spokenOpts.vocalTone,
                vocalToneConfidence: spokenOpts.vocalToneConfidence,
                ...(overReadOut ? { overReadOut: true as const } : {}),
                ...(heardRawMessage === null ? {} : { heardRaw: heardRawMessage }),
              });
            }
            if (!localBrain) {
              return {
                dispatchedToBrain: false,
                reason: "No local Brain attached for direct Omni Audio envelope dispatch.",
              };
            }
            const envelope =
              payload.format === "wav" &&
              isOmniAudioCapableModel(null, evaluation.profile?.id ?? modelId)
                ? createOmniAudioEnvelope(payload.data, { source: "mic-ptt" })
                : null;
            const sentResult = localBrain.send(quarantinedTurn.content, {
              ...spokenOpts,
              ...(envelope ? { omniAudio: envelope } : {}),
              audioTaint: true,
            });
            const accepted = sentResult !== false;
            if (!accepted && envelope) {
              envelope.payload?.scrub();
              envelope.pcm16kWavBase64 = "";
            }
            return {
              dispatchedToBrain: accepted,
              reason: accepted
                ? "Dispatched quarantined taint-guarded Omni Audio utterance to Brain."
                : "Brain did not accept Omni Audio utterance.",
            };
          },
        );
        if (omniResult.ok) {
          dispatchedViaOmni = omniResult.result.dispatchedToBrain;
          lastOmniEarSnapshot = {
            ok: true,
            code: omniResult.evaluation.code,
            modelId: omniResult.evaluation.profile?.id ?? modelId,
            reason: withoutSecrets(omniResult.result.reason ?? omniResult.evaluation.reason),
            scrubbed: true,
            dispatchedToBrain: dispatchedViaOmni,
            taint: omniResult.taint,
            atMs: nowMs(),
          };
        } else {
          lastOmniEarSnapshot = {
            ok: false,
            code: omniResult.code,
            modelId,
            reason: withoutSecrets(omniResult.reason),
            scrubbed: true,
            dispatchedToBrain: false,
            atMs: nowMs(),
          };
        }
      }
    } finally {
      // Unconditionally zero captured utterance PCM in RAM after tone/omni processing.
      scrubAudioBuffer(capturedPcm);
    }

    if (!dispatchedViaOmni) {
      if (localBrain) {
        localBrain.send(promptText, spokenOpts);
      } else {
        deps.onSpokenSend?.(promptText, spokenOpts);
      }
    }
    return "to-brain";
  }

  /** His choice: listening on or off. A repair never undoes it. */
  function setListening(on: boolean): void {
    listenChoices += 1;
    resumeListening = false;
    pausedForRebuild = false;
    applyListening(on);
  }

  function applyListening(on: boolean): void {
    if (on && micMuted) {
      micMuted = false;
      listeningBeforeMicMute = false;
    }
    if (!listener || !speaker || on === listening) return;
    if (rebuildingVoice && on) {
      // Asked for while the voice is being swapped: do it once the swap is done.
      void voiceRebuild.then(() => applyListening(true));
      return;
    }
    listening = on;
    if (!on) {
      listener.reset();
      clearUtterancePcm();
      stopSpeaking({ suppressBargeIn: true });
      noWordsComing();
      sendVoice({ type: "state", state: "off" });
      if (deps.config.value.voice.speak === "never") {
        void OnnxVoice.disposeSharedEngines().catch(() => undefined);
      }
      return;
    }
    sendVoice({ type: "state", state: "starting" });
    // The speech models load in a second or two; one not here yet is downloaded first, when
    // the user has allowed that one.
    const canSpeak = speaker.canSpeak;
    // Without her voice model she can still listen and answer in text: said, not a failure.
    // Eagerly warm & prime Kokoro-82M CPU ONNX inference once listening turns on so the first
    // spoken clause avoids cold ONNX Runtime JIT graph compile latency (zero boot-time cost!).
    const warmVoice = (
      voiceBackend instanceof OnnxVoice && voiceBackend.modelsMissing().length === 0
        ? voiceBackend.warm({ primeInference: true })
        : speaker.warm()
    ).catch((error: unknown) => {
      if (!isHelperModelNotDownloaded(error)) throw error;
      tellVoiceNeedsDownload(error.keys);
    });
    const ears = listener;
    const choices = listenChoices;
    let earsFailed = false;
    const warmEars = listener.warm().catch((error: unknown) => {
      earsFailed = true;
      throw error;
    });
    Promise.all([warmEars, warmVoice])
      .then(() => {
        if (listener === ears) noteHearingOk();
        if (!listening) return;
        sendVoice({ type: "state", state: "listening" });
        if (!canSpeak) {
          sendVoice({
            type: "error",
            message: `She can hear you, but the light voice only speaks English, so her ${LANGUAGES[deps.config.value.language].label} replies will be text only. The designed voices speak every language: run "npm run setup-voice" once, then pick one under "Her voice" in the tray menu.`,
          });
        }
      })
      .catch((error: unknown) => {
        // Still wanted only if he has not chosen since this start (off, or the mic muted).
        const stillWanted = listening && choices === listenChoices;
        listening = false;
        sendVoice({ type: "state", state: "off" });
        sendVoice({
          type: "error",
          message: `Voice could not start: ${error instanceof Error ? error.message : String(error)}`,
        });
        // Not one being swapped out: listening stopped because a part broke, not because he chose.
        if (listener === ears && !rebuildingVoice && !isBenignFailure(error)) {
          if (stillWanted) resumeListening = true;
          noteRepairError(earsFailed ? "hearing-error" : "voice-error", error);
        }
      });
  }

  async function buildVoice(): Promise<void> {
    const { voice, language } = deps.config.value;
    const bundledRoot = resolveBundledRoot(app.getAppPath());
    const cacheDir = join(modelsDir(), "speech");
    const voiceDir = join(bundledRoot, "assets", "voice");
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
    fullVoiceReady = full !== null && (await FullVoice.isSetUp(full));
    const useLegacyPython =
      full !== null &&
      fullVoiceReady &&
      voice.engine === "full" &&
      process.env["ASTRA_NAVI_LEGACY_PYTHON_VOICE"] === "1";
    const qwenTtsUrl = process.env["ASTRA_NAVI_QWEN3_TTS_URL"]?.trim();
    const cachedLocalQwen3 = detectCachedLocalQwen3Tts(modelsDir());
    const createLocalCachedQwen3Backend = (): FullVoice | null => {
      if (!full || !fullVoiceReady || !cachedLocalQwen3.found) return null;
      return new FullVoice({
        ...full,
        ...(cachedLocalQwen3.modelDir ? { modelDir: cachedLocalQwen3.modelDir } : {}),
        mayDownload: mayDownloadHelper,
        resourceGovernor: resolveResourceGovernor() ?? undefined,
      });
    };
    const createOnnxFallback = (): OnnxVoice =>
      new OnnxVoice({
        cacheDir,
        voice: builtInVoiceFor(voice),
        speed: voice.speed,
        mayDownload: mayDownloadHelper,
        resourceGovernor: resolveResourceGovernor,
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
      fullVoiceReady &&
      cachedLocalQwen3.found;
    voiceBackend = deps.createBackendOverride
      ? deps.createBackendOverride()
      : useLegacyPython
        ? new FullVoice({
            ...full,
            ...(cachedLocalQwen3.modelDir ? { modelDir: cachedLocalQwen3.modelDir } : {}),
            mayDownload: mayDownloadHelper,
            resourceGovernor: resolveResourceGovernor() ?? undefined,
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
                resourceGovernor: resolveResourceGovernor,
                getFreeVramBytes: deps.getFreeVramBytes,
                isGameModeActive: () => gameModeActive || deps.isGameModeActive?.() === true,
                isOffline: deps.isOffline,
                isHandsOff: () => deps.config.value.handsOff === true || deps.isScreenLocked?.() === true,
                getCoResidentBrainParamsB: resolveCoResidentBrainParamsB,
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
                  resourceGovernor: resolveResourceGovernor,
                  getFreeVramBytes: deps.getFreeVramBytes,
                  isGameModeActive: () => gameModeActive || deps.isGameModeActive?.() === true,
                  isOffline: deps.isOffline,
                  isHandsOff: () => deps.config.value.handsOff === true || deps.isScreenLocked?.() === true,
                  getCoResidentBrainParamsB: resolveCoResidentBrainParamsB,
                  onStatusChange: deps.onExpressiveTtsStatusChange,
                })
              : createOnnxFallback();
    toldVoiceModelsMissing = "";
    fillerCache.refreshCharacter({
      language,
      userAddress: deps.config.value.character?.userAddress,
      displayName: deps.config.value.character?.displayName,
    });

    speaker = new Speaker({
      backend: voiceBackend,
      language,
      firstClauseFlush: true,
      getProsody: currentProsody,
      getCompanionState: deps.companionState,
      getUserVocalTone: () => lastUserVocalTone,
      // Read at each sentence, so a word he just taught applies to the next one she says.
      vocabulary: () => deps.config.value.voice.vocabulary,
      onAudio: (samples, sampleRate, meta) => {
        noteVoiceOk();
        // Cancel any pending activity/cold-KV filler timer & trigger 25 ms crossfade abort if a
        // voiced filler is currently playing the instant real TTS frame 0 arrives!
        cancelVoicedActivityFiller();
        hasEmittedAudioForTurn = true;
        if (activeFillerEndMs > 0 && nowMs() < activeFillerEndMs) {
          activeFillerEndMs = 0;
          sendVoice({ type: "stop", fadeOutMs: FILLER_ABORT_CROSSFADE_MS });
        } else {
          activeFillerEndMs = 0;
        }
        const durationMs = (samples.length / Math.max(1, sampleRate)) * 1000;
        selfEchoDetector.pushPlaybackReference(samples, sampleRate);
        if (meta?.text) {
          // The voice may have said it another way ("N S L"): the microphone hears that form too.
          selfEchoDetector.recordSpokenText(meta.text, nowMs(), meta.chunkId, meta.sayText);
        }
        legacyRefRing?.push(samples, sampleRate);
        if (meta?.chunkId !== undefined && meta.text) {
          // A read-out's chunk stays marked as outside text, so speech over it can be told.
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
        sendVoice({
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
      onBargeIn: (report) => {
        lastBargeInSnapshot = {
          ...report,
          atMs: Date.now(),
        };
      },
      // The window marks that reply as not read aloud.
      onUnspoken: (reply) => sendVoice({ type: "unspoken", reply }),
      onSynthesized: (ms) => {
        if (trackTts) deps.onTtsMs?.(ms);
      },
      onError: (message, error) => {
        // Her voice model is not here and may not be fetched: said once, not for every reply.
        if (isHelperModelNotDownloaded(error)) tellVoiceNeedsDownload(error.keys);
        else sendVoice({ type: "error", message: `She could not speak: ${message}` });
        noteRepairError("voice-error", error);
      },
    });
    const recogniseLang = LANGUAGES[language].recognise;
    activeEndpointDetector =
      deps.endpointDetector ??
      new SmartTurnV3EndpointDetector({
        resourceGovernor: resolveResourceGovernor,
      });

    // Tear down any previous streaming cascade resources cleanly on rebuild.
    await activeStreamingCascade?.dispose().catch(() => undefined);
    activeStreamingCascade = null;
    activePrefetcher?.dispose();
    activePrefetcher = null;
    activeAec3?.reset();
    activeAec3 = null;
    activeAec3RefRing?.clear();
    activeAec3RefRing = null;
    activeDecimator?.reset();
    activeDecimator = null;

    const streamCfg = resolveStreamingConfig();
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

    // Streaming ASR gate is opt-in (either explicitly injected via `deps.streamingAsrGate` OR
    // instantiated automatically when `voice.streamingCascade` is enabled on English Moonshine).
    activeStreamingAsrGate =
      deps.streamingAsrGate ??
      (streamCfg.enabled && streamCfg.moonshineStreaming !== false && recogniseLang === null
        ? new MoonshineV2StreamingGate({
            tier: "small",
            hopMs: 160,
            stabilityWindow: 2,
            resourceGovernor: resolveResourceGovernor,
            decodeWindow:
              deps.streamingDecodeWindow ??
              ((audio16k) => listener?.transcribeWindowIfLoaded(audio16k) ?? Promise.resolve("")),
            onPartial: (partialEvent) => handleStreamingPartial(partialEvent),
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
          resourceGovernor: resolveResourceGovernor,
          decodeWindow:
            deps.streamingDecodeWindow ??
            ((audio16k) => listener?.transcribeWindowIfLoaded(audio16k) ?? Promise.resolve("")),
        },
        smartTurn: {
          resourceGovernor: resolveResourceGovernor,
        },
        prefetcher: {
          executors: deps.speculativePrefetchExecutors,
        },
        ttsBackend: voiceBackend ?? undefined,
        language,
        ttsTierOptions: resolveStreamingTtsTierOptions(),
        onBargeIn: () => triggerSpeechInterruption(),
        nowMs,
      });
      activeStreamingCascade.setHandsOff(deps.config.value.handsOff === true);
      activeStreamingCascade.setLocked(deps.isScreenLocked?.() === true);
    }
    const ears: Listener = new Listener({
      cacheDir,
      mayDownload: mayDownloadHelper,
      language: recogniseLang,
      resourceGovernor: resolveResourceGovernor,
      endpointDetector: activeEndpointDetector,
      ...(activeStreamingAsrGate ? { streamingAsrGate: activeStreamingAsrGate } : {}),
      ...(legacyAec && legacyRefRing
        ? {
            aec: legacyAec,
            getRefFrame: (sampleCount: number) => legacyRefRing.pull(sampleCount),
          }
        : {}),
      bargeIn,
      selfEcho: selfEchoDetector,
      onBargeIn: (event) => {
        if (!listening) return;
        void captureSpatialForTurn();
        triggerSpeechInterruption(event);
      },
      onState: (state) => {
        if (listening) sendVoice({ type: "state", state });
        if (state === "hearing") clearCalledTimer();
        // Never "listening": the listener says that before his words are routed.
        if (state === "hearing" || state === "transcribing") reportListener("busy");
      },
      onSpeechStart: () => {
        pendingVadTrimmedAudio = null;
        clearCalledTimer();
        void captureSpatialForTurn();
        // Talking over her while she is speaking interrupts her, the way it would with a
        // person. While she is silently working, speech is just the next thing to answer:
        // a noise in the room must not cancel a running task or an approval question.
        triggerSpeechInterruption();
        reportListener("busy");
      },
      onUtteranceAudio: async (audio) => {
        // Copy `Listener`'s VAD-trimmed 16 kHz utterance PCM into our own RAM buffer (scrubbed
        // on consume/reset/dispose without mutating caller buffers), then return `false` so
        // cascaded STT proceeds normally.
        if (pendingVadTrimmedAudio) scrubAudioBuffer(pendingVadTrimmedAudio);
        pendingVadTrimmedAudio = audio.slice();
        return false;
      },
      onUtterance: (text, sttMs, _speaker, audioStats, meta) => {
        noteHearingOk();
        void handleUtterance(
          text,
          sttMs,
          audioStats,
          meta?.speechEndAt,
          meta?.speechStartAt,
        ).then(
          (route) => {
            routingUtterances -= 1;
            afterRouting(route);
          },
          (error: unknown) => {
            routingUtterances -= 1;
            // Failed routing still tells the hold, or it waits on a busy listener until its cap.
            reportListener("idle");
            console.error("[voice] routing failed:", error);
          },
        );
      },
      onEndedWithoutWords: () => {
        // After her name alone she waits for his words, and a click is not them: nothing is
        // released or resumed, what he heard is kept, and the called limit runs again.
        if (calledWait) {
          reportListener("called");
          if (!heldNow()) startCalledTimer();
          return;
        }
        // A cough or a click: no words to wait for, so held work goes on, unless words he said
        // before it are still being routed (they settle it). Paused speech: the first picks it
        // up again from the next sentence; a second in the same reply drops it.
        const routing = routingUtterances > 0;
        if (!routing) release("no-words");
        if (speaker?.paused) {
          noWordResumes += 1;
          lastBargeInSnapshot = null;
          if (noWordResumes >= 2) {
            stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true });
          } else {
            resumeSpeaking();
          }
        }
        if (!routing) reportListener("idle");
      },
      onError: (message, error) => {
        // No words will come to end a pause.
        if (speaker?.paused) stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true });
        sendVoice({ type: "error", message: `Listening failed: ${message}` });
        // A listener already replaced (or being replaced) failing late is not this one breaking.
        if (listener === ears && !rebuildingVoice) {
          noteRepairError("hearing-error", error ?? new Error(message));
        }
        // Words still being routed report the listener once they are.
        if (routingUtterances === 0) reportListener("idle");
      },
    });
    listener = ears;
  }

  /** `byRepair`: her self-repair asked for it, so his listening or mic choice made meanwhile stands. */
  async function rebuildVoice(byRepair: boolean): Promise<void> {
    const wasListening = listening;
    const choices = listenChoices;
    const prevWasOnnx = voiceBackend instanceof OnnxVoice;
    if (wasListening) {
      applyListening(false);
      pausedForRebuild = byRepair;
    }
    stopSpeaking({ suppressBargeIn: true });
    rebuildingVoice = true;
    try {
      await listener?.dispose();
      await voiceBackend?.dispose();
      await buildVoice();
      if ((prevWasOnnx && !(voiceBackend instanceof OnnxVoice)) || deps.config.value.voice.speak === "never") {
        await OnnxVoice.disposeSharedEngines();
      }
    } finally {
      rebuildingVoice = false;
      pausedForRebuild = false;
    }
    // A repair's rebuild never undoes his mute or his "stop listening" made while it ran.
    if (wasListening && (!byRepair || choices === listenChoices)) applyListening(true);
  }

  /** Builds the voice and the listener for the current settings, replacing any earlier ones. */
  function createVoice(): Promise<void> {
    return queueRebuild(false);
  }

  function queueRebuild(byRepair: boolean): Promise<void> {
    voiceRebuild = voiceRebuild.catch(() => undefined).then(() => rebuildVoice(byRepair));
    return voiceRebuild;
  }

  function chooseVoice(engine: "full" | "light", design: string): void {
    void (async () => {
      await deps.config.update({ voice: { ...deps.config.value.voice, engine, design } });
      await createVoice();
      deps.rebuildTrayMenu();
      // Let the new voice introduce itself, so it can be judged by ear straight away.
      if (speaker?.canSpeak) {
        const sampleTurnId = nextVoiceBusTurnId();
        const t0 = busNowMs();
        utteranceBus.beginTurn(sampleTurnId);
        const sampleText = voiceSampleFor(
          deps.config.value.language,
          deps.config.value.character.userAddress,
          deps.config.value.character.displayName,
        );
        const decision = utteranceBus.emitChunk({
          turnId: sampleTurnId,
          text: sampleText,
          speechInputEndedAtMs: t0,
          firstAudioOutAtMs: busNowMs(),
        });
        if (decision.emitted && decision.text) {
          speaker.say(decision.text);
        }
        utteranceBus.finalizeTurn(sampleTurnId);
      }
    })().catch((error: unknown) => console.error(error));
  }

  function setMuted(state: { mic?: boolean; voice?: boolean }): void {
    if (typeof state.voice === "boolean") {
      voiceMuted = state.voice;
      if (voiceMuted) {
        stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true });
      }
    }
    if (typeof state.mic === "boolean") {
      if (state.mic !== micMuted) {
        // His mic choice: a repair must not undo it, nor bring back listening that broke before.
        listenChoices += 1;
        resumeListening = false;
      }
      if (state.mic && !micMuted) {
        micMuted = true;
        // No words will come to end a pause, or a hold.
        if (speaker?.paused) stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true });
        noWordsComing();
        // Listening paused for a rebuild is still his listening: unmuting brings it back.
        listeningBeforeMicMute = listening || pausedForRebuild;
        if (listening) {
          listening = false;
          listener?.reset();
          clearUtterancePcm();
          sendVoice({ type: "state", state: "off" });
        }
      } else if (!state.mic && micMuted) {
        micMuted = false;
        if (listeningBeforeMicMute) {
          listeningBeforeMicMute = false;
          setListening(true);
        }
      }
    }
  }

  function feedAudio(payload: unknown): void {
    const extracted = extractAudioPayload(payload);
    // A second of audio at most per message; anything larger is not from our capture code.
    if (!listening || micMuted || !extracted || extracted.samples.length > extracted.sampleRate) {
      return;
    }
    debugAudioBlocks += 1;
    let mic16k = extracted.samples;
    if (
      extracted.sampleRate > REF_SAMPLE_RATE &&
      extracted.sampleRate % REF_SAMPLE_RATE === 0
    ) {
      if (!activeDecimator || activeDecimator.inputSampleRate !== extracted.sampleRate) {
        activeDecimator = new PolyphaseFirDecimator({
          inputSampleRate: extracted.sampleRate,
          outputSampleRate: REF_SAMPLE_RATE,
        });
      }
      mic16k = activeDecimator.process(extracted.samples);
    }
    if (speakerPlaying) {
      const refForAec3 =
        activeAec3 && activeAec3RefRing && !legacyAec
          ? activeAec3RefRing.pull(mic16k.length)
          : null;
      const refForSelfEcho = selfEchoDetector.consumePlaybackReference(mic16k.length);
      const activeRef =
        refForSelfEcho && refForSelfEcho.length > 0
          ? refForSelfEcho
          : refForAec3 && refForAec3.length > 0
            ? refForAec3
            : null;
      const echoEval = activeRef ? selfEchoDetector.evaluateAcousticEcho(mic16k, activeRef) : null;
      if (refForSelfEcho) scrubAudioBuffer(refForSelfEcho);
      if (echoEval?.isSelfEcho) {
        if (activeAec3 && refForAec3 && refForAec3.length > 0) {
          const suppressedOut = activeAec3.process(mic16k, refForAec3);
          scrubAudioBuffer(suppressedOut);
        }
        if (refForAec3) scrubAudioBuffer(refForAec3);
        if (legacyAec && legacyRefRing) {
          const legacyRef = legacyRefRing.pull(mic16k.length);
          if (legacyRef) scrubAudioBuffer(legacyRef);
        }
        return;
      }
      if (activeAec3 && refForAec3 && refForAec3.length > 0) {
        mic16k = activeAec3.process(mic16k, refForAec3);
      }
      if (refForAec3) scrubAudioBuffer(refForAec3);
    }
    const copy = mic16k.slice();
    utteranceBus.sentinel.ingestAudioFrame(copy);
    utterancePcmChunks.push(copy);
    utterancePcmSamples += copy.length;
    while (utterancePcmSamples > MAX_TONE_PCM_SAMPLES && utterancePcmChunks.length > 1) {
      const dropped = utterancePcmChunks.shift();
      if (dropped) {
        utterancePcmSamples -= dropped.length;
        scrubAudioBuffer(dropped);
      }
    }
    listener?.feed(mic16k);
  }

  async function processStreamingMicFrame(
    samples: Float32Array,
    options: {
      sampleRate?: number;
      vadProbability?: number;
      prefetchKindHint?: SpeculativePrefetchKind;
    } = {},
  ): Promise<StreamingVoiceMicStepResult | null> {
    if (!listening || micMuted) return null;
    if (!activeStreamingCascade) return null;
    activeStreamingCascade.setHandsOff(deps.config.value.handsOff === true);
    activeStreamingCascade.setLocked(deps.isScreenLocked?.() === true);
    const step = await activeStreamingCascade.processMicFrame(samples, {
      ...(options.vadProbability !== undefined ? { vadProbability: options.vadProbability } : {}),
      ...(options.prefetchKindHint ? { prefetchKindHint: options.prefetchKindHint } : {}),
    });
    if (step.cleaned16k.length > 0) {
      const copy = step.cleaned16k.slice();
      utterancePcmChunks.push(copy);
      utterancePcmSamples += copy.length;
      while (utterancePcmSamples > MAX_TONE_PCM_SAMPLES && utterancePcmChunks.length > 1) {
        const dropped = utterancePcmChunks.shift();
        if (dropped) {
          utterancePcmSamples -= dropped.length;
          scrubAudioBuffer(dropped);
        }
      }
    }
    if (step.finalEvent?.text) {
      await handleUtterance(step.finalEvent.text, Math.round(step.aecMs));
    }
    return step;
  }

  function setSpeakerPlaying(speaking: boolean): void {
    speakerPlaying = speaking;
    listener?.setGuarded(speaking);
    selfEchoDetector.notePlaybackState(speaking, nowMs());
    if (speaking) {
      interruptedForCurrentSpeech = false;
    } else {
      interruptedForCurrentSpeech = false;
      speaker?.clearPlaybackState();
      // A drain, often the gap between two sentences: only what already played is closed.
      selfEcho.playbackIdle();
      bargeIn.endSpeaking();
      selfEchoDetector.clearAudioRef();
      legacyAec?.reset();
      legacyRefRing?.clear();
      activeAec3?.reset();
      activeAec3RefRing?.clear();
    }
    // The follow-up window starts when she stops talking, not when she started.
    if (!speaking && !replyWasInitiated) {
      conversationOpenUntil = Date.now() + CONVERSATION_WINDOW_MS;
    }
  }

  function onBrainEvent(event: BrainEvent): void {
    switch (event.type) {
      case "status":
        if (event.state === "thinking") {
          // Only the reply to his spoken words (or her correction of it) answers the open spoken
          // turn. A typed, self-started or phone reply that runs first must not mark it, and
          // must not end it either: the turn's own reply may still be queued behind this one.
          const answersSpokenTurn =
            event.spoken && event.away !== true && (!event.initiated || event.correction === true);
          if (answersSpokenTurn) {
            deps.hearing?.arm();
          } else {
            deps.hearing?.disarm();
            if (!event.spoken && !event.initiated && event.away !== true) {
              deps.hearing?.noteTyped(Date.now());
            }
          }
          interruptedForCurrentSpeech = false;
          noWordResumes = 0;
          hasEmittedAudioForTurn = false;
          waitingEarconPlayed = false;
          replyOpen = true;
          activeReplyAbort?.abort();
          activeReplyAbort = new AbortController();
          // A new reply replaces whatever she was still saying. Before it is named: a discard
          // here names the reply it drops.
          stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true });
          if (activeTalkerTurnId) {
            activeVoiceBusTurnId = activeTalkerTurnId;
          } else {
            if (activeVoiceBusTurnId) {
              utteranceBus.finalizeTurn(activeVoiceBusTurnId);
            }
            activeVoiceBusTurnId = nextVoiceBusTurnId();
            utteranceBus.beginTurn(activeVoiceBusTurnId);
          }
          const tNow = busNowMs();
          activeTurnSpeechInputEndedAtMs =
            lastSpeechInputEndedAtMs !== null && tNow - lastSpeechInputEndedAtMs <= 15_000
              ? lastSpeechInputEndedAtMs
              : tNow;
          lastSpeechInputEndedAtMs = null;
          const policy = deps.config.value.voice.speak;
          const hushedProactive = callHushingSignalState.active && event.initiated;
          // When she speaks first, she says it aloud if a voice conversation is going on,
          // unless voice output is muted or an active OS call is hushing proactive speech
          // (text and captions still flow normally). Explicit user push-to-talk / click
          // (`!event.initiated`) remains allowed during calls.
          speakThisReply =
            !voiceMuted &&
            !hushedProactive &&
            (policy === "always" ||
              (policy === "when-spoken-to" && (event.spoken || (event.initiated && listening))));
          // Her voice model is not here and may not be fetched: this reply is text only.
          const missing = speakThisReply ? (voiceBackend?.modelsMissing?.() ?? []) : [];
          if (missing.length > 0) {
            speakThisReply = false;
            tellVoiceNeedsDownload(missing);
          }
          trackTts = speakThisReply;
          speaker?.beginReply(speakThisReply ? (event.reply ?? null) : null);
          // Every reply, spoken or not: a typed reply's block can be read out by voice too.
          readBack.beginReply(event.reply ?? null);
          // Something to tell: make sure she can be seen, without taking the keyboard away.
          const window = deps.mainWindow();
          if (event.initiated && !hushedProactive && window && !window.isVisible()) {
            window.showInactive();
          }
          replyWasInitiated = event.initiated;
          // Cold-KV wait grace timer (`>= 650 ms`): only fires a voiced filler if the user is
          // waiting in silence past the grace threshold.
          if (speakThisReply && !event.initiated) {
            scheduleVoicedActivityFiller();
          }
        } else {
          replyOpen = false;
          cancelVoicedActivityFiller();
          pendingPermissionIds.clear();
          activeReplyAbort = null;
          if (speakThisReply) {
            flushBusPendingReplyText();
            speaker?.end();
          } else {
            resetBusTextBuffers();
          }
          speakThisReply = false;
          if (activeTalkerTurnId) {
            activeTalkerReasoner?.completeTurn(activeTalkerTurnId);
            if (activeVoiceBusTurnId === activeTalkerTurnId) {
              activeVoiceBusTurnId = null;
            }
            activeTalkerTurnId = null;
          }
          speaker?.endReply();
          if (activeVoiceBusTurnId) {
            utteranceBus.finalizeTurn(activeVoiceBusTurnId);
            activeVoiceBusTurnId = null;
          }
          activeTurnSpeechInputEndedAtMs = null;
          // After she spoke first, speech in the room is not a reply to her until her name is said.
          if (!replyWasInitiated) conversationOpenUntil = Date.now() + CONVERSATION_WINDOW_MS;
        }
        break;
      case "tool-receipts": {
        const turnId = ensureActiveVoiceBusTurn();
        for (const verified of event.receipts) {
          utteranceBus.registerReceipt(
            buildToolExecutionReceiptFromVerified({
              turnId,
              sessionId: "desktop-voice",
              verified,
              recordedAtMs: busNowMs(),
            }),
          );
        }
        break;
      }
      case "permission":
        deps.hearing?.waited();
        pendingPermissionIds.add(event.request.id);
        break;
      case "permission-resolved":
        pendingPermissionIds.delete(event.id);
        break;
      case "mood":
        currentMood = event.mood;
        break;
      case "text":
        if (speakThisReply) {
          const activeTier =
            voiceBackend instanceof ExpressiveGpuTtsBackend
              ? voiceBackend.activeStreamingProfile()
              : currentStreamingTtsTier().selected.id;
          const safeDelta = sanitizeStreamingTtsDelta(event.delta, activeTier);
          if (safeDelta) {
            const visible = busThinkStripper.push(safeDelta);
            if (visible) {
              speaker?.noteReplyText(visible);
              for (const sentence of busSentenceSplitter.push(visible)) {
                emitGatedReplySentence(sentence);
              }
            }
          }
        }
        readBack.noteText(event.delta);
        break;
      case "reply-end":
        // Every segment ends with one, and its text is complete: its last sentence is spoken
        // now, not left waiting for idle. It counts as unspoken only when text remained.
        if (speakThisReply) {
          flushBusPendingReplyText();
          // A reply that was only a block says so on its own speech, before `end()` flushes it,
          // in her language and voice, as her voice sample is.
          if (speaker?.writtenLineDue()) {
            speaker.pushWrittenOutLine(
              writtenOutLineFor(
                deps.config.value.language,
                deps.config.value.character.displayName,
                deps.config.value.character.speakInThirdPerson,
              ),
            );
          }
          speaker?.end();
        } else {
          resetBusTextBuffers();
        }
        speaker?.endReply();
        readBack.endReply();
        break;
      case "detail":
        // The card under her reply (8B-3b), before its `reply-end`: "read me the exact error"
        // reads it, and a reply being spoken is marked "Not read aloud", since the card never is.
        readBack.noteDetail(event.reply, event.items, event.more);
        speaker?.noteCard(event.reply);
        break;
      case "waiting":
        // Her brain is still reading a long request (one on the processor alone takes a minute or
        // more): one soft earcon per reply says she is still at it. `playMicroFiller` keeps it
        // quiet under Do Not Disturb, a muted voice or a call, as it does the activity earcon.
        if (speakThisReply && event.label !== null && !waitingEarconPlayed && !speakerPlaying) {
          waitingEarconPlayed = playMicroFiller("activity");
        }
        break;
      case "activity":
        // A tool is about to run: flush spoken prefix, and arm the `>= 650 ms` grace timer so
        // fast tools stay silent while long tool waits emit a character-matched voiced filler.
        if (speakThisReply) {
          flushBusPendingReplyText();
          speaker?.end();
          if (!speakerPlaying && speaker?.quiet) {
            scheduleVoicedActivityFiller();
          }
        }
        break;
      case "hold":
        // A new hold, or none: what the listener was last said to be doing is not about it.
        toldListenerState = null;
        if (event.state === "held") {
          brainHeld = true;
          settledWhileInFlight = false;
        } else {
          brainHeld = false;
          // Settled before the brain's answer came: that answer is out of date when it does.
          if (holdInFlight) settledWhileInFlight = true;
          // Ended by time or a lost link, not by his words: what she still had to say goes.
          if (event.how === "limit" || event.how === "cap" || event.how === "link-closed") {
            stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true });
          }
        }
        break;
      default:
        break;
    }
  }

  function beginShutdown(): void {
    stopSpeaking({ suppressBargeIn: true });
    listening = false;
  }

  async function releaseIdleMemory(): Promise<void> {
    if (speaker && !speaker.quiet) return;
    await speaker?.restIfQuiet().catch(() => undefined);
    if (voiceBackend instanceof OnnxVoice || voiceBackend instanceof ExpressiveGpuTtsBackend) {
      await OnnxVoice.disposeSharedEngines();
    } else if (voiceBackend instanceof Qwen3StreamingTtsBackend) {
      await voiceBackend.yieldGpu();
    }
  }

  async function yieldForGame(): Promise<void> {
    gameModeActive = true;
    stopSpeaking({ suppressBargeIn: true });
    if (voiceBackend instanceof Qwen3StreamingTtsBackend) {
      await voiceBackend.yieldGpu();
    } else if (typeof voiceBackend?.yieldForGame === "function") {
      await voiceBackend.yieldForGame().catch(() => undefined);
    } else if (voiceBackend instanceof FullVoice) {
      await voiceBackend.rest().catch(() => undefined);
    }
  }

  async function resumeAfterGame(): Promise<void> {
    gameModeActive = false;
    if (voiceBackend instanceof Qwen3StreamingTtsBackend) {
      voiceBackend.resumeGpu();
    } else if (typeof voiceBackend?.resumeAfterGame === "function") {
      voiceBackend.resumeAfterGame();
    }
  }

  async function dispose(): Promise<void> {
    cancelVoicedActivityFiller();
    cancelCalledTimer();
    unsubscribeCallHushing?.();
    clearUtterancePcm();
    activePrefetcher?.dispose();
    activePrefetcher = null;
    await activeStreamingCascade?.dispose().catch(() => undefined);
    activeStreamingCascade = null;
    activeTalkerReasoner?.dispose();
    activeTalkerReasoner = null;
    activeTalkerTurnId = null;
    activeVoiceBusTurnId = null;
    activeTurnSpeechInputEndedAtMs = null;
    if (ownsUtteranceBus) {
      utteranceBus.dispose();
    }
    activeReplyAbort?.abort();
    activeReplyAbort = null;
    selfEchoDetector.reset();
    activeDecimator?.reset();
    activeDecimator = null;
    activeAec3?.reset();
    activeAec3 = null;
    activeAec3RefRing?.clear();
    activeAec3RefRing = null;
    await voiceRebuild.catch(() => undefined);
    await listener?.dispose();
    await voiceBackend?.dispose();
    await OnnxVoice.disposeSharedEngines();
  }

  // --- Her self-repair's view of this voice and listener (Task 8's API, as the daemon's) ---

  /**
   * Not breakage: a model he never allowed to be fetched, work that was stopped, or an error that
   * says the request was wrong or the voice busy (the daemon's list, Task 8).
   */
  function isBenignFailure(error: unknown): boolean {
    if (isHelperModelNotDownloaded(error)) return true;
    const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
    return name === "AbortError" || (typeof code === "string" && NOT_BREAKAGE_CODES.has(code));
  }

  function markBroken(kind: "voice-error" | "hearing-error", error: unknown): void {
    if (kind === "voice-error") {
      // The last failure decides: a voice that now fails some other way is broken again.
      voiceOffline = false;
      voiceBroken = true;
      voiceErrorClass = classifyError(error);
    } else {
      hearingBroken = true;
      hearingErrorClass = classifyError(error);
    }
  }

  /**
   * Her voice refused because offline mode bars a file it wanted (item 7): nothing a rebuild or a
   * reload can change here, so it reads as off until it next speaks, and no repair starts.
   */
  function noteOffline(kind: "voice-error" | "hearing-error", error: unknown): boolean {
    if (kind !== "voice-error" || !isOfflineRefusal(error)) return false;
    voiceOffline = true;
    return true;
  }

  /** Marks the part broken and hints her self-repair, with the kind only. */
  function noteRepairError(kind: "voice-error" | "hearing-error", error: unknown): void {
    if (noteOffline(kind, error) || isBenignFailure(error)) return;
    markBroken(kind, error);
    try {
      deps.onRepairHint?.(kind);
    } catch {
      // A hint must never break speaking or listening.
    }
  }

  function noteVoiceOk(): void {
    voiceBroken = false;
    voiceOffline = false;
    voiceErrorClass = null;
  }

  function noteHearingOk(): void {
    hearingBroken = false;
    hearingErrorClass = null;
  }

  /** True while her speech runs on the expressive GPU voice; false while that is yielded. */
  function expressiveGpuActive(): boolean {
    if (!(voiceBackend instanceof ExpressiveGpuTtsBackend)) return false;
    const status = voiceBackend.status();
    return status.enabled && status.activeBackend === "expressive-gpu" && !status.gameModeYielded;
  }

  /**
   * The cpu-voice work-around: the expressive voice's own game yield, in memory only. No setting
   * changes; it lasts until the next rebuild of the voice, or until a real game ends.
   */
  async function dropGpuVoice(): Promise<void> {
    const backend = voiceBackend;
    if (!(backend instanceof ExpressiveGpuTtsBackend)) {
      throw new Error("Her voice is not on the graphics card.");
    }
    await backend.yieldForGame();
  }

  /** Waits out a rebuild in flight, so a check never reaches a voice or listener being let go. */
  async function repairCheck<T>(work: () => Promise<T>): Promise<T> {
    repairChecks += 1;
    try {
      await voiceRebuild.catch(() => undefined);
      return await work();
    } finally {
      repairChecks -= 1;
    }
  }

  /** One `createVoice` rebuilds the voice and the listener together, so both repairs use it. */
  async function repairRebuild(): Promise<void> {
    const wanted = listening || resumeListening;
    const choices = listenChoices;
    try {
      await queueRebuild(true);
      // Listening stopped only because it broke: back on. A choice of his since cleared this.
      if (resumeListening && !micMuted) {
        resumeListening = false;
        applyListening(true);
      }
    } catch (error) {
      // A rebuild that failed midway left listening off: still wanted, unless he chose since.
      if (wanted && choices === listenChoices && !listening && !micMuted) resumeListening = true;
      throw error;
    } finally {
      // Her gaze follows the state events: after a rebuild, done or cut short, a fresh one lets
      // it go, through `sendVoice` (3cfb4f). Listening back on has sent its own ("starting",
      // then "listening" or "off"), so this never says "listening" before the models are warm.
      if (!listening) sendVoice({ type: "state", state: "off" });
    }
  }

  const repair: DesktopVoiceRepair = {
    voice: {
      rebuild: repairRebuild,
      synthTest: () =>
        repairCheck(async () => {
          const backend = voiceBackend;
          if (backend === null) throw new Error("Her voice is not built.");
          try {
            // Straight on the engine, never through the Speaker: never played, never sent.
            const { samples, sampleRate } = await backend.synthesize(TEST_PHRASE, "en");
            noteVoiceOk();
            return { samples, sampleRate };
          } catch (error) {
            if (!noteOffline("voice-error", error) && !isBenignFailure(error)) {
              markBroken("voice-error", error);
            }
            throw error;
          }
        }),
      state: () => {
        // Off: he turned her voice off or muted it, it rests for a game, or its model is not
        // here and may not be fetched (or offline mode barred a file it wanted).
        if (deps.config.value.voice.speak === "never" || voiceMuted || gameModeActive) return "off";
        if ((voiceBackend?.modelsMissing?.().length ?? 0) > 0 || voiceOffline) return "off";
        return voiceBroken ? "broken" : "ok";
      },
      lastErrorClass: () => voiceErrorClass,
      cantFixHere: () => (voiceOffline ? VOICE_OFFLINE_NOTE : null),
      usesGpu: expressiveGpuActive,
      // Offered only while the expressive GPU voice is in use: that is what it drops.
      get cpuFallback(): (() => Promise<void>) | undefined {
        return expressiveGpuActive() ? dropGpuVoice : undefined;
      },
    },
    hearing: {
      rebuild: repairRebuild,
      transcribe: (samples16k) =>
        repairCheck(async () => {
          const current = listener;
          if (current === null) throw new Error("Her hearing is not built.");
          try {
            const text = await current.transcribeQueued(samples16k);
            noteHearingOk();
            return text;
          } catch (error) {
            if (!isBenignFailure(error)) markBroken("hearing-error", error);
            throw error;
          }
        }),
      state: () => {
        // Off: the mic is muted, he has not asked her to listen, or the models are not here and
        // may not be fetched. Listening that broke is still wanted.
        if (micMuted || (!listening && !resumeListening) || listener === null) return "off";
        if (listener.modelsMissing().length > 0) return "off";
        return hearingBroken ? "broken" : "ok";
      },
      lastErrorClass: () => hearingErrorClass,
    },
    inUse: () =>
      repairChecks > 0 ||
      speakerPlaying ||
      speaker?.quiet === false ||
      // A spoken reply still being written: a rebuild in a gap would leave the rest unspoken.
      (replyOpen && speakThisReply) ||
      listener?.busy() === true,
    held: heldNow,
    speakerPaused: () => speaker?.paused === true,
  };

  return {
    setListening,
    setMuted,
    muteState: () => ({ mic: micMuted, voice: voiceMuted }),
    setCallHushing,
    attachCallHushingMonitor,
    isCallHushed: () => callHushingSignalState.active,
    callHushingSignal: () => ({ ...callHushingSignalState }),
    callHushingState: () => activeCallHushingMonitor?.getState() ?? null,
    setExplicitPushToTalk,
    expressiveTtsStatus,
    stopSpeaking,
    sayPracticeLine,
    notePracticePayload,
    getUtteranceBus: () => utteranceBus,
    utteranceBus: () => utteranceBus,
    getUtteranceBusTelemetry: () => utteranceBus.getTelemetry(),
    controlSeparation: () => resolveControlSeparation(),
    lastControlReceipt: () => lastControlReceiptState,
    sendVoice,
    createVoice,
    chooseVoice,
    feedAudio,
    setSpeakerPlaying,
    ackPlaybackStart,
    playbackStopped: (at: number) => deps.hearing?.silent(at),
    // It names his files and what he selected. Not said while she may not speak here.
    sayReadOut: (line: string) => {
      if (line.trim() === "" || !canSpeakHere(deps.isScreenLocked?.() === true)) return;
      speakReadOut(line);
    },
    playMicroFiller,
    playVoicedFiller,
    onBrainEvent,
    nameRequired,
    listening: () => listening,
    audioBlocks: () => debugAudioBlocks,
    speaker: () => speaker,
    listener: () => listener,
    voiceBackend: () => voiceBackend,
    endpointDetector: () => activeEndpointDetector,
    streamingAsrGate: () => activeStreamingAsrGate,
    aec3: () => activeAec3,
    speculativePrefetcher: () => activePrefetcher,
    streamingCascade: () => activeStreamingCascade,
    streamingTtsTier: currentStreamingTtsTier,
    talkerReasoner: () => activeTalkerReasoner,
    selfEchoDetector: () => selfEchoDetector,
    sayWord,
    activeReplySignal: () => activeReplyAbort?.signal ?? null,
    delegateTalkerReasonerTool,
    lastTalkerDelegation: () => (lastTalkerAutoDelegation ? { ...lastTalkerAutoDelegation } : null),
    talkerReasonerStatus: () => {
      const { optedIn, options } = resolveTalkerEligibilityOptions();
      return {
        optedIn,
        eligibility: evaluateTalkerReasonerEligibility(options),
        lastBackchannel: lastTalkerBackchannel ? { ...lastTalkerBackchannel } : null,
        lastDelegation: lastTalkerAutoDelegation ? { ...lastTalkerAutoDelegation } : null,
        utteranceBus: utteranceBus.getTelemetry(),
      };
    },
    lastOmniEarStatus: () => (lastOmniEarSnapshot ? { ...lastOmniEarSnapshot } : null),
    processStreamingMicFrame,
    fillerCache: () => fillerCache,
    designedVoices: () => designedVoices,
    fullVoiceReady: () => fullVoiceReady,
    lastBargeIn: () => lastBargeInSnapshot,
    captureSpatialForTurn,
    beginShutdown,
    releaseIdleMemory,
    yieldForGame,
    resumeAfterGame,
    dispose,
    repair,
  };
}
