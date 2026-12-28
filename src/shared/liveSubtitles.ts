import type {
  CharacterState,
  CharacterStateFrame,
  CharacterVoiceCue,
  CharacterVoiceProsody,
} from "../core/characterState.ts";

/**
 * Pure TypeScript core for **Live Subtitles & Translation** shared safely across Electron main
 * (`src/main/liveSubtitles.ts`, `src/main/subtitlesOverlay.ts`), Settings, Stage telemetry,
 * and the click-through caption overlay renderer (`src/renderer/src/subtitles.ts`).
 *
 * Strictly RAM-only: zero Node/Electron/fs imports, zero persistence of audio or captions.
 */

export const LIVE_SUBTITLES_MODES = ["ja-en", "auto-en", "transcribe", "calls"] as const;
export type LiveSubtitlesMode = (typeof LIVE_SUBTITLES_MODES)[number];

export type LiveSubtitlesSpeaker = "media" | "remote" | "local";

export type LiveSubtitlesState =
  | "off"
  | "starting"
  | "listening"
  | "translating"
  | "paused"
  | "model-missing"
  | "unavailable"
  | "error";

export type LiveSubtitlesPauseReason = "hands-off" | "screen-locked" | null;

export type LiveSubtitlesOverlayBackend =
  | "kwin-wayland"
  | "electron-overlay"
  | "wayland-fallback";

export interface LiveSubtitlesConfig {
  /** Strictly off by default. */
  enabled: boolean;
  /** Japanese->English (anime/games/streams), Auto->English, same-language transcribe, or Calls mode. */
  mode: LiveSubtitlesMode;
  /** When translating a non-English language, display original source text above the English translation. */
  dualLine: boolean;
  /** In Calls mode only, opt-in local microphone captioning labeled "You" (fail-closed, false by default). */
  includeMicInCalls: boolean;
  /** In Calls mode, translate non-English speech to English instead of keeping original language. */
  callsTranslateToEnglish: boolean;
  /** Seconds of silence after speech ends before captions fade out cleanly. */
  fadeSeconds: number;
}

export const DEFAULT_LIVE_SUBTITLES_CONFIG: Readonly<LiveSubtitlesConfig> = {
  enabled: false,
  mode: "ja-en",
  dualLine: true,
  includeMicInCalls: false,
  callsTranslateToEnglish: false,
  fadeSeconds: 6,
};

export interface LiveSubtitlesRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SubtitleCaptionItem {
  id: number;
  speaker: LiveSubtitlesSpeaker;
  speakerLabel: string;
  /** Primary caption text (translated English or transcribed speech). */
  text: string;
  /** Optional original-language line shown above translation when `dualLine` is active. */
  originalText: string | null;
  /** Forced or detected ISO-639-1 language code (e.g. `"ja"`, `"en"`). */
  language: string | null;
  translated: boolean;
  isFinal: boolean;
  createdAtMs: number;
  updatedAtMs: number;
  expiresAtMs: number;
}

export interface LiveSubtitlesStatus {
  enabled: boolean;
  state: LiveSubtitlesState;
  mode: LiveSubtitlesMode;
  dualLine: boolean;
  includeMicInCalls: boolean;
  callsTranslateToEnglish: boolean;
  micActive: boolean;
  micMuted: boolean;
  whisperReady: boolean;
  whisperModelMissing: boolean;
  captureRunning: boolean;
  pauseReason: LiveSubtitlesPauseReason;
  overlayBackend: LiveSubtitlesOverlayBackend;
  lastLatencyMs: number | null;
  detail: string;
}

export interface LiveSubtitlesTelemetry extends LiveSubtitlesStatus {
  overlayVisible: boolean;
  overlayRect: LiveSubtitlesRect | null;
  lastLanguage: string | null;
  activeCaptions: SubtitleCaptionItem[];
  captionCount: number;
  partialCount: number;
  droppedHallucinations: number;
  droppedEchoDuplicates: number;
  totalChunksProcessed: number;
  lastError: string | null;
}

export interface LiveSubtitlesOverlayPayload {
  visible: boolean;
  mode: LiveSubtitlesMode;
  dualLine: boolean;
  state: LiveSubtitlesState;
  micMuted: boolean;
  captions: SubtitleCaptionItem[];
  updatedAtMs: number;
  /** Optional authoritative character state driving the HUD state pill & avatar-hidden fallback. */
  characterState?: CharacterStateFrame | null;
  /** Explicit avatar visibility flag (`false` activates self-explanatory avatar-hidden captions). */
  avatarVisible?: boolean;
}

