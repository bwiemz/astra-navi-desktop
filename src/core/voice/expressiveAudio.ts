import type { ExpressiveCueFrame } from "../../shared/visemes.ts";

/**
 * Audio-Driven Expressive Cue Extractor (zero Python, zero external deps).
 *
 * Extracts hop-aligned RMS loudness envelopes, autocorrelation fundamental frequency (F0),
 * emphasis spikes, breath/clause pauses, and periodic laughter bursts so vocal delivery
 * drives eyebrow raises, head tilts, rhythmic nods, and posture energy in real time.
 */

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function estimateAutocorrelationF0(frame: Float32Array, sampleRate: number, rms: number): number {
  if (rms < 0.015 || frame.length < 32 || sampleRate < 4000) return 0;
  const minLag = Math.max(2, Math.floor(sampleRate / 420));
  const maxLag = Math.min(frame.length - 2, Math.floor(sampleRate / 85));
  if (maxLag <= minLag) return 0;

  let zeroLag = 0;
  for (let i = 0; i < frame.length; i += 1) {
    const x = frame[i] ?? 0;
    zeroLag += x * x;
  }
  if (zeroLag <= 1e-8) return 0;

  // Every clause goes through this on the thread that also answers the window, so the peak is
  // first looked for with every other lag and sample, a quarter of the work, and then placed.
  let bestLag = -1;
  let bestCorr = 0;
  const look = (lag: number, step: number): void => {
    let dot = 0;
    const limit = frame.length - lag;
    for (let i = 0; i < limit; i += step) {
      dot += (frame[i] ?? 0) * (frame[i + lag] ?? 0);
    }
    const corr = (dot * step) / zeroLag;
    if (corr > bestCorr) {
      bestCorr = corr;
      bestLag = lag;
    }
  };
  for (let lag = minLag; lag <= maxLag; lag += 2) look(lag, 2);
  if (bestLag <= 0) return 0;
  const near = bestLag;
  bestCorr = 0;
  for (let lag = Math.max(minLag, near - 1); lag <= Math.min(maxLag, near + 1); lag += 1) {
    look(lag, 1);
  }
  if (bestLag <= 0 || bestCorr < 0.35) return 0;
  return sampleRate / bestLag;
}

