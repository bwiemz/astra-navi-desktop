/**
 * Phoneme-to-Viseme alignment & co-articulation curves (Tier 10 §7.2).
 *
 * Shared across Node (`core/voice`) and browser (`renderer/stage.ts`) with zero
 * platform-specific dependencies.
 */

export type VowelViseme = "A" | "I" | "U" | "E" | "O";
export type VisemeKey = VowelViseme | "closed";

export interface VisemeFrame {
  timeMs: number;
  durationMs: number;
  viseme: VisemeKey;
  weight: number;
}

export type VisemeWeights = Record<VowelViseme, number>;

export const VISEME_MORPH_CANDIDATES: Record<VowelViseme, readonly string[]> = {
  A: ["あ", "a", "A"],
  I: ["い", "i", "I"],
  U: ["う", "u", "U"],
  E: ["え", "e", "E"],
  O: ["お", "o", "O"],
};

const KANA_A = /^[あかさたなはまやらわがざだばぱぁゃアカサタナハマヤラワガザダバパァャ]$/;
const KANA_I = /^[いきしちにひみりぎじぢびぴぃイキシチニヒミリギジヂビピィ]$/;
const KANA_U = /^[うくすつぬふむゆるぐずづぶぷぅゅウクスツヌフムユルグズヅブプゥュヴ]$/;
const KANA_E = /^[えけせてねへめれげぜでべぺぇエケセテネヘメレゲゼデベペェ]$/;
const KANA_O = /^[おこそとのほもよろをごぞどぼぽぉょオコソトノホモヨロヲゴゾドボポォョ]$/;
const KANA_CLOSED = /^[んっンッ]$/;
const CJK_CHAR = /\p{Script=Han}/u;
const CJK_CYCLE: readonly VowelViseme[] = ["A", "O", "I", "E", "U"];
const PUNCT_PAUSE = /^[.,!?;:、。！？…]$/;
const EN_BILABIAL = /^[mbpfv]$/;

interface RawSegment {
  viseme: VisemeKey;
  rawDuration: number;
  weight: number;
  isCjkHan?: boolean;
}

export interface TextToVisemesOptions {
  /** Optional PCM audio samples to drive CJK Han formant/energy viseme modulation. */
  samples?: Float32Array;
  sampleRate?: number;
  /** Optional audio-derived expressive cues used when raw PCM is not passed. */
  cues?: readonly ExpressiveCueFrame[];
}

function emptyWeights(): VisemeWeights {
  return { A: 0, I: 0, U: 0, E: 0, O: 0 };
}

/**
 * Classifies a short PCM audio slice into a vowel viseme + energy-scaled weight using
 * RMS loudness, zero-crossing rate (F2 brightness proxy), and first-difference spectral tilt.
 * Zero external dependencies; ~0.01 ms per slice.
 */
export function classifyAudioFormantViseme(
  slice: Float32Array,
  sampleRate: number,
  noiseFloorRms = 0.012,
): { viseme: VisemeKey; weight: number; rms: number } {
  if (slice.length < 8 || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    return { viseme: "closed", weight: 0, rms: 0 };
  }
  let sq = 0;
  let diffSq = 0;
  let zeroCrossings = 0;
  let prev = slice[0] ?? 0;
  sq += prev * prev;
  for (let i = 1; i < slice.length; i += 1) {
    const cur = slice[i] ?? 0;
    sq += cur * cur;
    const d = cur - prev;
    diffSq += d * d;
    if ((cur >= 0 && prev < 0) || (cur < 0 && prev >= 0)) {
      zeroCrossings += 1;
    }
    prev = cur;
  }
  const rms = Math.sqrt(sq / slice.length);
  if (rms < noiseFloorRms) {
    return { viseme: "closed", weight: 0, rms };
  }
  const durationSec = slice.length / sampleRate;
  const zcrHz = zeroCrossings / Math.max(1e-4, 2 * durationSec);
  const hfRatio = Math.sqrt(diffSq / Math.max(1e-10, sq));
  const energyWeight = Math.max(0.24, Math.min(0.95, (rms - noiseFloorRms * 0.5) * 4.8));

  // Map spectral tilt + brightness onto A / O / U / E / I vowel space:
  // - Bright high-ZCR / strong high-frequency energy -> I or E
  // - Loud low-tilt open energy -> A
  // - Mid-low tilt rounded -> O
  // - Low-ZCR dark rounded -> U
  let viseme: VowelViseme;
  if (zcrHz >= 1650 || hfRatio >= 0.72) {
    viseme = rms > 0.08 ? "E" : "I";
  } else if (zcrHz >= 1050 || hfRatio >= 0.48) {
    viseme = rms > 0.095 ? "A" : "E";
  } else if (rms >= 0.085) {
    viseme = "A";
  } else if (zcrHz >= 550) {
    viseme = "O";
  } else {
    viseme = "U";
  }
  return { viseme, weight: Number(energyWeight.toFixed(3)), rms };
}

