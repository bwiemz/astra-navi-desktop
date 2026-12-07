import {
  audioToFormantVisemes,
  estimateSpokenOffset,
  textToVisemes,
  type ExpressiveCueFrame,
  type VisemeFrame,
} from "../../shared/visemes.ts";
import { isHelperModelNotDownloaded } from "../helperModels.ts";
import type { LanguageCode } from "../languages.ts";
import type { ProsodyHints, VoiceBackend } from "./backend.ts";
import { extractExpressiveCues } from "./expressiveAudio.ts";
import {
  DualLanguageSegmenter,
  SentenceSplitter,
  type DualLanguageConfig,
  type DualLanguageSubtitlePair,
} from "./speechText.ts";

/**
 * Streaming stripper for reasoning `<think>...</think>` blocks (Invariant §3).
 * Applied BEFORE `SentenceSplitter` / `DualLanguageSegmenter` so internal thoughts are
 * never spoken aloud even when tags split across arbitrary token deltas or remain unclosed.
 */
export class ThinkBlockStripper {
  private insideThink = false;
  private carry = "";

  push(delta: string): string {
    if (!delta) return "";
    let buf = this.carry + delta;
    this.carry = "";
    let out = "";

    while (buf.length > 0) {
      if (this.insideThink) {
        const closeMatch = /<\/think\s*>/i.exec(buf);
        if (closeMatch) {
          this.insideThink = false;
          buf = buf.slice(closeMatch.index + closeMatch[0].length);
          continue;
        }
        // Keep a short tail in case `</think>` is split across deltas.
        const keep = Math.min(buf.length, 10);
        this.carry = buf.slice(buf.length - keep);
        return out;
      }

      const openMatch = /<think(?:\s[^>]*)?>/i.exec(buf);
      if (openMatch) {
        out += buf.slice(0, openMatch.index);
        this.insideThink = true;
        buf = buf.slice(openMatch.index + openMatch[0].length);
        continue;
      }

      // Check for a partial `<think` prefix at the end of `buf` so we don't emit it prematurely.
      const lastLt = buf.lastIndexOf("<");
      if (lastLt !== -1) {
        const tail = buf.slice(lastLt).toLowerCase();
        if ("<think".startsWith(tail) || (tail.startsWith("<think") && !tail.includes(">"))) {
          out += buf.slice(0, lastLt);
          this.carry = buf.slice(lastLt);
          return out;
        }
      }

      out += buf;
      return out;
    }

    return out;
  }

  flush(): string {
    const rest = this.insideThink ? "" : this.carry;
    this.reset();
    return rest;
  }

  reset(): void {
    this.insideThink = false;
    this.carry = "";
  }
}

export interface DualLanguageSpeakerOptions extends DualLanguageConfig {
  /** Called with each paired spoken + user-language subtitle segment right before/as audio plays. */
  onSubtitle?(pair: DualLanguageSubtitlePair): void;
  /** Optional translator invoked when an untagged fallback utterance needs spoken-language conversion. */
  translateToSpoken?(text: string, from: LanguageCode, to: LanguageCode): Promise<string>;
}

export interface SpeakerAudioMeta {
  text: string;
  visemes: VisemeFrame[];
  cues: ExpressiveCueFrame[];
  chunkId: number;
  isStreamingChunk?: boolean;
  gainScale?: number;
  spokenLanguage?: LanguageCode;
  subtitleText?: string;
  subtitleLanguage?: LanguageCode;
}

export interface SpeakerOptions {
  backend: VoiceBackend;
  language: LanguageCode;
  /** Optional Dual-Language Voice Mode: speak in `spokenLanguage` while showing `subtitleLanguage` subtitles. */
  dualLanguage?: DualLanguageSpeakerOptions;
  /** Optional live prosody hints provider (mood / lateNight speed & gain modulation). */
  getProsody?: () => ProsodyHints;
  /** Receives finished audio, one clause or sentence at a time, in speaking order, with visemes & cues. */
  onAudio(samples: Float32Array, sampleRate: number, meta?: SpeakerAudioMeta): void;
  /** Called when speech is interrupted via barge-in with the heard text and word offset. */
  onBargeIn?(event: {
    fullText: string;
    heardText: string;
    spokenWordOffset: number;
    elapsedMs: number;
  }): void;
  /** Called after synthesising one sentence/chunk with how many milliseconds it took. */
  onSynthesized?(ms: number): void;
  /** `error` is what was thrown, for a caller that tells one kind of failure from another. */
  onError(message: string, error?: unknown): void;
}