export function extractExpressiveCues(
  samples: Float32Array,
  sampleRate: number,
  hopMs = 20,
): ExpressiveCueFrame[] {
  if (samples.length === 0 || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    return [];
  }
  const safeHopMs = Math.max(10, Math.min(100, Math.round(hopMs)));
  const hopSamples = Math.max(64, Math.round((sampleRate * safeHopMs) / 1000));
  const winSamples = Math.max(hopSamples, Math.round((sampleRate * safeHopMs * 2) / 1000));

  const rawRms: number[] = [];
  const rawPitch: number[] = [];
  const times: number[] = [];

  for (let offset = 0; offset < samples.length; offset += hopSamples) {
    const end = Math.min(samples.length, offset + winSamples);
    const frame = samples.subarray(offset, end);
    let sq = 0;
    for (let i = 0; i < frame.length; i += 1) {
      const s = frame[i] ?? 0;
      sq += s * s;
    }
    const rms = Math.sqrt(sq / Math.max(1, frame.length));
    const f0 = estimateAutocorrelationF0(frame, sampleRate, rms);
    rawRms.push(rms);
    rawPitch.push(f0);
    times.push((offset / sampleRate) * 1000);
  }

  // Rolling baseline for vocal energy & pitch normalization
  const activeRms = rawRms.filter((r) => r >= 0.012);
  const meanRms =
    activeRms.length > 0
      ? activeRms.reduce((sum, r) => sum + r, 0) / activeRms.length
      : 0.05;
  const activePitches = rawPitch.filter((p) => p > 0);
  const meanPitch =
    activePitches.length > 0
      ? activePitches.reduce((sum, p) => sum + p, 0) / activePitches.length
      : 190;

  const frames: ExpressiveCueFrame[] = [];
  let laughPhaseEnv = 0;

  for (let i = 0; i < rawRms.length; i += 1) {
    const rms = rawRms[i] ?? 0;
    const f0 = rawPitch[i] ?? 0;
    const pause = rms < Math.max(0.008, meanRms * 0.22);

    const pitchNorm = f0 > 0 ? clamp((f0 - 85) / (420 - 85), 0, 1) : 0;
    const pitchLift = f0 > 0 ? clamp((f0 - meanPitch) / Math.max(35, meanPitch * 0.35), 0, 1) : 0;
    const energyLift = clamp((rms - meanRms) / Math.max(0.025, meanRms * 0.8), 0, 1);
    const emphasis = pause ? 0 : clamp(energyLift * 0.65 + pitchLift * 0.35, 0, 1);

    // Laughter bursts exhibit 3-6 Hz voiced/unvoiced energy oscillation over consecutive hops (~150-330 ms cycle).
    let oscillationCount = 0;
    const lookback = Math.min(i, Math.max(4, Math.round(320 / safeHopMs)));
    if (lookback >= 4) {
      let prevSign = 0;
      for (let k = i - lookback + 1; k <= i; k += 1) {
        const diff = (rawRms[k] ?? 0) - (rawRms[k - 1] ?? 0);
        const sign = Math.abs(diff) > meanRms * 0.2 ? Math.sign(diff) : 0;
        if (sign !== 0 && prevSign !== 0 && sign !== prevSign) {
          oscillationCount += 1;
        }
        if (sign !== 0) prevSign = sign;
      }
    }
    const rawLaugh = oscillationCount >= 3 && rms >= meanRms * 0.45 ? clamp((oscillationCount - 2) / 4, 0, 1) : 0;
    laughPhaseEnv = laughPhaseEnv * 0.55 + rawLaugh * 0.45;
    const laugh = Number(clamp(laughPhaseEnv, 0, 1).toFixed(3));

    const eyebrowRaise = Number(clamp(emphasis * 0.72 + pitchLift * 0.38, 0, 1).toFixed(3));
    const tiltDirection = i > 0 && f0 > (rawPitch[i - 1] ?? f0) ? 1 : -1;
    const headTiltDeg = Number(
      clamp((pause ? 2.5 : tiltDirection * (emphasis * 6.5 + pitchLift * 4)), -12, 12).toFixed(2),
    );
    const nodDrive = Number(clamp(emphasis * 0.85 + laugh * 0.35, 0, 1).toFixed(3));
    const postureEnergy = Number(
      clamp(pause ? 0.78 : 0.9 + emphasis * 0.45 + laugh * 0.2, 0.7, 1.55).toFixed(3),
    );

    frames.push({
      timeMs: times[i] ?? i * safeHopMs,
      durationMs: safeHopMs,
      rmsEnergy: Number(rms.toFixed(4)),
      pitchHz: Number(f0.toFixed(1)),
      pitchNorm: Number(pitchNorm.toFixed(3)),
      emphasis: Number(emphasis.toFixed(3)),
      pause,
      laugh,
      eyebrowRaise,
      headTiltDeg,
      nodDrive,
      postureEnergy,
    });
  }

  return frames;
}

// ---------- V-5a: 0-VRAM Pure-CPU User Vocal Tone Empathy Classifier ----------

/** Per-turn user aside prefix injected strictly on local spoken turns when tone != neutral. */
export const TONE_MARK = "[tone]";

export const USER_VOCAL_TONES = ["whisper", "rushed", "tired", "upbeat", "neutral"] as const;
export type UserVocalTone = (typeof USER_VOCAL_TONES)[number];

export interface VocalToneFeatures {
  durationMs: number;
  activeRatio: number;
  meanRms: number;
  peakRms: number;
  voicedRatio: number;
  meanF0Hz: number;
  f0RangeHz: number;
  f0StdHz: number;
  syllableRateHz: number;
  zeroCrossingRate: number;
}

export interface VocalToneClassification {
  tone: UserVocalTone;
  confidence: number;
  features: VocalToneFeatures;
}

export interface VocalToneClassifierOptions {
  /** Optional personalized speaker baseline RMS loudness. */
  baselineRms?: number;
  /** Optional personalized speaker baseline F0 pitch (Hz). */
  baselineF0Hz?: number;
  /** Maximum trailing audio window analyzed to guarantee <20 ms CPU latency (default 8 s). */
  maxAnalysisSeconds?: number;
}