export interface SubtitleCharacterHudState {
  active: boolean;
  avatarVisible: boolean;
  state: CharacterState | null;
  sequence: number;
  badge: string;
  text: string;
  detail: string | null;
  voiceCue: CharacterVoiceCue;
  prosody: CharacterVoiceProsody | null;
  /** True when the subtitle HUD must stay visible to present avatar-hidden character state feedback. */
  forceOverlayVisible: boolean;
}

export const DEFAULT_LIVE_SUBTITLES_OFF_DETAIL =
  "Off (RAM-only — zero audio or captions written to disk or uploaded).";

export const DEFAULT_LIVE_SUBTITLES_STATUS: Readonly<LiveSubtitlesStatus> = {
  enabled: false,
  state: "off",
  mode: "ja-en",
  dualLine: true,
  includeMicInCalls: false,
  callsTranslateToEnglish: false,
  micActive: false,
  micMuted: false,
  whisperReady: false,
  whisperModelMissing: false,
  captureRunning: false,
  pauseReason: null,
  overlayBackend: "electron-overlay",
  lastLatencyMs: null,
  detail: DEFAULT_LIVE_SUBTITLES_OFF_DETAIL,
};

export const DEFAULT_LIVE_SUBTITLES_TELEMETRY: Readonly<LiveSubtitlesTelemetry> = {
  ...DEFAULT_LIVE_SUBTITLES_STATUS,
  overlayVisible: false,
  overlayRect: null,
  lastLanguage: null,
  activeCaptions: [],
  captionCount: 0,
  partialCount: 0,
  droppedHallucinations: 0,
  droppedEchoDuplicates: 0,
  totalChunksProcessed: 0,
  lastError: null,
};

export const SUBTITLE_OVERLAY_BOTTOM_MARGIN_PX = 44;
export const SUBTITLE_OVERLAY_HEIGHT_PX = 320;

export function isLiveSubtitlesMode(value: unknown): value is LiveSubtitlesMode {
  return typeof value === "string" && (LIVE_SUBTITLES_MODES as readonly string[]).includes(value);
}

/**
 * Computes the crisp bottom-center anchor rectangle for the click-through caption overlay
 * inside a display's usable work area (clamped safely within bounds).
 */
export function computeSubtitleOverlayBounds(
  workArea: LiveSubtitlesRect,
  options: { bottomMarginPx?: number; heightPx?: number } = {},
): LiveSubtitlesRect {
  const safeW = Math.max(320, Math.round(workArea.width));
  const safeH = Math.max(240, Math.round(workArea.height));
  const margin = Math.max(8, Math.round(options.bottomMarginPx ?? SUBTITLE_OVERLAY_BOTTOM_MARGIN_PX));
  const maxWidth = Math.max(300, safeW - 32);
  const width = Math.min(maxWidth, Math.max(520, Math.min(960, Math.round(safeW * 0.62))));
  const requestedH = Math.round(options.heightPx ?? SUBTITLE_OVERLAY_HEIGHT_PX);
  const height = Math.min(requestedH, Math.max(120, Math.round(safeH * 0.36)));
  const x = Math.round(workArea.x + (safeW - width) / 2);
  const rawY = Math.round(workArea.y + safeH - height - margin);
  const y = Math.max(workArea.y, Math.min(rawY, workArea.y + safeH - height));
  return { x, y, width, height };
}

/**
 * Live subtitles work intentionally over games, anime, streams, and calls — they pause and
 * wipe volatile RAM captions strictly on Hands-Off or screen lock.
 */
export function resolveLiveSubtitlesPauseReason(input: {
  handsOff: boolean;
  screenLocked: boolean;
}): LiveSubtitlesPauseReason {
  if (input.handsOff) return "hands-off";
  if (input.screenLocked) return "screen-locked";
  return null;
}

export function liveSubtitlesModeLabel(mode: LiveSubtitlesMode): string {
  switch (mode) {
    case "ja-en":
      return "Japanese → English";
    case "auto-en":
      return "Auto → English";
    case "transcribe":
      return "Same-language";
    case "calls":
      return "Calls mode";
  }
}