/**
 * Derives a smooth audio-driven viseme sequence directly from PCM formant/energy slices
 * (used for raw streaming PCM fragments or CJK audio without phoneme alignment).
 */
export function audioToFormantVisemes(
  samples: Float32Array,
  sampleRate: number,
  hopMs = 45,
): VisemeFrame[] {
  if (samples.length === 0 || !Number.isFinite(sampleRate) || sampleRate <= 0) return [];
  const safeHopMs = Math.max(20, Math.min(120, Math.round(hopMs)));
  const hopSamples = Math.max(64, Math.round((sampleRate * safeHopMs) / 1000));
  const frames: VisemeFrame[] = [];
  for (let offset = 0; offset < samples.length; offset += hopSamples) {
    const end = Math.min(samples.length, offset + hopSamples);
    const slice = samples.subarray(offset, end);
    const timeMs = (offset / sampleRate) * 1000;
    const durationMs = ((end - offset) / sampleRate) * 1000;
    const classified = classifyAudioFormantViseme(slice, sampleRate);
    const prev = frames.at(-1);
    if (prev && prev.viseme === classified.viseme && classified.viseme === "closed") {
      prev.durationMs += durationMs;
    } else {
      frames.push({
        timeMs,
        durationMs,
        viseme: classified.viseme,
        weight: classified.weight,
      });
    }
  }
  return frames;
}

function kanaViseme(ch: string, lastVowel: VowelViseme): { viseme: VisemeKey; weight: number } {
  if (ch === "ー") return { viseme: lastVowel, weight: 0.75 };
  if (KANA_CLOSED.test(ch)) return { viseme: "closed", weight: 0 };
  if (KANA_A.test(ch)) return { viseme: "A", weight: 0.88 };
  if (KANA_I.test(ch)) return { viseme: "I", weight: 0.78 };
  if (KANA_U.test(ch)) return { viseme: "U", weight: 0.76 };
  if (KANA_E.test(ch)) return { viseme: "E", weight: 0.82 };
  if (KANA_O.test(ch)) return { viseme: "O", weight: 0.86 };
  return { viseme: "A", weight: 0.6 };
}

/**
 * Generates a time-aligned viseme sequence spanning `totalDurationMs` for a spoken sentence.
 * When `options.samples` or `options.cues` are provided, CJK Han characters use real audio
 * formant/energy modulation instead of a static vowel cycle.
 */
