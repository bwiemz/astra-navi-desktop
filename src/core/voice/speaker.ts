import { performance } from "node:perf_hooks";
import type { Gesture } from "../../shared/gestures.ts";
import {
  audioToFormantVisemes,
  estimateSpokenOffset,
  textToVisemes,
  type ExpressiveCueFrame,
  type VisemeFrame,
} from "../../shared/visemes.ts";
import type { CompanionStateData } from "../companionState.ts";
import { isHelperModelNotDownloaded } from "../helperModels.ts";
import type { LanguageCode } from "../languages.ts";
import { sayAsFor, type VocabularyEntry } from "../vocabulary.ts";
import { HEARD_WHOLE, type ProsodyHints, type VoiceBackend } from "./backend.ts";
import { extractExpressiveCues, type UserVocalTone } from "./expressiveAudio.ts";
import {
  cleanForSpeech,
  DualLanguageSegmenter,
  parseProsodyScript,
  SentenceSplitter,
  splitCodeBlocks,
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

  /** Whether text a flush would hand on is held back, in case a tag was split. */
  get holdsText(): boolean {
    return !this.insideThink && this.carry !== "";
  }
}

export interface DualLanguageSpeakerOptions extends DualLanguageConfig {
  /**
   * Called with each paired spoken + user-language subtitle segment right before/as audio plays.
   * A paused item that resumes is sent again with the same `pairIndex`: dedupe by that index.
   */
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
  speedScale?: number;
  gestureHints?: Gesture[];
  pauseMs?: number;
  spokenLanguage?: LanguageCode;
  subtitleText?: string;
  subtitleLanguage?: LanguageCode;
  /** Set when a `say` marked this text as outside text, so the echo check can tell. */
  outsideText?: true;
  /**
   * What the voice was really asked to say, when a taught say-as respelled `text` ("N S L" for
   * "NSL"). Present only when it differs; `text` stays the display form.
   */
  sayText?: string;
}

export interface SpeakerAudioOnsetEvent {
  readonly turnId: string | null;
  readonly replyId: string | null;
  readonly chunkId: number;
  readonly audioOutAtMs: number;
  readonly sampleRate: number;
  readonly sampleCount: number;
  readonly firstAudibleSampleIndex: number;
  readonly leadingSilenceMs: number;
  readonly text: string;
  readonly source: "first_audio_frame" | "playback_start_ack";
}

/**
 * Returns the index of the first finite non-silent PCM sample (`|s| >= threshold`),
 * or `-1` when the buffer is empty or silent (zero / sub-noise-floor).
 */
export function findFirstAudibleSampleIndex(
  samples: Float32Array,
  threshold = 1e-4,
): number {
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i];
    if (v !== undefined && Number.isFinite(v) && Math.abs(v) >= threshold) {
      return i;
    }
  }
  return -1;
}

/** Returns true when `samples` contains at least one finite non-silent PCM sample. */
export function hasAudiblePcmSamples(samples: Float32Array, threshold = 1e-4): boolean {
  return findFirstAudibleSampleIndex(samples, threshold) >= 0;
}

export interface SpeakerOptions {
  backend: VoiceBackend;
  language: LanguageCode;
  /**
   * The words he taught, read at each sentence. A term with a say-as is respelled for the voice
   * only; what is shown, recorded or reported keeps the term.
   */
  vocabulary?: () => readonly VocabularyEntry[];
  /**
   * Enable incremental first-clause flush mode so Clause 0 begins TTS synthesis at the first
   * natural pause while the LLM is still streaming (default `true`).
   */
  firstClauseFlush?: boolean;
  /** Optional Dual-Language Voice Mode: speak in `spokenLanguage` while showing `subtitleLanguage` subtitles. */
  dualLanguage?: DualLanguageSpeakerOptions;
  /** Optional live prosody hints provider (mood / lateNight speed & gain modulation). */
  getProsody?: () => ProsodyHints;
  /** Optional local `CompanionState` getter modulating delivery cadence & gain. */
  getCompanionState?: () => Pick<CompanionStateData, "mood" | "energy"> | null;
  /** Optional local `UserVocalTone` getter modulating delivery empathy. */
  getUserVocalTone?: () => UserVocalTone | undefined;
  /** Optional monotonic clock in ms for `onFirstAudioFrame` / `onAudioPlaybackStart` (defaults to `performance.now`). */
  audioOnsetNowMs?: () => number;
  /** Receives finished audio, one clause or sentence at a time, in speaking order, with visemes & cues. */
  onAudio(samples: Float32Array, sampleRate: number, meta?: SpeakerAudioMeta): void;
  /**
   * Called once per spoken turn/utterance AFTER TTS synthesis completes and the first non-silent
   * PCM audio chunk is emitted to audio output (`onAudio`). Never fires for muted, silent, failed,
   * or pre-audio-aborted turns.
   */
  onFirstAudioFrame?(event: SpeakerAudioOnsetEvent): void;
  /**
   * Called when audible playback starts (either on renderer `ackChunkPlaybackStart` hardware ACK
   * or on first non-silent PCM emission when `emitAudioChunk` runs).
   */
  onAudioPlaybackStart?(event: SpeakerAudioOnsetEvent): void;
  /** Called when speech is interrupted via barge-in with the heard text and word offset. */
  onBargeIn?(event: {
    fullText: string;
    heardText: string;
    spokenWordOffset: number;
    elapsedMs: number;
  }): void;
  /**
   * Called when `discardRest` drops a reply before all of it was spoken, with the id given to
   * `beginReply`. `stop`, `say` and `rest` never call it.
   */
  onUnspoken?: (reply: string) => void;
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
  /** Its place in the reply, so a pause keeps what comes after the sentence he cut into. */
  seq: number;
  /** Set by a tagged `say`; kept on the item so a sentence a pause held back stays tagged. */
  outsideText?: true;
  /** Optional `ReceiptBoundUtteranceBus` turn ID owning this synthesized speech item. */
  turnId?: string;
  /** Per-utterance deduplication key for first-audible-frame callbacks. */
  utteranceKey: string;
  /** Its sentence goes on in the next item: it was cut off to be heard sooner. */
  continues?: true;
  /** The rest of the sentence the item before it began, so it follows without a pause. */
  follows?: true;
}