export function formatLiveSubtitlesStatusDetail(input: {
  enabled: boolean;
  state: LiveSubtitlesState;
  mode: LiveSubtitlesMode;
  pauseReason: LiveSubtitlesPauseReason;
  whisperReady: boolean;
  whisperModelMissing: boolean;
  captureRunning: boolean;
  includeMicInCalls: boolean;
  micActive: boolean;
  micMuted: boolean;
  overlayBackend: LiveSubtitlesOverlayBackend;
  lastError?: string | null;
}): string {
  if (!input.enabled || input.state === "off") return DEFAULT_LIVE_SUBTITLES_OFF_DETAIL;
  if (input.state === "paused") {
    if (input.pauseReason === "hands-off") {
      return "Paused while Hands-Off is active (audio capture paused and RAM captions cleared).";
    }
    return "Paused while the screen is locked or suspended (RAM captions cleared).";
  }
  if (input.state === "model-missing" || input.whisperModelMissing) {
    return 'Whisper Small is not on this computer yet. Allow it under "Helper models" to enable live subtitles.';
  }
  if (input.state === "unavailable") {
    return input.lastError || "Live audio capture is unavailable on this computer right now.";
  }
  if (input.state === "error") {
    return input.lastError || "Live subtitles encountered an error.";
  }
  const modeLabel = liveSubtitlesModeLabel(input.mode);
  const micNote =
    input.mode === "calls"
      ? input.includeMicInCalls
        ? input.micMuted
          ? " · Local mic muted"
          : input.micActive
            ? " · Remote + You mic"
            : " · Remote only (mic starting)"
        : " · Remote audio only"
      : "";
  const overlayNote =
    input.overlayBackend === "kwin-wayland"
      ? "KWin Wayland overlay"
      : input.overlayBackend === "wayland-fallback"
        ? "Wayland overlay fallback"
        : "Click-through overlay";
  if (input.state === "starting") {
    return `Starting ${modeLabel} (${input.whisperReady ? "Whisper ready" : "loading Whisper Small"}, ${overlayNote})…`;
  }
  const whisperNote = input.whisperReady ? "Whisper ready" : "Whisper warming";
  const captureNote = input.captureRunning ? "capturing RAM audio" : "waiting for audio";
  return `Live (${modeLabel}${micNote}) · ${whisperNote}, ${captureNote} · ${overlayNote}.`;
}

// ---------- Anti-hallucination scrubber & overlap deduplication ----------

const UNCONDITIONAL_HALLUCINATION_EXACT = new Set([
  "blank_audio",
  "blank audio",
  "silence",
  "inaudible",
  "no speech",
  "music",
  "music playing",
  "applause",
  "laughter",
  "thanks for watching",
  "thank you for watching",
  "thank you for watching my video",
  "thank you for watching this video",
  "thanks for watching my video",
  "please subscribe",
  "like and subscribe",
  "subscribe to my channel",
  "see you in the next video",
  "see you next time",
  "subtitles by",
  "amara org",
  "amaraorg",
  "mbc news",
  "mbc뉴스",
  "ご視聴ありがとうございました",
  "ご視聴いただきありがとうございます",
  "ご視聴ありがとうございます",
  "チャンネル登録よろしくお願いします",
  "チャンネル登録お願いします",
  "高評価よろしくお願いします",
  "字幕提供",
  "字幕制作",
  "おやすみなさい",
]);

const LOW_ENERGY_HALLUCINATION_EXACT = new Set([
  "thank you",
  "thanks",
  "you",
  "bye",
  "bye bye",
  "goodbye",
  "okay",
  "ok",
  "yeah",
  "yes",
  "no",
  "hmm",
  "hm",
  "uh",
  "um",
  "oh",
  "ah",
  "so",
  "the",
  "ありがとう",
  "ありがとうございます",
  "ありがとうございました",
  "はい",
  "ん",
  "あ",
  "うん",
]);

const HALLUCINATION_PREFIX_RE =
  /^(?:www\.|https?:\/\/|subtitles?\s+by\b|captioned\s+by\b|transcribed\s+by\b|translated\s+by\b|amara\.org\b|copyright\b)/i;

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/** Strips Whisper bracketed/music noise tags and collapses whitespace cleanly. */
export function normalizeSubtitleText(raw: string): string {
  return raw
    .replace(/\[[^\]]{0,48}\]|\([^)]{0,48}\)|<<[^>]{0,48}>>|[♪♫♬]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s\-–—|:;,.]+(?=\S)|(?<=\S)[\s|]+$/g, "")
    .trim();
}

