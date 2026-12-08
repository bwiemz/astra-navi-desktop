import { existsSync } from "node:fs";
import type { OsContextEventBus, OsContextSnapshot } from "./osEventBus.ts";

/**
 * Local Acoustic Sound-Event Classifier (`V-6b` — Narrowed High-Precision).
 *
 * Runs either an optional local ONNX audio event classifier (`onnxruntime-node`, CPU)
 * or a zero-dependency spectral/temporal acoustic classifier strictly over in-memory
 * `ShipEars` PCM buffers (zero disk writes).
 *
 * `V-6b` narrowing & `OsContextEventBus` fusion:
 * - High-precision alertable events are strictly narrowed to:
 *   1. `match_found`: crisp harmonic game queue-pop chime, fused with `OsContextEventBus`
 *      (`gamingActive` or active game/launcher app, `!micCaptureActive`) so YouTube, podcasts,
 *      and music playback do NOT false-fire.
 *   2. `alarm`: sustained/periodic high-pitch timer/alarm chime with tight pitch consistency
 *      and harmonicity, gated on `!micCaptureActive` and suppressed during passive media
 *      playback (YouTube / Twitch / podcasts / music players) unless a clock/timer app is active.
 * - OS-level call hushing (`micCaptureActive` via PipeWire / WASAPI / CoreAudio) takes precedence
 *   over acoustic heuristics when `OsContextEventBus` context is attached.
 */

export type AcousticEventLabel = "silence" | "voice_call" | "match_found" | "music" | "alarm";

/** Narrowed V-6b high-precision alertable sound event taxonomy. */
export type HighPrecisionAcousticEvent = "match_found" | "alarm" | "none";

/** Subset of `OsContextSnapshot` fused with acoustic classification to eliminate false fires. */
export interface AcousticOsContext {
  gamingActive: boolean;
  gameName?: string | null;
  activeApp: string;
  windowTitle?: string;
  micCaptureActive: boolean;
  voiceActive?: boolean;
  activeAudioStreams?: OsContextSnapshot["activeAudioStreams"];
}

export interface AcousticClassification {
  label: AcousticEventLabel;
  /** Narrowed V-6b alertable event (`"match_found"`, `"alarm"`, or `"none"`). */
  alertableEvent: HighPrecisionAcousticEvent;
  confidence: number;
  rms: number;
  dominantHz: number;
  backend: "onnx" | "spectral-heuristic";
  /** True when raw audio matched a chime/alarm heuristic but OS context suppressed a false positive. */
  suppressedByContext?: boolean;
  /** Human-readable explanation when OS context suppressed an alertable event. */
  suppressionReason?: string;
}

export interface AcousticReaction {
  staySilent: boolean;
  pingPhone: boolean;
  event: HighPrecisionAcousticEvent;
  reason: string;
}

export interface AcousticEventClassifierOptions {
  modelPath?: string;
  /** Optional shared `OsContextEventBus` fused into every `classify()` call. */
  osContextBus?: Pick<OsContextEventBus, "current">;
  /** Optional custom OS context getter (alternative to `osContextBus`). */
  getOsContext?: () => AcousticOsContext | null;
  /**
   * When true, strictly restricts output labels to `"match_found" | "alarm" | "silence"`
   * (non-target audio returns `"silence"` with `alertableEvent: "none"`).
   */
  narrowedOnly?: boolean;
}

interface OrtSessionLike {
  inputNames: readonly string[];
  outputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, { data: Float32Array | number[] }>>;
  release?: () => Promise<void>;
}

const LABELS: readonly AcousticEventLabel[] = [
  "silence",
  "voice_call",
  "match_found",
  "music",
  "alarm",
];

const PASSIVE_MEDIA_APP_RE =
  /\b(?:spotify|vlc|mpv|rhythmbox|clementine|strawberry|audacious|foobar2000|musicbee|itunes|apple\s*music|tidal|plexamp|pocket\s*casts|overcast|castro|podcast|gpodder|audible|celluloid|totem|elisa|amarok|youtube\s*music|netflix|jellyfin|kodi)\b/i;