interface PlaybackTimelineEntry {
  chunkId: number;
  text: string;
  startedAtMs: number;
  durationMs: number;
  /** The sentence this audio speaks. */
  item: QueuedSpeechItem;
  /** True when the emitted PCM chunk contained at least one audible non-silent sample. */
  hasAudiblePcm: boolean;
  /** First non-silent sample offset inside the emitted PCM chunk. */
  firstAudibleSampleIndex: number;
  /** Leading silence duration (ms) before the first audible sample in this chunk. */
  leadingSilenceMs: number;
  sampleRate: number;
  sampleCount: number;
}

/** What he heard of her speech when he cut in. */
interface BargeInReport {
  fullText: string;
  heardText: string;
  spokenWordOffset: number;
  elapsedMs: number;
}

function padSilence(
  samples: Float32Array,
  sampleRate: number,
  leadingPauseMs: number,
  trailingPauseMs: number,
): Float32Array {
  const lead = leadingPauseMs > 0 ? Math.round((sampleRate * leadingPauseMs) / 1000) : 0;
  const trail = trailingPauseMs > 0 ? Math.round((sampleRate * trailingPauseMs) / 1000) : 0;
  if (lead <= 0 && trail <= 0) return samples;
  const out = new Float32Array(lead + samples.length + trail);
  out.set(samples, lead);
  return out;
}

function mergeProsodyCues(
  audioCues: ExpressiveCueFrame[],
  scriptCues: readonly ExpressiveCueFrame[],
  leadOffsetMs: number,
): ExpressiveCueFrame[] {
  const shiftedAudio =
    leadOffsetMs > 0
      ? audioCues.map((c) => ({ ...c, timeMs: Math.round(c.timeMs + leadOffsetMs) }))
      : audioCues;
  if (scriptCues.length === 0) return shiftedAudio;
  return [...shiftedAudio, ...scriptCues].sort((a, b) => a.timeMs - b.timeMs);
}

/**
 * The assistant's voice. Reply text is streamed in; `<think>` reasoning is stripped before
 * sentence splitting, and clauses stream out immediately as each chunk finishes synthesis.
 */
export class Speaker {
  private readonly options: SpeakerOptions;
  private readonly thinkStripper = new ThinkBlockStripper();
  private splitter: SentenceSplitter;
  /** The last sentence queued was cut early, and its rest has not come yet. */
  private sentenceOpen = false;
  private dualSegmenter: DualLanguageSegmenter | null;
  private queue: QueuedSpeechItem[] = [];
  private working = false;
  /** Bumped on stop and on a pause, so audio from an interrupted reply is thrown away. */
  private generation = 0;
  private nextChunkId = 1;
  /** The `seq` of the last sentence queued. It only grows, so no two sentences share one. */
  private lastSeq = 0;
  /** True only while a tagged `say` queues its sentences. */
  private tagQueued = false;
  /** The sentence the work loop is synthesising, for a pause to keep. */
  private synthesising: QueuedSpeechItem | null = null;
  /** While a barge-in has paused her: the sentences to speak on resume, in `seq` order. */
  private kept: QueuedSpeechItem[] | null = null;
  /** The pause cut a sentence before its end, so some of this reply went unspoken. */
  private cutShort = false;
  /** The reply being spoken, for a discard to report; null when this reply is not spoken. */
  private currentReply: string | null = null;
  private replyEnded = false;
  /** The id of the reply being spoken; unlike `currentReply` it survives a discard, for its one mark. */
  private markId: string | null = null;
  /** `onUnspoken` has already been told about the reply with `markId`. */
  private marked = false;
  /** What the reply has said so far, to tell whether it holds a fenced block. */
  private replyText = "";
  /** True when the caller feeds raw visible text via `noteReplyText` (e.g. pre-split utterance bus). */
  private replyTextNoted = false;
  private prosodyOverride: ProsodyHints = {};
  private activeUtterance: PlaybackTimelineEntry | null = null;
  private playbackTimeline: PlaybackTimelineEntry[] = [];
  private currentTurnId: string | null = null;
  private queuedTurnIdOverride: string | null = null;
  private utteranceEpoch = 0;
  private activeUtteranceKey = "utt-0";
  private readonly reportedFirstAudioKeys = new Set<string>();
  private readonly reportedPlaybackAckKeys = new Set<string>();
  /** What was told of each utterance, so that one trouble is told once and not for every sentence. */
  private readonly toldErrorKeys = new Set<string>();