function canonicalForHallucinationCheck(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function hasDegenerateRepetition(text: string): boolean {
  // Single character repeated 6+ times (e.g. "ああああああ", "......", "aaaaaa").
  if (/(.)\1{5,}/u.test(text.replace(/\s+/g, ""))) return true;

  // Space-delimited n-gram loop (1-3 words repeated >= 4 consecutive times).
  const words = text
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (words.length >= 4) {
    for (let ngram = 1; ngram <= 3; ngram += 1) {
      if (words.length < ngram * 4) continue;
      for (let i = 0; i <= words.length - ngram * 4; i += 1) {
        const unit = words.slice(i, i + ngram).join(" ");
        let repeats = 1;
        while (
          i + (repeats + 1) * ngram <= words.length &&
          words.slice(i + repeats * ngram, i + (repeats + 1) * ngram).join(" ") === unit
        ) {
          repeats += 1;
        }
        if (repeats >= 4) return true;
      }
    }
  }

  // CJK 2-4 char phrase loop repeated >= 4 times without spaces.
  if (CJK_RE.test(text)) {
    const compact = text.replace(/[\s\p{P}\p{S}]+/gu, "");
    for (let len = 2; len <= 4; len += 1) {
      if (compact.length < len * 4) continue;
      for (let i = 0; i <= compact.length - len * 4; i += 1) {
        const unit = compact.slice(i, i + len);
        let repeats = 1;
        while (
          i + (repeats + 1) * len <= compact.length &&
          compact.slice(i + repeats * len, i + (repeats + 1) * len) === unit
        ) {
          repeats += 1;
        }
        if (repeats >= 4) return true;
      }
    }
  }

  return false;
}

export interface SubtitleAudioMetrics {
  rms?: number;
  voicedRatio?: number;
  durationMs?: number;
}

/**
 * Detects Whisper silence/music hallucinations and degenerate repetition loops while
 * preserving real short spoken utterances (e.g. genuine "Thank you!" with solid speech energy).
 */
export function isHallucinatedSubtitle(
  rawText: string,
  metrics: SubtitleAudioMetrics = {},
): boolean {
  const cleaned = normalizeSubtitleText(rawText);
  if (!cleaned) return true;
  if (!/[\p{L}\p{N}]/u.test(cleaned)) return true;
  if (HALLUCINATION_PREFIX_RE.test(cleaned)) return true;

  const canon = canonicalForHallucinationCheck(cleaned);
  if (!canon) return true;
  if (UNCONDITIONAL_HALLUCINATION_EXACT.has(canon)) return true;
  if (hasDegenerateRepetition(cleaned)) return true;

  const lowEnergy =
    (metrics.voicedRatio !== undefined && metrics.voicedRatio < 0.22) ||
    (metrics.rms !== undefined && metrics.rms < 0.011);
  if (lowEnergy && LOW_ENERGY_HALLUCINATION_EXACT.has(canon)) {
    return true;
  }

  return false;
}

function normalizeWordToken(token: string): string {
  return token.toLowerCase().replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, "");
}

/**
 * Removes duplicated prefix text carried across overlapping chunk boundaries (supports both
 * space-delimited English/European words and unspaced CJK character runs).
 * Returns `""` if `nextText` is entirely redundant with the tail of `previousText`.
 */