const PASSIVE_MEDIA_TITLE_RE =
  /\b(?:youtube|youtu\.be|twitch|spotify|soundcloud|podcast|netflix|crunchyroll|hulu|disney\+|prime\s*video|vimeo|dailymotion|bandcamp|apple\s*music|pandora|deezer|mixcloud|radio|audiobook|livestream|episode\s+\d+|ep\.?\s*\d+)\b/i;

const GAME_OR_LAUNCHER_RE =
  /\b(?:steam|steamwebhelper|dota\s*2|cs2|counter-strike|valorant|league\s*of\s*legends|leagueclient|riot\s*client|overwatch|battle\.net|battlenet|epic\s*games|apex\s*legends|r5apex|ffxiv|rocket\s*league|helldivers|deadlock|pubg|fortnite|destiny|marvel\s*rivals|rainbow\s*six|world\s*of\s*warcraft|heroic|lutris|gamescope|proton|wine64|wine-preloader)\b/i;

const CLOCK_OR_ALARM_APP_RE =
  /\b(?:clock|clocks|kclock|gnome-clocks|kalarm|alarm|timer|pomodoro|pomatez|superproductivity|solanum|toggl)\b/i;

const BROWSER_APP_RE =
  /\b(?:firefox|librewolf|waterfox|chrome|chromium|google-chrome|brave|edge|msedge|safari|opera|vivaldi|zen|epiphany|falkon)\b/i;

/** True when OS context indicates passive media playback (YouTube, podcasts, streaming, music). */
export function isPassiveMediaContext(ctx: AcousticOsContext): boolean {
  const app = ctx.activeApp.trim();
  const title = (ctx.windowTitle ?? "").trim();
  if (PASSIVE_MEDIA_APP_RE.test(app) || PASSIVE_MEDIA_TITLE_RE.test(title)) {
    return true;
  }
  for (const stream of ctx.activeAudioStreams ?? []) {
    if (stream.muted === true) continue;
    if (
      PASSIVE_MEDIA_APP_RE.test(stream.app) ||
      PASSIVE_MEDIA_TITLE_RE.test(stream.app) ||
      PASSIVE_MEDIA_TITLE_RE.test(stream.mediaName)
    ) {
      return true;
    }
  }
  return false;
}

/** True when OS context indicates an active game or game queue/launcher client (never a browser video). */
export function isGameQueueContext(ctx: AcousticOsContext): boolean {
  if (ctx.gamingActive) return true;
  if (ctx.gameName && ctx.gameName.trim().length > 0) return true;
  // Watching YouTube/Twitch/podcasts about a game in a browser or media player is NOT an active game queue!
  if (isPassiveMediaContext(ctx)) return false;
  if (!BROWSER_APP_RE.test(ctx.activeApp) && GAME_OR_LAUNCHER_RE.test(ctx.activeApp)) {
    return true;
  }
  for (const stream of ctx.activeAudioStreams ?? []) {
    if (stream.muted === true) continue;
    if (BROWSER_APP_RE.test(stream.app) || PASSIVE_MEDIA_APP_RE.test(stream.app)) continue;
    if (GAME_OR_LAUNCHER_RE.test(stream.app) || GAME_OR_LAUNCHER_RE.test(stream.mediaName)) {
      return true;
    }
  }
  return false;
}

/** True when OS context shows an explicit clock, timer, or alarm application. */
export function isClockOrAlarmContext(ctx: AcousticOsContext): boolean {
  if (CLOCK_OR_ALARM_APP_RE.test(ctx.activeApp) || CLOCK_OR_ALARM_APP_RE.test(ctx.windowTitle ?? "")) {
    return true;
  }
  for (const stream of ctx.activeAudioStreams ?? []) {
    if (stream.muted === true) continue;
    if (CLOCK_OR_ALARM_APP_RE.test(stream.app) || CLOCK_OR_ALARM_APP_RE.test(stream.mediaName)) {
      return true;
    }
  }
  return false;
}