export function textToVisemes(
  text: string,
  totalDurationMs: number,
  language?: string,
  options?: TextToVisemesOptions,
): VisemeFrame[] {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean || !Number.isFinite(totalDurationMs) || totalDurationMs <= 0) return [];

  const chars = [...clean];
  const raw: RawSegment[] = [];
  let lastVowel: VowelViseme = "A";
  let cjkIndex = 0;

  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i] ?? "";
    const next = chars[i + 1] ?? "";
    const lower = ch.toLowerCase();
    const pair = lower + next.toLowerCase();

    if (ch === " ") {
      raw.push({ viseme: "closed", rawDuration: 0.5, weight: 0 });
      continue;
    }
    if (PUNCT_PAUSE.test(ch)) {
      raw.push({ viseme: "closed", rawDuration: 1.8, weight: 0 });
      continue;
    }

    if (
      KANA_A.test(ch) ||
      KANA_I.test(ch) ||
      KANA_U.test(ch) ||
      KANA_E.test(ch) ||
      KANA_O.test(ch) ||
      KANA_CLOSED.test(ch) ||
      ch === "ー"
    ) {
      const hit = kanaViseme(ch, lastVowel);
      if (hit.viseme !== "closed") lastVowel = hit.viseme;
      raw.push({ viseme: hit.viseme, rawDuration: ch === "ー" ? 1.1 : 1.0, weight: hit.weight });
      continue;
    }

    if (CJK_CHAR.test(ch)) {
      const v = CJK_CYCLE[cjkIndex % CJK_CYCLE.length] ?? "A";
      cjkIndex += 1;
      lastVowel = v;
      raw.push({
        viseme: v,
        rawDuration: language === "zh" ? 1.2 : 1.1,
        weight: 0.72,
        isCjkHan: true,
      });
      continue;
    }

    // English digraphs
    if (pair === "oo" || pair === "ou" || pair === "ow") {
      const v: VowelViseme = pair === "ow" ? "O" : "U";
      lastVowel = v;
      raw.push({ viseme: v, rawDuration: 1.3, weight: 0.84 });
      i += 1;
      continue;
    }
    if (pair === "ee" || pair === "ea") {
      lastVowel = "I";
      raw.push({ viseme: "I", rawDuration: 1.25, weight: 0.8 });
      i += 1;
      continue;
    }
    if (pair === "ai" || pair === "ay") {
      lastVowel = "E";
      raw.push({ viseme: "E", rawDuration: 1.25, weight: 0.82 });
      i += 1;
      continue;
    }

    if (lower === "a") {
      lastVowel = "A";
      raw.push({ viseme: "A", rawDuration: 1.05, weight: 0.88 });
    } else if (lower === "i" || lower === "y") {
      lastVowel = "I";
      raw.push({ viseme: "I", rawDuration: 0.95, weight: 0.78 });
    } else if (lower === "u") {
      lastVowel = "U";
      raw.push({ viseme: "U", rawDuration: 1.0, weight: 0.78 });
    } else if (lower === "e") {
      lastVowel = "E";
      raw.push({ viseme: "E", rawDuration: 0.95, weight: 0.8 });
    } else if (lower === "o") {
      lastVowel = "O";
      raw.push({ viseme: "O", rawDuration: 1.05, weight: 0.86 });
    } else if (EN_BILABIAL.test(lower)) {
      raw.push({ viseme: "closed", rawDuration: 0.48, weight: 0 });
    } else if (/[a-z0-9]/.test(lower)) {
      const semi = lower === "w" ? "U" : lower === "r" ? "O" : lastVowel;
      raw.push({
        viseme: semi,
        rawDuration: 0.42,
        weight: lower === "w" || lower === "r" ? 0.38 : 0.22,
      });
    }
  }

  // Collapse consecutive closed segments so whitespace/punctuation combine cleanly.
  const merged: RawSegment[] = [];
  for (const seg of raw) {
    const prev = merged.at(-1);
    if (prev && prev.viseme === "closed" && seg.viseme === "closed") {
      prev.rawDuration += seg.rawDuration;
    } else {
      merged.push({ ...seg });
    }
  }

  const totalUnits = merged.reduce((sum, seg) => sum + seg.rawDuration, 0);
  if (totalUnits <= 0) return [];

  const pcmSamples = options?.samples;
  const pcmRate = options?.sampleRate ?? 0;
  const cues = options?.cues;

  const frames: VisemeFrame[] = [];
  let cursor = 0;
  for (let i = 0; i < merged.length; i += 1) {
    const seg = merged[i];
    if (!seg) continue;
    const isLast = i === merged.length - 1;
    const dur = isLast
      ? Math.max(1, totalDurationMs - cursor)
      : (seg.rawDuration / totalUnits) * totalDurationMs;
    let viseme = seg.viseme;
    let weight = seg.weight;

    // Refine CJK Han fallback using audio formant/energy modulation when PCM or cues exist.
    if (seg.isCjkHan) {
      if (pcmSamples && pcmSamples.length > 0 && pcmRate > 0) {
        const startIdx = Math.max(0, Math.min(pcmSamples.length - 1, Math.floor((cursor / 1000) * pcmRate)));
        const endIdx = Math.max(
          startIdx + 1,
          Math.min(pcmSamples.length, Math.ceil(((cursor + dur) / 1000) * pcmRate)),
        );
        const formant = classifyAudioFormantViseme(pcmSamples.subarray(startIdx, endIdx), pcmRate);
        viseme = formant.viseme;
        weight = formant.weight;
      } else if (cues && cues.length > 0) {
        const cue = sampleExpressiveCue(cues, cursor + dur * 0.5);
        if (cue.pause || cue.rmsEnergy < 0.01) {
          viseme = "closed";
          weight = 0;
        } else {
          if (cue.pitchNorm >= 0.65) viseme = cue.emphasis > 0.5 ? "E" : "I";
          else if (cue.emphasis >= 0.55) viseme = "A";
          else if (cue.pitchNorm >= 0.3) viseme = "O";
          else viseme = "U";
          weight = Number(Math.max(0.25, Math.min(0.95, cue.rmsEnergy * 5.2)).toFixed(3));
        }
      }
    }

    frames.push({
      timeMs: cursor,
      durationMs: dur,
      viseme,
      weight,
    });
    cursor += dur;
  }
  return frames;
}

