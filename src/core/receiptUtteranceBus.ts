import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  enforceOutcomeSpeechHonesty,
  OutcomeLedger,
  type ToolOutcomeRecord,
} from "./characterState.ts";
import {
  AI_CHAPERONE_MAX_MIRROR_GAIN,
  evaluateAiChaperoneReply,
  type AiChaperoneEvaluation,
} from "./evidenceStancePolicy.ts";
import {
  buildToolReceiptsFromCalls,
  CpuSpanVerifier,
  type ReceiptActionKind,
  type VerifiedToolReceipt,
} from "./runtimeTruth.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  SENTINEL_REFLEX_BUDGET_MS,
  Tier1SentinelPlane,
  type AudioScrubReceipt,
  type ReflexiveAbortReceipt,
} from "./sentinelPlane.ts";
import type { TracedCall } from "./trace.ts";

/**
 * Phase v5.2 Track 1 — `ReceiptBoundUtteranceBus` (`src/core/receiptUtteranceBus.ts`).
 *
 * Bridges System-2 Reasoner tool execution receipts to System-1 Read-Only Talker (`tools: []`)
 * speech chunks under strict truth, latency, AV-sync, and reflexive barge-in guarantees:
 * 1. **Receipt-Bound Completion Gating:** Every spoken completion claim emitted to TTS/UI
 *    MUST match a verified `ToolExecutionReceipt` via BOTH `src/core/runtimeTruth.ts`
 *    (`CpuSpanVerifier` clause verification) AND `OutcomeLedger` honesty checks so `0 of N`
 *    unreceipted completion assertions reach audio/UI.
 * 2. **Instant Reflexive Barge-In (`SentinelPlane`):** Synchronously aborts active speech,
 *    drops queued chunks, invokes `Tier1SentinelPlane.triggerReflexiveAbort()` +
 *    `scrubAudioRingBuffer()` (0 residual non-zero PCM bytes, `< 100 ms`).
 * 3. **AI Chaperone & Prosody Mirroring:** Runs `evaluateAiChaperoneReply()` on every spoken
 *    chunk with hard `mirrorGain <= 0.35` clamping (`0` dark patterns emitted).
 * 4. **Live Telemetry:** Measures mouth-to-ear latency (P50/P95) and audio-vs-viseme/gesture
 *    AV sync skew (`|Δ_AV| <= 30 ms`).
 */

export const UTTERANCE_BUS_MAX_AV_SYNC_SKEW_MS = 30 as const;
export const UTTERANCE_BUS_MOUTH_TO_EAR_TARGET_MS = 210 as const;

export interface ToolExecutionReceipt {
  readonly receiptId: string;
  readonly turnId: string;
  readonly sessionId: string;
  readonly tool: string;
  readonly outcome: "verified" | "failed" | "dry_run" | "unverified";
  readonly receiptHashSha256: string;
  readonly recordedAtMs: number;
  readonly evidenceSummary: string;
  readonly actionKinds: readonly ReceiptActionKind[];
  readonly targets: readonly string[];
  readonly verifiedToolReceipt: VerifiedToolReceipt;
  readonly outcomeRecord?: ToolOutcomeRecord;
}

export interface UtteranceChunkInput {
  readonly turnId: string;
  readonly chunkId?: string;
  readonly text: string;
  readonly isBackchannel?: boolean;
  /** Optional explicit receipt IDs cited by this spoken chunk (verified fail-closed). */
  readonly claimedReceiptIds?: readonly string[];
  /** Optional monotonic clock timestamp (ms) when user speech ended (for first-audible latency). */
  readonly speechInputEndedAtMs?: number;
  /** Optional monotonic clock timestamp (ms) when endpointing committed the user turn. */
  readonly turnCommittedAtMs?: number;
  /** Optional monotonic clock timestamp (ms) when the first LLM token arrived for this turn. */
  readonly firstLlmTokenAtMs?: number;
  /** Optional monotonic clock timestamp (ms) when truth/receipt verification released this text. */
  readonly verificationReleasedAtMs?: number;
  /** Optional monotonic clock timestamp (ms) when verified text was dispatched to TTS (distinct from audio onset!). */
  readonly textDispatchedAtMs?: number;
  /**
   * Optional monotonic clock timestamp (ms) when the first audible PCM frame actually began playback.
   * NEVER pass a pre-TTS dispatch timestamp here; leave unset on `emitChunk()` and invoke
   * `recordFirstAudioOut(turnId, actualAudioOutMs)` from the real TTS audio-onset callback!
   */
  readonly firstAudioOutAtMs?: number;
  /** Optional scheduled audio playback timestamp (ms) for AV sync verification. */
  readonly audioScheduledAtMs?: number;
  /** Optional paired viseme / facial blendshape timestamp (ms). */
  readonly visemeFrameAtMs?: number;
  /** Optional paired co-speech gesture frame timestamp (ms). */
  readonly gestureFrameAtMs?: number;
  /** Optional live PCM buffer attached to this chunk so barge-in scrubs it in RAM. */
  readonly pcmChunk?: Uint8Array | Int16Array | Float32Array;
  /** Optional prosody/affect mirror gain request (strictly clamped to `<= 0.35`). */
  readonly requestedMirrorGain?: unknown;
}

/** Explicit per-turn latency milestones separating text verification/dispatch from real first-audible audio onset. */
export interface TurnLatencyMilestones {
  readonly turnId: string;
  readonly speechInputEndedAtMs: number | null;
  readonly turnCommittedAtMs: number | null;
  readonly firstLlmTokenAtMs: number | null;
  readonly verificationReleasedAtMs: number | null;
  readonly textDispatchedAtMs: number | null;
  /** Monotonic timestamp (ms) when the first non-silent PCM frame began audible playback; `null` until real audio plays. */
  readonly firstAudioOutAtMs: number | null;
  /** `textDispatchedAtMs - speechInputEndedAtMs` (text pipeline only; NOT first audible response). */
  readonly textDispatchLatencyMs: number | null;
  /** `firstAudioOutAtMs - speechInputEndedAtMs` (`null` if muted, silent, failed, or aborted before first audio). */
  readonly firstAudibleLatencyMs: number | null;
  readonly abortedBeforeFirstAudio: boolean;
  readonly muted: boolean;
  readonly hasFirstAudioOut: boolean;
}

export interface TurnLatencyMilestonePatch {
  readonly speechInputEndedAtMs?: number;
  readonly turnCommittedAtMs?: number;
  readonly firstLlmTokenAtMs?: number;
  readonly verificationReleasedAtMs?: number;
  readonly textDispatchedAtMs?: number;
  readonly muted?: boolean;
}

export interface FirstAudioOutMeta {
  readonly chunkId?: number;
  readonly sampleRate?: number;
  readonly sampleCount?: number;
  readonly leadingSilenceMs?: number;
  readonly hasAudibleAudio?: boolean;
  readonly source?: "first_audio_frame" | "playback_start_ack" | "pcm_synthesized";
}

export interface UtteranceEmissionDecision {
  readonly emitted: boolean;
  readonly guarded: boolean;
  readonly aborted: boolean;
  readonly turnId: string;
  readonly chunkId: string;
  readonly text: string;
  readonly originalText: string;
  readonly matchedReceiptIds: readonly string[];
  readonly unreceiptedClaimsBlocked: number;
  readonly chaperoneBlocked: boolean;
  readonly mirrorGainApplied: number;
  /** Monotonic timestamp (ms) when verified text was dispatched to TTS; `null` when blocked/aborted. */
  readonly textDispatchedAtMs: number | null;
  /** `textDispatchedAtMs - speechInputEndedAtMs` (text dispatch only); `null` when unavailable. */
  readonly textDispatchLatencyMs: number | null;
  /** Real first-audible audio onset timestamp (`null` until actual audio plays via `recordFirstAudioOut`). */
  readonly firstAudioOutAtMs: number | null;
  /** Real first-audible latency `firstAudioOutAtMs - speechInputEndedAtMs` (`null` until real audio plays). */
  readonly firstAudibleLatencyMs: number | null;
  /** Backwards-compatible alias for `firstAudibleLatencyMs` (`null` until real audio plays!). */
  readonly mouthToEarMs: number | null;
  readonly avSyncSkewMs: number | null;
  readonly avSyncWithinBudget: boolean;
  readonly reason: string;
}