function estimateToneF0(
  frame: Float32Array,
  sampleRate: number,
  rms: number,
  stride: number,
): number {
  if (rms < 0.008 || frame.length < 32 || sampleRate < 4000) return 0;
  const effRate = sampleRate / stride;
  const effLen = Math.floor(frame.length / stride);
  const minLag = Math.max(2, Math.floor(effRate / 420));
  const maxLag = Math.min(effLen - 2, Math.floor(effRate / 80));
  if (maxLag <= minLag) return 0;

  let zeroLag = 0;
  for (let i = 0; i < effLen; i += 1) {
    const x = frame[i * stride] ?? 0;
    zeroLag += x * x;
  }
  if (zeroLag <= 1e-8) return 0;

  let bestLag = -1;
  let bestCorr = 0;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    let dot = 0;
    let energyA = 0;
    let energyB = 0;
    const limit = effLen - lag;
    for (let i = 0; i < limit; i += 1) {
      const a = frame[i * stride] ?? 0;
      const b = frame[(i + lag) * stride] ?? 0;
      dot += a * b;
      energyA += a * a;
      energyB += b * b;
    }
    const denom = Math.sqrt(energyA * energyB);
    const corr = denom > 1e-9 ? dot / denom : 0;
    if (corr > bestCorr) {
      bestCorr = corr;
      bestLag = lag;
    }
  }
  if (bestLag <= 0 || bestCorr < 0.45) return 0;
  return effRate / bestLag;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = clamp((sorted.length - 1) * p, 0, sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  return (sorted[lo] ?? 0) * (1 - frac) + (sorted[hi] ?? 0) * frac;
}

/**
 * Pure-CPU, 0-VRAM, zero-ORT vocal tone classifier (`V-5a`, ~5-15 ms CPU):
 * extracts F0 pitch contour, RMS energy, zero-crossing breathiness, and syllable-rate
 * cadence to classify user speech into `"whisper" | "rushed" | "tired" | "upbeat" | "neutral"`.
 */