/**
 * Evaluates smooth co-articulated vowel morph weights at playback time `elapsedMs`.
 */
export function sampleVisemeWeights(
  frames: readonly VisemeFrame[],
  elapsedMs: number,
): VisemeWeights {
  const out = emptyWeights();
  if (frames.length === 0 || elapsedMs < 0) return out;
  const last = frames[frames.length - 1];
  if (!last || elapsedMs > last.timeMs + last.durationMs + 45) return out;

  let closureFactor = 1;
  for (const frame of frames) {
    const start = frame.timeMs;
    const end = frame.timeMs + frame.durationMs;
    const coart = Math.min(35, Math.max(8, frame.durationMs * 0.45));
    if (elapsedMs < start - coart || elapsedMs > end + coart) continue;

    let env: number;
    if (elapsedMs < start) {
      const p = (elapsedMs - (start - coart)) / coart;
      env = 0.5 - 0.5 * Math.cos(p * Math.PI);
    } else if (elapsedMs > end) {
      const p = (elapsedMs - end) / coart;
      env = 0.5 + 0.5 * Math.cos(p * Math.PI);
    } else {
      const within = (elapsedMs - start) / Math.max(1, frame.durationMs);
      env = 0.72 + 0.28 * Math.sin(within * Math.PI);
    }

    if (frame.viseme === "closed") {
      if (elapsedMs >= start && elapsedMs <= end) {
        closureFactor = Math.min(closureFactor, 0.15);
      } else {
        closureFactor = Math.min(closureFactor, Math.max(0.25, 1 - 0.65 * env));
      }
      continue;
    }

    const contrib = Math.max(0, Math.min(1, frame.weight * env));
    if (contrib > out[frame.viseme]) {
      out[frame.viseme] = contrib;
    }
  }

  out.A *= closureFactor;
  out.I *= closureFactor;
  out.U *= closureFactor;
  out.E *= closureFactor;
  out.O *= closureFactor;
  return out;
}

/**
 * Estimates which prefix of `text` was heard before playback stopped at `elapsedMs`.
 */