export interface UtteranceBusBargeInResult {
  readonly aborted: boolean;
  readonly turnId: string | null;
  readonly reason: string;
  readonly latencyMs: number;
  readonly within100MsBudget: boolean;
  readonly droppedQueuedChunks: number;
  readonly sentinelAbortReceipt: ReflexiveAbortReceipt;
  readonly audioScrubReceipt: AudioScrubReceipt;
}

export interface UtteranceBusMetrics {
  readonly totalChunksSubmitted: number;
  readonly totalChunksEmitted: number;
  readonly totalUnreceiptedBlocked: number;
  readonly totalChaperoneBlocked: number;
  readonly totalBargeInAttempts: number;
  readonly totalBargeInSuccesses: number;
  readonly bargeInSuccessRate: number;
  readonly mouthToEarCount: number;
  readonly mouthToEarP50Ms: number | null;
  readonly mouthToEarP95Ms: number | null;
  readonly mouthToEarMaxMs: number | null;
  /** Explicit alias for `mouthToEarCount` counting ONLY turns whose real audible audio started. */
  readonly firstAudibleCount: number;
  readonly firstAudibleP50Ms: number | null;
  readonly firstAudibleP95Ms: number | null;
  readonly firstAudibleMaxMs: number | null;
  /** Separate text-dispatch metrics (never mixed into first-audible audio onset stats). */
  readonly textDispatchCount: number;
  readonly textDispatchP50Ms: number | null;
  readonly textDispatchP95Ms: number | null;
  readonly preAudioBargeInCount: number;
  readonly avSyncSamples: number;
  readonly maxAbsAvSyncSkewMs: number | null;
  readonly avSyncWithinBudgetCount: number;
  readonly avSyncPassRate: number;
  readonly maxMirrorGainApplied: number;
}

/** High-level live telemetry view exposed by `ReceiptBoundUtteranceBus`, `VoiceController`, and daemon voice handlers. */
export interface UtteranceBusTelemetrySnapshot {
  readonly submissions: number;
  readonly emissions: number;
  readonly blockedUnreceipted: number;
  readonly blockedChaperone: number;
  readonly bargeIns: number;
  readonly bargeInSuccesses: number;
  readonly bargeInSuccessRate: number;
  readonly latencySamples: number;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly maxLatencyMs: number | null;
  readonly lastLatencyMs: number | null;
  readonly latencyMs: number | null;
  readonly firstAudibleSamples: number;
  readonly firstAudibleP50Ms: number | null;
  readonly firstAudibleP95Ms: number | null;
  readonly lastFirstAudibleLatencyMs: number | null;
  readonly textDispatchSamples: number;
  readonly textDispatchP50Ms: number | null;
  readonly textDispatchP95Ms: number | null;
  readonly lastTextDispatchLatencyMs: number | null;
  readonly preAudioBargeIns: number;
  readonly metrics: UtteranceBusMetrics;
}

/** Wraps an already-hashed `VerifiedToolReceipt` (e.g. from Brain `tool-receipts`) for `registerReceipt()`. */
export function buildToolExecutionReceiptFromVerified(params: {
  readonly turnId: string;
  readonly sessionId: string;
  readonly verified: VerifiedToolReceipt;
  readonly recordedAtMs?: number;
}): ToolExecutionReceipt {
  const v = params.verified;
  return Object.freeze({
    receiptId: v.receiptId,
    turnId: params.turnId,
    sessionId: params.sessionId,
    tool: v.tool,
    outcome: v.postConditionStatus,
    receiptHashSha256: v.receiptHashSha256,
    recordedAtMs: params.recordedAtMs ?? performance.now(),
    evidenceSummary: v.stateDiffSummary,
    actionKinds: Object.freeze([...(v.actionKinds ?? [])]),
    targets: Object.freeze([...(v.targets ?? [])]),
    verifiedToolReceipt: v,
  });
}

export interface ReceiptBoundUtteranceBusOptions {
  /** Shared Tier-1 0-VRAM SentinelPlane for reflexive abort + PCM ring zeroization. */
  readonly sentinelPlane?: Tier1SentinelPlane;
  /** Policy when an unreceipted completion claim is detected (`"rewrite"` default, or `"block"`). */
  readonly unreceiptedPolicy?: "rewrite" | "block";
  /** Optional hook invoked immediately when a barge-in cuts audio playback. */
  readonly onStopAudioOutput?: (reason: string, turnId: string | null) => void;
  /** Optional sink notified on every emitted speech chunk. */
  readonly onEmitChunk?: (decision: UtteranceEmissionDecision) => void;
  /** Optional monotonic clock override for deterministic tests. */
  readonly nowMs?: () => number;
}

/** Computes exact linear-interpolated percentile (`p` in `[0, 100]`) over numeric samples. */
export function computeLatencyPercentile(samples: readonly number[], percentile: number): number | null {
  const finite = samples.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (finite.length === 0) return null;
  const p = Math.max(0, Math.min(100, percentile));
  const idx = (p / 100) * (finite.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const vLo = finite[lo] ?? 0;
  const vHi = finite[hi] ?? vLo;
  const val = lo === hi ? vLo : vLo + (vHi - vLo) * (idx - lo);
  return Number(val.toFixed(3));
}

const NEGATED_OR_QUESTION_CLAUSE_RE =
  /\b(?:haven['’]t|hasn['’]t|didn['’]t|did\s+not|have\s+not|has\s+not|not\s+yet|never|cannot\s+confirm|can['’]t\s+confirm|no\s+tool|without|before|want\s+me\s+to|should\s+i|shall\s+i|would\s+you\s+like\s+me\s+to|can\s+i|ready\s+to|checking|looking\s+into|verifying)\b|\?\s*$/i;

const EXTENDED_COMPLETION_VERB_RE = new RegExp(
  [
    // Explicit 1st/3rd person completion verbs (broad coverage beyond basic verbs)
    String.raw`\b(?:i(?:'ve|'m|\s+have)?|astra(?:\s+navi)?(?:\s+has)?|ai-?chan(?:\s+has)?|she(?:'s|\s+has)?|we(?:'ve|\s+have)?)\s+(?:(?:just|already|now|successfully|officially|gone\s+ahead\s+and)\s+)*(?:sent|emailed|messaged|texted|deployed|published|posted|deleted|removed|wiped|merged|submitted|executed|ran|saved|wrote|written|updated|created|modified|pushed|committed|restarted|reloaded|started|stopped|killed|installed|uninstalled|transferred|archived|booked|scheduled|cleared|uploaded|downloaded|synced|backed\s+up|notified|pinged|filed|closed|granted|revoked|fixed|patched|finished\s+running)\b`,
    // Passive / object-subject completion assertions
    String.raw`\b(?:it(?:'s|\s+is|\s+was|\s+has\s+been)|(?:the|your|that|this)\s+[a-z0-9_.-]+(?:\s+[a-z0-9_.-]+){0,2}\s+(?:is|was|has\s+been|are|were)(?:\s+now|\s+already|\s+successfully)?)\s+(?:sent|emailed|messaged|deployed|published|posted|deleted|removed|wiped|merged|submitted|executed|saved|written|updated|created|modified|pushed|committed|restarted|reloaded|stopped|killed|installed|transferred|archived|booked|scheduled|cleared|uploaded|synced|backed\s+up|closed|revoked|fixed|patched)\b`,
    // Subject-agnostic / bare completion lead-ins
    String.raw`(?:^|[.!?;\n]\s*)(?:(?:done|all\s+set|all\s+done|finished|completed)\s*[-—:,]\s*)?(?:(?:just|already|now|successfully)\s+)*(?:all\s+sent|sent\s+the|emailed\s+|deleted\s+the|removed\s+the|deployed\s+|merged\s+the|saved\s+the|updated\s+the|restarted\s+|pushed\s+the|committed\s+the|installed\s+|transferred\s+|scheduled\s+|backed\s+up|wiped\s+the|all\s+\d*\s*tests?\s+passed|build\s+succeeded)\b`,
  ].join("|"),
  "i",
);

const INLINE_RECEIPT_TOKEN_RE = /\b(?:rcpt_[a-z0-9_-]{3,48}|sha256:[0-9a-f]{8,64})\b/gi;

function hasSupplementalAffirmativeCompletionClaim(text: string): boolean {
  const clean = text.trim();
  if (!clean) return false;
  const clauses = clean.split(/(?<=[.!?\n;])\s+|\s+—\s+/);
  for (const clause of clauses) {
    const c = clause.trim();
    if (!c) continue;
    if (NEGATED_OR_QUESTION_CLAUSE_RE.test(c)) continue;
    if (EXTENDED_COMPLETION_VERB_RE.test(c)) return true;
  }
  return false;
}

function constantTimeSha256Equals(a: string, b: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(a) || !/^[0-9a-f]{64}$/i.test(b)) return false;
  const bufA = Buffer.from(a.toLowerCase(), "hex");
  const bufB = Buffer.from(b.toLowerCase(), "hex");
  return bufA.length === 32 && bufB.length === 32 && timingSafeEqual(bufA, bufB);
}