  private audioOnsetNowMs(): number {
    return this.options.audioOnsetNowMs ? this.options.audioOnsetNowMs() : performance.now();
  }

  private rememberBoundedKey(set: Set<string>, key: string): void {
    set.add(key);
    while (set.size > 128) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }

  constructor(options: SpeakerOptions) {
    this.options = options;
    this.splitter = this.createSplitter();
    this.dualSegmenter = options.dualLanguage?.enabled
      ? new DualLanguageSegmenter(options.dualLanguage)
      : null;
  }

  private createSplitter(): SentenceSplitter {
    return new SentenceSplitter({
      firstClauseFlush: this.options.firstClauseFlush ?? true,
      preserveProsodyTags: true,
    });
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

  /**
   * True when nothing is currently speaking or queued to be spoken. Paused, she is not quiet:
   * her voice stays loaded, so picking up again is not slow.
   */
  get quiet(): boolean {
    return !this.working && this.queue.length === 0 && this.kept === null;
  }

  /** Whether more of her speech is on its way: a sentence waits or is being made, and no pause holds it. */
  get moreComing(): boolean {
    return this.kept === null && (this.queue.length > 0 || this.synthesising !== null);
  }

  /** True from `pauseForBargeIn` until `resume`, `discardRest` or `stop`. */
  get paused(): boolean {
    return this.kept !== null;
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

  /** Associates subsequent streamed sentences with a `ReceiptBoundUtteranceBus` turn ID. */
  setActiveTurnId(turnId: string | null): void {
    const clean = turnId?.trim() || null;
    if (clean !== this.currentTurnId) {
      this.currentTurnId = clean;
      this.utteranceEpoch += 1;
      this.activeUtteranceKey = clean ? `turn:${clean}` : `utt:${this.utteranceEpoch}`;
    }
  }

  /** A new reply begins; `reply` names it, or is null when this reply is not spoken. */
  beginReply(reply: string | null, options?: { turnId?: string | null }): void {
    this.currentReply = reply;
    this.markId = reply;
    this.marked = false;
    this.replyText = "";
    this.replyTextNoted = false;
    this.replyEnded = false;
    this.cutShort = false;
    this.utteranceEpoch += 1;
    if (options && "turnId" in options) {
      this.currentTurnId = options.turnId?.trim() || null;
    }
    this.activeUtteranceKey = this.currentTurnId
      ? `turn:${this.currentTurnId}`
      : reply
        ? `reply:${reply}:${this.utteranceEpoch}`
        : `utt:${this.utteranceEpoch}`;
  }

  /** Records raw visible reply text (including fenced code blocks) when a caller pre-splits sentences. */
  noteReplyText(rawVisible: string): void {
    if (!rawVisible || this.currentReply === null) return;
    this.replyTextNoted = true;
    this.replyText += rawVisible;
  }

  /** The brain's reply is complete: no more of its text will come. */
  endReply(): void {
    this.replyEnded = true;
    // A fenced block is shown and never read aloud, so a reply holding one is marked at its end.
    if (this.currentReply !== null && splitCodeBlocks(this.replyText).blocks.length > 0) {
      this.reportUnspoken();
    }
  }

  /**
   * A card came under reply `reply` (8B-3b). It is shown and never read, as a block is, so the
   * reply being spoken is marked, once; any other reply, or one not spoken, is left as it is.
   */
  noteCard(reply: string): void {
    if (reply === this.markId) this.reportUnspoken();
  }

  /** Whether the reply was only a block, so nothing of it is read aloud and a fixed line is due. */
  writtenLineDue(): boolean {
    if (this.currentReply === null) return false;
    const { outside, blocks } = splitCodeBlocks(this.replyText);
    // Judged as the splitter speaks it: a lone "[sigh]" or mood tag outside the block says nothing.
    return blocks.length > 0 && !/[\p{L}\p{N}]/u.test(cleanForSpeech(outside));
  }

  /**
   * Queues the fixed "written out" `line` on the reply's own speech. Call it before `end()`. A
   * fence the reply left open is closed first: the splitter drops fence-less text while inside one.
   */
  pushWrittenOutLine(line: string): void {
    this.push(this.splitter.insideBlock ? `\n\`\`\`\n${line}` : ` ${line}`);
  }

  /** Tells `onUnspoken` about this reply, once. */
  private reportUnspoken(): void {
    if (this.markId === null || this.marked) return;
    this.marked = true;
    this.options.onUnspoken?.(this.markId);
  }

  /** Adds streamed reply text (stripping `<think>...</think>` blocks before sentence splitting). */
  push(delta: string, options?: { turnId?: string }): void {
    const prevOverride = this.queuedTurnIdOverride;
    if (options?.turnId) {
      this.queuedTurnIdOverride = options.turnId.trim() || null;
    }
    try {
      const cleanDelta = this.thinkStripper.push(delta);
      if (!cleanDelta) return;
      if (this.currentReply !== null && !this.replyTextNoted) this.replyText += cleanDelta;
      if (this.dualSegmenter && this.options.dualLanguage?.enabled) {
        const pairs = this.dualSegmenter.push(cleanDelta);
        this.enqueueDualPairs(pairs, false);
        return;
      }
      const sentences = this.splitter.push(cleanDelta);
      this.enqueue(sentences, this.splitter.cutFirstPieceEarly);
    } finally {
      this.queuedTurnIdOverride = prevOverride;
    }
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
    this.sentenceOpen = false;
  }

  /** Speaks one whole piece of text, for example a sample of a newly chosen voice. */
  say(text: string, options: { outsideText?: boolean; turnId?: string } = {}): void {
    this.stop();
    // What is said this way belongs to no reply: cutting it short leaves no reply unread.
    this.currentReply = null;
    this.utteranceEpoch += 1;
    const prevOverride = this.queuedTurnIdOverride;
    const prevKey = this.activeUtteranceKey;
    const cleanTurnId = options.turnId?.trim() || null;
    this.queuedTurnIdOverride = cleanTurnId;
    this.activeUtteranceKey = cleanTurnId ? `turn:${cleanTurnId}` : `say:${this.utteranceEpoch}`;
    // Only this call's own push/end queue tagged items; both run synchronously, so a reply
    // streamed later is never tagged.
    this.tagQueued = options.outsideText === true;
    try {
      this.push(text);
      this.end();
    } finally {
      this.tagQueued = false;
      this.queuedTurnIdOverride = prevOverride;
      this.activeUtteranceKey = prevKey;
    }
  }

  /** Stops talking at once and forgets anything not yet spoken, paused or not. */
  stop(): void {
    this.generation += 1;
    this.queue = [];
    this.synthesising = null;
    this.kept = null;
    this.cutShort = false;
    this.thinkStripper.reset();
    this.splitter = this.createSplitter();
    this.sentenceOpen = false;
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
  ackChunkPlaybackStart(
    chunkId: number,
    startedAtMs: number,
    durationMs?: number,
    options?: { monotonicAtMs?: number; phase?: "scheduled" | "started" },
  ): void {
    const entry = this.playbackTimeline.find((e) => e.chunkId === chunkId);
    if (!entry) return;
    entry.startedAtMs = startedAtMs;
    if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs > 0) {
      entry.durationMs = durationMs;
    }
    if (
      entry.hasAudiblePcm &&
      options?.phase !== "scheduled" &&
      !this.reportedPlaybackAckKeys.has(entry.item.utteranceKey)
    ) {
      this.rememberBoundedKey(this.reportedPlaybackAckKeys, entry.item.utteranceKey);
      const baseMonotonic = options?.monotonicAtMs ?? this.audioOnsetNowMs();
      this.options.onAudioPlaybackStart?.({
        turnId: entry.item.turnId ?? null,
        replyId: this.currentReply,
        chunkId: entry.chunkId,
        audioOutAtMs: Number((baseMonotonic + entry.leadingSilenceMs).toFixed(3)),
        sampleRate: entry.sampleRate,
        sampleCount: entry.sampleCount,
        firstAudibleSampleIndex: entry.firstAudibleSampleIndex,
        leadingSilenceMs: Number(entry.leadingSilenceMs.toFixed(3)),
        text: entry.text,
        source: "playback_start_ack",
      });
    }
  }

  /** Interrupts playback mid-utterance and reports how many words the user heard. */
  interrupt(nowMs = Date.now()): BargeInReport | null {
    const cut = this.bargeInPoint(nowMs);
    this.stop();
    if (!cut) return null;
    this.options.onBargeIn?.(cut.report);
    return cut.report;
  }

  /**
   * Pauses her speech where he cut in (8B-1), reporting what he heard as `interrupt` does. Every
   * sentence after the one he cut into is kept for `resume`, and text still arriving joins them.
   * With nothing on the timeline yet it still pauses, keeping every sentence, but returns null:
   * there is nothing he heard to report. While already paused it returns null and changes nothing.
   */
  pauseForBargeIn(nowMs = Date.now()): BargeInReport | null {
    if (this.kept !== null) return null;
    const cut = this.bargeInPoint(nowMs);
    // When nothing has played yet, every sentence is still to say.
    const keepAfter =
      cut && nowMs >= cut.active.startedAtMs ? cut.active.item.seq : Number.NEGATIVE_INFINITY;
    // Once some of it has played, the sentence he cut into is not kept, so cutting it before its
    // end leaves text unspoken: it is still playing, has audio still to play, or (streamed) is
    // still being synthesised.
    this.cutShort =
      cut !== null &&
      (nowMs < cut.active.startedAtMs + cut.active.durationMs ||
        this.synthesising === cut.active.item ||
        this.playbackTimeline.some(
          (entry) => entry.item === cut.active.item && nowMs < entry.startedAtMs + entry.durationMs,
        ));
    // A sentence being streamed is on the timeline and still synthesising: keep it once.
    const sentences = new Set([
      ...this.playbackTimeline.map((entry) => entry.item),
      ...(this.synthesising ? [this.synthesising] : []),
      ...this.queue,
    ]);
    this.generation += 1;
    this.queue = [];
    this.synthesising = null;
    this.clearPlaybackState();
    this.kept = [...sentences].filter((item) => item.seq > keepAfter).sort((a, b) => a.seq - b.seq);
    if (!cut) return null;
    this.options.onBargeIn?.(cut.report);
    return cut.report;
  }

  /** Picks up after a pause, from the sentence after the one he cut into. */
  resume(): void {
    if (this.kept === null) return;
    this.queue.push(...this.kept);
    this.kept = null;
    this.cutShort = false;
    this.startWork();
  }

  /**
   * Drops the rest of this reply, paused or not. If any of it was not spoken, `onUnspoken` hears
   * so first, once for the reply.
   */
  discardRest(): void {
    if (this.currentReply !== null && this.hasUnspokenText()) this.reportUnspoken();
    this.currentReply = null;
    this.stop();
  }

  /** Whether any of this reply is still to be spoken or played, or still to come. */
  private hasUnspokenText(): boolean {
    return (
      !this.replyEnded ||
      this.cutShort ||
      (this.kept !== null && this.kept.length > 0) ||
      this.queue.length > 0 ||
      this.synthesising !== null ||
      this.thinkStripper.holdsText ||
      this.splitter.holdsText ||
      this.dualSegmenter?.holdsText === true ||
      this.playbackTimeline.length > 0
    );
  }

  /** The timeline entry he cut into at `nowMs`, and what he heard of it. */
  private bargeInPoint(
    nowMs: number,
  ): { active: PlaybackTimelineEntry; report: BargeInReport } | null {
    const timeline = this.playbackTimeline;
    const active =
      timeline.find(
        (entry) => nowMs >= entry.startedAtMs && nowMs < entry.startedAtMs + entry.durationMs,
      ) ??
      [...timeline].reverse().find((entry) => nowMs >= entry.startedAtMs + entry.durationMs) ??
      timeline.find((entry) => nowMs < entry.startedAtMs) ??
      timeline[timeline.length - 1] ??
      this.activeUtterance;
    if (!active) return null;
    const elapsedMs = Math.max(0, Math.min(active.durationMs, nowMs - active.startedAtMs));
    const offset = estimateSpokenOffset(active.text, elapsedMs, active.durationMs);
    const report = {
      fullText: active.text,
      heardText: offset.heardText,
      spokenWordOffset: offset.spokenWordOffset,
      elapsedMs,
    };
    return { active, report };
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
    if (!this.quiet) return;
    await this.options.backend.restIfIdle?.();
  }

  /**
   * Queues sentences to speak; while paused they join the kept ones instead. `firstGoesOn`: the
   * first of them is only the start of its sentence.
   */
  private enqueue(sentences: string[], firstGoesOn = false): void {
    if (sentences.length === 0 || !this.canSpeak) return;
    const lang = this.options.language;
    const into = this.kept ?? this.queue;
    const turnId = this.queuedTurnIdOverride ?? this.currentTurnId ?? undefined;
    const utteranceKey = turnId ? `turn:${turnId}` : this.activeUtteranceKey;
    for (const [i, sentence] of sentences.entries()) {
      const continues = firstGoesOn && i === 0;
      into.push({
        spokenText: sentence,
        spokenLanguage: lang,
        seq: ++this.lastSeq,
        ...(this.tagQueued ? { outsideText: true as const } : {}),
        ...(turnId ? { turnId } : {}),
        utteranceKey,
        ...(continues ? { continues: true as const } : {}),
        ...(this.sentenceOpen ? { follows: true as const } : {}),
      });
      this.sentenceOpen = continues;
    }
    this.startWork();
  }

  private enqueueDualPairs(pairs: DualLanguageSubtitlePair[], untaggedFallback: boolean): void {
    if (pairs.length === 0 || !this.canSpeak) return;
    const into = this.kept ?? this.queue;
    const turnId = this.queuedTurnIdOverride ?? this.currentTurnId ?? undefined;
    const utteranceKey = turnId ? `turn:${turnId}` : this.activeUtteranceKey;
    for (const pair of pairs) {
      into.push({
        spokenText: pair.spokenText,
        spokenLanguage: pair.spokenLanguage,
        subtitleText: pair.subtitleText,
        subtitleLanguage: pair.subtitleLanguage,
        pairIndex: pair.index,
        needsTranslation:
          untaggedFallback &&
          pair.spokenLanguage !== pair.subtitleLanguage &&
          pair.spokenText === pair.subtitleText,
        seq: ++this.lastSeq,
        ...(this.tagQueued ? { outsideText: true as const } : {}),
        ...(turnId ? { turnId } : {}),
        utteranceKey,
      });
    }
    this.startWork();
  }

  /** How much of what is made has not been heard yet. */
  private soundAheadMs(): number {
    const last = this.playbackTimeline[this.playbackTimeline.length - 1];
    return last ? Math.max(0, last.startedAtMs + last.durationMs - Date.now()) : 0;
  }

  /** Starts working through the queue, unless that is under way or her speech is paused. */
  private startWork(): void {
    if (!this.working && this.kept === null && this.queue.length > 0) void this.work();
  }

  private emitAudioChunk(params: {
    item: QueuedSpeechItem;
    samples: Float32Array;
    sampleRate: number;
    chunkText: string;
    /** What the voice said when that is not `chunkText`; the mouth follows the sound. */
    voiceText?: string;
    language: LanguageCode;
    cues?: ExpressiveCueFrame[];
    prosodyCues?: readonly ExpressiveCueFrame[];
    gestureHints?: readonly Gesture[];
    leadingPauseMs?: number;
    trailingPauseMs?: number;
    partialPcm?: boolean;
    isStreamingChunk: boolean;
    gapMs: number;
    gainScale?: number;
    speedScale?: number;
    subtitleMeta?: {
      spokenLanguage: LanguageCode;
      subtitleText: string;
      subtitleLanguage: LanguageCode;
    };
  }): void {
    const { sampleRate, chunkText, language } = params;
    if (params.samples.length === 0) return;
    const leadingPauseMs = Math.max(0, Math.min(2500, params.leadingPauseMs ?? 0));
    const trailingPauseMs = Math.max(0, Math.min(2500, params.trailingPauseMs ?? 0));
    const rawDurationMs = (params.samples.length / Math.max(1, sampleRate)) * 1000;
    const baseCues =
      params.cues && params.cues.length > 0
        ? params.cues
        : extractExpressiveCues(params.samples, sampleRate);
    const rawVisemes = params.partialPcm
      ? audioToFormantVisemes(params.samples, sampleRate)
      : textToVisemes(params.voiceText ?? chunkText, rawDurationMs, language, {
          samples: params.samples,
          sampleRate,
          cues: baseCues,
        });
    const visemes =
      leadingPauseMs > 0
        ? rawVisemes.map((v) => ({ ...v, timeMs: Math.round(v.timeMs + leadingPauseMs) }))
        : rawVisemes;
    const cues = mergeProsodyCues(baseCues, params.prosodyCues ?? [], leadingPauseMs);
    const samples = padSilence(params.samples, sampleRate, leadingPauseMs, trailingPauseMs);
    const durationMs = (samples.length / Math.max(1, sampleRate)) * 1000;
    const totalPauseMs = leadingPauseMs + trailingPauseMs;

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
    const firstAudibleIdx = findFirstAudibleSampleIndex(samples);
    const hasAudiblePcm = firstAudibleIdx >= 0;
    const leadingSilenceMs = hasAudiblePcm
      ? (firstAudibleIdx / Math.max(1, sampleRate)) * 1000
      : 0;

    const chunkId = this.nextChunkId++;
    const entry: PlaybackTimelineEntry = {
      chunkId,
      text: chunkText,
      startedAtMs: scheduledStart,
      durationMs,
      item: params.item,
      hasAudiblePcm,
      firstAudibleSampleIndex: firstAudibleIdx,
      leadingSilenceMs,
      sampleRate,
      sampleCount: samples.length,
    };
    this.playbackTimeline.push(entry);
    if (this.playbackTimeline.length === 1) {
      this.activeUtterance = entry;
    }

    const generationBeforeOnAudio = this.generation;
    this.options.onAudio(samples, sampleRate, {
      text: chunkText,
      visemes,
      cues,
      chunkId,
      isStreamingChunk: params.isStreamingChunk,
      ...(params.voiceText !== undefined ? { sayText: params.voiceText } : {}),
      ...(params.gainScale !== undefined ? { gainScale: params.gainScale } : {}),
      ...(params.speedScale !== undefined ? { speedScale: params.speedScale } : {}),
      ...(params.gestureHints && params.gestureHints.length > 0
        ? { gestureHints: [...params.gestureHints] }
        : {}),
      ...(totalPauseMs > 0 ? { pauseMs: totalPauseMs } : {}),
      ...(params.subtitleMeta ?? {}),
      ...(params.item.outsideText ? { outsideText: true as const } : {}),
    });

    // If `onAudio` synchronously called `stop()` / cancelled playback, NEVER emit `onFirstAudioFrame`.
    if (
      this.generation === generationBeforeOnAudio &&
      hasAudiblePcm &&
      !this.reportedFirstAudioKeys.has(params.item.utteranceKey)
    ) {
      this.rememberBoundedKey(this.reportedFirstAudioKeys, params.item.utteranceKey);
      const onsetEvent: SpeakerAudioOnsetEvent = {
        turnId: params.item.turnId ?? null,
        replyId: this.currentReply,
        chunkId,
        audioOutAtMs: Number((this.audioOnsetNowMs() + leadingSilenceMs).toFixed(3)),
        sampleRate,
        sampleCount: samples.length,
        firstAudibleSampleIndex: firstAudibleIdx,
        leadingSilenceMs: Number(leadingSilenceMs.toFixed(3)),
        text: chunkText,
        source: "first_audio_frame",
      };
      this.options.onFirstAudioFrame?.(onsetEvent);
    }
  }

  private tellError(item: QueuedSpeechItem, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    const key = `${item.utteranceKey}\n${message}`;
    if (this.toldErrorKeys.has(key)) return;
    this.rememberBoundedKey(this.toldErrorKeys, key);
    this.options.onError(message, error);
  }

  private async work(): Promise<void> {
    this.working = true;
    try {
      for (;;) {
        const item = this.queue.shift();
        if (item === undefined) return;
        const generation = this.generation;
        this.synthesising = item;
        try {
          const baseProsody = this.resolveProsody();
          const companionState = this.options.getCompanionState?.() ?? null;
          const userVocalTone = this.options.getUserVocalTone?.() ?? baseProsody.userVocalTone;
          const prosodyPlan = parseProsodyScript(item.spokenText, {
            userVocalTone,
            companionState,
          });
          let spokenText = prosodyPlan.speakText;
          if (!spokenText) continue;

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

          const combinedSpeed =
            baseProsody.speedScale !== undefined || prosodyPlan.speedScale !== 1.0
              ? Number(
                  Math.max(
                    0.72,
                    Math.min(1.35, (baseProsody.speedScale ?? 1.0) * prosodyPlan.speedScale),
                  ).toFixed(3),
                )
              : undefined;
          const combinedGain =
            baseProsody.gainScale !== undefined || prosodyPlan.gainScale !== 1.0
              ? Number(
                  Math.max(
                    0.25,
                    Math.min(1.25, (baseProsody.gainScale ?? 1.0) * prosodyPlan.gainScale),
                  ).toFixed(3),
                )
              : undefined;
          const prosody: ProsodyHints = {
            ...baseProsody,
            ...(combinedSpeed !== undefined ? { speedScale: combinedSpeed } : {}),
            ...(combinedGain !== undefined ? { gainScale: combinedGain } : {}),
            ...(userVocalTone ? { userVocalTone } : {}),
            ...(companionState
              ? { companionMood: companionState.mood, companionEnergy: companionState.energy }
              : {}),
          };
          const inlinePauseMs =
            prosodyPlan.pausesMs.reduce((sum, ms) => sum + ms, 0) -
            prosodyPlan.leadingPauseMs -
            prosodyPlan.trailingPauseMs;
          const effectiveLeadingPause = prosodyPlan.leadingPauseMs;
          const effectiveTrailingPause = Math.min(
            2500,
            prosodyPlan.trailingPauseMs + Math.max(0, inlinePauseMs),
          );

          // What the voice is asked to say: his taught say-as applied after any translation, in
          // the language this sentence is spoken in. An untouched sentence takes the old path.
          const entries = this.options.vocabulary?.() ?? [];
          const voiceText =
            entries.length > 0 ? sayAsFor(spokenText, entries, item.spokenLanguage) : spokenText;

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
          if (
            voiceText === spokenText &&
            typeof this.options.backend.synthesizeStream === "function"
          ) {
            let chunkCount = 0;
            let firstChunkReported = false;
            for await (const chunk of this.options.backend.synthesizeStream(
              spokenText,
              item.spokenLanguage,
              prosody,
              {
                continues: item.continues === true,
                soundAheadMs: () => this.soundAheadMs(),
              },
            )) {
              if (generation !== this.generation) break;
              if (chunk.samples.length === 0) continue;
              if (!firstChunkReported) {
                firstChunkReported = true;
                this.options.onSynthesized?.(Date.now() - began);
                emitSubtitleOnce();
              }
              const chunkText = chunk.text?.trim() || spokenText;
              const isFirst = chunkCount === 0;
              const joined = !isFirst || item.follows === true;
              this.emitAudioChunk({
                item,
                samples: chunk.samples,
                sampleRate: chunk.sampleRate,
                chunkText,
                language: item.spokenLanguage,
                cues: chunk.cues,
                prosodyCues: isFirst ? prosodyPlan.cues : undefined,
                gestureHints: isFirst ? prosodyPlan.gestureHints : undefined,
                leadingPauseMs: isFirst ? effectiveLeadingPause : 0,
                trailingPauseMs: isFirst ? effectiveTrailingPause : 0,
                partialPcm: chunk.partialPcm,
                isStreamingChunk: joined || chunk.partialPcm === true,
                gapMs: joined ? 15 : 120,
                gainScale: prosody.gainScale,
                speedScale: prosody.speedScale,
                subtitleMeta,
              });
              chunkCount += 1;
            }
          } else {
            // A respelled sentence is made whole, so its display text and voice text stay paired.
            let audio: { samples: Float32Array; sampleRate: number };
            if (
              voiceText !== spokenText &&
              typeof this.options.backend.synthesizeStream === "function"
            ) {
              // A streaming engine applies her speed and mood only in the stream, so the
              // respelled sentence is gathered from it, not made by `synthesize` without them.
              const pieces: Float32Array[] = [];
              let pieceRate = 0;
              try {
                for await (const chunk of this.options.backend.synthesizeStream(
                  voiceText,
                  item.spokenLanguage,
                  prosody,
                  { ...HEARD_WHOLE, continues: item.continues === true },
                )) {
                  if (generation !== this.generation) break;
                  if (chunk.samples.length === 0) continue;
                  if (pieceRate !== 0 && chunk.sampleRate !== pieceRate) {
                    throw new Error("The voice changed its sample rate within one sentence.");
                  }
                  pieceRate = chunk.sampleRate;
                  pieces.push(chunk.samples);
                }
              } catch (error) {
                // What was made is still spoken, as it is where it is spoken piece by piece.
                if (pieces.length === 0) throw error;
                if (generation === this.generation) this.tellError(item, error);
              }
              const whole = new Float32Array(pieces.reduce((sum, p) => sum + p.length, 0));
              let at = 0;
              for (const piece of pieces) {
                whole.set(piece, at);
                at += piece.length;
              }
              audio = { samples: whole, sampleRate: pieceRate };
            } else {
              audio = await this.options.backend.synthesize(voiceText, item.spokenLanguage);
            }
            const ms = Date.now() - began;
            if (generation !== this.generation) continue;
            this.options.onSynthesized?.(ms);
            emitSubtitleOnce();
            this.emitAudioChunk({
              item,
              samples: audio.samples,
              sampleRate: audio.sampleRate,
              chunkText: spokenText,
              ...(voiceText !== spokenText ? { voiceText } : {}),
              language: item.spokenLanguage,
              prosodyCues: prosodyPlan.cues,
              gestureHints: prosodyPlan.gestureHints,
              leadingPauseMs: effectiveLeadingPause,
              trailingPauseMs: effectiveTrailingPause,
              isStreamingChunk: item.follows === true,
              gapMs: item.follows === true ? 15 : 120,
              gainScale: prosody.gainScale,
              speedScale: prosody.speedScale,
              subtitleMeta,
            });
          }
        } catch (error) {
          // A failure while being stopped or swapped out is expected, not something to show.
          if (generation !== this.generation) continue;
          this.tellError(item, error);
          // Missing model files affect every remaining sentence; abort the queue once cleanly.
          // Transient per-sentence/chunk failures skip ONLY the failed item so the turn continues!
          if (isHelperModelNotDownloaded(error)) {
            this.queue = [];
            return;
          }
        } finally {
          if (this.synthesising === item) this.synthesising = null;
        }
      }
    } finally {
      this.working = false;
      // Sentences that arrived while work was finishing still get their turn.
      this.startWork();
    }
  }
}