function estimateWindowPitch(
  win: Float32Array,
  sampleRate: number,
): { dominantHz: number; tonality: number; zcr: number } {
  if (win.length < 128 || sampleRate <= 0) {
    return { dominantHz: 0, tonality: 0, zcr: 0 };
  }
  let zeroCrossings = 0;
  let power = 0;
  for (let i = 0; i < win.length; i += 1) {
    const s = win[i] ?? 0;
    power += s * s;
    if (i > 0) {
      const prev = win[i - 1] ?? 0;
      if ((prev < 0 && s >= 0) || (prev >= 0 && s < 0)) zeroCrossings += 1;
    }
  }
  if (power <= 1e-8) return { dominantHz: 0, tonality: 0, zcr: 0 };

  const minLag = Math.max(4, Math.floor(sampleRate / 2800));
  const maxLag = Math.min(win.length - 2, Math.floor(sampleRate / 70));
  const corrs = new Float32Array(maxLag + 1);
  let bestLag = -1;
  let bestCorr = 0;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    let dot = 0;
    const limit = win.length - lag;
    for (let i = 0; i < limit; i += 1) {
      dot += (win[i] ?? 0) * (win[i + lag] ?? 0);
    }
    const corr = dot / power;
    corrs[lag] = corr;
    if (corr > bestCorr) {
      bestCorr = corr;
      bestLag = lag;
    }
  }
  // Prefer the smallest lag (highest fundamental frequency) among strong local peaks to avoid subharmonics.
  const threshold = bestCorr * 0.92;
  for (let lag = minLag + 1; lag < maxLag; lag += 1) {
    const c = corrs[lag] ?? 0;
    if (c >= threshold && c >= (corrs[lag - 1] ?? 0) && c >= (corrs[lag + 1] ?? 0)) {
      bestLag = lag;
      break;
    }
  }
  return {
    dominantHz: bestLag > 0 ? sampleRate / bestLag : 0,
    tonality: Math.max(0, Math.min(1, bestCorr)),
    zcr: zeroCrossings / win.length,
  };
}

function estimateDominantFreqAndPeriodicity(
  samples: Float32Array,
  sampleRate: number,
): { dominantHz: number; tonality: number; zcr: number; pitchDriftRatio: number } {
  if (samples.length < 128 || sampleRate <= 0) {
    return { dominantHz: 0, tonality: 0, zcr: 0, pitchDriftRatio: 1 };
  }
  const winLen = Math.min(samples.length, Math.round(sampleRate * 0.5));
  const first = estimateWindowPitch(samples.subarray(0, winLen), sampleRate);
  if (samples.length < winLen + 256) {
    return { ...first, pitchDriftRatio: 0 };
  }
  const secondStart = Math.max(0, samples.length - winLen);
  const second = estimateWindowPitch(samples.subarray(secondStart, secondStart + winLen), sampleRate);
  if (first.dominantHz <= 0 || second.dominantHz <= 0) {
    return { ...first, pitchDriftRatio: 1 };
  }
  const drift =
    Math.abs(first.dominantHz - second.dominantHz) / Math.max(first.dominantHz, second.dominantHz);
  return {
    dominantHz: first.dominantHz,
    tonality: Math.min(first.tonality, second.tonality),
    zcr: first.zcr,
    pitchDriftRatio: drift,
  };
}

/**
 * Applies `OsContextEventBus` fusion to a raw acoustic classification so YouTube, podcasts,
 * music players, and active calls never trigger false `match_found` or `alarm` alerts.
 */