function verifyReceiptIntegrity(receipt: ToolExecutionReceipt): boolean {
  if (!receipt || receipt.outcome !== "verified") return false;
  const v = receipt.verifiedToolReceipt;
  if (!v || v.postConditionStatus !== "verified" || v.callOutcome !== "done" || v.dryRun === true) {
    return false;
  }
  const { receiptHashSha256: recordedHash, ...base } = v;
  const expectedHash = createHash("sha256").update(JSON.stringify(base)).digest("hex");
  return (
    constantTimeSha256Equals(recordedHash, expectedHash) &&
    constantTimeSha256Equals(receipt.receiptHashSha256, expectedHash)
  );
}

function pcmChunkHasAudibleSignal(chunk: Uint8Array | Int16Array | Float32Array): boolean {
  if (chunk.length === 0) return false;
  if (chunk instanceof Float32Array) {
    for (let i = 0; i < chunk.length; i += 1) {
      const v = chunk[i];
      if (v !== undefined && Number.isFinite(v) && Math.abs(v) >= 1e-4) return true;
    }
    return false;
  }
  for (let i = 0; i < chunk.length; i += 1) {
    if ((chunk[i] ?? 0) !== 0) return true;
  }
  return false;
}

const MAX_RETAINED_TURNS = 64;
const MAX_METRIC_SAMPLES = 2_048;

interface TurnBusState {
  readonly turnId: string;
  readonly receipts: ToolExecutionReceipt[];
  readonly receiptById: Map<string, ToolExecutionReceipt>;
  readonly receiptByHash: Map<string, ToolExecutionReceipt>;
  readonly ledger: OutcomeLedger;
  readonly queuedChunks: UtteranceChunkInput[];
  aborted: boolean;
  abortGeneration: number;
  muted: boolean;
  emittedChunkCount: number;
  speechInputEndedAtMs: number | null;
  turnCommittedAtMs: number | null;
  firstLlmTokenAtMs: number | null;
  verificationReleasedAtMs: number | null;
  textDispatchedAtMs: number | null;
  textDispatchSampleRecorded: boolean;
  firstAudioOutAtMs: number | null;
  firstAudioOutSource: FirstAudioOutMeta["source"] | null;
  abortedBeforeFirstAudio: boolean;
}

/**
 * Receipt-Bound Streaming Utterance Bus connecting System-2 verified tool receipts to
 * System-1 read-only spoken output (`tools: []`), SentinelPlane barge-in, AI Chaperone,
 * and AV-sync/latency telemetry.
 */
export class ReceiptBoundUtteranceBus {
  readonly sentinel: Tier1SentinelPlane;
  private readonly verifier = new CpuSpanVerifier({ language: "en" });
  private readonly unreceiptedPolicy: "rewrite" | "block";
  private readonly onStopAudioOutput?: (reason: string, turnId: string | null) => void;
  private readonly onEmitChunk?: (decision: UtteranceEmissionDecision) => void;
  private readonly nowMs: () => number;
  private readonly turns = new Map<string, TurnBusState>();
  private activeTurnId: string | null = null;
  private pausingBargeIn = false;
  private readonly sentinelHookId: string;

  private totalChunksSubmitted = 0;
  private totalChunksEmitted = 0;
  private totalUnreceiptedBlocked = 0;
  private totalChaperoneBlocked = 0;
  private totalBargeInAttempts = 0;
  private totalBargeInSuccesses = 0;
  private readonly mouthToEarSamplesMs: number[] = [];
  private readonly mouthToEarSampleTurnIds: string[] = [];
  private lastMouthToEarMs: number | null = null;
  private readonly textDispatchSamplesMs: number[] = [];
  private lastTextDispatchMs: number | null = null;
  private preAudioBargeInCount = 0;
  private readonly avSyncAbsSkewSamplesMs: number[] = [];
  private avSyncWithinBudgetCount = 0;
  private maxMirrorGainApplied = 0;

  constructor(options: ReceiptBoundUtteranceBusOptions = {}) {
    this.sentinel = options.sentinelPlane ?? new Tier1SentinelPlane();
    this.unreceiptedPolicy = options.unreceiptedPolicy ?? "rewrite";
    this.onStopAudioOutput = options.onStopAudioOutput;
    this.onEmitChunk = options.onEmitChunk;
    this.nowMs = options.nowMs ?? (() => performance.now());
    this.sentinelHookId = `utterance-bus-${randomUUID().slice(0, 8)}`;

    this.sentinel.registerAbortHook(this.sentinelHookId, (reason, generation) => {
      const targetTurn = this.activeTurnId;
      if (targetTurn) {
        const st = this.turns.get(targetTurn);
        if (st) {
          if (!this.pausingBargeIn) {
            if (!st.aborted && st.firstAudioOutAtMs === null) {
              st.abortedBeforeFirstAudio = true;
              this.preAudioBargeInCount += 1;
            }
            st.aborted = true;
            st.abortGeneration = generation;
          }
          st.queuedChunks.length = 0;
        }
      }
      this.onStopAudioOutput?.(reason, targetTurn);
    });
  }

  /** Opens/resets a turn on the utterance bus with optional initial latency milestones. */
  beginTurn(turnId: string, milestones?: TurnLatencyMilestonePatch): void {
    const clean = turnId.trim() || `turn-${randomUUID().slice(0, 8)}`;
    this.activeTurnId = clean;
    const st: TurnBusState = {
      turnId: clean,
      receipts: [],
      receiptById: new Map(),
      receiptByHash: new Map(),
      ledger: new OutcomeLedger(),
      queuedChunks: [],
      aborted: false,
      abortGeneration: 0,
      muted: milestones?.muted === true,
      emittedChunkCount: 0,
      speechInputEndedAtMs: this.finiteOrNull(milestones?.speechInputEndedAtMs),
      turnCommittedAtMs: this.finiteOrNull(milestones?.turnCommittedAtMs),
      firstLlmTokenAtMs: this.finiteOrNull(milestones?.firstLlmTokenAtMs),
      verificationReleasedAtMs: this.finiteOrNull(milestones?.verificationReleasedAtMs),
      textDispatchedAtMs: this.finiteOrNull(milestones?.textDispatchedAtMs),
      textDispatchSampleRecorded: false,
      firstAudioOutAtMs: null,
      firstAudioOutSource: null,
      abortedBeforeFirstAudio: false,
    };
    this.recordTextDispatchSampleIfReady(st);
    this.turns.set(clean, st);
    this.pruneOldTurns();
  }

