import type { LanguageCode } from "../../core/languages.ts";
import type { ProsodyHints, SpokenAudio, SpokenAudioStreamChunk, VoiceBackend } from "../../core/voice/backend.ts";
import type { TalkerPcmChunkEvent } from "../../core/voice/speechEndpointClient.ts";
import type {
  DiscreteAudioIntakeRecord,
  DuplexTurnExecutionResult,
  ThinkerTalkerDuplexCoordinator,
} from "../../core/voice/thinkerTalkerDuplex.ts";
import type {
  DuplexTaskResolveResult,
  GanderTaskResolveAction,
} from "../../shared/nativeVoiceIpc.ts";

/**
 * Normal-Desktop Full-Duplex Speech Bridge (`src/main/voice/desktopDuplexBridge.ts`).
 *
 * Wraps the desktop `VoiceBackend` directly underneath `Speaker` so ordinary desktop voice turns
 * keep 100% of `Speaker`'s presentation features (taught vocabulary `sayAsFor`, pause/resume
 * interruption holds, `readBack` cards, visemes, expressive cues, late-night gain scaling,
 * `selfEcho`, and `bargeIn`) while synthesizing and streaming audio through
 * `ThinkerTalkerDuplexCoordinator`:
 * - Uses live `/v1/audio/speech` (or BYO Hibiki/Mimi) when configured/probed, or the real local
 *   desktop `VoiceBackend` via `Apache20StreamingPcmTalker` (never synthetic tones).
 * - Strips control markers / `<think>` / embedded tool JSON via `sanitizePolicyClearedTalkerText`.
 * - Records live `turnsCompleted`, `ttfaP50Ms`, `ttfaP95Ms`, and `< 40 ms` `bargeInP95Ms`.
 * - Routes desktop barge-in (`"keep_reflex"`, `"supersede"`, `"cancel"`) and discrete user speech
 *   intake through `ThinkerTalkerDuplexCoordinator`.
 */

interface AsyncChunkWaiter {
  resolve: (value: IteratorResult<TalkerPcmChunkEvent>) => void;
}

class AsyncPcmChunkQueue implements AsyncIterable<TalkerPcmChunkEvent> {
  private readonly buffer: TalkerPcmChunkEvent[] = [];
  private readonly waiters: AsyncChunkWaiter[] = [];
  private closed = false;