function fuseWithOsContext(
  raw: AcousticClassification,
  osContext: AcousticOsContext | null,
  narrowedOnly: boolean,
): AcousticClassification {
  if (!osContext) {
    if (narrowedOnly && raw.label !== "match_found" && raw.label !== "alarm") {
      return {
        ...raw,
        label: "silence",
        alertableEvent: "none",
      };
    }
    return raw;
  }

  // 1. Active OS microphone capture / voice call always suppresses acoustic chime/alarm alerts.
  if (osContext.micCaptureActive) {
    if (raw.label === "match_found" || raw.label === "alarm") {
      return {
        ...raw,
        label: narrowedOnly ? "silence" : "voice_call",
        alertableEvent: "none",
        suppressedByContext: true,
        suppressionReason:
          "Suppressed acoustic alert while OS mic capture / voice call is active.",
      };
    }
    return {
      ...raw,
      label: narrowedOnly ? "silence" : raw.label,
      alertableEvent: "none",
    };
  }

  const passiveMedia = isPassiveMediaContext(osContext);
  const gameContext = isGameQueueContext(osContext);
  const clockContext = isClockOrAlarmContext(osContext);

  // 2. `match_found` strictly requires active game or game launcher/queue context.
  if (raw.label === "match_found") {
    if (!gameContext) {
      return {
        ...raw,
        label: narrowedOnly ? "silence" : passiveMedia ? "music" : "silence",
        alertableEvent: "none",
        suppressedByContext: true,
        suppressionReason: passiveMedia
          ? "Suppressed match_found chime during YouTube/podcast/music playback (no game active)."
          : "Suppressed match_found chime because no game or game launcher is active.",
      };
    }
    return {
      ...raw,
      alertableEvent: "match_found",
      suppressedByContext: false,
    };
  }

  // 3. `alarm` / timer chimes are suppressed during YouTube/podcast/music unless a clock/timer app is active.
  if (raw.label === "alarm") {
    if (passiveMedia && !clockContext) {
      return {
        ...raw,
        label: narrowedOnly ? "silence" : "music",
        alertableEvent: "none",
        suppressedByContext: true,
        suppressionReason:
          "Suppressed alarm heuristic during YouTube/podcast/music playback (no clock/timer app active).",
      };
    }
    return {
      ...raw,
      alertableEvent: "alarm",
      suppressedByContext: false,
    };
  }

  if (narrowedOnly) {
    return {
      ...raw,
      label: "silence",
      alertableEvent: "none",
    };
  }

  return {
    ...raw,
    alertableEvent: "none",
  };
}

export class AcousticEventClassifier {
  private readonly modelPath: string | null;
  private readonly osContextBus?: Pick<OsContextEventBus, "current">;
  private readonly getOsContext?: () => AcousticOsContext | null;
  private readonly narrowedOnly: boolean;
  private session: OrtSessionLike | null = null;
  private tensorCtor: (new (type: string, data: Float32Array, dims: number[]) => unknown) | null =
    null;

  constructor(options: AcousticEventClassifierOptions = {}) {
    this.modelPath = options.modelPath ?? null;
    this.osContextBus = options.osContextBus;
    this.getOsContext = options.getOsContext;
    this.narrowedOnly = options.narrowedOnly === true;
  }

  private resolveOsContext(override?: AcousticOsContext | null): AcousticOsContext | null {
    if (override !== undefined) return override;
    if (this.getOsContext) return this.getOsContext();
    if (this.osContextBus) return this.osContextBus.current();
    return null;
  }

  async warm(): Promise<boolean> {
    if (!this.modelPath || !existsSync(this.modelPath)) return false;
    try {
      const ort = (await import(/* @vite-ignore */ "onnxruntime-node")) as unknown as {
        InferenceSession: { create(path: string, opts?: unknown): Promise<OrtSessionLike> };
        Tensor: new (type: string, data: Float32Array, dims: number[]) => unknown;
      };
      this.tensorCtor = ort.Tensor;
      this.session = await ort.InferenceSession.create(this.modelPath, {
        executionProviders: ["cpu"],
      });
      return true;
    } catch {
      this.session = null;
      return false;
    }
  }