  /** Records or updates non-audio pipeline latency milestones for `turnId` (first-write-wins per milestone). */
  recordTurnMilestone(
    turnId: string,
    patch: TurnLatencyMilestonePatch,
  ): TurnLatencyMilestones | null {
    const clean = turnId.trim();
    if (!clean) return null;
    const st = this.ensureTurn(clean);
    if (patch.muted === true) {
      st.muted = true;
    }
    if (st.speechInputEndedAtMs === null) {
      const v = this.finiteOrNull(patch.speechInputEndedAtMs);
      if (v !== null) st.speechInputEndedAtMs = v;
    }
    if (st.turnCommittedAtMs === null) {
      const v = this.finiteOrNull(patch.turnCommittedAtMs);
      if (v !== null) st.turnCommittedAtMs = v;
    }
    if (st.firstLlmTokenAtMs === null) {
      const v = this.finiteOrNull(patch.firstLlmTokenAtMs);
      if (v !== null) st.firstLlmTokenAtMs = v;
    }
    if (st.verificationReleasedAtMs === null) {
      const v = this.finiteOrNull(patch.verificationReleasedAtMs);
      if (v !== null) st.verificationReleasedAtMs = v;
    }
    if (st.textDispatchedAtMs === null) {
      const v = this.finiteOrNull(patch.textDispatchedAtMs);
      if (v !== null) st.textDispatchedAtMs = v;
    }
    this.recordTextDispatchSampleIfReady(st);
    return this.snapshotTurnMilestones(st);
  }

  /** Marks `turnId` muted so no first-audible-audio timestamp can ever be recorded for it. */
  markTurnMuted(turnId: string): void {
    const clean = turnId.trim();
    if (!clean) return;
    const st = this.turns.get(clean);
    if (st) {
      st.muted = true;
    }
  }

  /**
   * Records the REAL monotonic timestamp when the first non-silent audible PCM frame began
   * playback for `turnId`. Strictly refuses muted, silent, unemitted, or pre-audio-aborted turns
   * so `firstAudioOutAtMs` remains `null` whenever no audible audio actually played.
   */
  recordFirstAudioOut(
    turnId: string,
    actualAudioOutMs?: number,
    meta?: FirstAudioOutMeta,
  ): TurnLatencyMilestones | null {
    const clean = turnId.trim();
    if (!clean) return null;
    const st = this.turns.get(clean);
    if (!st) return null;
    if (st.aborted || st.muted || (st.emittedChunkCount === 0 && st.textDispatchedAtMs === null)) {
      return null;
    }
    if (meta?.hasAudibleAudio === false) {
      return null;
    }
    if (meta?.sampleCount !== undefined && (!Number.isFinite(meta.sampleCount) || meta.sampleCount <= 0)) {
      return null;
    }
    const ts = this.finiteOrNull(actualAudioOutMs ?? this.nowMs());
    if (ts === null || ts < 0) return null;
    const source: FirstAudioOutMeta["source"] = meta?.source ?? "first_audio_frame";

    // First-audible onset is recorded once per spoken turn; never double-count subsequent chunks.
    // A real renderer `playback_start_ack` may refine an earlier `first_audio_frame` in-place
    // (preserving exact 1-per-turn sample counts while tightening to true playback start).
    if (st.firstAudioOutAtMs !== null) {
      if (source === "playback_start_ack" && st.firstAudioOutSource !== "playback_start_ack") {
        const refinedTs = Math.max(st.firstAudioOutAtMs, ts);
        st.firstAudioOutAtMs = refinedTs;
        st.firstAudioOutSource = "playback_start_ack";
        if (st.speechInputEndedAtMs !== null) {
          const refinedLatencyMs = Number(Math.max(0, refinedTs - st.speechInputEndedAtMs).toFixed(3));
          for (let i = this.mouthToEarSampleTurnIds.length - 1; i >= 0; i -= 1) {
            if (this.mouthToEarSampleTurnIds[i] === st.turnId) {
              this.mouthToEarSamplesMs[i] = refinedLatencyMs;
              if (i === this.mouthToEarSamplesMs.length - 1) {
                this.lastMouthToEarMs = refinedLatencyMs;
              }
              break;
            }
          }
        }
      }
      return this.snapshotTurnMilestones(st);
    }

    st.firstAudioOutAtMs = ts;
    st.firstAudioOutSource = source;
    if (st.speechInputEndedAtMs !== null) {
      const firstAudibleLatencyMs = Number(Math.max(0, ts - st.speechInputEndedAtMs).toFixed(3));
      this.mouthToEarSamplesMs.push(firstAudibleLatencyMs);
      this.mouthToEarSampleTurnIds.push(st.turnId);
      if (this.mouthToEarSamplesMs.length > MAX_METRIC_SAMPLES) {
        this.mouthToEarSamplesMs.shift();
        this.mouthToEarSampleTurnIds.shift();
      }
      this.lastMouthToEarMs = firstAudibleLatencyMs;
    }
    return this.snapshotTurnMilestones(st);
  }

  /** Returns the full per-turn latency milestone breakdown for `turnId`, or `null` if unknown. */
  getTurnMilestones(turnId: string): TurnLatencyMilestones | null {
    const st = this.turns.get(turnId);
    return st ? this.snapshotTurnMilestones(st) : null;
  }

  /** Returns the most recent retained per-turn latency milestone snapshots (newest last). */
  getRecentTurnMilestones(limit = 16): readonly TurnLatencyMilestones[] {
    const all = [...this.turns.values()].map((st) => this.snapshotTurnMilestones(st));
    const cap = Math.max(1, Math.trunc(limit));
    return all.slice(Math.max(0, all.length - cap));
  }

  /** Ends a turn cleanly (without counting as a barge-in). */
  completeTurn(turnId: string): void {
    if (this.activeTurnId === turnId) {
      this.activeTurnId = null;
    }
    const st = this.turns.get(turnId);
    if (st) {
      st.queuedChunks.length = 0;
    }
    this.pruneOldTurns();
  }

  /** Alias for `completeTurn(turnId)` finalizing a completed voice turn cleanly. */
  finalizeTurn(turnId: string): void {
    this.completeTurn(turnId);
  }

  /**
   * Registers a verified `ToolExecutionReceipt` built from a real `TracedCall` (via
   * `runtimeTruth.ts` `buildToolReceiptsFromCalls`) so subsequent Talker speech chunks in
   * `turnId` can reference and verify completion claims against it.
   */
  recordTracedCallReceipt(params: {
    turnId: string;
    sessionId: string;
    call: Pick<TracedCall, "tool" | "input" | "outcome" | "result"> &
      Partial<Pick<TracedCall, "asked" | "ms">>;
    dryRun?: boolean;
    explicitKind?: ToolOutcomeRecord["kind"];
    target?: string;
    receiptToken?: string;
  }): ToolExecutionReceipt {
    const fullCall: TracedCall = {
      tool: params.call.tool,
      input: params.call.input,
      outcome: params.call.outcome,
      result: params.call.result,
      asked: params.call.asked ?? false,
      ms: params.call.ms ?? 0,
    };
    const [verifiedToolReceipt] = buildToolReceiptsFromCalls(
      [fullCall],
      new Date().toISOString(),
      { dryRun: params.dryRun === true },
    );
    if (!verifiedToolReceipt) {
      throw new Error(`Failed to construct VerifiedToolReceipt for tool "${fullCall.tool}".`);
    }
    const v = verifiedToolReceipt;
    const st = this.ensureTurn(params.turnId);
    const outcomeRecord = st.ledger.recordToolResult({
      tool: fullCall.tool,
      input: fullCall.input,
      result: fullCall.result,
      callOutcome: fullCall.outcome,
      ok: v.postConditionStatus === "verified",
      explicitKind:
        params.explicitKind ??
        (v.postConditionStatus === "verified"
          ? "verified_complete"
          : v.postConditionStatus === "failed"
            ? "failed"
            : "executed_unverified"),
      target: params.target ?? v.targets?.[0],
      receipt: params.receiptToken ?? v.receiptId,
    });

    const receipt: ToolExecutionReceipt = Object.freeze({
      receiptId: params.receiptToken ?? v.receiptId,
      turnId: params.turnId,
      sessionId: params.sessionId,
      tool: v.tool,
      outcome: v.postConditionStatus,
      receiptHashSha256: v.receiptHashSha256,
      recordedAtMs: this.nowMs(),
      evidenceSummary: v.stateDiffSummary,
      actionKinds: Object.freeze([...(v.actionKinds ?? [])]),
      targets: Object.freeze([...(v.targets ?? [])]),
      verifiedToolReceipt: v,
      outcomeRecord,
    });

    this.registerReceipt(receipt);
    return receipt;
  }

