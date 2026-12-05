import type { LanguageCode } from "../languages.ts";
import type { VoiceBackend } from "./backend.ts";
import {
  DualLanguageSegmenter,
  SentenceSplitter,
  type DualLanguageConfig,
  type DualLanguageSubtitlePair,
} from "./speechText.ts";
import { estimateSpokenOffset, textToVisemes, type VisemeFrame } from "./visemes.ts";

export interface DualLanguageSpeakerOptions extends DualLanguageConfig {
  /** Called with each paired spoken + user-language subtitle segment right before/as audio plays. */
  onSubtitle?(pair: DualLanguageSubtitlePair): void;
  /** Optional translator invoked when an untagged fallback utterance needs spoken-language conversion. */
  translateToSpoken?(text: string, from: LanguageCode, to: LanguageCode): Promise<string>;
}

export interface SpeakerOptions {
  backend: VoiceBackend;
  language: LanguageCode;
  /** Optional Dual-Language Voice Mode: speak in `spokenLanguage` while showing `subtitleLanguage` subtitles. */
  dualLanguage?: DualLanguageSpeakerOptions;
  /** Receives finished audio, one sentence at a time, in speaking order, with optional visemes & subtitles. */
  onAudio(
    samples: Float32Array,
    sampleRate: number,
    meta?: {
      text: string;
      visemes: VisemeFrame[];
      spokenLanguage?: LanguageCode;
      subtitleText?: string;
      subtitleLanguage?: LanguageCode;
    },
  ): void;
  /** Called when speech is interrupted via barge-in with the heard text and word offset. */
  onBargeIn?(event: {
    fullText: string;
    heardText: string;
    spokenWordOffset: number;
    elapsedMs: number;
  }): void;
  /** Called after synthesising one sentence with how many milliseconds it took. */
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

/**
 * The assistant's voice. Reply text is streamed in; it is spoken sentence by sentence,
 * so she starts talking while the rest of the reply is still being written.
 */
export class Speaker {
  private readonly options: SpeakerOptions;
  private splitter = new SentenceSplitter();
  private dualSegmenter: DualLanguageSegmenter | null;
  private queue: QueuedSpeechItem[] = [];
  private working = false;
  /** Bumped on stop, so audio from an interrupted reply is thrown away. */
  private generation = 0;
  private activeUtterance: { text: string; startedAtMs: number; durationMs: number } | null = null;
  private playbackTimeline: { text: string; startedAtMs: number; durationMs: number }[] = [];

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

  warm(): Promise<void> {
    return this.canSpeak ? this.options.backend.warm() : Promise.resolve();
  }

  /** Adds streamed reply text. */
  push(delta: string): void {
    if (this.dualSegmenter && this.options.dualLanguage?.enabled) {
      const pairs = this.dualSegmenter.push(delta);
      this.enqueueDualPairs(pairs, false);
      return;
    }
    this.enqueue(this.splitter.push(delta));
  }

  /** The reply is complete: speak whatever is left. */
  end(): void {
    if (this.dualSegmenter && this.options.dualLanguage?.enabled) {
      const pairs = this.dualSegmenter.flush();
      const untaggedFallback = !this.dualSegmenter.hasStructuredPairs;
      this.enqueueDualPairs(pairs, untaggedFallback);
      this.dualSegmenter.reset();
      return;
    }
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

  private async work(): Promise<void> {
    this.working = true;
    let generation = this.generation;
    try {
      for (;;) {
        const item = this.queue.shift();
        if (item === undefined) return;
        generation = this.generation;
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
        const began = Date.now();
        const audio = await this.options.backend.synthesize(spokenText, item.spokenLanguage);
        const ms = Date.now() - began;
        if (generation !== this.generation) continue;
        this.options.onSynthesized?.(ms);
        const durationMs = (audio.samples.length / Math.max(1, audio.sampleRate)) * 1000;
        const visemes = textToVisemes(spokenText, durationMs, item.spokenLanguage);
        const now = Date.now();
        while (
          this.playbackTimeline.length > 0 &&
          (this.playbackTimeline[0]?.startedAtMs ?? 0) + (this.playbackTimeline[0]?.durationMs ?? 0) <= now
        ) {
          this.playbackTimeline.shift();
        }
        const prev = this.playbackTimeline[this.playbackTimeline.length - 1];
        const scheduledStart = prev
          ? Math.max(now, prev.startedAtMs + prev.durationMs + 120)
          : now;
        const entry = { text: spokenText, startedAtMs: scheduledStart, durationMs };
        this.playbackTimeline.push(entry);
        if (this.playbackTimeline.length === 1) {
          this.activeUtterance = entry;
        }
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
        this.options.onAudio(audio.samples, audio.sampleRate, {
          text: spokenText,
          visemes,
          ...(item.subtitleText !== undefined
            ? {
                spokenLanguage: item.spokenLanguage,
                subtitleText: item.subtitleText,
                subtitleLanguage: item.subtitleLanguage,
              }
            : {}),
        });
      }
    } catch (error) {
      // A failure while being stopped or swapped out is expected, not something to show.
      if (generation === this.generation) {
        this.queue = [];
        this.options.onError(error instanceof Error ? error.message : String(error), error);
      }
    } finally {
      this.working = false;
      // Sentences that arrived while the failure was being reported still get their turn.
      if (this.queue.length > 0) void this.work();
    }
  }
}