  async classify(
    samples: Float32Array,
    sampleRate = 16_000,
    osContextOverride?: AcousticOsContext | null,
  ): Promise<AcousticClassification> {
    const osContext = this.resolveOsContext(osContextOverride);
    let sq = 0;
    for (let i = 0; i < samples.length; i += 1) {
      const s = samples[i] ?? 0;
      sq += s * s;
    }
    const rms = samples.length > 0 ? Math.sqrt(sq / samples.length) : 0;

    if (rms < 0.004 || samples.length < 256) {
      return {
        label: "silence",
        alertableEvent: "none",
        confidence: 0.96,
        rms: Number(rms.toFixed(4)),
        dominantHz: 0,
        backend: "spectral-heuristic",
      };
    }

    if (this.session && this.tensorCtor) {
      const fixedLen = Math.min(samples.length, sampleRate);
      const frame = new Float32Array(sampleRate);
      frame.set(samples.subarray(0, fixedLen));
      const inputName = this.session.inputNames[0] ?? "waveform";
      const outName = this.session.outputNames[0] ?? "logits";
      const tensor = new this.tensorCtor("float32", frame, [1, sampleRate]);
      const outputs = await this.session.run({ [inputName]: tensor });
      const rawScores = outputs[outName]?.data;
      frame.fill(0);
      if (rawScores && rawScores.length >= LABELS.length) {
        let bestIdx = 0;
        let bestVal = -Infinity;
        for (let i = 0; i < LABELS.length; i += 1) {
          const val = Number(rawScores[i]) || 0;
          if (val > bestVal) {
            bestVal = val;
            bestIdx = i;
          }
        }
        const label = LABELS[bestIdx] ?? "music";
        const rawRes: AcousticClassification = {
          label,
          alertableEvent: label === "match_found" || label === "alarm" ? label : "none",
          confidence: Number(Math.max(0.5, Math.min(0.99, bestVal)).toFixed(3)),
          rms: Number(rms.toFixed(4)),
          dominantHz: 0,
          backend: "onnx",
        };
        return fuseWithOsContext(rawRes, osContext, this.narrowedOnly);
      }
    }

    // Zero-dependency spectral/temporal classification strictly in volatile RAM.
    const frameLen = Math.max(128, Math.round(sampleRate * 0.04));
    const energies: number[] = [];
    let peakEnergy = 0;
    let peakOffset = 0;
    for (let off = 0; off + frameLen <= samples.length; off += frameLen) {
      let ssq = 0;
      for (let i = off; i < off + frameLen; i += 1) {
        const v = samples[i] ?? 0;
        ssq += v * v;
      }
      const frameRms = Math.sqrt(ssq / frameLen);
      energies.push(frameRms);
      if (frameRms > peakEnergy) {
        peakEnergy = frameRms;
        peakOffset = off;
      }
    }
    const loudFrames = energies.filter((e) => e >= 0.025).length;
    const silentFrames = energies.filter((e) => e < 0.012).length;
    const dutyCycle = energies.length > 0 ? loudFrames / energies.length : 1;
    const sortedEnergies = [...energies].sort((a, b) => a - b);
    const medianEnergy = sortedEnergies[Math.floor(sortedEnergies.length / 2)] ?? 0;
    const transientContrast = medianEnergy > 1e-4 ? peakEnergy / medianEnergy : peakEnergy / 0.004;

    // For short chime transients, inspect pitch around the peak burst window so leading silence doesn't wash out autocorrelation.
    const burstWindowLen = Math.min(samples.length, Math.round(sampleRate * 0.35));
    const burstStart = Math.max(0, Math.min(peakOffset, samples.length - burstWindowLen));
    const burstPitch = estimateWindowPitch(
      samples.subarray(burstStart, burstStart + burstWindowLen),
      sampleRate,
    );
    const fullPitch = estimateDominantFreqAndPeriodicity(samples, sampleRate);

    // 1. High-precision `match_found` (game queue pop): crisp harmonic chime >= 650 Hz,
    //    strong tonality, compact transient envelope (low duty cycle + distinct attack contrast).
    if (
      burstPitch.tonality >= 0.72 &&
      burstPitch.dominantHz >= 650 &&
      burstPitch.dominantHz <= 2600 &&
      dutyCycle > 0 &&
      dutyCycle <= 0.45 &&
      energies.length >= 4 &&
      transientContrast >= 2.0
    ) {
      return fuseWithOsContext(
        {
          label: "match_found",
          alertableEvent: "match_found",
          confidence: 0.88,
          rms: Number(rms.toFixed(4)),
          dominantHz: Math.round(burstPitch.dominantHz),
          backend: "spectral-heuristic",
        },
        osContext,
        this.narrowedOnly,
      );
    }

    // 2. High-precision `alarm` / timer chime: sustained or repeating pure high-pitch tone
    //    (>= 800 Hz, tonality >= 0.76, steady fundamental pitch with <= 8% drift across clip so
    //    melodic singing / music / podcasts do not false-fire).
    if (
      fullPitch.tonality >= 0.76 &&
      fullPitch.dominantHz >= 800 &&
      fullPitch.dominantHz <= 2800 &&
      fullPitch.pitchDriftRatio <= 0.08 &&
      dutyCycle > 0.55
    ) {
      return fuseWithOsContext(
        {
          label: "alarm",
          alertableEvent: "alarm",
          confidence: 0.9,
          rms: Number(rms.toFixed(4)),
          dominantHz: Math.round(fullPitch.dominantHz),
          backend: "spectral-heuristic",
        },
        osContext,
        this.narrowedOnly,
      );
    }

    // 3. Conversational voice call cadence (retained for legacy callers when `narrowedOnly: false`).
    if (
      !this.narrowedOnly &&
      silentFrames >= Math.max(1, Math.floor(energies.length * 0.2)) &&
      ((fullPitch.dominantHz >= 85 && fullPitch.dominantHz <= 350) ||
        (fullPitch.zcr >= 0.03 && fullPitch.zcr <= 0.25))
    ) {
      return fuseWithOsContext(
        {
          label: "voice_call",
          alertableEvent: "none",
          confidence: 0.8,
          rms: Number(rms.toFixed(4)),
          dominantHz: Math.round(fullPitch.dominantHz),
          backend: "spectral-heuristic",
        },
        osContext,
        this.narrowedOnly,
      );
    }

    return fuseWithOsContext(
      {
        label: this.narrowedOnly ? "silence" : "music",
        alertableEvent: "none",
        confidence: 0.74,
        rms: Number(rms.toFixed(4)),
        dominantHz: Math.round(fullPitch.dominantHz),
        backend: "spectral-heuristic",
      },
      osContext,
      this.narrowedOnly,
    );
  }