export function estimateSpokenOffset(
  text: string,
  elapsedMs: number,
  durationMs: number,
): { heardText: string; spokenWordOffset: number; ratio: number } {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return { heardText: "", spokenWordOffset: 0, ratio: 0 };

  const ratio =
    durationMs <= 0 ? (elapsedMs > 0 ? 1 : 0) : Math.max(0, Math.min(1, elapsedMs / durationMs));
  if (ratio <= 0) return { heardText: "", spokenWordOffset: 0, ratio: 0 };

  if (!clean.includes(" ")) {
    const chars = [...clean];
    const count = ratio >= 1 ? chars.length : Math.max(1, Math.round(chars.length * ratio));
    return {
      heardText: chars.slice(0, count).join(""),
      spokenWordOffset: count,
      ratio,
    };
  }

  const words = clean.split(" ");
  if (ratio >= 1) {
    return { heardText: clean, spokenWordOffset: words.length, ratio: 1 };
  }
  const targetChars = clean.length * ratio;
  let consumed = 0;
  let wordCount = 0;
  for (const word of words) {
    if (wordCount > 0 && consumed + 1 > targetChars) break;
    consumed += (wordCount > 0 ? 1 : 0) + word.length;
    wordCount += 1;
    if (consumed >= targetChars) break;
  }
  return {
    heardText: words.slice(0, wordCount).join(" "),
    spokenWordOffset: wordCount,
    ratio,
  };
}

/** Per-frame audio-driven expressive modulation cues aligned with playback time. */
export interface ExpressiveCueFrame {
  timeMs: number;
  durationMs: number;
  rmsEnergy: number;
  pitchHz: number;
  pitchNorm: number;
  emphasis: number;
  pause: boolean;
  laugh: number;
  eyebrowRaise: number;
  headTiltDeg: number;
  nodDrive: number;
  postureEnergy: number;
}

const NEUTRAL_CUE: ExpressiveCueFrame = {
  timeMs: 0,
  durationMs: 0,
  rmsEnergy: 0,
  pitchHz: 0,
  pitchNorm: 0,
  emphasis: 0,
  pause: true,
  laugh: 0,
  eyebrowRaise: 0,
  headTiltDeg: 0,
  nodDrive: 0,
  postureEnergy: 0.85,
};