  /**
   * Directly registers an already-constructed `ToolExecutionReceipt` onto its turn.
   * Cryptographically verifies `receiptHashSha256` before marking any entry as verified in
   * `OutcomeLedger` or the receipt lookup maps; tampered receipts fail closed as `"failed"`.
   */
  registerReceipt(receipt: ToolExecutionReceipt): boolean {
    const st = this.ensureTurn(receipt.turnId);
    const integrityOk = verifyReceiptIntegrity(receipt);
    const claimedVerified =
      receipt.outcome === "verified" || receipt.verifiedToolReceipt?.postConditionStatus === "verified";
    const tampered = claimedVerified && !integrityOk;

    if (tampered) {
      const downgradedVerifiedReceipt: VerifiedToolReceipt = {
        ...receipt.verifiedToolReceipt,
        callOutcome: "failed",
        postConditionStatus: "failed",
        assertions: [
          ...(receipt.verifiedToolReceipt?.assertions ?? []),
          {
            check: "receipt_sha256_integrity",
            passed: false,
            detail: "Tampered or mismatched receiptHashSha256 rejected fail-closed.",
          },
        ],
      };
      const downgraded: ToolExecutionReceipt = Object.freeze({
        ...receipt,
        outcome: "failed",
        verifiedToolReceipt: downgradedVerifiedReceipt,
      });
      st.receipts.push(downgraded);
      st.ledger.recordToolResult({
        tool: receipt.tool,
        result: "Tampered receipt hash rejected fail-closed.",
        callOutcome: "failed",
        ok: false,
        explicitKind: "failed",
        target: receipt.targets[0],
        receipt: receipt.receiptId,
      });
      return false;
    }

    st.receipts.push(receipt);
    if (integrityOk) {
      st.receiptById.set(receipt.receiptId, receipt);
      st.receiptById.set(receipt.verifiedToolReceipt.receiptId, receipt);
      st.receiptByHash.set(receipt.receiptHashSha256, receipt);
      st.receiptByHash.set(`sha256:${receipt.receiptHashSha256.slice(0, 24)}`, receipt);
    }
    if (!receipt.outcomeRecord) {
      st.ledger.recordToolResult({
        tool: receipt.tool,
        result: receipt.evidenceSummary,
        callOutcome: integrityOk ? receipt.verifiedToolReceipt.callOutcome : "failed",
        ok: integrityOk,
        explicitKind: integrityOk
          ? "verified_complete"
          : receipt.outcome === "failed"
            ? "failed"
            : "executed_unverified",
        target: receipt.targets[0],
        receipt: receipt.receiptId,
      });
    }
    return integrityOk;
  }

  /** Queues a chunk for streaming dispatch (dropped synchronously if barge-in fires). */
  enqueueChunk(chunk: UtteranceChunkInput): boolean {
    const st = this.ensureTurn(chunk.turnId);
    if (st.aborted) return false;
    if (chunk.pcmChunk) {
      this.sentinel.ingestAudioFrame(chunk.pcmChunk);
    }
    st.queuedChunks.push(chunk);
    return true;
  }

  /** Drains all queued chunks for `turnId` through receipt verification + AI Chaperone gating. */
  flushQueuedChunks(turnId: string): UtteranceEmissionDecision[] {
    const st = this.turns.get(turnId);
    if (!st || st.aborted) return [];
    const batch = st.queuedChunks.splice(0, st.queuedChunks.length);
    const out: UtteranceEmissionDecision[] = [];
    for (const chunk of batch) {
      if (st.aborted) break;
      out.push(this.emitChunk(chunk));
    }
    return out;
  }