  async dispose(): Promise<void> {
    await this.session?.release?.();
    this.session = null;
  }
}

/**
 * Translates an acoustic classification (optionally fused with live `OsContextEventBus` context)
 * into quiet/notification policy actions. Strictly limits phone pings to high-precision
 * `match_found` (game queue pop) and `alarm` / timer chimes.
 */
export function decideAcousticReaction(
  result: AcousticClassification,
  osContext?: AcousticOsContext | null,
): AcousticReaction {
  const fused = osContext ? fuseWithOsContext(result, osContext, false) : result;
  if (osContext?.micCaptureActive) {
    return {
      staySilent: true,
      pingPhone: false,
      event: "none",
      reason: "OS mic capture / voice call active; holding speech and suppressing acoustic alerts.",
    };
  }
  if (fused.suppressedByContext) {
    return {
      staySilent: false,
      pingPhone: false,
      event: "none",
      reason: fused.suppressionReason ?? "Acoustic event suppressed by OS context.",
    };
  }
  switch (fused.label) {
    case "voice_call":
      return {
        staySilent: true,
        pingPhone: false,
        event: "none",
        reason: "Active voice/video call detected on PC audio; holding non-urgent speech.",
      };
    case "match_found":
      return {
        staySilent: false,
        pingPhone: true,
        event: "match_found",
        reason: "Queue/match-found audio chime detected during game context; alerting mobile companion.",
      };
    case "alarm":
      return {
        staySilent: false,
        pingPhone: true,
        event: "alarm",
        reason: "Sustained high-pitch timer/system alarm detected; escalating to phone.",
      };
    case "music":
      return {
        staySilent: false,
        pingPhone: false,
        event: "none",
        reason: "Continuous music/media playback detected.",
      };
    case "silence":
    default:
      return {
        staySilent: false,
        pingPhone: false,
        event: "none",
        reason: "PC audio quiet.",
      };
  }
}