export function dedupeSubtitleOverlap(previousText: string, nextText: string): string {
  const prev = normalizeSubtitleText(previousText);
  const next = normalizeSubtitleText(nextText);
  if (!next) return "";
  if (!prev) return next;

  const prevCanon = canonicalForHallucinationCheck(prev);
  const nextCanon = canonicalForHallucinationCheck(next);
  if (!nextCanon) return "";
  if (prevCanon === nextCanon) return "";
  if (nextCanon.length >= 6 && prevCanon.endsWith(nextCanon)) return "";

  // CJK character-level suffix-prefix overlap when text is predominantly unspaced CJK.
  if (CJK_RE.test(prev) && CJK_RE.test(next) && !/\s/.test(next)) {
    const maxLen = Math.min(prev.length, next.length, 28);
    for (let overlap = maxLen; overlap >= 3; overlap -= 1) {
      if (prev.slice(prev.length - overlap) === next.slice(0, overlap)) {
        const trimmed = next.slice(overlap).replace(/^[\s、。,.!?！？]+/, "").trim();
        return trimmed;
      }
    }
    return next;
  }

  // Space-delimited word suffix-prefix overlap (up to 12 words).
  const prevWords = prev.split(/\s+/).filter(Boolean);
  const nextWords = next.split(/\s+/).filter(Boolean);
  const prevNorm = prevWords.map(normalizeWordToken);
  const nextNorm = nextWords.map(normalizeWordToken);
  const maxWords = Math.min(prevNorm.length, nextNorm.length, 12);
  for (let overlap = maxWords; overlap >= 2; overlap -= 1) {
    let matches = true;
    for (let i = 0; i < overlap; i += 1) {
      if (prevNorm[prevNorm.length - overlap + i] !== nextNorm[i]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      const rest = nextWords.slice(overlap).join(" ").trim();
      return normalizeSubtitleText(rest);
    }
  }

  // Single-word boundary overlap only for long distinctive words (>= 5 chars) to avoid eating "the"/"I".
  const lastPrev = prevNorm[prevNorm.length - 1] ?? "";
  const firstNext = nextNorm[0] ?? "";
  if (lastPrev.length >= 5 && lastPrev === firstNext && nextWords.length > 1) {
    return normalizeSubtitleText(nextWords.slice(1).join(" "));
  }

  return next;
}

/**
 * Suppresses speaker-bleed duplicates in Calls mode where remote speaker audio leaks into
 * the local microphone and produces nearly identical text on the `local` track.
 */
export function isCrossTrackEchoDuplicate(remoteText: string, localText: string): boolean {
  const remoteCanon = canonicalForHallucinationCheck(normalizeSubtitleText(remoteText));
  const localCanon = canonicalForHallucinationCheck(normalizeSubtitleText(localText));
  if (!remoteCanon || !localCanon) return false;
  if (remoteCanon === localCanon) return true;
  if (localCanon.length >= 6 && remoteCanon.includes(localCanon)) return true;

  const remoteWords = remoteCanon.split(/\s+/).filter(Boolean);
  const localWords = localCanon.split(/\s+/).filter(Boolean);
  if (localWords.length >= 2 && remoteWords.length >= 2) {
    const remoteSet = new Set(remoteWords);
    let hits = 0;
    for (const word of localWords) {
      if (remoteSet.has(word)) hits += 1;
    }
    if (hits / localWords.length >= 0.75) return true;
  }
  return false;
}

// ---------- Utterance Chunker (RAM-only VAD endpointing + rolling partials) ----------

export const SUBTITLE_SAMPLE_RATE = 16_000;
export const SUBTITLE_VAD_FRAME = 512; // 32 ms at 16 kHz (Silero VAD native window)
export const SUBTITLE_FRAME_MS = (SUBTITLE_VAD_FRAME / SUBTITLE_SAMPLE_RATE) * 1000;

export interface UtteranceChunkEvent {
  kind: "partial" | "final";
  samples: Float32Array;
  rms: number;
  voicedRatio: number;
  durationMs: number;
  isForcedSplit: boolean;
}

export interface UtteranceChunkerOptions {
  /** Frame speech probability threshold to start an utterance (default 0.45). */
  speechStartProb?: number;
  /** Frame speech probability threshold to stay in an utterance (default 0.30). */
  speechStayProb?: number;
  /** Pre-roll frames kept before speech onset so first consonants are never clipped (default 9 ≈ 288 ms). */
  preRollFrames?: number;
  /** Minimum total voiced speech ms before a segment is worth decoding (default 320 ms). */
  minSpeechMs?: number;
  /** Trailing non-speech ms to commit a final caption (default 550 ms media / 420 ms calls). */
  endSilenceMs?: number;
  /** Interval ms between rolling partial decodes during continuous speech (default 1800 ms). */
  partialIntervalMs?: number;
  /** Hard ceiling ms before committing a forced split with overlap carry (default 8000 ms). */
  maxSegmentMs?: number;
  /** Overlap tail ms carried into the next segment on forced split (default 600 ms). */
  overlapMs?: number;
}

export function computeSamplesRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i] ?? 0;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples.length);
}

/**
 * RAM-only streaming speech chunker driven by 32 ms (512-sample) VAD-scored frames.
 * Emits rolling interim updates for long utterances, commits clean sentence segments on
 * natural pauses, and carries a short overlap tail across forced long-speech splits.
 */
export class UtteranceChunker {
  private readonly speechStartProb: number;
  private readonly speechStayProb: number;
  private readonly preRollFrames: number;
  private readonly minSpeechMs: number;
  private readonly endSilenceMs: number;
  private readonly partialIntervalMs: number;
  private readonly maxSegmentMs: number;
  private readonly overlapFrames: number;

  private preRoll: Float32Array[] = [];
  private activeFrames: Float32Array[] = [];
  private active = false;
  private voicedFrames = 0;
  private silenceMs = 0;
  private msSincePartial = 0;
  private sumSquares = 0;
  private sampleCount = 0;

  constructor(options: UtteranceChunkerOptions = {}) {
    this.speechStartProb = options.speechStartProb ?? 0.45;
    this.speechStayProb = options.speechStayProb ?? 0.30;
    this.preRollFrames = Math.max(1, Math.min(20, Math.round(options.preRollFrames ?? 9)));
    this.minSpeechMs = Math.max(128, Math.round(options.minSpeechMs ?? 320));
    this.endSilenceMs = Math.max(192, Math.round(options.endSilenceMs ?? 550));
    this.partialIntervalMs = Math.max(600, Math.round(options.partialIntervalMs ?? 1800));
    this.maxSegmentMs = Math.max(2500, Math.round(options.maxSegmentMs ?? 8000));
    this.overlapFrames = Math.max(
      2,
      Math.min(40, Math.round((options.overlapMs ?? 600) / SUBTITLE_FRAME_MS)),
    );
  }