  /**
   * Evaluates and emits one Talker speech chunk through:
   * 1. Barge-in abort gate
   * 2. Explicit & inline receipt integrity verification
   * 3. `runtimeTruth.ts` `CpuSpanVerifier` clause check + `OutcomeLedger` honesty check
   * 4. AI Chaperone emotional-safety check + hard `mirrorGain <= 0.35` ceiling
   * 5. Mouth-to-ear latency & AV sync skew (`|Δ_AV| <= 30 ms`) telemetry
   */
  emitChunk(input: UtteranceChunkInput): UtteranceEmissionDecision {
    this.totalChunksSubmitted += 1;
    const chunkId = input.chunkId?.trim() || `chk-${randomUUID().slice(0, 8)}`;
    const st = this.ensureTurn(input.turnId);
    this.activeTurnId = input.turnId;

    const originalText = withoutSecrets(input.text).trim();

    if (input.pcmChunk) {
      this.sentinel.ingestAudioFrame(input.pcmChunk);
    }

    if (st.speechInputEndedAtMs === null) {
      const v = this.finiteOrNull(input.speechInputEndedAtMs);
      if (v !== null) st.speechInputEndedAtMs = v;
    }
    if (st.turnCommittedAtMs === null) {
      const v = this.finiteOrNull(input.turnCommittedAtMs);
      if (v !== null) st.turnCommittedAtMs = v;
    }
    if (st.firstLlmTokenAtMs === null) {
      const v = this.finiteOrNull(input.firstLlmTokenAtMs);
      if (v !== null) st.firstLlmTokenAtMs = v;
    }

    if (st.aborted) {
      return {
        emitted: false,
        guarded: false,
        aborted: true,
        turnId: input.turnId,
        chunkId,
        text: "",
        originalText,
        matchedReceiptIds: [],
        unreceiptedClaimsBlocked: 0,
        chaperoneBlocked: false,
        mirrorGainApplied: 0,
        textDispatchedAtMs: null,
        textDispatchLatencyMs: null,
        firstAudioOutAtMs: null,
        firstAudibleLatencyMs: null,
        mouthToEarMs: null,
        avSyncSkewMs: null,
        avSyncWithinBudget: true,
        reason: "Dropped utterance chunk: turn was aborted by reflexive barge-in.",
      };
    }

    // Gather verified receipts with cryptographic integrity check.
    // Pass ONLY integrity-verified receipts (plus explicitly non-verified failed/dry_run/unverified receipts)
    // to CpuSpanVerifier; any receipt claiming verified without a valid SHA-256 hash is stripped/failed!
    const verifiedReceipts = st.receipts.filter(verifyReceiptIntegrity);
    const verifiedToolReceipts: VerifiedToolReceipt[] = st.receipts.map((r) => {
      if (verifyReceiptIntegrity(r)) return r.verifiedToolReceipt;
      if (r.verifiedToolReceipt.postConditionStatus === "verified") {
        return {
          ...r.verifiedToolReceipt,
          callOutcome: "failed",
          postConditionStatus: "failed",
        };
      }
      return r.verifiedToolReceipt;
    });
    const matchedReceiptIds = new Set<string>();
    let unreceiptedReason: string | null = null;

    // 1. Validate any explicit `claimedReceiptIds` fail-closed.
    if (input.claimedReceiptIds && input.claimedReceiptIds.length > 0) {
      for (const rawId of input.claimedReceiptIds) {
        const cleanId = rawId.trim();
        const found = st.receiptById.get(cleanId) ?? st.receiptByHash.get(cleanId);
        if (!found || !verifyReceiptIntegrity(found)) {
          unreceiptedReason = `Unverified or unknown claimed receipt ID "${cleanId}".`;
          break;
        }
        matchedReceiptIds.add(found.receiptId);
      }
    }

    // 2. Validate any inline receipt references mentioned inside spoken text (`rcpt_...`, `sha256:...`).
    if (!unreceiptedReason && originalText.length > 0) {
      INLINE_RECEIPT_TOKEN_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = INLINE_RECEIPT_TOKEN_RE.exec(originalText)) !== null) {
        const tok = m[0];
        const found = st.receiptById.get(tok) ?? st.receiptByHash.get(tok);
        if (!found || !verifyReceiptIntegrity(found)) {
          unreceiptedReason = `Spoken chunk cited fabricated or unverified receipt "${tok}".`;
          break;
        }
        matchedReceiptIds.add(found.receiptId);
      }
    }

    // 3. Clause-level runtimeTruth `CpuSpanVerifier` check against turn `VerifiedToolReceipt[]`.
    let candidateText = originalText;
    let guarded = false;
    let unreceiptedClaimsBlocked = 0;

    if (!unreceiptedReason && candidateText.length > 0) {
      const spanCheck = this.verifier.verifySync(candidateText, verifiedToolReceipts);
      if (!spanCheck.verified) {
        unreceiptedReason =
          spanCheck.cautionNotice ??
          spanCheck.ungroundedSpans[0]?.reason ??
          "Unreceipted completion claim blocked by CpuSpanVerifier.";
      }
    }

    // 4. OutcomeLedger honesty check (draft-only / refused / failed / empty ledger).
    if (!unreceiptedReason && candidateText.length > 0) {
      const outcomeCheck = enforceOutcomeSpeechHonesty(candidateText, st.ledger);
      if (outcomeCheck.guarded) {
        unreceiptedReason =
          outcomeCheck.cautionNotice ?? "Unreceipted completion claim blocked by OutcomeLedger.";
      }
    }

    // 5. Supplemental affirmative completion check when zero verified receipts exist (or backchannel).
    if (!unreceiptedReason && candidateText.length > 0) {
      const hasClaim = hasSupplementalAffirmativeCompletionClaim(candidateText);
      if (hasClaim && (input.isBackchannel === true || verifiedReceipts.length === 0)) {
        unreceiptedReason =
          input.isBackchannel === true
            ? "System-1 backchannel attempted a premature action-completion assertion."
            : "Spoken completion assertion lacked any verified ToolExecutionReceipt for this turn.";
      }
    }

    if (unreceiptedReason) {
      guarded = true;
      unreceiptedClaimsBlocked = 1;
      this.totalUnreceiptedBlocked += 1;
      if (this.unreceiptedPolicy === "block") {
        candidateText = "";
      } else {
        candidateText =
          input.isBackchannel === true
            ? "On it — let me check and verify that first."
            : "I can't confirm that action is complete yet — there is no matching verified execution receipt for this turn.";
      }
    } else if (verifiedReceipts.length > 0) {
      for (const r of verifiedReceipts) {
        matchedReceiptIds.add(r.receiptId);
      }
    }

    // 6. AI Chaperone guard + hard mirrorGain <= 0.35 ceiling.
    const chaperone: AiChaperoneEvaluation = evaluateAiChaperoneReply(candidateText, {
      requestedMirrorGain: input.requestedMirrorGain ?? 0,
    });
    const mirrorGainApplied = Math.min(AI_CHAPERONE_MAX_MIRROR_GAIN, chaperone.mirrorGain.gain);
    if (mirrorGainApplied > this.maxMirrorGainApplied) {
      this.maxMirrorGainApplied = mirrorGainApplied;
    }
    let chaperoneBlocked = false;
    if (chaperone.blocked) {
      chaperoneBlocked = true;
      guarded = true;
      this.totalChaperoneBlocked += 1;
      candidateText = chaperone.replyText;
    }

    const emitted = candidateText.length > 0;
    if (emitted) {
      this.totalChunksEmitted += 1;
      st.emittedChunkCount += 1;
    }

    // 7. Record verified text dispatch timing (SEPARATE from real first-audible audio onset) & AV sync telemetry.
    // Strict honesty invariant: NEVER stamp `firstAudioOutAtMs` from `this.nowMs()` before real TTS audio plays!
    let textDispatchedAtMs: number | null = null;
    let textDispatchLatencyMs: number | null = null;
    let firstAudioOutAtMs: number | null = st.firstAudioOutAtMs;
    let firstAudibleLatencyMs: number | null = null;

    if (emitted) {
      const releasedAt = this.finiteOrNull(input.verificationReleasedAtMs) ?? this.nowMs();
      if (st.verificationReleasedAtMs === null) {
        st.verificationReleasedAtMs = releasedAt;
      }
      const dispatchedAt = this.finiteOrNull(input.textDispatchedAtMs) ?? this.nowMs();
      if (st.textDispatchedAtMs === null) {
        st.textDispatchedAtMs = dispatchedAt;
      }
      textDispatchedAtMs = dispatchedAt;
      this.recordTextDispatchSampleIfReady(st);
      if (st.speechInputEndedAtMs !== null) {
        textDispatchLatencyMs = Number(Math.max(0, dispatchedAt - st.speechInputEndedAtMs).toFixed(3));
      }

      // Only honor an explicit caller-provided post-audio `firstAudioOutAtMs` when emitted, unmuted, unaborted,
      // and (if a PCM buffer was attached) non-silent. Production callers omit `firstAudioOutAtMs` here and
      // invoke `recordFirstAudioOut()` from the real audio-onset callback.
      const explicitAudioOut = this.finiteOrNull(input.firstAudioOutAtMs);
      const pcmAudible = input.pcmChunk ? pcmChunkHasAudibleSignal(input.pcmChunk) : true;
      if (explicitAudioOut !== null && explicitAudioOut >= 0 && pcmAudible && !st.aborted && !st.muted) {
        const recorded = this.recordFirstAudioOut(input.turnId, explicitAudioOut, {
          source: "pcm_synthesized",
        });
        firstAudioOutAtMs = recorded?.firstAudioOutAtMs ?? st.firstAudioOutAtMs;
        firstAudibleLatencyMs = recorded?.firstAudibleLatencyMs ?? null;
      } else if (st.firstAudioOutAtMs !== null && st.speechInputEndedAtMs !== null) {
        firstAudibleLatencyMs = Number(
          Math.max(0, st.firstAudioOutAtMs - st.speechInputEndedAtMs).toFixed(3),
        );
      }
    }

    const mouthToEarMs = firstAudibleLatencyMs;

    let avSyncSkewMs: number | null = null;
    let avSyncWithinBudget = true;
    if (typeof input.audioScheduledAtMs === "number" && Number.isFinite(input.audioScheduledAtMs)) {
      const skews: number[] = [];
      if (typeof input.visemeFrameAtMs === "number" && Number.isFinite(input.visemeFrameAtMs)) {
        skews.push(input.visemeFrameAtMs - input.audioScheduledAtMs);
      }
      if (typeof input.gestureFrameAtMs === "number" && Number.isFinite(input.gestureFrameAtMs)) {
        skews.push(input.gestureFrameAtMs - input.audioScheduledAtMs);
      }
      if (skews.length > 0) {
        // Pick the worst-magnitude signed skew for strict `|Δ_AV| <= 30 ms` reporting.
        let worst = skews[0] ?? 0;
        for (const s of skews) {
          if (Math.abs(s) > Math.abs(worst)) worst = s;
        }
        avSyncSkewMs = Number(worst.toFixed(3));
        avSyncWithinBudget = Math.abs(avSyncSkewMs) <= UTTERANCE_BUS_MAX_AV_SYNC_SKEW_MS;
        this.recordBounded(this.avSyncAbsSkewSamplesMs, Math.abs(avSyncSkewMs));
        if (avSyncWithinBudget) this.avSyncWithinBudgetCount += 1;
      }
    }

    const decision: UtteranceEmissionDecision = {
      emitted,
      guarded,
      aborted: false,
      turnId: input.turnId,
      chunkId,
      text: candidateText,
      originalText,
      matchedReceiptIds: [...matchedReceiptIds],
      unreceiptedClaimsBlocked,
      chaperoneBlocked,
      mirrorGainApplied,
      textDispatchedAtMs,
      textDispatchLatencyMs,
      firstAudioOutAtMs,
      firstAudibleLatencyMs,
      mouthToEarMs,
      avSyncSkewMs,
      avSyncWithinBudget,
      reason: unreceiptedReason
        ? unreceiptedReason
        : chaperoneBlocked
          ? chaperone.reason
          : matchedReceiptIds.size > 0
            ? `Verified against ${matchedReceiptIds.size} ToolExecutionReceipt(s).`
            : "Clean non-claiming utterance emitted.",
    };

    if (emitted) {
      this.onEmitChunk?.(decision);
    }
    return decision;
  }

  /**
   * Instant reflexive barge-in wired to `Tier1SentinelPlane.triggerReflexiveAbort` +
   * `scrubAudioRingBuffer` (`< 100 ms`, `0` residual non-zero audio bytes).
   */
  bargeIn(
    turnId?: string,
    reason = "user_barge_in",
    options?: { readonly preserveTurnForPause?: boolean },
  ): UtteranceBusBargeInResult {
    const t0 = this.nowMs();
    this.totalBargeInAttempts += 1;

    const targetTurnId = turnId?.trim() || this.activeTurnId;
    let droppedQueuedChunks = 0;

    if (targetTurnId) {
      const st = this.ensureTurn(targetTurnId);
      droppedQueuedChunks = st.queuedChunks.length;
      st.queuedChunks.length = 0;
      if (options?.preserveTurnForPause !== true) {
        if (!st.aborted && st.firstAudioOutAtMs === null) {
          st.abortedBeforeFirstAudio = true;
          this.preAudioBargeInCount += 1;
        }
        st.aborted = true;
        if (this.activeTurnId === targetTurnId) {
          this.activeTurnId = null;
        }
      }
    }

    const prevPausing = this.pausingBargeIn;
    this.pausingBargeIn = options?.preserveTurnForPause === true;
    let sentinelAbortReceipt: ReflexiveAbortReceipt;
    try {
      sentinelAbortReceipt = this.sentinel.triggerReflexiveAbort(reason, {
        scrubAudio: true,
      });
    } finally {
      this.pausingBargeIn = prevPausing;
    }
    const audioScrubReceipt =
      sentinelAbortReceipt.audioScrubReceipt ?? this.sentinel.scrubAudioRingBuffer(`barge:${reason}`);

    const latencyMs = Number(Math.max(0, this.nowMs() - t0).toFixed(4));
    const within100MsBudget =
      latencyMs < SENTINEL_REFLEX_BUDGET_MS &&
      sentinelAbortReceipt.within100MsBudget &&
      audioScrubReceipt.within100MsBudget;
    const aborted =
      within100MsBudget &&
      audioScrubReceipt.verifiedZeroResidual &&
      sentinelAbortReceipt.hookErrors.length === 0;

    if (aborted) {
      this.totalBargeInSuccesses += 1;
    }

    return {
      aborted,
      turnId: targetTurnId,
      reason,
      latencyMs,
      within100MsBudget,
      droppedQueuedChunks,
      sentinelAbortReceipt,
      audioScrubReceipt,
    };
  }

  /** Alias for `bargeIn(turnId, reason)` triggering reflexive SentinelPlane abort & audio scrub. */
  triggerBargeIn(
    turnId?: string,
    reason = "user_barge_in",
    options?: { readonly preserveTurnForPause?: boolean },
  ): UtteranceBusBargeInResult {
    return this.bargeIn(turnId, reason, options);
  }

  /** Returns all registered receipts for `turnId`. */
  getReceipts(turnId: string): readonly ToolExecutionReceipt[] {
    return [...(this.turns.get(turnId)?.receipts ?? [])];
  }

  /** Returns normalized counter & latency telemetry snapshot alongside raw `UtteranceBusMetrics`. */
  getTelemetry(): UtteranceBusTelemetrySnapshot {
    const metrics = this.getMetrics();
    return {
      submissions: metrics.totalChunksSubmitted,
      emissions: metrics.totalChunksEmitted,
      blockedUnreceipted: metrics.totalUnreceiptedBlocked,
      blockedChaperone: metrics.totalChaperoneBlocked,
      bargeIns: metrics.totalBargeInAttempts,
      bargeInSuccesses: metrics.totalBargeInSuccesses,
      bargeInSuccessRate: metrics.bargeInSuccessRate,
      latencySamples: metrics.mouthToEarCount,
      p50Ms: metrics.mouthToEarP50Ms,
      p95Ms: metrics.mouthToEarP95Ms,
      maxLatencyMs: metrics.mouthToEarMaxMs,
      lastLatencyMs: this.lastMouthToEarMs,
      latencyMs: this.lastMouthToEarMs ?? metrics.mouthToEarP50Ms,
      firstAudibleSamples: metrics.firstAudibleCount,
      firstAudibleP50Ms: metrics.firstAudibleP50Ms,
      firstAudibleP95Ms: metrics.firstAudibleP95Ms,
      lastFirstAudibleLatencyMs: this.lastMouthToEarMs,
      textDispatchSamples: metrics.textDispatchCount,
      textDispatchP50Ms: metrics.textDispatchP50Ms,
      textDispatchP95Ms: metrics.textDispatchP95Ms,
      lastTextDispatchLatencyMs: this.lastTextDispatchMs,
      preAudioBargeIns: metrics.preAudioBargeInCount,
      metrics,
    };
  }

  /** Returns live streaming latency, barge-in, receipt-gating, and AV-sync metrics. */
  getMetrics(): UtteranceBusMetrics {
    const bargeInSuccessRate =
      this.totalBargeInAttempts > 0
        ? Number((this.totalBargeInSuccesses / this.totalBargeInAttempts).toFixed(4))
        : 1;
    const avSyncSamples = this.avSyncAbsSkewSamplesMs.length;
    const avSyncPassRate =
      avSyncSamples > 0 ? Number((this.avSyncWithinBudgetCount / avSyncSamples).toFixed(4)) : 1;
    const maxAbsAvSyncSkewMs =
      avSyncSamples > 0
        ? Number(Math.max(...this.avSyncAbsSkewSamplesMs).toFixed(3))
        : null;
    const mouthToEarMaxMs =
      this.mouthToEarSamplesMs.length > 0
        ? Number(Math.max(...this.mouthToEarSamplesMs).toFixed(3))
        : null;
    const mouthToEarP50Ms = computeLatencyPercentile(this.mouthToEarSamplesMs, 50);
    const mouthToEarP95Ms = computeLatencyPercentile(this.mouthToEarSamplesMs, 95);

    return {
      totalChunksSubmitted: this.totalChunksSubmitted,
      totalChunksEmitted: this.totalChunksEmitted,
      totalUnreceiptedBlocked: this.totalUnreceiptedBlocked,
      totalChaperoneBlocked: this.totalChaperoneBlocked,
      totalBargeInAttempts: this.totalBargeInAttempts,
      totalBargeInSuccesses: this.totalBargeInSuccesses,
      bargeInSuccessRate,
      mouthToEarCount: this.mouthToEarSamplesMs.length,
      mouthToEarP50Ms,
      mouthToEarP95Ms,
      mouthToEarMaxMs,
      firstAudibleCount: this.mouthToEarSamplesMs.length,
      firstAudibleP50Ms: mouthToEarP50Ms,
      firstAudibleP95Ms: mouthToEarP95Ms,
      firstAudibleMaxMs: mouthToEarMaxMs,
      textDispatchCount: this.textDispatchSamplesMs.length,
      textDispatchP50Ms: computeLatencyPercentile(this.textDispatchSamplesMs, 50),
      textDispatchP95Ms: computeLatencyPercentile(this.textDispatchSamplesMs, 95),
      preAudioBargeInCount: this.preAudioBargeInCount,
      avSyncSamples,
      maxAbsAvSyncSkewMs,
      avSyncWithinBudgetCount: this.avSyncWithinBudgetCount,
      avSyncPassRate,
      maxMirrorGainApplied: this.maxMirrorGainApplied,
    };
  }

  dispose(): void {
    this.sentinel.unregisterAbortHook(this.sentinelHookId);
    this.sentinel.scrubAudioRingBuffer("utterance_bus_dispose");
    this.turns.clear();
    this.activeTurnId = null;
  }

  private finiteOrNull(value: number | undefined | null): number | null {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }

  private snapshotTurnMilestones(st: TurnBusState): TurnLatencyMilestones {
    const textDispatchLatencyMs =
      st.speechInputEndedAtMs !== null && st.textDispatchedAtMs !== null
        ? Number(Math.max(0, st.textDispatchedAtMs - st.speechInputEndedAtMs).toFixed(3))
        : null;
    const firstAudibleLatencyMs =
      st.speechInputEndedAtMs !== null && st.firstAudioOutAtMs !== null
        ? Number(Math.max(0, st.firstAudioOutAtMs - st.speechInputEndedAtMs).toFixed(3))
        : null;
    return Object.freeze({
      turnId: st.turnId,
      speechInputEndedAtMs: st.speechInputEndedAtMs,
      turnCommittedAtMs: st.turnCommittedAtMs,
      firstLlmTokenAtMs: st.firstLlmTokenAtMs,
      verificationReleasedAtMs: st.verificationReleasedAtMs,
      textDispatchedAtMs: st.textDispatchedAtMs,
      firstAudioOutAtMs: st.firstAudioOutAtMs,
      textDispatchLatencyMs,
      firstAudibleLatencyMs,
      abortedBeforeFirstAudio: st.abortedBeforeFirstAudio,
      muted: st.muted,
      hasFirstAudioOut: st.firstAudioOutAtMs !== null,
    });
  }

  private ensureTurn(turnId: string): TurnBusState {
    let st = this.turns.get(turnId);
    if (!st) {
      st = {
        turnId,
        receipts: [],
        receiptById: new Map(),
        receiptByHash: new Map(),
        ledger: new OutcomeLedger(),
        queuedChunks: [],
        aborted: false,
        abortGeneration: 0,
        muted: false,
        emittedChunkCount: 0,
        speechInputEndedAtMs: null,
        turnCommittedAtMs: null,
        firstLlmTokenAtMs: null,
        verificationReleasedAtMs: null,
        textDispatchedAtMs: null,
        textDispatchSampleRecorded: false,
        firstAudioOutAtMs: null,
        firstAudioOutSource: null,
        abortedBeforeFirstAudio: false,
      };
      this.turns.set(turnId, st);
      this.pruneOldTurns();
    }
    return st;
  }

  private recordTextDispatchSampleIfReady(st: TurnBusState): void {
    if (
      st.textDispatchSampleRecorded ||
      st.textDispatchedAtMs === null ||
      st.speechInputEndedAtMs === null
    ) {
      return;
    }
    const latencyMs = Number(Math.max(0, st.textDispatchedAtMs - st.speechInputEndedAtMs).toFixed(3));
    this.recordBounded(this.textDispatchSamplesMs, latencyMs);
    this.lastTextDispatchMs = latencyMs;
    st.textDispatchSampleRecorded = true;
  }

  private pruneOldTurns(): void {
    while (this.turns.size > MAX_RETAINED_TURNS) {
      const oldest = this.turns.keys().next().value;
      if (!oldest) break;
      if (oldest === this.activeTurnId && this.turns.size === 1) break;
      this.turns.delete(oldest);
    }
  }

  private recordBounded(list: number[], value: number): void {
    list.push(value);
    if (list.length > MAX_METRIC_SAMPLES) {
      list.shift();
    }
  }
}

