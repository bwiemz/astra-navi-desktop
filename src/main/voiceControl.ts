import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { app, type BrowserWindow } from "electron";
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
  classifyVoiceCommandOwnership,
  parseFastVoiceCommand,
  tryHandleFastVoiceCommand,
  warmFastVoiceEarcons,
  type FastVoiceAudioFrame,
  type FastVoiceCommandContext,
  type FastVoiceCommandResult,
  type FastVoiceLatencyTelemetry,
  type FastVoiceTimerManager,
} from "../core/fastVoiceCommands.ts";
import type { GameWatch } from "../core/gameWatch.ts";
import {
  dispatchVoiceCommand,
  type GuidedCoach,
  type VoiceCommandHandlers,
} from "../core/guidedCoach.ts";
import {
  HelperModelNotDownloadedError,
  isHelperModelNotDownloaded,
  type HelperModelKey,
  type MayDownloadHelper,
} from "../core/helperModels.ts";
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
import {
  buildToolExecutionReceiptFromVerified,
  ReceiptBoundUtteranceBus,
  registerFastVoiceVerifiedReceipts,
  type UtteranceBusTelemetrySnapshot,
} from "../core/receiptUtteranceBus.ts";
import { GIB, type ResourceGovernor } from "../core/resourceGovernor.ts";
import { withoutSecrets } from "../core/secrets.ts";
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
import { SelfEchoDetector } from "../core/voice/selfEcho.ts";
import { Speaker, ThinkBlockStripper } from "../core/voice/speaker.ts";
import { SentenceSplitter } from "../core/voice/speechText.ts";
import {
  inferSpeculativeReadOnlyKind,
  SpeculativeReadOnlyPrefetcher,
  StreamingVoiceCascade,
  type SpeculativePrefetchKind,
  type SpeculativeReadOnlyExecutor,
  type StreamingVoiceMicStepResult,
} from "../core/voice/streamingVoiceCascade.ts";
import { afterWakeName } from "../core/wakeName.ts";
import type { BrainEvent, Mood, VoiceEvent, VoicePlaybackAck } from "../shared/ipc.ts";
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
  mainWindow(): BrowserWindow | null;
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
    },
  ): void;
  /** Explicit predicate indicating desktop is attached to an external AstraDaemon over IPC. */
  isAttachedToDaemon?: () => boolean;
  /** Optional preview / dry-run mode predicate resolved BEFORE any voice command acts. */
  isDryRunMode?: () => boolean;
  sendToWindow(channel: string, payload?: unknown): void;
  interruptBrain(): void;
  rebuildTrayMenu(): void;
  /** Records per-sentence TTS synthesis time for the active reply's turn trace. */
  onTtsMs?(ms: number): void;
  /** Optional point-and-talk spatial context binder (lazy Electron screen fallback when omitted). */
  spatialBinder?: SpatialContextBinder | (() => SpatialContextBinder | null);
  /** Optional cursor probe override for tests. */
  getCursorPosition?: () => Promise<SpatialCoordinates | null>;
  /** Optional guided coach for voice-controlled walkthrough commands. */
  guidedCoach?: GuidedCoach | (() => GuidedCoach | null);
  /** Optional custom voice command handlers merged into `dispatchVoiceCommand`. */
  voiceCommandHandlers?: Partial<VoiceCommandHandlers>;
  /** Optional durable timer manager for zero-LLM fast voice timer commands. */
  fastVoiceTimers?: FastVoiceTimerManager | (() => FastVoiceTimerManager | null);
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
  /** Optional lock-screen predicate preserving locked-screen security invariants on voice commands. */
  isScreenLocked?: () => boolean;
  /** Optional pending-approval predicate preserving approval invariants on voice commands. */
  hasPendingApproval?: () => boolean;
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
  /** AbortSignal for the currently active spoken reply turn (aborted immediately on barge-in). */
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
  const selfEcho = new SelfEchoDetector({ nowMs: () => deps.now?.().getTime() ?? Date.now() });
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
      speaker.push(`${decision.text} `);
    }
  };

  const flushBusPendingReplyText = (): void => {
    const tail = busThinkStripper.flush();
    if (tail) {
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
  const resolveFastVoiceTimers = (): FastVoiceTimerManager | null =>
    (typeof deps.fastVoiceTimers === "function"
      ? deps.fastVoiceTimers()
      : deps.fastVoiceTimers) ?? null;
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
    if (process.env["AI_CHAN_DEBUG"] && event.type !== "audio") {
      console.log("[voice]", JSON.stringify(event));
    }
    deps.sendToWindow("voice:event", event);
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
    // Also for the rest of this reply: text still arriving after a stop must stay unspoken.
    cancelVoicedActivityFiller();
    resetBusTextBuffers();
    activeFillerEndMs = 0;
    speakThisReply = false;
    trackTts = false;
    speakerPlaying = false;
    listener?.setGuarded(false);
    speaker?.stop();
    bargeIn.endSpeaking();
    selfEcho.clearAudioRef();
    // What the window had still to play is not heard: a lexical echo can only start before this.
    selfEcho.notePlaybackStopped(nowMs());
    legacyAec?.reset();
    legacyRefRing?.clear();
    activeAec3?.reset();
    activeAec3RefRing?.clear();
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
    sendVoice({ type: "stop" });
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

  function ackPlaybackStart(ack: VoicePlaybackAck): void {
    if (ack.chunkId !== undefined) {
      speaker?.ackChunkPlaybackStart(ack.chunkId, ack.startedAtMs, ack.durationMs);
    }
    bargeIn.ackPlaybackStart(ack);
    selfEcho.notePlaybackStarted(ack);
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
      (speakThisReply && speaker !== null && !speaker.quiet) ||
      activeFillerEndMs > nowMs();
    if (!activelySpeaking) return;
    // Permit interrupting active replies (both proactive/initiated AND long replies answering
    // the user whose follow-up window expired while she was still speaking!).
    const answeringUserRightNow = !replyWasInitiated && (speakerPlaying || bargeIn.speaking || speakThisReply);
    if (nameRequired() && !conversationOpen() && !replyWasInitiated && !answeringUserRightNow) {
      return;
    }
    interruptedForCurrentSpeech = true;
    const report = speaker?.interrupt();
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
    // by the wake-word gate after a long or proactive reply!
    const interruptedAt = Date.now();
    conversationOpenUntil = interruptedAt + CONVERSATION_WINDOW_MS;
    lastNamedAt = interruptedAt;
    if (activeReplyAbort && !activeReplyAbort.signal.aborted) {
      activeReplyAbort.abort();
    }
    deps.interruptBrain();
    stopSpeaking({ bargeInReason: "user_barge_in" });
  }

  /**
   * His words were answered here, without the brain: a fast or voice command, or one refused
   * here. What she was saying when they cut her off is spent with them. Kept, it would go with
   * his next sentence as though that one had interrupted her.
   */
  function answeredWithoutBrain(said: string): void {
    spatialCaptureGen += 1;
    pendingSpatialPromise = null;
    pendingSpatialContext = null;
    lastBargeInSnapshot = null;
    sendVoice({ type: "heard", text: said, noReply: true });
  }

  async function handleUtterance(
    text: string,
    sttMs?: number,
    audioStats?: ListenerUtteranceAudioStats,
    speechStartAt?: number,
  ): Promise<void> {
    if (!listening) return;
    // A-3b: During an active OS call (Discord, Zoom, Meet, Teams, etc.), automatically hush
    // always-listening / wake-word interruptions while still allowing explicit push-to-talk / click.
    if (callHushingSignalState.active && nameRequired() && !explicitPushToTalk) {
      clearUtterancePcm();
      return;
    }
    // Lexical self-echo suppression: if loudspeaker bleed causes STT to transcribe Astra's own
    // just-spoken TTS sentence (not a stop/control imperative and not explicit push-to-talk),
    // drop it cleanly so she never interrupts or answers herself. Only speech that began while
    // her sentence played (or just after) can be that: words he starts after she finished are his.
    if (
      !explicitPushToTalk &&
      selfEcho.isSpokenEchoTranscript(text, nowMs(), speechStartAt).isSelfEcho
    ) {
      clearUtterancePcm();
      return;
    }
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
        if (!gate.accepted) {
          clearUtterancePcm();
          return;
        }
        rest = gate.remainder;
      } else {
        rest = afterWakeName(
          text,
          deps.config.value.voice.otherNames,
          deps.config.value.character.displayName,
        );
      }
      // Not addressed to her, and not a follow-up to what she just said: not for her.
      if (rest === null && !conversationOpen()) {
        clearUtterancePcm();
        return;
      }
      if (rest !== null) {
        // Her name was said: come forward, wherever she was.
        const window = deps.mainWindow();
        if (window && !window.isVisible()) window.showInactive();
        lastNamedAt = Date.now();
        conversationOpenUntil = Date.now() + CONVERSATION_WINDOW_MS;
        if (rest.length === 0) {
          // Standalone wake (`"Hey Astra"`): play a pre-cached character-matched voiced filler
          // REPLACING `speaker.say(wakeReplyFor(...))` (NEVER BOTH — zero double-speak!).
          // If voiced cooldown is active, emit only the soft harmonic earcon.
          clearUtterancePcm();
          sendVoice({ type: "heard", text, noReply: true });
          if (!voiceMuted && deps.config.value.voice.speak !== "never") {
            const voicedPlayed = playVoicedFiller("wake-voiced");
            if (!voicedPlayed) {
              playMicroFiller("wake");
            }
          }
          return;
        }
        // Inline wake (`"Hey Astra, what time is it?"`): soft harmonic earcon ONLY (never voiced filler).
        playMicroFiller("wake");
        said = rest;
      }
    }
    conversationOpenUntil = Date.now() + CONVERSATION_WINDOW_MS;

    // Snapshot VAD-trimmed utterance PCM synchronously before any await so a subsequent
    // utterance cannot overwrite or bleed into this turn's vocal tone classification.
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
    const disqualifyingControlUtterance = hasDisqualifyingControlModifier(text);
    const rawParsedFast = parseFastVoiceCommand(said);
    const parsedFast =
      rawParsedFast?.kind === "stop" && disqualifyingControlUtterance ? null : rawParsedFast;
    const fastOwnership = parsedFast ? classifyVoiceCommandOwnership(parsedFast) : null;

    // Fail-closed lock-screen gate BEFORE either local execution or forwarding to an attached daemon.
    if (parsedFast && fastOwnership && isLocked && !fastOwnership.allowedWhenScreenLocked) {
      answeredWithoutBrain(said);
      return;
    }

    // Unified Voice Command Contract across standalone & attached modes:
    // When desktop is attached to a running daemon, daemon-owned service commands (timers, undo,
    // task_status, app_launch — plus handsOff if no local unified bridge is wired) MUST NOT be
    // consumed locally; route them cleanly through `onSpokenSend` to the service owning state.
    const routeFastToAttachedDaemon =
      parsedFast !== null &&
      fastOwnership !== null &&
      isAttached &&
      fastOwnership.owner === "daemon_service" &&
      (!fastOwnership.requiresDesktopLocalHook ||
        (parsedFast.kind === "hands_off" && !deps.voiceCommandHandlers?.setHandsOff));

    const activeCoach = resolveGuidedCoach();
    const coachActive = activeCoach?.getSession()?.active === true;
    const skipDispatchForFast =
      routeFastToAttachedDaemon || (isDryRun && parsedFast !== null);
    if (!skipDispatchForFast) {
      const commandHandlers: VoiceCommandHandlers = {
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
      const cmdResult = await dispatchVoiceCommand(said, commandHandlers, { dryRun: isDryRun });
      if (cmdResult.handled) {
        answeredWithoutBrain(said);
        return;
      }
    }

    // Unified 3-way interruption & control separation (`silence_voice` | `pointer_takeover` | `cancel_task`).
    // Explicit persistent mute toggles ("mute voice", "mute mic", "unmute") continue to `tryHandleFastVoiceCommand`,
    // whereas compound silence directives ("Stop talking and keep going", "Stop reading, keep working") silence TTS
    // ONLY without aborting active background jobs or missions!
    const isExplicitMuteToggle = parsedFast?.kind === "mute" && /\b(?:mute|unmute)\b/i.test(said);
    const controlWakeNames = [
      deps.config.value.character.displayName,
      ...deps.config.value.voice.otherNames,
    ].filter((name) => name.trim().length > 0);
    const controlCmd =
      isExplicitMuteToggle || disqualifyingControlUtterance
        ? null
        : classifyControlCommand(said, { wakeNames: controlWakeNames });
    if (controlCmd) {
      const sep = resolveControlSeparation();
      if (controlCmd.kind === "silence_voice") {
        const receipt = await sep.silenceVoice(controlCmd.matchedPhrase);
        stopSpeaking({ preserveActiveTurn: true, bargeInReason: "silence_voice" });
        lastControlReceiptState = receipt;
        deps.onControlCommandReceipt?.(receipt);
        answeredWithoutBrain(said);
        return;
      }
      if (controlCmd.kind === "pointer_takeover") {
        if (!isDryRun) {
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
        answeredWithoutBrain(said);
        return;
      }
      if (controlCmd.kind === "cancel_task") {
        if (!isDryRun) {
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
          }
        }
        answeredWithoutBrain(said);
        return;
      }
    }

    // Zero-LLM desktop fast voice command path (< 30 ms): handles desktop-local hardware/UI commands
    // (always) and daemon-owned commands (only in standalone mode; attached mode routes them to daemon),
    // with preview / dry-run resolved BEFORE any mutation.
    if (parsedFast && !routeFastToAttachedDaemon) {
      const blockedMutation =
        !isDryRun &&
        ((parsedFast.kind === "undo" && (isHandsOff || pendingApproval)) ||
          (parsedFast.kind === "timer" && fastOwnership?.mutating === true && pendingApproval));
      if (blockedMutation) {
        answeredWithoutBrain(said);
        return;
      }

      const timers = resolveFastVoiceTimers();
      const inboxWithheld = isLocked || (pendingApproval && parsedFast.kind !== "task_status");
      const missionInbox = inboxWithheld ? null : resolveMissionInbox();
      // Attached, the inbox is the daemon's: "stop" asks it there, under the same conditions.
      const stopTaskElsewhere =
        !inboxWithheld && missionInbox === null && isAttached ? deps.stopAttachedTask : undefined;
      const gameWatch = resolveGameWatch();
      const canEmitFastAudio =
        !voiceMuted &&
        !isLocked &&
        deps.config.value.voice.speak !== "never" &&
        !(callHushingSignalState.active && !explicitPushToTalk);
      const canSpeakFastReply =
        canEmitFastAudio &&
        speaker?.canSpeak === true &&
        (voiceBackend?.modelsMissing?.().length ?? 0) === 0;

      const fastResult = await tryHandleFastVoiceCommand(said, {
        source: "voice",
        dryRun: isDryRun,
        isScreenLocked: () => isLocked,
        setHandsOff: (enabled) => {
          if (isLocked && !enabled) return;
          if (deps.voiceCommandHandlers?.setHandsOff) {
            return deps.voiceCommandHandlers.setHandsOff(enabled);
          }
          return deps.config.update({ handsOff: enabled });
        },
        timers,
        missionInbox,
        ...(stopTaskElsewhere ? { stopTaskElsewhere } : {}),
        gameWatch,
        setMuted: (muted, target) => {
          setMuted({
            ...(target === "mic" || target === "all" ? { mic: muted } : {}),
            ...(target === "voice" || target === "all" ? { voice: muted } : {}),
          });
          deps.rebuildTrayMenu();
        },
        stopSpeaking: () => {
          if (pendingApproval || isLocked) {
            stopSpeaking({ preserveActiveTurn: true, bargeInReason: "silence_voice" });
          } else {
            stopSpeaking({ bargeInReason: "voice_stop" });
          }
        },
        interruptTurn: () => {
          if (!pendingApproval && !isLocked) {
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
            parsedFast.kind === "task_status"
              ? resolveMissionInbox()?.whereWereWe().verified
              : undefined;
          registerFastVoiceVerifiedReceipts(utteranceBus, {
            turnId: fastTurnId,
            sessionId: "desktop-voice-fast",
            commandKind: parsedFast.kind,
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

      if (fastResult.matched) {
        deps.fastVoice?.onResult?.(fastResult);
        answeredWithoutBrain(said);
        return;
      }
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

    let promptText = said;
    if (!routeFastToAttachedDaemon && barge && now - barge.atMs <= BARGE_IN_FRESH_MS) {
      promptText = `[Interrupted mid-sentence at word ${barge.spokenWordOffset}; user heard: "${barge.heardText}"]\n${promptText}`;
    }
    // What the pointer was on goes with the words only when the words point at something
    // ("this", "that", "here", "fix it"). It names a window and what is in it, and with a
    // provider off this computer it would leave with the words: "what is the weather" must
    // not carry the title of whatever happened to be under the pointer.
    if (
      deictic &&
      spatial &&
      !spatial.stale &&
      now - spatial.capturedAtMs <= SPATIAL_CAPTURE_FRESH_MS
    ) {
      const formatted = resolveSpatialBinder().formatForPrompt(spatial);
      if (formatted) {
        promptText = `${promptText}\n${formatted}`;
      }
    }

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
      !pendingApproval
        ? detectDelegatableSpokenIntent(said)
        : null;
    if (!autoIntent) sendVoice({ type: "heard", text: said });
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
    };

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
          answeredWithoutBrain(said);
          scrubAudioBuffer(capturedPcm);
          return;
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
            speaker.say(replyText);
          }
          if (activeTalkerTurnId === turnId) {
            talkerState.orchestrator.completeTurn(turnId);
            activeTalkerTurnId = null;
          }
          if (activeVoiceBusTurnId === turnId) activeVoiceBusTurnId = null;
          activeTurnSpeechInputEndedAtMs = null;
          answeredWithoutBrain(said);
          scrubAudioBuffer(capturedPcm);
          return;
        }
      }
    }
    // She did not answer them here (her tool failed, or the auto-answer went off meanwhile):
    // they go to the brain, which will reply.
    if (autoIntent) sendVoice({ type: "heard", text: said });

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
  }

  function setListening(on: boolean): void {
    if (on && micMuted) {
      micMuted = false;
      listeningBeforeMicMute = false;
    }
    if (!listener || !speaker || on === listening) return;
    if (rebuildingVoice && on) {
      // Asked for while the voice is being swapped: do it once the swap is done.
      void voiceRebuild.then(() => setListening(true));
      return;
    }
    listening = on;
    if (!on) {
      listener.reset();
      clearUtterancePcm();
      stopSpeaking({ suppressBargeIn: true });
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
    Promise.all([listener.warm(), warmVoice])
      .then(() => {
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
        listening = false;
        sendVoice({ type: "state", state: "off" });
        sendVoice({
          type: "error",
          message: `Voice could not start: ${error instanceof Error ? error.message : String(error)}`,
        });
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
      onAudio: (samples, sampleRate, meta) => {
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
        selfEcho.pushPlaybackReference(samples, sampleRate);
        if (meta?.text) {
          selfEcho.recordSpokenText(meta.text, nowMs(), meta.chunkId);
        }
        legacyRefRing?.push(samples, sampleRate);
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
      onSynthesized: (ms) => {
        if (trackTts) deps.onTtsMs?.(ms);
      },
      onError: (message, error) => {
        // Her voice model is not here and may not be fetched: said once, not for every reply.
        if (isHelperModelNotDownloaded(error)) tellVoiceNeedsDownload(error.keys);
        else sendVoice({ type: "error", message: `She could not speak: ${message}` });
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
        selfEcho,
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
    listener = new Listener({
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
      selfEcho,
      onBargeIn: (event) => {
        if (!listening) return;
        void captureSpatialForTurn();
        triggerSpeechInterruption(event);
      },
      onState: (state) => {
        if (listening) sendVoice({ type: "state", state });
      },
      onSpeechStart: () => {
        pendingVadTrimmedAudio = null;
        void captureSpatialForTurn();
        // Talking over her while she is speaking interrupts her, the way it would with a
        // person. While she is silently working, speech is just the next thing to answer:
        // a noise in the room must not cancel a running task or an approval question.
        triggerSpeechInterruption();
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
        void handleUtterance(text, sttMs, audioStats, meta?.speechStartAt);
      },
      onError: (message) => sendVoice({ type: "error", message: `Listening failed: ${message}` }),
    });
  }

  async function rebuildVoice(): Promise<void> {
    const wasListening = listening;
    const prevWasOnnx = voiceBackend instanceof OnnxVoice;
    if (wasListening) setListening(false);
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
    }
    if (wasListening) setListening(true);
  }

  /** Builds the voice and the listener for the current settings, replacing any earlier ones. */
  function createVoice(): Promise<void> {
    voiceRebuild = voiceRebuild.catch(() => undefined).then(rebuildVoice);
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
      if (state.mic && !micMuted) {
        micMuted = true;
        listeningBeforeMicMute = listening;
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
      const refForSelfEcho = selfEcho.consumePlaybackReference(mic16k.length);
      const activeRef =
        refForSelfEcho && refForSelfEcho.length > 0
          ? refForSelfEcho
          : refForAec3 && refForAec3.length > 0
            ? refForAec3
            : null;
      const echoEval = activeRef ? selfEcho.evaluateAcousticEcho(mic16k, activeRef) : null;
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
    selfEcho.notePlaybackState(speaking, nowMs());
    if (speaking) {
      interruptedForCurrentSpeech = false;
    } else {
      interruptedForCurrentSpeech = false;
      speaker?.clearPlaybackState();
      bargeIn.endSpeaking();
      selfEcho.clearAudioRef();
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
          interruptedForCurrentSpeech = false;
          hasEmittedAudioForTurn = false;
          waitingEarconPlayed = false;
          activeReplyAbort?.abort();
          activeReplyAbort = new AbortController();
          stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true }); // a new reply replaces whatever she was still saying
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
              for (const sentence of busSentenceSplitter.push(visible)) {
                emitGatedReplySentence(sentence);
              }
            }
          }
        }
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
    selfEcho.reset();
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
    selfEchoDetector: () => selfEcho,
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
  };
}