  get isSpeaking(): boolean {
    return this.active;
  }

  /** Immediately zeroes all held PCM buffers in RAM and resets endpointing state. */
  reset(): void {
    for (const f of this.preRoll) f.fill(0);
    for (const f of this.activeFrames) f.fill(0);
    this.preRoll = [];
    this.activeFrames = [];
    this.active = false;
    this.voicedFrames = 0;
    this.silenceMs = 0;
    this.msSincePartial = 0;
    this.sumSquares = 0;
    this.sampleCount = 0;
  }

  pushScoredFrame(frame: Float32Array, speechProbability: number): UtteranceChunkEvent | null {
    if (frame.length === 0) return null;
    const copy = new Float32Array(frame);

    if (!this.active) {
      this.preRoll.push(copy);
      if (this.preRoll.length > this.preRollFrames) {
        this.preRoll.shift()?.fill(0);
      }
      if (speechProbability < this.speechStartProb) return null;

      this.active = true;
      this.activeFrames = this.preRoll;
      this.preRoll = [];
      this.voicedFrames = 1;
      this.silenceMs = 0;
      this.msSincePartial = 0;
      this.recomputeEnergy();
      return null;
    }

    this.activeFrames.push(copy);
    this.accumulateFrameEnergy(copy);
    this.msSincePartial += SUBTITLE_FRAME_MS;

    if (speechProbability >= this.speechStayProb) {
      this.voicedFrames += 1;
      this.silenceMs = 0;
    } else {
      this.silenceMs += SUBTITLE_FRAME_MS;
    }

    const totalMs = this.activeFrames.length * SUBTITLE_FRAME_MS;
    const voicedMs = this.voicedFrames * SUBTITLE_FRAME_MS;

    // 1. Natural end-of-speech pause -> final commit (or discard if too brief).
    if (this.silenceMs >= this.endSilenceMs) {
      if (voicedMs < this.minSpeechMs) {
        this.clearActiveFrames();
        return null;
      }
      const event = this.buildEvent("final", false);
      this.clearActiveFrames();
      return event;
    }

    // 2. Hard max-segment ceiling during uninterrupted speech -> forced split + overlap carry.
    if (totalMs >= this.maxSegmentMs) {
      if (voicedMs < this.minSpeechMs) {
        this.clearActiveFrames();
        return null;
      }
      const event = this.buildEvent("final", true);
      const tail = this.activeFrames
        .slice(-this.overlapFrames)
        .map((f) => new Float32Array(f));
      this.clearActiveFrames();
      this.active = true;
      this.activeFrames = tail;
      this.voicedFrames = Math.max(1, Math.round(tail.length * 0.5));
      this.silenceMs = 0;
      this.msSincePartial = 0;
      this.recomputeEnergy();
      return event;
    }

    // 3. Rolling partial decode while speech is still underway.
    if (voicedMs >= this.minSpeechMs && this.msSincePartial >= this.partialIntervalMs) {
      this.msSincePartial = 0;
      return this.buildEvent("partial", false);
    }

    return null;
  }

  /** Flushes any in-progress speech immediately as a final segment (e.g. on pause/stop). */
  flush(): UtteranceChunkEvent | null {
    if (!this.active || this.voicedFrames * SUBTITLE_FRAME_MS < this.minSpeechMs) {
      this.clearActiveFrames();
      return null;
    }
    const event = this.buildEvent("final", false);
    this.clearActiveFrames();
    return event;
  }

  private clearActiveFrames(): void {
    for (const f of this.activeFrames) f.fill(0);
    this.activeFrames = [];
    this.active = false;
    this.voicedFrames = 0;
    this.silenceMs = 0;
    this.msSincePartial = 0;
    this.sumSquares = 0;
    this.sampleCount = 0;
  }

  private accumulateFrameEnergy(frame: Float32Array): void {
    for (let i = 0; i < frame.length; i += 1) {
      const s = frame[i] ?? 0;
      this.sumSquares += s * s;
    }
    this.sampleCount += frame.length;
  }

  private recomputeEnergy(): void {
    this.sumSquares = 0;
    this.sampleCount = 0;
    for (const f of this.activeFrames) this.accumulateFrameEnergy(f);
  }