function lerpNumber(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Smoothly samples/interpolates an `ExpressiveCueFrame` at playback `elapsedMs`. */
export function sampleExpressiveCue(
  frames: readonly ExpressiveCueFrame[],
  elapsedMs: number,
): ExpressiveCueFrame {
  if (frames.length === 0 || !Number.isFinite(elapsedMs) || elapsedMs < 0) {
    return { ...NEUTRAL_CUE };
  }
  const first = frames[0];
  const last = frames[frames.length - 1];
  if (!first || !last) return { ...NEUTRAL_CUE };
  if (elapsedMs <= first.timeMs) return { ...first };
  if (elapsedMs >= last.timeMs + last.durationMs) {
    return { ...NEUTRAL_CUE, timeMs: elapsedMs };
  }
  if (elapsedMs >= last.timeMs) return { ...last };

  for (let i = 0; i + 1 < frames.length; i += 1) {
    const a = frames[i];
    const b = frames[i + 1];
    if (!a || !b) continue;
    if (elapsedMs >= a.timeMs && elapsedMs <= b.timeMs) {
      const span = Math.max(1, b.timeMs - a.timeMs);
      const t = Math.max(0, Math.min(1, (elapsedMs - a.timeMs) / span));
      return {
        timeMs: elapsedMs,
        durationMs: a.durationMs,
        rmsEnergy: lerpNumber(a.rmsEnergy, b.rmsEnergy, t),
        pitchHz: lerpNumber(a.pitchHz, b.pitchHz, t),
        pitchNorm: lerpNumber(a.pitchNorm, b.pitchNorm, t),
        emphasis: lerpNumber(a.emphasis, b.emphasis, t),
        pause: t < 0.5 ? a.pause : b.pause,
        laugh: lerpNumber(a.laugh, b.laugh, t),
        eyebrowRaise: lerpNumber(a.eyebrowRaise, b.eyebrowRaise, t),
        headTiltDeg: lerpNumber(a.headTiltDeg, b.headTiltDeg, t),
        nodDrive: lerpNumber(a.nodDrive, b.nodDrive, t),
        postureEnergy: lerpNumber(a.postureEnergy, b.postureEnergy, t),
      };
    }
  }
  return { ...last };
}

/** One streaming audio chunk's visemes & expressive cues locked to `AudioContext.currentTime`. */
export interface ScheduledVisemeClip {
  startAtSec: number;
  durationSec: number;
  frames: readonly VisemeFrame[];
  cues: readonly ExpressiveCueFrame[];
}

export interface ScheduledVisemeSample {
  active: boolean;
  weights: VisemeWeights;
  cue: ExpressiveCueFrame | null;
}

/**
 * Clock-locked streaming viseme + expressive-cue scheduler driven by `AudioContext.currentTime`.
 * Streaming chunk N+1 is appended behind chunk N's `startAtSec` and never clobbers chunk N's
 * mouth motion while chunk N is still playing.
 */
export class ScheduledVisemeTimeline {
  private readonly clips: ScheduledVisemeClip[] = [];

  get size(): number {
    return this.clips.length;
  }

  enqueue(clip: {
    startAtSec: number;
    durationSec?: number;
    frames: readonly VisemeFrame[];
    cues?: readonly ExpressiveCueFrame[];
  }): void {
    const frames = clip.frames;
    const cues = clip.cues ?? [];
    if (frames.length === 0 && cues.length === 0) return;
    const lastViseme = frames[frames.length - 1];
    const lastCue = cues[cues.length - 1];
    const inferredDurSec = Math.max(
      lastViseme ? (lastViseme.timeMs + lastViseme.durationMs) / 1000 : 0,
      lastCue ? (lastCue.timeMs + lastCue.durationMs) / 1000 : 0,
    );
    const durationSec = Math.max(0.01, clip.durationSec ?? inferredDurSec);
    this.clips.push({
      startAtSec: clip.startAtSec,
      durationSec,
      frames: [...frames],
      cues: [...cues],
    });
    this.clips.sort((a, b) => a.startAtSec - b.startAtSec);
    // Keep bounded even under heavy bursts.
    if (this.clips.length > 64) {
      this.clips.splice(0, this.clips.length - 64);
    }
  }

  /** Replaces the whole queue with a single track (backwards-compatible with `setVisemes`). */
  replace(clip: {
    startAtSec: number;
    durationSec?: number;
    frames: readonly VisemeFrame[];
    cues?: readonly ExpressiveCueFrame[];
  }): void {
    this.clips.length = 0;
    this.enqueue(clip);
  }

  clear(): void {
    this.clips.length = 0;
  }

  sampleAt(audioCurrentTimeSec: number): ScheduledVisemeSample {
    const empty = emptyWeights();
    if (this.clips.length === 0 || !Number.isFinite(audioCurrentTimeSec)) {
      return { active: false, weights: empty, cue: null };
    }
    // Prune completed clips whose co-articulation tail has finished.
    while (this.clips.length > 0) {
      const head = this.clips[0];
      if (!head || audioCurrentTimeSec <= head.startAtSec + head.durationSec + 0.12) break;
      this.clips.shift();
    }
    if (this.clips.length === 0) {
      return { active: false, weights: empty, cue: null };
    }

    // Find the clip currently playing at `audioCurrentTimeSec` without clobbering earlier ones.
    for (const clip of this.clips) {
      if (audioCurrentTimeSec < clip.startAtSec) {
        // Upcoming clip scheduled in the future: mouth stays calm until its startAt arrives.
        return { active: true, weights: empty, cue: null };
      }
      if (audioCurrentTimeSec <= clip.startAtSec + clip.durationSec + 0.05) {
        const elapsedMs = Math.max(0, (audioCurrentTimeSec - clip.startAtSec) * 1000);
        const weights =
          clip.frames.length > 0 ? sampleVisemeWeights(clip.frames, elapsedMs) : empty;
        const cue = clip.cues.length > 0 ? sampleExpressiveCue(clip.cues, elapsedMs) : null;
        return { active: true, weights, cue };
      }
    }
    return { active: false, weights: empty, cue: null };
  }
}