  push(chunk: TalkerPcmChunkEvent): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ value: chunk, done: false });
      return;
    }
    this.buffer.push(chunk);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter?.resolve({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<TalkerPcmChunkEvent> {
    return {
      next: (): Promise<IteratorResult<TalkerPcmChunkEvent>> => {
        if (this.buffer.length > 0) {
          const item = this.buffer.shift();
          if (item !== undefined) {
            return Promise.resolve({ value: item, done: false });
          }
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise<IteratorResult<TalkerPcmChunkEvent>>((resolve) => {
          this.waiters.push({ resolve });
        });
      },
    };
  }
}

interface AsyncStringWaiter {
  resolve: (value: IteratorResult<string>) => void;
}

class AsyncTokenDeltaQueue implements AsyncIterable<string> {
  private readonly buffer: string[] = [];
  private readonly waiters: AsyncStringWaiter[] = [];
  private closed = false;

  push(delta: string): void {
    if (this.closed || !delta) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ value: delta, done: false });
      return;
    }
    this.buffer.push(delta);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter?.resolve({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<string> {
    return {
      next: (): Promise<IteratorResult<string>> => {
        if (this.buffer.length > 0) {
          const item = this.buffer.shift();
          if (item !== undefined) {
            return Promise.resolve({ value: item, done: false });
          }
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise<IteratorResult<string>>((resolve) => {
          this.waiters.push({ resolve });
        });
      },
    };
  }
}

export interface DesktopDuplexSpeechChannelOptions {
  readonly getCoordinator: () => ThinkerTalkerDuplexCoordinator;
  readonly isDuplexEnabled?: () => boolean;
  readonly getActiveTurnId?: () => string | null;
  readonly isSpeakerQuiet?: () => boolean;
}

export class DesktopDuplexSpeechChannel {
  private readonly opts: DesktopDuplexSpeechChannelOptions;
  private synthSeq = 0;
  private activeSyntheses = 0;
  private synthesisGeneration = 0;
  private interruptedAtGeneration = -1;
  private readonly inFlightPromises = new Set<Promise<unknown>>();
  private currentReplyTurnId: string | null = null;
  private currentReplySpokenSegments: string[] = [];
  private lastResolveResult: DuplexTaskResolveResult | null = null;
  private lastCompletedResult: DuplexTurnExecutionResult | null = null;
  private activeTokenQueue: AsyncTokenDeltaQueue | null = null;
  private activeTokenStreamPromise: Promise<DuplexTurnExecutionResult> | null = null;
  private liveTokenStreamingTurns = 0;
  private incrementalDeltasFed = 0;

  constructor(opts: DesktopDuplexSpeechChannelOptions) {
    this.opts = opts;
  }

  /** Starts tracking spoken sentences for a new desktop reply turn. */
  beginReplyTurn(turnId: string): void {
    this.currentReplyTurnId = turnId;
    this.currentReplySpokenSegments = [];
  }

  /**
   * Opens a true incremental LLM-token-to-Talker duplex stream for `turnId`.
   * Raw LLM token deltas fed via `pushTokenDelta(...)` stream straight into
   * `ThinkerTalkerDuplexCoordinator.streamThinkerToTalker(...)` so sub-sentence clauses begin
   * synthesizing before a full sentence or reply completes.
   */
  beginLiveTokenStream(options: {
    readonly turnId: string;
    readonly language?: LanguageCode;
    readonly onPcmChunk?: (chunk: TalkerPcmChunkEvent) => void;
    readonly suppressDefaultPlaybackCallback?: boolean;
  }): boolean {
    const coordinator = this.opts.getCoordinator();
    const status = coordinator.getStatus();
    if ((this.opts.isDuplexEnabled && !this.opts.isDuplexEnabled()) || !status.enabled || !status.realTtsBackendAvailable) {
      return false;
    }
    this.endLiveTokenStream();
    this.currentReplyTurnId = options.turnId;
    this.currentReplySpokenSegments = [];
    const queue = new AsyncTokenDeltaQueue();
    this.activeTokenQueue = queue;
    this.liveTokenStreamingTurns += 1;
    this.synthesisGeneration += 1;
    this.activeSyntheses += 1;
    const execPromise = coordinator
      .streamThinkerToTalker({
        turnId: options.turnId,
        tokenStream: queue,
        ...(options.language ? { language: options.language } : {}),
        ...(options.onPcmChunk ? { onPcmChunk: options.onPcmChunk } : {}),
        ...(options.suppressDefaultPlaybackCallback !== undefined
          ? { suppressDefaultPlaybackCallback: options.suppressDefaultPlaybackCallback }
          : {}),
      })
      .then((res) => {
        this.recordCompletedClause(res);
        return res;
      })
      .finally(() => {
        this.inFlightPromises.delete(execPromise);
        this.activeSyntheses = Math.max(0, this.activeSyntheses - 1);
        if (this.activeTokenQueue === queue) {
          this.activeTokenQueue = null;
        }
        if (this.activeTokenStreamPromise === execPromise) {
          this.activeTokenStreamPromise = null;
        }
      });
    this.activeTokenStreamPromise = execPromise;
    this.inFlightPromises.add(execPromise);
    return true;
  }

  /** Feeds a single raw LLM token delta into the active incremental duplex stream. */
  pushTokenDelta(delta: string): boolean {
    if (!this.activeTokenQueue || !delta) return false;
    this.incrementalDeltasFed += 1;
    this.activeTokenQueue.push(delta);
    return true;
  }

  /** Closes the active incremental token delta stream so the final trailing clause flushes. */
  endLiveTokenStream(): Promise<DuplexTurnExecutionResult | null> {
    const queue = this.activeTokenQueue;
    const promise = this.activeTokenStreamPromise;
    this.activeTokenQueue = null;
    queue?.close();
    return promise ? promise.catch(() => null) : Promise.resolve(null);
  }

  getIncrementalStreamingTelemetry(): {
    readonly liveTokenStreamingTurns: number;
    readonly incrementalDeltasFed: number;
  } {
    return {
      liveTokenStreamingTurns: this.liveTokenStreamingTurns,
      incrementalDeltasFed: this.incrementalDeltasFed,
    };
  }

  isActive(): boolean {
    return this.activeSyntheses > 0 && this.interruptedAtGeneration !== this.synthesisGeneration;
  }

  activeTurnId(): string | null {
    return this.opts.getActiveTurnId?.() ?? this.currentReplyTurnId;
  }

  getLastResolveResult(): DuplexTaskResolveResult | null {
    return this.lastResolveResult;
  }

  getLastCompletedResult(): DuplexTurnExecutionResult | null {
    return this.lastCompletedResult;
  }

  /**
   * Feeds a verified desktop user speech transcript into `ThinkerTalkerDuplexCoordinator`'s
   * discrete intake lane (`owner_verified_speech`, zero bypass of MCP10/policy gates).
   */
  recordDesktopUserTranscript(text: string, turnId?: string): DiscreteAudioIntakeRecord | null {
    const clean = text.trim();
    if (!clean) return null;
    return this.opts.getCoordinator().ingestDiscreteTranscript(
      clean,
      {
        source: "mic-wake",
        speakerVerified: true,
      },
      turnId,
    );
  }

  /** Waits for active duplex synthesis and `Speaker` queue draining to settle cleanly. */
  async waitForIdle(timeoutMs = 15_000): Promise<DuplexTurnExecutionResult | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.inFlightPromises.size > 0) {
        await Promise.allSettled([...this.inFlightPromises]);
      }
      const speakerQuiet = this.opts.isSpeakerQuiet ? this.opts.isSpeakerQuiet() : true;
      if (this.activeSyntheses === 0 && speakerQuiet) {
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    return this.lastCompletedResult;
  }

  /**
   * Synchronously interrupts active full-duplex synthesis (`< 40 ms` target) and routes the
   * barge-in resolution (`"keep_reflex"`, `"supersede"`, or `"cancel"`) through
   * `ThinkerTalkerDuplexCoordinator.resolveTask(...)`.
   */
  interrupt(
    reason: string,
    action: GanderTaskResolveAction = "keep_reflex",
    options?: { readonly skipTaskResolve?: boolean },
  ): DuplexTaskResolveResult | null {
    this.interruptedAtGeneration = this.synthesisGeneration;
    const queue = this.activeTokenQueue;
    this.activeTokenQueue = null;
    queue?.close();
    if (options?.skipTaskResolve) {
      this.opts.getCoordinator().stopSpeechImmediately(reason);
      return null;
    }
    const res = this.opts.getCoordinator().resolveTask({
      action,
      reason,
    });
    this.lastResolveResult = res;
    return res;
  }

  private recordCompletedClause(res: DuplexTurnExecutionResult): void {
    const seg = res.spokenText.trim();
    if (seg) {
      this.currentReplySpokenSegments.push(seg);
    }
    const combinedSpoken =
      this.currentReplySpokenSegments.length > 0
        ? this.currentReplySpokenSegments.join(" ")
        : res.spokenText;
    this.lastCompletedResult = {
      ...res,
      spokenText: combinedSpoken,
    };
  }

  private shouldRouteThroughDuplex(base: VoiceBackend): boolean {
    if (this.opts.isDuplexEnabled && !this.opts.isDuplexEnabled()) return false;
    if ((base.modelsMissing?.().length ?? 0) > 0) return false;
    const status = this.opts.getCoordinator().getStatus();
    return status.enabled && status.realTtsBackendAvailable;
  }

  /**
   * Wraps the desktop `VoiceBackend` underneath `Speaker` so every ordinary desktop sentence
   * executes through `ThinkerTalkerDuplexCoordinator` while keeping `Speaker`'s full vocabulary,
   * pause/resume hold, visemes, cues, self-echo, and barge-in semantics intact.
   */
  wrapBackend(base: VoiceBackend): VoiceBackend {
    const runDuplexSynthesize = async (
      sentence: string,
      language: LanguageCode,
    ): Promise<SpokenAudio> => {
      if (!this.shouldRouteThroughDuplex(base)) {
        return base.synthesize(sentence, language);
      }
      const coordinator = this.opts.getCoordinator();
      const baseTurnId = this.activeTurnId() ?? "desktop-duplex";
      const duplexTurnId = `${baseTurnId}-c${++this.synthSeq}`;
      const pieces: Float32Array[] = [];
      let sampleRate = 24_000;

      this.synthesisGeneration += 1;
      this.activeSyntheses += 1;
      const execPromise = coordinator.streamThinkerToTalker({
        turnId: duplexTurnId,
        tokenStream: [sentence],
        language,
        suppressDefaultPlaybackCallback: true,
        onPcmChunk: (chunk) => {
          sampleRate = chunk.sampleRate;
          pieces.push(chunk.samples);
        },
      });
      this.inFlightPromises.add(execPromise);
      try {
        const res = await execPromise;
        this.recordCompletedClause(res);
        if (res.aborted) {
          return { samples: new Float32Array(0), sampleRate };
        }
        if (pieces.length === 0) {
          // If the base backend failed (e.g. HelperModelNotDownloadedError), invoke it directly
          // so `Speaker`'s normal error/download-prompt path fires faithfully.
          if (!res.ok) {
            return base.synthesize(sentence, language);
          }
          return { samples: new Float32Array(0), sampleRate };
        }
        const total = pieces.reduce((sum, p) => sum + p.length, 0);
        const merged = new Float32Array(total);
        let offset = 0;
        for (const p of pieces) {
          merged.set(p, offset);
          offset += p.length;
        }
        return { samples: merged, sampleRate };
      } finally {
        this.inFlightPromises.delete(execPromise);
        this.activeSyntheses = Math.max(0, this.activeSyntheses - 1);
      }
    };

    const runDuplexStream = (
      sentence: string,
      language: LanguageCode,
      prosody?: ProsodyHints,
    ): AsyncIterable<SpokenAudioStreamChunk> => {
      const streamImpl = async function* (
        self: DesktopDuplexSpeechChannel,
      ): AsyncIterable<SpokenAudioStreamChunk> {
        if (!self.shouldRouteThroughDuplex(base)) {
          if (base.synthesizeStream) {
            yield* base.synthesizeStream(sentence, language, prosody);
            return;
          }
          const whole = await base.synthesize(sentence, language);
          if (whole.samples.length > 0) {
            yield {
              samples: whole.samples,
              sampleRate: whole.sampleRate,
              chunkIndex: 0,
              text: sentence,
            };
          }
          return;
        }
        const coordinator = self.opts.getCoordinator();
        const baseTurnId = self.activeTurnId() ?? "desktop-duplex";
        const duplexTurnId = `${baseTurnId}-s${++self.synthSeq}`;
        const queue = new AsyncPcmChunkQueue();

        self.synthesisGeneration += 1;
        self.activeSyntheses += 1;
        const execPromise = coordinator
          .streamThinkerToTalker({
            turnId: duplexTurnId,
            tokenStream: [sentence],
            language,
            suppressDefaultPlaybackCallback: true,
            onPcmChunk: (ev) => queue.push(ev),
          })
          .then((res) => {
            self.recordCompletedClause(res);
            return res;
          })
          .finally(() => {
            queue.close();
          });
        self.inFlightPromises.add(execPromise);

        let emitted = 0;
        try {
          for await (const chunk of queue) {
            emitted += 1;
            yield {
              samples: chunk.samples,
              sampleRate: chunk.sampleRate,
              chunkIndex: chunk.chunkIndex,
              text: sentence,
              partialPcm: true,
            };
          }
          const res = await execPromise;
          if (emitted === 0 && !res.aborted && !res.ok && base.synthesizeStream) {
            yield* base.synthesizeStream(sentence, language, prosody);
          }
        } finally {
          self.inFlightPromises.delete(execPromise);
          self.activeSyntheses = Math.max(0, self.activeSyntheses - 1);
        }
      };
      return streamImpl(this);
    };

    const hasBaseStream = typeof base.synthesizeStream === "function";

    const wrapped: VoiceBackend = {
      get label() {
        return base.label;
      },
      get kind() {
        return base.kind;
      },
      get isGpuBacked() {
        return base.isGpuBacked;
      },
      supports: (language) => base.supports(language),
      warm: () => base.warm(),
      synthesize: (sentence, language) => runDuplexSynthesize(sentence, language),
      rest: () => base.rest(),
      ...(base.restIfIdle ? { restIfIdle: () => base.restIfIdle?.() ?? Promise.resolve() } : {}),
      ...(base.yieldForGame ? { yieldForGame: () => base.yieldForGame?.() ?? Promise.resolve() } : {}),
      ...(base.resumeAfterGame ? { resumeAfterGame: () => base.resumeAfterGame?.() } : {}),
      dispose: () => base.dispose(),
      ...(base.modelsMissing ? { modelsMissing: () => base.modelsMissing?.() ?? [] } : {}),
      ...(hasBaseStream
        ? {
            synthesizeStream: (sentence, language, prosody) =>
              runDuplexStream(sentence, language, prosody),
          }
        : {}),
    };

    return wrapped;
  }

  dispose(): void {
    this.currentReplyTurnId = null;
    this.currentReplySpokenSegments = [];
    this.opts.getCoordinator().stopSpeechImmediately("dispose");
  }
}