  private buildEvent(kind: "partial" | "final", isForcedSplit: boolean): UtteranceChunkEvent {
    let totalLen = 0;
    for (const f of this.activeFrames) totalLen += f.length;
    const samples = new Float32Array(totalLen);
    let offset = 0;
    for (const f of this.activeFrames) {
      samples.set(f, offset);
      offset += f.length;
    }
    const rms = this.sampleCount > 0 ? Math.sqrt(this.sumSquares / this.sampleCount) : 0;
    const voicedRatio =
      this.activeFrames.length > 0 ? this.voicedFrames / this.activeFrames.length : 0;
    return {
      kind,
      samples,
      rms,
      voicedRatio,
      durationMs: Math.round((totalLen / SUBTITLE_SAMPLE_RATE) * 1000),
      isForcedSplit,
    };
  }
}

// ---------- Volatile RAM Caption Buffer ----------

export interface CaptionApplyInput {
  speaker: LiveSubtitlesSpeaker;
  text: string;
  originalText?: string | null;
  language: string | null;
  translated: boolean;
  isFinal: boolean;
  nowMs: number;
  fadeMs: number;
  maxVisible: number;
  metrics?: SubtitleAudioMetrics;
}

export interface CaptionApplyResult {
  accepted: boolean;
  reason?: "hallucination" | "duplicate" | "echo-duplicate";
  item?: SubtitleCaptionItem;
}

export function speakerLabelFor(speaker: LiveSubtitlesSpeaker): string {
  if (speaker === "remote") return "Remote";
  if (speaker === "local") return "You";
  return "";
}

/**
 * Pure volatile RAM subtitle buffer handling interim updates, final commits, overlap
 * deduplication, Calls-mode echo suppression, and auto-fade expiration.
 */
export class SubtitleCaptionBuffer {
  private nextId = 1;
  private items: SubtitleCaptionItem[] = [];
  private lastFinalBySpeaker = new Map<
    LiveSubtitlesSpeaker,
    { text: string; originalText: string | null; atMs: number }
  >();
  private lastRemoteFinal: { text: string; atMs: number } | null = null;

  /** Immediately wipes all active captions and recent dedupe history from RAM. */
  clear(): void {
    this.items = [];
    this.lastFinalBySpeaker.clear();
    this.lastRemoteFinal = null;
  }

  snapshot(nowMs: number): SubtitleCaptionItem[] {
    this.pruneExpired(nowMs);
    return this.items.map((item) => ({ ...item }));
  }

  /** Removes expired captions; returns true if anything changed. */
  pruneExpired(nowMs: number): boolean {
    const before = this.items.length;
    this.items = this.items.filter((item) => item.expiresAtMs > nowMs);
    return this.items.length !== before;
  }

  apply(input: CaptionApplyInput): CaptionApplyResult {
    this.pruneExpired(input.nowMs);

    const cleanedText = normalizeSubtitleText(input.text);
    if (isHallucinatedSubtitle(cleanedText, input.metrics)) {
      return { accepted: false, reason: "hallucination" };
    }

    const cleanedOriginal =
      input.originalText && !isHallucinatedSubtitle(input.originalText, input.metrics)
        ? normalizeSubtitleText(input.originalText)
        : null;

    // Calls mode cross-track echo suppression: drop local captions echoing a very recent remote line.
    if (
      input.speaker === "local" &&
      this.lastRemoteFinal &&
      input.nowMs - this.lastRemoteFinal.atMs <= 3000 &&
      isCrossTrackEchoDuplicate(this.lastRemoteFinal.text, cleanedText)
    ) {
      return { accepted: false, reason: "echo-duplicate" };
    }

    // Overlap deduplication against the same speaker's recent committed final caption.
    let finalText = cleanedText;
    let finalOriginal = cleanedOriginal;
    const prev = this.lastFinalBySpeaker.get(input.speaker);
    if (prev && input.nowMs - prev.atMs <= 12_000) {
      finalText = dedupeSubtitleOverlap(prev.text, cleanedText);
      if (!finalText) {
        return { accepted: false, reason: "duplicate" };
      }
      if (finalOriginal && prev.originalText) {
        const dedupedOrig = dedupeSubtitleOverlap(prev.originalText, finalOriginal);
        finalOriginal = dedupedOrig || finalOriginal;
      }
    }

    const expiresAtMs = input.nowMs + Math.max(1500, input.fadeMs);
    const existingPartialIdx = this.items.findIndex(
      (item) => !item.isFinal && item.speaker === input.speaker,
    );

    const existingPartial =
      existingPartialIdx >= 0 ? this.items[existingPartialIdx] : undefined;
    let item: SubtitleCaptionItem;
    if (existingPartial) {
      item = {
        ...existingPartial,
        text: finalText,
        originalText: finalOriginal,
        language: input.language,
        translated: input.translated,
        isFinal: input.isFinal,
        updatedAtMs: input.nowMs,
        expiresAtMs,
      };
      this.items[existingPartialIdx] = item;
    } else {
      item = {
        id: this.nextId++,
        speaker: input.speaker,
        speakerLabel: speakerLabelFor(input.speaker),
        text: finalText,
        originalText: finalOriginal,
        language: input.language,
        translated: input.translated,
        isFinal: input.isFinal,
        createdAtMs: input.nowMs,
        updatedAtMs: input.nowMs,
        expiresAtMs,
      };
      this.items.push(item);
    }

    if (input.isFinal) {
      this.lastFinalBySpeaker.set(input.speaker, {
        text: cleanedText,
        originalText: cleanedOriginal,
        atMs: input.nowMs,
      });
      if (input.speaker === "remote") {
        this.lastRemoteFinal = { text: cleanedText, atMs: input.nowMs };
      }
    }

    const maxVisible = Math.max(1, Math.min(4, Math.round(input.maxVisible)));
    if (this.items.length > maxVisible) {
      this.items = this.items.slice(this.items.length - maxVisible);
    }

    return { accepted: true, item: { ...item } };
  }
}