interface QueuedSpeechItem {
  spokenText: string;
  spokenLanguage: LanguageCode;
  subtitleText?: string;
  subtitleLanguage?: LanguageCode;
  pairIndex?: number;
  needsTranslation?: boolean;
}

interface PlaybackTimelineEntry {
  chunkId: number;
  text: string;
  startedAtMs: number;
  durationMs: number;
}

/**
 * The assistant's voice. Reply text is streamed in; `<think>` reasoning is stripped before
 * sentence splitting, and clauses stream out immediately as each chunk finishes synthesis.
 */
export class Speaker {
  private readonly options: SpeakerOptions;
  private readonly thinkStripper = new ThinkBlockStripper();
  private splitter = new SentenceSplitter();
  private dualSegmenter: DualLanguageSegmenter | null;
  private queue: QueuedSpeechItem[] = [];
  private working = false;
  /** Bumped on stop, so audio from an interrupted reply is thrown away. */
  private generation = 0;
  private nextChunkId = 1;
  private prosodyOverride: ProsodyHints = {};
  private activeUtterance: PlaybackTimelineEntry | null = null;
  private playbackTimeline: PlaybackTimelineEntry[] = [];

  constructor(options: SpeakerOptions) {
    this.options = options;
    this.dualSegmenter = options.dualLanguage?.enabled
      ? new DualLanguageSegmenter(options.dualLanguage)
      : null;
  }

  private get effectiveSpokenLanguage(): LanguageCode {
    return this.options.dualLanguage?.enabled
      ? this.options.dualLanguage.spokenLanguage
      : this.options.language;
  }

  /** Whether this voice can speak the language she is set to. */
  get canSpeak(): boolean {
    return this.options.backend.supports(this.effectiveSpokenLanguage);
  }

  /** True when nothing is currently speaking or queued to be spoken. */
  get quiet(): boolean {
    return !this.working && this.queue.length === 0;
  }

  /** Updates runtime speed/gain prosody modulation hints (merged with `options.getProsody`). */
  setProsody(prosody: ProsodyHints): void {
    this.prosodyOverride = { ...prosody };
  }

  private resolveProsody(): ProsodyHints {
    const dynamic = this.options.getProsody?.();
    return {
      ...(dynamic ?? {}),
      ...(this.prosodyOverride.speedScale !== undefined
        ? { speedScale: this.prosodyOverride.speedScale }
        : {}),
      ...(this.prosodyOverride.gainScale !== undefined
        ? { gainScale: this.prosodyOverride.gainScale }
        : {}),
    };
  }

  warm(): Promise<void> {
    return this.canSpeak ? this.options.backend.warm() : Promise.resolve();
  }

  /** Adds streamed reply text (stripping `<think>...</think>` blocks before sentence splitting). */
  push(delta: string): void {
    const cleanDelta = this.thinkStripper.push(delta);
    if (!cleanDelta) return;
    if (this.dualSegmenter && this.options.dualLanguage?.enabled) {
      const pairs = this.dualSegmenter.push(cleanDelta);
      this.enqueueDualPairs(pairs, false);
      return;
    }
    this.enqueue(this.splitter.push(cleanDelta));
  }

  /** The reply is complete: speak whatever is left. */
  end(): void {
    const tail = this.thinkStripper.flush();
    if (this.dualSegmenter && this.options.dualLanguage?.enabled) {
      if (tail) {
        const tailPairs = this.dualSegmenter.push(tail);
        this.enqueueDualPairs(tailPairs, false);
      }
      const pairs = this.dualSegmenter.flush();
      const untaggedFallback = !this.dualSegmenter.hasStructuredPairs;
      this.enqueueDualPairs(pairs, untaggedFallback);
      this.dualSegmenter.reset();
      return;
    }
    if (tail) this.enqueue(this.splitter.push(tail));
    this.enqueue(this.splitter.flush());
  }

  /** Speaks one whole piece of text, for example a sample of a newly chosen voice. */
  say(text: string): void {
    this.stop();
    this.push(text);
    this.end();
  }

  /** Stops talking at once and forgets anything not yet spoken. */
  stop(): void {
    this.generation += 1;
    this.queue = [];
    this.thinkStripper.reset();
    this.splitter = new SentenceSplitter();
    this.dualSegmenter?.reset();
    this.activeUtterance = null;
    this.playbackTimeline = [];
  }

  /** Clears finished playback timeline entries once the audio output finishes playing. */
  clearPlaybackState(): void {
    this.activeUtterance = null;
    this.playbackTimeline = [];
  }