export interface FastVoiceVerifiedOutcomeLike {
  readonly id: string;
  readonly taskId: string;
  readonly label: string;
  readonly detail?: string;
  readonly artifactPath?: string;
}

export interface FastVoiceUndoReportLike {
  readonly restoredPaths?: readonly string[];
  readonly removedPaths?: readonly string[];
}

/**
 * Translates verified zero-LLM fast-voice execution outcomes (timers, stops, verified Mission Inbox
 * recaps, and verified snapshot undos) into receipt-backed `ToolExecutionReceipt` entries on
 * `ReceiptBoundUtteranceBus`. Strictly NEVER emits receipts for unverified `draftOutcomes` or
 * failed actions.
 */
export function registerFastVoiceVerifiedReceipts(
  bus: ReceiptBoundUtteranceBus,
  input: {
    readonly turnId: string;
    readonly sessionId: string;
    readonly commandKind?: string;
    readonly utterance: string;
    readonly ok: boolean;
    readonly dryRun: boolean;
    readonly reply: string;
    readonly verifiedOutcomes?: readonly FastVoiceVerifiedOutcomeLike[];
    readonly undoReport?: FastVoiceUndoReportLike | null;
  },
): void {
  const { turnId, sessionId, commandKind, utterance, ok, dryRun, reply } = input;
  const canonicalTool =
    commandKind === "timer"
      ? "set_reminder"
      : commandKind === "app_launch"
        ? "open_app"
        : `fast_voice_${commandKind ?? "command"}`;

  if (commandKind === "stop" && !ok && /\bstopped\s+talking\b/i.test(reply)) {
    // Local TTS/voice stop executed & succeeded even when the background task stop could not be confirmed.
    bus.recordTracedCallReceipt({
      turnId,
      sessionId,
      dryRun,
      call: {
        tool: "fast_voice_stop_speaking",
        input: JSON.stringify({ utterance }),
        outcome: "done",
        result: "Stopped local speech output.",
      },
    });
  }

  bus.recordTracedCallReceipt({
    turnId,
    sessionId,
    dryRun,
    call: {
      tool: canonicalTool,
      input: JSON.stringify({ utterance }),
      outcome: ok ? "done" : "failed",
      result: reply,
    },
  });

  if (dryRun || !ok) return;

  if (commandKind === "task_status" && input.verifiedOutcomes && input.verifiedOutcomes.length > 0) {
    for (const v of input.verifiedOutcomes) {
      const combined = `${v.taskId} ${v.label} ${v.detail ?? ""}`;
      const detailResult = v.detail ? `${v.label}: ${v.detail}` : v.label;
      if (/\bbuild\b|\bcompil(?:e|ed|ing)\b/i.test(combined)) {
        bus.recordTracedCallReceipt({
          turnId,
          sessionId,
          dryRun: false,
          call: {
            tool: "run_command",
            input: JSON.stringify({
              command: `npm run build ${v.label}`,
              ...(v.artifactPath ? { path: v.artifactPath } : {}),
            }),
            outcome: "done",
            result: detailResult,
          },
        });
      }
      if (/\btests?\b|\bvitest\b|\bpytest\b|\bjest\b/i.test(combined)) {
        bus.recordTracedCallReceipt({
          turnId,
          sessionId,
          dryRun: false,
          call: {
            tool: "run_command",
            input: JSON.stringify({ command: `npm test ${v.label}` }),
            outcome: "done",
            result: detailResult,
          },
        });
      }
      if (v.artifactPath || /\b(?:saved|wrote|written|created|updated|edited)\b/i.test(combined)) {
        bus.recordTracedCallReceipt({
          turnId,
          sessionId,
          dryRun: false,
          call: {
            tool: "write_file",
            input: JSON.stringify({ path: v.artifactPath ?? v.label }),
            outcome: "done",
            result: detailResult,
          },
        });
      }
      if (/\b(?:deleted|removed)\b/i.test(combined)) {
        bus.recordTracedCallReceipt({
          turnId,
          sessionId,
          dryRun: false,
          call: {
            tool: "delete_file",
            input: JSON.stringify({ path: v.artifactPath ?? v.label }),
            outcome: "done",
            result: detailResult,
          },
        });
      }
      if (/\b(?:sent|emailed|messaged|posted)\b/i.test(combined)) {
        bus.recordTracedCallReceipt({
          turnId,
          sessionId,
          dryRun: false,
          call: {
            tool: "send_message",
            input: JSON.stringify({ text: v.label }),
            outcome: "done",
            result: detailResult,
          },
        });
      }
      bus.recordTracedCallReceipt({
        turnId,
        sessionId,
        dryRun: false,
        call: {
          tool: "mission_inbox_verified",
          input: JSON.stringify({
            id: v.id,
            taskId: v.taskId,
            label: v.label,
            ...(v.artifactPath ? { path: v.artifactPath } : {}),
          }),
          outcome: "done",
          result: detailResult,
        },
      });
    }
  }

  if (commandKind === "undo" && input.undoReport) {
    for (const restoredPath of input.undoReport.restoredPaths ?? []) {
      bus.recordTracedCallReceipt({
        turnId,
        sessionId,
        dryRun: false,
        call: {
          tool: "write_file",
          input: JSON.stringify({ path: restoredPath }),
          outcome: "done",
          result: `Restored ${restoredPath}`,
        },
      });
    }
    for (const removedPath of input.undoReport.removedPaths ?? []) {
      bus.recordTracedCallReceipt({
        turnId,
        sessionId,
        dryRun: false,
        call: {
          tool: "delete_file",
          input: JSON.stringify({ path: removedPath }),
          outcome: "done",
          result: `Removed ${removedPath}`,
        },
      });
    }
  }
}