/**
 * Resolves the synchronized character-state HUD pill & voice-cue metadata for the subtitles
 * overlay, ensuring coherent self-explanatory feedback even when `avatarVisible: false`.
 */
export function resolveSubtitleCharacterHud(
  payload: Pick<LiveSubtitlesOverlayPayload, "characterState" | "avatarVisible">,
): SubtitleCharacterHudState {
  const frame = payload.characterState ?? null;
  const avatarVisible = payload.avatarVisible ?? frame?.avatarVisible ?? true;
  if (!frame) {
    return {
      active: false,
      avatarVisible,
      state: null,
      sequence: 0,
      badge: "",
      text: "",
      detail: null,
      voiceCue: "none",
      prosody: null,
      forceOverlayVisible: false,
    };
  }

  const text = avatarVisible ? frame.caption.text : frame.caption.avatarHiddenFallback;
  const forceOverlayVisible = !avatarVisible && frame.state !== "idle";
  return {
    active: true,
    avatarVisible,
    state: frame.state,
    sequence: frame.sequence,
    badge: frame.caption.badge,
    text,
    detail: frame.caption.detail ?? null,
    voiceCue: frame.voice.cue,
    prosody: frame.voice.prosody,
    forceOverlayVisible,
  };
}

const HUD_LABELS: Readonly<Record<CharacterState, string>> = {
  idle: "Ready",
  listening: "Listening",
  thinking: "Thinking",
  working: "Working",
  waiting_approval: "Needs your answer",
  drafted_only: "Draft ready",
  verified_complete: "Checked",
  error_alert: "Needs a look",
  recap: "Summary",
  speaking: "Speaking",
};

/** What the caption line shows about her: one label, and the words without that label again. */
export function subtitleHudWords(hud: Pick<SubtitleCharacterHudState, "state" | "badge" | "text">): {
  label: string;
  words: string;
} {
  const words = hud.text.startsWith(hud.badge) ? hud.text.slice(hud.badge.length) : hud.text;
  return { label: hud.state ? HUD_LABELS[hud.state] : "", words: words.trim() };
}

/**
 * Builds a complete `LiveSubtitlesOverlayPayload` from a `CharacterStateFrame`, automatically
 * keeping the HUD visible with self-explanatory captions whenever the avatar is hidden.
 */
export function createCharacterStateSubtitlePayload(
  frame: CharacterStateFrame,
  base: Partial<LiveSubtitlesOverlayPayload> = {},
): LiveSubtitlesOverlayPayload {
  const avatarVisible = base.avatarVisible ?? frame.avatarVisible;
  const shouldShowForHidden = !avatarVisible && frame.state !== "idle";
  return {
    visible: base.visible ?? shouldShowForHidden,
    mode: base.mode ?? "transcribe",
    dualLine: base.dualLine ?? false,
    state: base.state ?? (shouldShowForHidden ? "listening" : "off"),
    micMuted: base.micMuted ?? false,
    captions: base.captions ? base.captions.map((c) => ({ ...c })) : [],
    updatedAtMs: base.updatedAtMs ?? (Date.parse(frame.updatedAt) || Date.now()),
    characterState: frame,
    avatarVisible,
  };
}
