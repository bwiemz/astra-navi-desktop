import type { Config } from "../../core/config.ts";
import { isLockScreenRefusal } from "../../core/fastVoiceCommands.ts";
import type { CoachOverlayPayload } from "../../core/guidedCoach.ts";
import type { LanguageCode } from "../../core/languages.ts";
import { scrubAudioBuffer } from "../../core/omniAudioInput.ts";
import type { VoiceBackend } from "../../core/voice/backend.ts";
import { extractExpressiveCues } from "../../core/voice/expressiveAudio.ts";
import {
  STREAMING_TTS_PROFILES,
  type StreamingTtsProfileId,
} from "../../core/voice/expressiveGpuTts.ts";
import type { Mood, VoiceEvent } from "../../shared/ipc.ts";
import type { ExpressiveCueFrame } from "../../shared/visemes.ts";

export const REF_SAMPLE_RATE = 16_000;
const MAX_REF_SAMPLES = REF_SAMPLE_RATE * 4;
const FILLER_SAMPLE_RATE = 24_000;

/** Hard RAM ceiling for pre-cached `<50ms` character micro-fillers & earcons (`V-4a`). */
export const MAX_FILLER_CACHE_BYTES = 2 * 1024 * 1024;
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

export function buildCharacterVoicedFillerPhrases(
  options: {
    language?: LanguageCode;
    userAddress?: string;
    displayName?: string;
  } = {},
): Record<VoicedFillerKind, readonly string[]> {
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
      "activity-voiced": ["稍等一下…", "我查一下…", "正在看哦…", "马上就好…"],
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

  constructor(
    options: { language?: LanguageCode; userAddress?: string; displayName?: string } = {},
  ) {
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
  refreshCharacter(
    options: {
      language?: LanguageCode;
      userAddress?: string;
      displayName?: string;
    } = {},
  ): void {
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

export function isLateNightHour(now: Date): boolean {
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
export function sanitizeStreamingTtsDelta(delta: string, profileId: StreamingTtsProfileId): string {
  if (STREAMING_TTS_PROFILES[profileId].supportsParalinguisticTags) return delta;
  return delta.replace(STREAMING_PARALINGUISTIC_TAG_RE, "");
}

/** Standalone-safe reader for `@int-evo-daemon` PR 1 additive `config.voice` opt-in booleans. */
export function readVoiceRuntimeFlags(voice: Config["voice"]): {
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
export function inferModelParamsB(modelId: string | undefined): number | undefined {
  if (!modelId) return undefined;
  const match =
    /\b(\d+(?:\.\d+)?)\s*b\b/i.exec(modelId) ?? /(\d+(?:\.\d+)?)b(?:[-_.]|$)/i.exec(modelId);
  if (!match?.[1]) return undefined;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** What she says when only her name is called, adapting to the configured user address. */
export function wakeReplyFor(language: LanguageCode, userAddress: string): string {
  const addr = userAddress.trim();
  if (language === "ja") return addr ? `はい、${addr === "Captain" ? "艦長" : addr}？` : "はい？";
  if (language === "zh") return addr ? `在呢，${addr === "Captain" ? "舰长" : addr}？` : "在呢？";
  return addr ? `Yes, ${addr}?` : "Yes?";
}

export function voiceSampleFor(
  language: LanguageCode,
  userAddress: string,
  displayName: string,
): string {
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

export function extractAudioPayload(
  value: unknown,
): { samples: Float32Array; sampleRate: number } | null {
  const direct = toSamples(value);
  if (direct) return { samples: direct, sampleRate: REF_SAMPLE_RATE };
  if (typeof value === "object" && value !== null && "samples" in value) {
    const rec = value as { samples?: unknown; sampleRate?: unknown };
    const samples = toSamples(rec.samples);
    if (!samples) return null;
    const rawRate =
      typeof rec.sampleRate === "number" && Number.isFinite(rec.sampleRate)
        ? Math.round(rec.sampleRate)
        : REF_SAMPLE_RATE;
    const sampleRate = rawRate >= 8_000 && rawRate <= 96_000 ? rawRate : REF_SAMPLE_RATE;
    return { samples, sampleRate };
  }
  return null;
}
