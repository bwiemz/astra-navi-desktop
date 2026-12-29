import { PARTIAL_TOOL_MARKER_HELD } from "../../core/dualHeadOmniPartition.ts";
import type { LanguageCode } from "../../core/languages.ts";
import { CpuSpanVerifier, isPotentialClaimTriggerToken } from "../../core/runtimeTruth.ts";
import { shouldHoldSentenceForTruthVerification } from "../../core/streamTruthGate.ts";
import { hasSupplementalAffirmativeCompletionClaim } from "../../core/unifiedActionVerification.ts";
import {
  HEARD_WHOLE,
  type ProsodyHints,
  type SpeechContext,
  type SpokenAudio,
  type SpokenAudioStreamChunk,
  type VoiceBackend,
} from "../../core/voice/backend.ts";
import { SettledReply, type SettledStretch } from "../../core/voice/settledReply.ts";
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
 * - Has control markers / `<think>` / embedded tool JSON taken out by `SettledReply` before anything
 *   is cut into clauses.
 * - Records live `turnsCompleted`, `ttfaP50Ms`, `ttfaP95Ms`, and `< 40 ms` `bargeInP95Ms`.
 * - Routes desktop barge-in (`"keep_reflex"`, `"supersede"`, `"cancel"`) and discrete user speech
 *   intake through `ThinkerTalkerDuplexCoordinator`.
 */

interface VerifiedClauseCounts {
  readonly queuedClauses: number;
  readonly blockedClauses: number;
}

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

export interface VerifiedIncrementalClauseDecision {
  readonly emitted: boolean;
  readonly text?: string;
  readonly blockedReason?: string;
}

export interface BeginVerifiedIncrementalStreamOptions {
  readonly turnId: string;
  readonly language?: LanguageCode;
  readonly verifyClause: (clause: string) => VerifiedIncrementalClauseDecision;
  readonly transformText?: (verifiedText: string) => string;
  /**
   * Optional sink delivering each verified sub-sentence clause into `Speaker` (preserving pause/resume
   * hold, taught vocabulary `sayAsFor`, and code-block tracking while still synthesizing through
   * `wrapBackend` -> `ThinkerTalkerDuplexCoordinator`). When omitted, verified clauses stream
   * directly into `AsyncTokenDeltaQueue` -> `coordinator.streamThinkerToTalker(...)`.
   */
  readonly deliverVerifiedClause?: (verifiedText: string, turnId: string) => void;
  readonly onVerifiedClause?: (verifiedText: string) => void;
  readonly onBlockedClause?: (rawClause: string, reason?: string) => void;
  readonly onPcmChunk?: (chunk: TalkerPcmChunkEvent) => void;
  readonly suppressDefaultPlaybackCallback?: boolean;
}

function findCompleteSentenceEndIndex(text: string): number {
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (ch === "\n" || ch === "!" || ch === "?" || ch === "。" || ch === "！" || ch === "？") {
      return i + 1;
    }
    if (ch === ".") {
      const prev = i > 0 ? (text[i - 1] ?? "") : "";
      const next = i + 1 < text.length ? (text[i + 1] ?? "") : "";
      const isDecimalOrFilename =
        /[a-zA-Z0-9_-]/.test(prev) && /[a-zA-Z0-9_-]/.test(next);
      if (!isDecimalOrFilename && next !== "" && /\s|["')\]”]/.test(next)) {
        return i + 1;
      }
    }
  }
  return -1;
}

const INCREMENTAL_CLAUSE_PRE_FLUSH_VERIFIER = new CpuSpanVerifier({ language: "en" });

function findVerifiedClausePunctuationSplitIndex(text: string): number {
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (ch === "[" || ch === "(") {
      bracketDepth += 1;
      continue;
    }
    if ((ch === "]" || ch === ")") && bracketDepth > 0) {
      bracketDepth -= 1;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      continue;
    }
    if (ch === "}" && braceDepth > 0) {
      braceDepth -= 1;
      continue;
    }
    if (bracketDepth > 0 || braceDepth > 0) continue;
    const next = i + 1 < text.length ? (text[i + 1] ?? "") : "";
    if ((ch === "," || ch === ";" || ch === ":" || ch === "—" || ch === "–") && /\s/.test(next) && i >= 10) {
      return i + 2;
    }
  }
  return -1;
}