  /** Locks a queued timeline entry to the renderer's real `AudioContext` `source.start()` ACK. */
  ackChunkPlaybackStart(chunkId: number, startedAtMs: number, durationMs?: number): void {
    const entry = this.playbackTimeline.find((e) => e.chunkId === chunkId);
    if (!entry) return;
    entry.startedAtMs = startedAtMs;
    if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs > 0) {
      entry.durationMs = durationMs;
    }
  }

  /** Interrupts playback mid-utterance and reports how many words the user heard. */
  interrupt(
    nowMs = Date.now(),
  ): { fullText: string; heardText: string; spokenWordOffset: number; elapsedMs: number } | null {
    const timeline = [...this.playbackTimeline];
    const fallbackActive = this.activeUtterance;
    this.stop();
    const active =
      timeline.find(
        (entry) => nowMs >= entry.startedAtMs && nowMs < entry.startedAtMs + entry.durationMs,
      ) ??
      [...timeline].reverse().find((entry) => nowMs >= entry.startedAtMs + entry.durationMs) ??
      timeline.find((entry) => nowMs < entry.startedAtMs) ??
      timeline[timeline.length - 1] ??
      fallbackActive;
    if (!active) return null;
    const elapsedMs = Math.max(0, Math.min(active.durationMs, nowMs - active.startedAtMs));
    const offset = estimateSpokenOffset(active.text, elapsedMs, active.durationMs);
    const report = {
      fullText: active.text,
      heardText: offset.heardText,
      spokenWordOffset: offset.spokenWordOffset,
      elapsedMs,
    };
    this.options.onBargeIn?.(report);
    return report;
  }

  /** Stops and lets the voice give its memory back. */
  async rest(): Promise<void> {
    this.stop();
    await this.options.backend.rest();
  }

  /**
   * Lets the voice give its memory back, unless she is speaking or has more to say.
   * Nothing is cut off and nothing waiting is forgotten.
   */
  async restIfQuiet(): Promise<void> {
    if (this.working || this.queue.length > 0) return;
    await this.options.backend.restIfIdle?.();
  }

  private enqueue(sentences: string[]): void {
    if (sentences.length === 0 || !this.canSpeak) return;
    const lang = this.options.language;
    for (const sentence of sentences) {
      this.queue.push({ spokenText: sentence, spokenLanguage: lang });
    }
    if (!this.working) void this.work();
  }

  private enqueueDualPairs(pairs: DualLanguageSubtitlePair[], untaggedFallback: boolean): void {
    if (pairs.length === 0 || !this.canSpeak) return;
    for (const pair of pairs) {
      this.queue.push({
        spokenText: pair.spokenText,
        spokenLanguage: pair.spokenLanguage,
        subtitleText: pair.subtitleText,
        subtitleLanguage: pair.subtitleLanguage,
        pairIndex: pair.index,
        needsTranslation:
          untaggedFallback &&
          pair.spokenLanguage !== pair.subtitleLanguage &&
          pair.spokenText === pair.subtitleText,
      });
    }
    if (!this.working) void this.work();
  }

  private emitAudioChunk(params: {
    samples: Float32Array;
    sampleRate: number;
    chunkText: string;
    language: LanguageCode;
    cues?: ExpressiveCueFrame[];
    partialPcm?: boolean;
    isStreamingChunk: boolean;
    gapMs: number;
    gainScale?: number;
    subtitleMeta?: {
      spokenLanguage: LanguageCode;
      subtitleText: string;
      subtitleLanguage: LanguageCode;
    };
  }): void {
    const { samples, sampleRate, chunkText, language } = params;
    if (samples.length === 0) return;
    const durationMs = (samples.length / Math.max(1, sampleRate)) * 1000;
    const cues =
      params.cues && params.cues.length > 0
        ? params.cues
        : extractExpressiveCues(samples, sampleRate);
    const visemes = params.partialPcm
      ? audioToFormantVisemes(samples, sampleRate)
      : textToVisemes(chunkText, durationMs, language, { samples, sampleRate, cues });

    const now = Date.now();
    while (
      this.playbackTimeline.length > 0 &&
      (this.playbackTimeline[0]?.startedAtMs ?? 0) + (this.playbackTimeline[0]?.durationMs ?? 0) <=
        now
    ) {
      this.playbackTimeline.shift();
    }
    const prev = this.playbackTimeline[this.playbackTimeline.length - 1];
    const scheduledStart = prev
      ? Math.max(now, prev.startedAtMs + prev.durationMs + params.gapMs)
      : now;
    const chunkId = this.nextChunkId++;
    const entry: PlaybackTimelineEntry = {
      chunkId,
      text: chunkText,
      startedAtMs: scheduledStart,
      durationMs,
    };
    this.playbackTimeline.push(entry);
    if (this.playbackTimeline.length === 1) {
      this.activeUtterance = entry;
    }

    this.options.onAudio(samples, sampleRate, {
      text: chunkText,
      visemes,
      cues,
      chunkId,
      isStreamingChunk: params.isStreamingChunk,
      ...(params.gainScale !== undefined ? { gainScale: params.gainScale } : {}),
      ...(params.subtitleMeta ?? {}),
    });
  }

  private async work(): Promise<void> {
    this.working = true;
    try {
      for (;;) {
        const item = this.queue.shift();
        if (item === undefined) return;
        const generation = this.generation;
        try {
          let spokenText = item.spokenText;
          if (
            item.needsTranslation &&
            this.options.dualLanguage?.translateToSpoken &&
            item.subtitleLanguage
          ) {
            const translated = await this.options.dualLanguage.translateToSpoken(
              spokenText,
              item.subtitleLanguage,
              item.spokenLanguage,
            );
            if (generation !== this.generation) continue;
            if (translated.trim()) spokenText = translated.trim();
          }

          const subtitleMeta =
            item.subtitleText !== undefined && item.subtitleLanguage !== undefined
              ? {
                  spokenLanguage: item.spokenLanguage,
                  subtitleText: item.subtitleText,
                  subtitleLanguage: item.subtitleLanguage,
                }
              : undefined;

          const prosody = this.resolveProsody();
          let subtitleEmitted = false;
          const emitSubtitleOnce = (): void => {
            if (subtitleEmitted) return;
            subtitleEmitted = true;
            if (
              this.options.dualLanguage?.enabled &&
              item.subtitleText !== undefined &&
              item.subtitleLanguage !== undefined
            ) {
              this.options.dualLanguage.onSubtitle?.({
                index: item.pairIndex ?? 0,
                spokenText,
                spokenLanguage: item.spokenLanguage,
                subtitleText: item.subtitleText,
                subtitleLanguage: item.subtitleLanguage,
              });
            }
          };

          const began = Date.now();
          if (typeof this.options.backend.synthesizeStream === "function") {
            let chunkCount = 0;
            let firstChunkReported = false;
            for await (const chunk of this.options.backend.synthesizeStream(
              spokenText,
              item.spokenLanguage,
              prosody,
            )) {
              if (generation !== this.generation) break;
              if (chunk.samples.length === 0) continue;
              if (!firstChunkReported) {
                firstChunkReported = true;
                this.options.onSynthesized?.(Date.now() - began);
                emitSubtitleOnce();
              }
              const chunkText = chunk.text?.trim() || spokenText;
              this.emitAudioChunk({
                samples: chunk.samples,
                sampleRate: chunk.sampleRate,
                chunkText,
                language: item.spokenLanguage,
                cues: chunk.cues,
                partialPcm: chunk.partialPcm,
                isStreamingChunk: chunkCount > 0 || chunk.partialPcm === true,
                gapMs: chunkCount > 0 ? 15 : 120,
                gainScale: prosody.gainScale,
                subtitleMeta,
              });
              chunkCount += 1;
            }
          } else {
            const audio = await this.options.backend.synthesize(spokenText, item.spokenLanguage);
            const ms = Date.now() - began;
            if (generation !== this.generation) continue;
            this.options.onSynthesized?.(ms);
            emitSubtitleOnce();
            this.emitAudioChunk({
              samples: audio.samples,
              sampleRate: audio.sampleRate,
              chunkText: spokenText,
              language: item.spokenLanguage,
              isStreamingChunk: false,
              gapMs: 120,
              gainScale: prosody.gainScale,
              subtitleMeta,
            });
          }
        } catch (error) {
          // A failure while being stopped or swapped out is expected, not something to show.
          if (generation !== this.generation) continue;
          this.options.onError(error instanceof Error ? error.message : String(error), error);
          // Missing model files affect every remaining sentence; abort the queue once cleanly.
          // Transient per-sentence/chunk failures skip ONLY the failed item so the turn continues!
          if (isHelperModelNotDownloaded(error)) {
            this.queue = [];
            return;
          }
        }
      }
    } finally {
      this.working = false;
      // Sentences that arrived while work was finishing still get their turn.
      if (this.queue.length > 0) void this.work();
    }
  }
}