export function classifyUserVocalTone(
  samples: Float32Array,
  sampleRate: number,
  options: VocalToneClassifierOptions = {},
): VocalToneClassification {
  const emptyFeatures: VocalToneFeatures = {
    durationMs: 0,
    activeRatio: 0,
    meanRms: 0,
    peakRms: 0,
    voicedRatio: 0,
    meanF0Hz: 0,
    f0RangeHz: 0,
    f0StdHz: 0,
    syllableRateHz: 0,
    zeroCrossingRate: 0,
  };
  if (samples.length === 0 || !Number.isFinite(sampleRate) || sampleRate < 4000) {
    return { tone: "neutral", confidence: 0, features: emptyFeatures };
  }

  const maxSec = Math.max(1, Math.min(20, options.maxAnalysisSeconds ?? 8));
  const maxSamples = Math.floor(sampleRate * maxSec);
  const windowView =
    samples.length > maxSamples ? samples.subarray(samples.length - maxSamples) : samples;
  const durationMs = (windowView.length / sampleRate) * 1000;
  if (durationMs < 250) {
    return {
      tone: "neutral",
      confidence: 0,
      features: { ...emptyFeatures, durationMs: Number(durationMs.toFixed(1)) },
    };
  }

  const hopMs = 20;
  const hopSamples = Math.max(64, Math.round((sampleRate * hopMs) / 1000));
  const winSamples = Math.max(hopSamples, Math.round((sampleRate * hopMs * 2) / 1000));
  // Keep autocorrelation sub-10 ms even at 48 kHz by stepping down to ~16 kHz effective rate.
  const pitchStride = sampleRate > 24_000 ? Math.max(1, Math.round(sampleRate / 16_000)) : 1;

  const rmsList: number[] = [];
  const zcrList: number[] = [];
  const f0List: number[] = [];
  let peakRms = 0;

  for (let offset = 0; offset + hopSamples <= windowView.length; offset += hopSamples) {
    const end = Math.min(windowView.length, offset + winSamples);
    const frame = windowView.subarray(offset, end);
    let sq = 0;
    let crossings = 0;
    let prev = frame[0] ?? 0;
    for (let i = 0; i < frame.length; i += 1) {
      const s = frame[i] ?? 0;
      sq += s * s;
      if (i > 0 && ((s >= 0 && prev < 0) || (s < 0 && prev >= 0))) {
        crossings += 1;
      }
      prev = s;
    }
    const rms = Math.sqrt(sq / Math.max(1, frame.length));
    const zcr = crossings / Math.max(1, frame.length - 1);
    const f0 = estimateToneF0(frame, sampleRate, rms, pitchStride);
    if (rms > peakRms) peakRms = rms;
    rmsList.push(rms);
    zcrList.push(zcr);
    f0List.push(f0);
  }

  if (rmsList.length === 0 || peakRms < 0.004) {
    return {
      tone: "neutral",
      confidence: 0,
      features: {
        ...emptyFeatures,
        durationMs: Number(durationMs.toFixed(1)),
        peakRms: Number(peakRms.toFixed(4)),
      },
    };
  }

  const activeThreshold = Math.max(0.004, peakRms * 0.14);
  let activeCount = 0;
  let sumRms = 0;
  let sumZcr = 0;
  const voicedF0: number[] = [];

  for (let i = 0; i < rmsList.length; i += 1) {
    const r = rmsList[i] ?? 0;
    if (r >= activeThreshold) {
      activeCount += 1;
      sumRms += r;
      sumZcr += zcrList[i] ?? 0;
      const f0 = f0List[i] ?? 0;
      if (f0 > 0) voicedF0.push(f0);
    }
  }

  if (activeCount < 4) {
    return {
      tone: "neutral",
      confidence: 0,
      features: {
        ...emptyFeatures,
        durationMs: Number(durationMs.toFixed(1)),
        peakRms: Number(peakRms.toFixed(4)),
      },
    };
  }

  const meanRms = sumRms / activeCount;
  const meanZcr = sumZcr / activeCount;
  const activeRatio = activeCount / rmsList.length;
  const voicedRatio = voicedF0.length / activeCount;

  let meanF0Hz = 0;
  let f0StdHz = 0;
  let f0RangeHz = 0;
  if (voicedF0.length > 0) {
    meanF0Hz = voicedF0.reduce((sum, v) => sum + v, 0) / voicedF0.length;
    let varSum = 0;
    for (const v of voicedF0) {
      const d = v - meanF0Hz;
      varSum += d * d;
    }
    f0StdHz = Math.sqrt(varSum / voicedF0.length);
    const sortedF0 = [...voicedF0].sort((a, b) => a - b);
    f0RangeHz = percentile(sortedF0, 0.9) - percentile(sortedF0, 0.1);
  }

  // Smooth RMS envelope (3-hop moving average) and count valley-separated syllable nuclei.
  const smoothRms = rmsList.map((_, i) => {
    const a = rmsList[Math.max(0, i - 1)] ?? 0;
    const b = rmsList[i] ?? 0;
    const c = rmsList[Math.min(rmsList.length - 1, i + 1)] ?? 0;
    return (a + b + c) / 3;
  });

  const minPeakGapHops = Math.max(3, Math.round(110 / hopMs));
  const syllableFloor = Math.max(0.005, meanRms * 0.42);
  let syllablePeaks = 0;
  let lastPeakIdx = -minPeakGapHops;
  let lastPeakVal = 0;
  let minSincePeak = Number.POSITIVE_INFINITY;

  for (let i = 1; i < smoothRms.length - 1; i += 1) {
    const cur = smoothRms[i] ?? 0;
    if (cur < minSincePeak) minSincePeak = cur;
    const prev = smoothRms[i - 1] ?? 0;
    const next = smoothRms[i + 1] ?? 0;
    if (cur >= syllableFloor && cur > prev && cur >= next && i - lastPeakIdx >= minPeakGapHops) {
      const hasValley =
        syllablePeaks === 0 || minSincePeak <= 0.78 * Math.min(lastPeakVal, cur);
      if (hasValley) {
        syllablePeaks += 1;
        lastPeakIdx = i;
        lastPeakVal = cur;
        minSincePeak = cur;
      }
    }
  }
  const activeSeconds = Math.max(0.25, (activeCount * hopMs) / 1000);
  const syllableRateHz = syllablePeaks / activeSeconds;

  const features: VocalToneFeatures = {
    durationMs: Number(durationMs.toFixed(1)),
    activeRatio: Number(activeRatio.toFixed(3)),
    meanRms: Number(meanRms.toFixed(4)),
    peakRms: Number(peakRms.toFixed(4)),
    voicedRatio: Number(voicedRatio.toFixed(3)),
    meanF0Hz: Number(meanF0Hz.toFixed(1)),
    f0RangeHz: Number(f0RangeHz.toFixed(1)),
    f0StdHz: Number(f0StdHz.toFixed(1)),
    syllableRateHz: Number(syllableRateHz.toFixed(2)),
    zeroCrossingRate: Number(meanZcr.toFixed(3)),
  };

  const baseRms = options.baselineRms ?? 0.065;
  const baseF0 = options.baselineF0Hz ?? 160;

  // 1. Whisper: low RMS energy + breathy unvoiced spectral profile (low voicing or high ZCR).
  if (
    meanRms < Math.min(0.032, baseRms * 0.55) &&
    peakRms < 0.085 &&
    (voicedRatio < 0.28 || meanZcr > 0.14)
  ) {
    const softness = clamp((0.035 - meanRms) / 0.03, 0, 1);
    const breathiness = clamp(Math.max(1 - voicedRatio / 0.35, (meanZcr - 0.1) / 0.15), 0, 1);
    const confidence = Number(clamp(0.55 + 0.25 * softness + 0.2 * breathiness, 0.55, 0.98).toFixed(2));
    return { tone: "whisper", confidence, features };
  }

  // 2. Rushed: fast syllable cadence with clear speech energy.
  if (syllableRateHz >= 5.0 && meanRms >= 0.025 && activeRatio >= 0.35) {
    const speedScore = clamp((syllableRateHz - 4.5) / 3.0, 0, 1);
    const confidence = Number(clamp(0.58 + 0.37 * speedScore, 0.58, 0.96).toFixed(2));
    return { tone: "rushed", confidence, features };
  }

  // 3. Upbeat: lively pitch contour (broad F0 range/std), elevated F0, and strong energy.
  if (
    voicedRatio >= 0.35 &&
    meanRms >= Math.max(0.05, baseRms * 0.85) &&
    (f0RangeHz >= 60 || f0StdHz >= 20) &&
    meanF0Hz >= Math.max(165, baseF0 * 1.04)
  ) {
    const pitchScore = clamp(Math.max(f0RangeHz / 120, f0StdHz / 45), 0, 1);
    const energyScore = clamp((meanRms - 0.04) / 0.12, 0, 1);
    const confidence = Number(clamp(0.58 + 0.24 * pitchScore + 0.16 * energyScore, 0.58, 0.96).toFixed(2));
    return { tone: "upbeat", confidence, features };
  }

  // 4. Tired: slow cadence, flat/low pitch contour, subdued voiced energy.
  if (
    voicedRatio >= 0.2 &&
    syllableRateHz <= 2.6 &&
    f0StdHz <= 14 &&
    f0RangeHz <= 35 &&
    meanRms <= Math.max(0.06, baseRms * 0.95)
  ) {
    const slowness = clamp((2.8 - syllableRateHz) / 2.0, 0, 1);
    const flatness = clamp((16 - f0StdHz) / 14, 0, 1);
    const confidence = Number(clamp(0.56 + 0.24 * slowness + 0.18 * flatness, 0.56, 0.95).toFixed(2));
    return { tone: "tired", confidence, features };
  }

  return { tone: "neutral", confidence: 0.6, features };
}

/**
 * Formats a compact, KV-safe per-turn `[tone]` user aside hint (`V-5a`).
 * Returns `null` for `"neutral"` or low-confidence classifications so normal turns pay zero prompt tokens.
 */
export function formatVocalToneAside(
  tone: UserVocalTone | undefined,
  confidence?: number,
): string | null {
  if (!tone || tone === "neutral") return null;
  if (confidence !== undefined && Number.isFinite(confidence) && confidence < 0.5) return null;
  switch (tone) {
    case "whisper":
      return `${TONE_MARK} User's voice sounded hushed/whispered — keep your reply gentle, calm, and quiet.`;
    case "rushed":
      return `${TONE_MARK} User's voice sounded hurried — answer briskly and lead straight with the point.`;
    case "tired":
      return `${TONE_MARK} User's voice sounded tired — keep your pace unhurried, warm, and concise (do not tell them to rest or sleep).`;
    case "upbeat":
      return `${TONE_MARK} User's voice sounded upbeat — match their bright energy naturally.`;
  }
}