function shouldHoldIncrementalClauseForVerification(buffer: string): boolean {
  const trimmed = buffer.trim();
  if (!trimmed) return false;
  if (trimmed.length < 18 && !/[,;—–:\n]/.test(trimmed) && isPotentialClaimTriggerToken(trimmed)) {
    return true;
  }
  return (
    shouldHoldSentenceForTruthVerification(trimmed, {
      preFlushVerifier: INCREMENTAL_CLAUSE_PRE_FLUSH_VERIFIER,
      priorReadReceipts: [],
      hasAsyncVerifier: false,
      hasTurnEvidence: false,
    }) || hasSupplementalAffirmativeCompletionClaim(trimmed)
  );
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
  private activeClauseVerifier: ((clause: string) => VerifiedIncrementalClauseDecision) | null = null;
  private activeDeliverVerifiedClause: ((verifiedText: string, turnId: string) => void) | null = null;
  private activeVerifiedTurnId: string | null = null;
  private activeTransformText: ((text: string) => string) | null = null;
  private activeOnVerifiedClause: ((text: string) => void) | null = null;
  private activeOnBlockedClause: ((raw: string, reason?: string) => void) | null = null;
  /** What of the reply may be said, before it is cut into the clauses that are verified. */
  private readonly verifiedReply = new SettledReply({ keepsOwnTags: true });
  private verifiedClauseBuffer = "";
  private insideMarkdownFence = false;
  private liveTokenStreamingTurns = 0;
  private incrementalDeltasFed = 0;
  private verifiedIncrementalChunksEmitted = 0;
  private unverifiedIncrementalChunksBlocked = 0;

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

  /**
   * Opens a **verified** incremental LLM-token-to-Talker duplex stream for `turnId`.
   * Every sub-sentence non-claim clause AND every held claim sentence MUST pass through
   * `options.verifyClause(...)` (wired to `ReceiptBoundUtteranceBus.emitChunk`) BEFORE a single
   * character is pushed into `AsyncTokenDeltaQueue` -> `ThinkerTalkerDuplexCoordinator`.
   */
  beginVerifiedIncrementalStream(options: BeginVerifiedIncrementalStreamOptions): boolean {
    if (options.deliverVerifiedClause) {
      this.endLiveTokenStream();
      this.currentReplyTurnId = options.turnId;
      this.currentReplySpokenSegments = [];
      this.activeVerifiedTurnId = options.turnId;
      this.activeClauseVerifier = options.verifyClause;
      this.activeDeliverVerifiedClause = options.deliverVerifiedClause;
      this.activeTransformText = options.transformText ?? null;
      this.activeOnVerifiedClause = options.onVerifiedClause ?? null;
      this.activeOnBlockedClause = options.onBlockedClause ?? null;
      this.verifiedClauseBuffer = "";
      this.insideMarkdownFence = false;
      this.liveTokenStreamingTurns += 1;
      return true;
    }
    const started = this.beginLiveTokenStream({
      turnId: options.turnId,
      ...(options.language ? { language: options.language } : {}),
      ...(options.onPcmChunk ? { onPcmChunk: options.onPcmChunk } : {}),
      ...(options.suppressDefaultPlaybackCallback !== undefined
        ? { suppressDefaultPlaybackCallback: options.suppressDefaultPlaybackCallback }
        : {}),
    });
    if (!started) return false;
    this.activeVerifiedTurnId = options.turnId;
    this.activeClauseVerifier = options.verifyClause;
    this.activeDeliverVerifiedClause = null;
    this.activeTransformText = options.transformText ?? null;
    this.activeOnVerifiedClause = options.onVerifiedClause ?? null;
    this.activeOnBlockedClause = options.onBlockedClause ?? null;
    this.verifiedClauseBuffer = "";
    this.insideMarkdownFence = false;
    return true;
  }

  hasActiveVerifiedIncrementalStream(): boolean {
    return (
      this.activeClauseVerifier !== null &&
      (this.activeTokenQueue !== null || this.activeDeliverVerifiedClause !== null)
    );
  }

  /** Whether the tool barrier refuses it; `settled`: half a mark at its end is none. */
  private isHeldByToolBarrier(written: string, settled = false): boolean {
    const decision = this.opts
      .getCoordinator()
      .getDualHeadPartition()
      .inspectStreamChunk(this.activeVerifiedTurnId ?? this.currentReplyTurnId ?? "turn", written);
    if (decision.allowed || (settled && decision.reason === PARTIAL_TOOL_MARKER_HELD)) return false;
    this.unverifiedIncrementalChunksBlocked += 1;
    this.activeOnBlockedClause?.(written, decision.reason);
    return true;
  }

  private dispatchVerifiedSegment(segment: string): { emitted: boolean } {
    const clean = segment.trim();
    if (
      !clean ||
      !this.activeClauseVerifier ||
      (!this.activeTokenQueue && !this.activeDeliverVerifiedClause)
    ) {
      return { emitted: false };
    }
    if (this.isHeldByToolBarrier(clean)) return { emitted: false };
    const decision = this.activeClauseVerifier(clean);
    if (!decision.emitted || !decision.text?.trim()) {
      this.unverifiedIncrementalChunksBlocked += 1;
      this.activeOnBlockedClause?.(clean, decision.blockedReason);
      return { emitted: false };
    }
    const verifiedText = decision.text.trim();
    const spoken = this.activeTransformText ? this.activeTransformText(verifiedText) : verifiedText;
    if (!spoken.trim()) return { emitted: false };
    this.verifiedIncrementalChunksEmitted += 1;
    this.incrementalDeltasFed += 1;
    if (this.activeDeliverVerifiedClause) {
      this.activeDeliverVerifiedClause(spoken, this.activeVerifiedTurnId ?? this.currentReplyTurnId ?? "turn");
    } else {
      this.activeTokenQueue?.push(`${spoken} `);
    }
    this.activeOnVerifiedClause?.(verifiedText);
    return { emitted: true };
  }

  /**
   * Feeds a raw LLM token delta into the verified incremental speech queue.
   * What is not to be said is taken out first (settledReply.ts). Safe non-claim sub-sentence
   * clauses then emit incrementally after passing `verifyClause`; potential action/factual claim
   * clauses are held until complete and verified before speaking.
   */
  pushVerifiedIncrementalDelta(delta: string): VerifiedClauseCounts {
    if (!this.hasActiveVerifiedIncrementalStream() || !delta) {
      return { queuedClauses: 0, blockedClauses: 0 };
    }
    return this.takeVerifiedStretches(this.verifiedReply.push(delta));
  }

  private takeVerifiedStretches(stretches: readonly SettledStretch[]): VerifiedClauseCounts {
    let queuedClauses = 0;
    let blockedClauses = 0;
    for (const { raw, text } of stretches) {
      this.verifiedClauseBuffer += text;
      const counts = this.cutVerifiedClauses();
      queuedClauses += counts.queuedClauses;
      blockedClauses += counts.blockedClauses;
      // What is said is shown to the barrier clause by clause; what is taken out, here. Nothing is
      // said after a tool call before its policy decision.
      if (raw !== text && raw !== "" && this.isHeldByToolBarrier(raw, true)) {
        this.verifiedClauseBuffer = "";
        blockedClauses += 1;
      }
    }
    return { queuedClauses, blockedClauses };
  }

  private cutVerifiedClauses(): VerifiedClauseCounts {
    let queuedClauses = 0;
    let blockedClauses = 0;

    // Strip fenced markdown code blocks cleanly without speaking code aloud (Speaker's
    // `noteReplyText` already tracks code blocks for `writtenLineDue()`).
    while (this.verifiedClauseBuffer.includes("```")) {
      const fenceIdx = this.verifiedClauseBuffer.indexOf("```");
      if (!this.insideMarkdownFence) {
        const proseBefore = this.verifiedClauseBuffer.slice(0, fenceIdx);
        if (proseBefore.trim()) {
          const res = this.dispatchVerifiedSegment(proseBefore);
          if (res.emitted) queuedClauses += 1;
          else blockedClauses += 1;
        }
        this.verifiedClauseBuffer = this.verifiedClauseBuffer.slice(fenceIdx + 3);
        this.insideMarkdownFence = true;
      } else {
        this.verifiedClauseBuffer = this.verifiedClauseBuffer.slice(fenceIdx + 3);
        this.insideMarkdownFence = false;
      }
    }
    if (this.insideMarkdownFence) {
      // Wait for closing fence without speaking code contents.
      this.verifiedClauseBuffer = "";
      return { queuedClauses, blockedClauses };
    }

    while (
      this.verifiedClauseBuffer.length > 0 &&
      (this.activeTokenQueue !== null || this.activeDeliverVerifiedClause !== null)
    ) {
      // Hold trailing 1-2 backticks in case a ``` fence is split across streaming deltas.
      if (this.verifiedClauseBuffer.endsWith("`")) {
        break;
      }
      const sentenceEnd = findCompleteSentenceEndIndex(this.verifiedClauseBuffer);
      if (sentenceEnd > 0) {
        const segment = this.verifiedClauseBuffer.slice(0, sentenceEnd);
        this.verifiedClauseBuffer = this.verifiedClauseBuffer.slice(sentenceEnd);
        const res = this.dispatchVerifiedSegment(segment);
        if (res.emitted) queuedClauses += 1;
        else if (segment.trim()) blockedClauses += 1;
        continue;
      }

      if (shouldHoldIncrementalClauseForVerification(this.verifiedClauseBuffer)) {
        break;
      }

      const clauseSplit = findVerifiedClausePunctuationSplitIndex(this.verifiedClauseBuffer);
      if (clauseSplit > 0 && clauseSplit <= this.verifiedClauseBuffer.length) {
        const clause = this.verifiedClauseBuffer.slice(0, clauseSplit);
        if (!shouldHoldIncrementalClauseForVerification(clause)) {
          this.verifiedClauseBuffer = this.verifiedClauseBuffer.slice(clauseSplit);
          const res = this.dispatchVerifiedSegment(clause);
          if (res.emitted) queuedClauses += 1;
          else if (clause.trim()) blockedClauses += 1;
          continue;
        }
      }
      break;
    }

    return { queuedClauses, blockedClauses };
  }

  /** Verifies and flushes any held tail buffer, then cleanly closes the live incremental stream. */
  flushVerifiedIncrementalStream(): Promise<DuplexTurnExecutionResult | null> {
    if (this.hasActiveVerifiedIncrementalStream()) {
      this.takeVerifiedStretches(this.verifiedReply.end());
    }
    if (
      !this.insideMarkdownFence &&
      this.verifiedClauseBuffer.trim() &&
      this.activeClauseVerifier &&
      (this.activeTokenQueue !== null || this.activeDeliverVerifiedClause !== null)
    ) {
      const tail = this.verifiedClauseBuffer;
      this.verifiedClauseBuffer = "";
      this.dispatchVerifiedSegment(tail);
    } else {
      this.verifiedClauseBuffer = "";
    }
    this.activeClauseVerifier = null;
    this.activeDeliverVerifiedClause = null;
    this.activeVerifiedTurnId = null;
    this.activeTransformText = null;
    this.activeOnVerifiedClause = null;
    this.activeOnBlockedClause = null;
    this.insideMarkdownFence = false;
    return this.endLiveTokenStream();
  }

  /** Feeds a single token delta into the active incremental duplex stream (routing through verification whenever attached). */
  pushTokenDelta(delta: string): boolean {
    if ((!this.activeTokenQueue && !this.activeDeliverVerifiedClause) || !delta) return false;
    if (this.activeClauseVerifier) {
      this.pushVerifiedIncrementalDelta(delta);
      return true;
    }
    this.incrementalDeltasFed += 1;
    this.activeTokenQueue?.push(delta);
    return true;
  }

  /** Closes the active incremental token delta stream so the final trailing clause flushes. */
  endLiveTokenStream(): Promise<DuplexTurnExecutionResult | null> {
    const queue = this.activeTokenQueue;
    const promise = this.activeTokenStreamPromise;
    this.activeTokenQueue = null;
    this.activeClauseVerifier = null;
    this.activeDeliverVerifiedClause = null;
    this.activeVerifiedTurnId = null;
    this.activeTransformText = null;
    this.activeOnVerifiedClause = null;
    this.activeOnBlockedClause = null;
    this.verifiedReply.reset();
    this.verifiedClauseBuffer = "";
    this.insideMarkdownFence = false;
    queue?.close();
    return promise ? promise.catch(() => null) : Promise.resolve(null);
  }

  getIncrementalStreamingTelemetry(): {
    readonly liveTokenStreamingTurns: number;
    readonly incrementalDeltasFed: number;
    readonly verifiedIncrementalChunksEmitted: number;
    readonly unverifiedIncrementalChunksBlocked: number;
  } {
    return {
      liveTokenStreamingTurns: this.liveTokenStreamingTurns,
      incrementalDeltasFed: this.incrementalDeltasFed,
      verifiedIncrementalChunksEmitted: this.verifiedIncrementalChunksEmitted,
      unverifiedIncrementalChunksBlocked: this.unverifiedIncrementalChunksBlocked,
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

  /**
   * Feeds an ambient/media/non-owner audio transcript into `ThinkerTalkerDuplexCoordinator`'s
   * discrete intake lane so `AMBIENT_AUDIO_UNTRUSTED` is stamped into `ShadowIfc` and blocks
   * any downstream tool escalation or `MCP10`/`TAP` bypass.
   */
  recordDesktopAmbientTranscript(
    text: string,
    hints: {
      readonly source?: "ambient" | "mic-wake" | "mic-ptt" | "remote-opus";
      readonly speakerPlaybackDetected?: boolean;
      readonly mediaPlaybackActive?: boolean;
      readonly speakerVerified?: boolean;
    } = {},
    turnId?: string,
  ): DiscreteAudioIntakeRecord | null {
    const clean = text.trim();
    if (!clean) return null;
    return this.opts.getCoordinator().ingestDiscreteTranscript(
      clean,
      {
        source: hints.source ?? "ambient",
        speakerVerified: hints.speakerVerified ?? false,
        speakerPlaybackDetected: hints.speakerPlaybackDetected ?? true,
        mediaPlaybackActive: hints.mediaPlaybackActive ?? true,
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
      const failures: unknown[] = [];
      let sampleRate = 24_000;

      this.synthesisGeneration += 1;
      this.activeSyntheses += 1;
      const execPromise = coordinator.streamThinkerToTalker({
        turnId: duplexTurnId,
        tokenStream: [sentence],
        context: HEARD_WHOLE,
        language,
        suppressDefaultPlaybackCallback: true,
        onPcmChunk: (chunk) => {
          sampleRate = chunk.sampleRate;
          pieces.push(chunk.samples);
        },
        onVoiceError: (error) => failures.push(error),
      });
      this.inFlightPromises.add(execPromise);
      try {
        const res = await execPromise;
        this.recordCompletedClause(res);
        if (res.aborted) {
          return { samples: new Float32Array(0), sampleRate };
        }
        // The voice's own failure goes to `Speaker` as it is, which tells it or asks for the
        // missing model. The voice has tried as often as it wants to: it is not asked again.
        if (failures.length > 0) throw failures[0];
        if (pieces.length === 0) {
          // No sound came of it, though there was something to say. What it is, was decided there:
          // the sentence itself may hold what is nobody's to hear.
          if (!res.ok && res.spokenText) return base.synthesize(res.spokenText, language);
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
      context?: SpeechContext,
    ): AsyncIterable<SpokenAudioStreamChunk> => {
      const streamImpl = async function* (
        self: DesktopDuplexSpeechChannel,
      ): AsyncIterable<SpokenAudioStreamChunk> {
        if (!self.shouldRouteThroughDuplex(base)) {
          if (base.synthesizeStream) {
            yield* base.synthesizeStream(sentence, language, prosody, context);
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
        const failures: unknown[] = [];

        self.synthesisGeneration += 1;
        self.activeSyntheses += 1;
        const execPromise = coordinator
          .streamThinkerToTalker({
            turnId: duplexTurnId,
            tokenStream: [sentence],
            context: context ?? {},
            language,
            suppressDefaultPlaybackCallback: true,
            onPcmChunk: (ev) => queue.push(ev),
            onVoiceError: (error) => failures.push(error),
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
              ...(chunk.cues ? { cues: chunk.cues } : {}),
            };
          }
          const res = await execPromise;
          // As above: told as it is, and the voice is not asked again.
          if (failures.length > 0 && !res.aborted) throw failures[0];
          if (emitted === 0 && !res.aborted && !res.ok && res.spokenText && base.synthesizeStream) {
            yield* base.synthesizeStream(res.spokenText, language, prosody, context);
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
      readsOnlyLatin: (language) => base.readsOnlyLatin?.(language) === true,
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
            synthesizeStream: (sentence, language, prosody, context) =>
              runDuplexStream(sentence, language, prosody, context),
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
