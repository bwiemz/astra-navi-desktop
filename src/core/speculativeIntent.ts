import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { withoutSecrets } from "./secrets.ts";
import {
  SPECULATIVE_PREFETCH_ALLOWED_KINDS,
  isSpeculativePrefetchKindAllowed,
  type SpeculativePrefetchKind,
  type SpeculativePrefetchRequest,
  type SpeculativeReadOnlyExecutor,
} from "./voice/streamingVoiceCascade.ts";

/**
 * Revision-Pinned Speculative Mid-Speech Prep (`Gander` / `Sage-Interaction` pattern).
 *
 * Security & correctness invariants:
 * - Strictly monotonic `requestRevision` + dedicated `AbortController` per utterance / revision.
 * - On any mid-utterance self-correction (`"Server, sorry, Editor"`, `"wait, not Server, Editor"`,
 *   `"actually..."`), immediately aborts every in-flight superseded revision, bumps `requestRevision`,
 *   binds the new final target, and unconditionally discards any late-arriving result whose
 *   `requestRevision !== activeRevision` so stale results can NEVER be spoken, shown, or acted on.
 * - Hard fail-closed read-only boundary: ONLY explicitly allowlisted read-only speculative tool
 *   kinds may execute speculatively. Any mutating, side-effecting, shell, file-write, UI-input,
 *   or cloud-egress tool is refused fail-closed before execution.
 * - Neutral progress cues may be emitted while synchronous verification is pending, and are
 *   strictly screened so they NEVER leak unverified completion claims (`"done"`, `"opened"`, etc.).
 */

export const SPECULATIVE_READ_ONLY_TOOLS = [
  ...SPECULATIVE_PREFETCH_ALLOWED_KINDS,
  "build_candidates_read",
  "target_lookup_read",
  "diagnostics_read",
  "file_preview_read",
  "inspect_control",
] as const;

export type SpeculativeReadOnlyTool = (typeof SPECULATIVE_READ_ONLY_TOOLS)[number];

const READ_ONLY_TOOL_SET: ReadonlySet<string> = new Set(SPECULATIVE_READ_ONLY_TOOLS);

/** Extra defensive deny regex for mutating / side-effect tool names (in addition to closed allowlist). */
const MUTATING_TOOL_NAME_RE =
  /(?:^|[_.:-])(?:write|edit|patch|delete|remove|rm|mv|rename|chmod|chown|exec|shell|bash|powershell|cmd|run|spawn|kill|click|press|type|key|fill|submit|scroll|drag|send|post|put|commit|push|merge|deploy|restart|reboot|shutdown|install|uninstall|grant|approve|focus|close|open_app|launch|mutate|modify|set_|create_|update_)/i;

/** Completion-claim terms prohibited inside pending neutral progress cues. */
const UNVERIFIED_COMPLETION_CUE_RE =
  /\b(?:done|finished|completed|all\s+set|opened|fixed|clicked|saved|sent|restarted|succeeded|passed|resolved|applied|updated|deleted|closed)\b/i;

export interface MidSpeechCorrectionResult {
  corrected: boolean;
  supersededTarget: string | null;
  finalTarget: string | null;
  cue: string | null;
}

export interface SpeculativeExecutionRequest {
  toolName: string;
  query: string;
  targetName?: string;
  /** Explicit flag marking a tool as mutating / side-effecting (always rejected fail-closed). */
  mutating?: boolean;
  /** Explicit flag marking a tool as having external side effects (always rejected fail-closed). */
  hasSideEffects?: boolean;
  /** Cloud egress is forbidden during local speculative mid-speech prep. */
  requiresCloudEgress?: boolean;
  /** WhisperInject audio taint flag. */
  audioTaint?: boolean;
}

export interface SpeculativeTaskContext {
  requestRevision: number;
  utteranceId: string;
  toolName: SpeculativeReadOnlyTool;
  query: string;
  targetName: string | null;
  signal: AbortSignal;
}

export interface SpeculativeTaskResult<T = unknown> {
  accepted: boolean;
  requestRevision: number;
  activeRevision: number;
  toolName: string;
  targetName: string | null;
  value: T | null;
  reason:
    | "accepted"
    | "stale_revision"
    | "aborted"
    | "hands_off"
    | "mutating_tool_blocked"
    | "cloud_egress_blocked"
    | "audio_taint_blocked"
    | "executor_error";
  durationMs: number;
}

export interface NeutralProgressCue {
  cueId: string;
  requestRevision: number;
  operation: string;
  targetName: string | null;
  text: string;
  claimsCompletion: false;
  verified: false;
  emittedAtMs: number;
}

export interface PendingVerificationCheck {
  checkId: string;
  requestRevision: number;
  operation: string;
  targetName: string | null;
  startedAtMs: number;
  progressCue: NeutralProgressCue;
  status: "pending" | "verified" | "declined" | "failed" | "discarded_stale";
}

export interface VerificationResolution {
  accepted: boolean;
  checkId: string;
  requestRevision: number;
  activeRevision: number;
  status: "verified" | "declined" | "failed" | "discarded_stale";
  canReportSuccess: boolean;
  declined: boolean;
  reason: string;
}

export interface SpeculativeIntentTelemetry {
  activeRevision: number;
  utteranceId: string | null;
  boundTarget: string | null;
  inFlightCount: number;
  acceptedCount: number;
  abortedRevisions: number;
  staleResultsDiscarded: number;
  mutatingToolsRejected: number;
  cloudEgressRejected: number;
  audioTaintRejected: number;
  progressCuesEmitted: number;
  handsOff: boolean;
}

export interface SpeculativeIntentCoordinatorOptions {
  nowMs?: () => number;
  onResultAccepted?: (result: SpeculativeTaskResult) => void;
  onResultDiscarded?: (result: SpeculativeTaskResult) => void;
  onProgressCue?: (cue: NeutralProgressCue) => void;
}

function cleanShort(value: string, maxChars = 120): string {
  return withoutSecrets(value).replace(/\s+/g, " ").trim().slice(0, maxChars);
}

function cleanTargetToken(raw: string): string | null {
  const cleaned = cleanShort(raw, 80)
    .replace(/^(?:the|a|an)\s+/i, "")
    .replace(/\s+(?:target|build|error|log|run|one|please)$/i, "")
    .replace(/^["'`([]+|["'`.,!?;:)\]]+$/g, "")
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * Returns `true` ONLY when a tool/kind is inside the hard read-only allowlist AND does not match
 * any mutating/side-effect signature. Fail-closed by default.
 */
export function isReadOnlySpeculativeTool(
  toolName: string,
  flags?: { mutating?: boolean; hasSideEffects?: boolean },
): toolName is SpeculativeReadOnlyTool {
  if (flags?.mutating === true || flags?.hasSideEffects === true) return false;
  const trimmed = toolName.trim();
  if (!trimmed) return false;
  if (!READ_ONLY_TOOL_SET.has(trimmed)) return false;
  if (MUTATING_TOOL_NAME_RE.test(trimmed)) return false;
  return true;
}

/**
 * Extracts a candidate build/project target from an in-flight partial speech utterance
 * (e.g., `"open the failed build for Server..."` -> `"Server"`).
 */
export function extractCandidateTarget(utterance: string): string | null {
  const clean = cleanShort(utterance, 240);
  if (!clean) return null;

  const correction = detectMidSpeechCorrection(clean);
  if (correction.corrected && correction.finalTarget) {
    return correction.finalTarget;
  }

  const patterns: readonly RegExp[] = [
    /\b(?:for|on|in|target(?:ing)?)\s+(?:the\s+)?([A-Za-z0-9][A-Za-z0-9._-]{1,60})(?:\s+target\b)?/i,
    /\b([A-Za-z0-9][A-Za-z0-9._-]{1,60})\s+(?:target|build|error|failure)\b/i,
  ];
  for (const re of patterns) {
    const m = re.exec(clean);
    if (m?.[1]) {
      const candidate = cleanTargetToken(m[1]);
      if (
        candidate &&
        !/^(?:failed|failing|latest|last|my|this|that|unreal|build|error|the)$/i.test(candidate)
      ) {
        return candidate;
      }
    }
  }
  return null;
}

/** Control verbs / non-target stopwords that must never be bound as a corrected build/UI target. */
const NON_TARGET_CORRECTION_WORD_RE =
  /^(?:leave|stop|be|keep|never|forget|cancel|abort|kill|quiet|shh+|hush|mute|silence|hands|don'?t|do|let|wait|hold|sorry|actually|please|my|the|a|an|it|that|this)$/i;

/** Control-plane directive phrases that represent takeover/silence/cancel rather than target replacement. */
const CONTROL_DIRECTIVE_TAIL_RE =
  /\b(?:leave\s+my\s+mouse|hands\s+off|let\s+me\s+take\s+over|stop\s+(?:everything|talking|speaking|clicking|typing)|cancel\s+(?:everything|all)|be\s+quiet|keep\s+watching)\b/i;

/**
 * Detects mid-utterance self-corrections such as:
 * - `"open the failed build for Server, sorry, Editor"`
 * - `"wait, not Server, Editor"`
 * - `"Server — no, actually Editor"`
 * - `"actually, open Editor"`
 * - `"I meant Editor"` / `"make that Editor"`
 */
export function detectMidSpeechCorrection(utterance: string): MidSpeechCorrectionResult {
  const clean = cleanShort(utterance, 300);
  if (!clean) {
    return { corrected: false, supersededTarget: null, finalTarget: null, cue: null };
  }

  // Pattern 1: "<old>, sorry/wait/actually/no/I mean/I meant, <new>"
  const pairPatterns: readonly { cue: string; re: RegExp }[] = [
    {
      cue: "sorry",
      re: /\b([A-Za-z0-9][A-Za-z0-9._-]{1,60})[\s,—–-]+(?:oh\s+)?(?:sorry|oops|my\s+bad)[,\s—–-]+(?:not\s+[A-Za-z0-9._-]+[,\s—–-]+)?(?:the\s+)?([A-Za-z0-9][A-Za-z0-9._-]{1,60})\b/i,
    },
    {
      cue: "wait_not",
      re: /\b(?:wait|hold\s+on|no)[,\s—–-]+not\s+(?:the\s+)?([A-Za-z0-9][A-Za-z0-9._-]{1,60})[,\s—–-]+(?:but\s+)?(?:the\s+)?([A-Za-z0-9][A-Za-z0-9._-]{1,60})\b/i,
    },
    {
      cue: "not_x_y",
      re: /\bnot\s+(?:the\s+)?([A-Za-z0-9][A-Za-z0-9._-]{1,60})[,\s—–]+(?:use|open|show|pick|do|check|mean|meant)?\s*(?:the\s+)?([A-Za-z0-9][A-Za-z0-9._-]{1,60})\b/i,
    },
    {
      cue: "actually",
      re: /\b([A-Za-z0-9][A-Za-z0-9._-]{1,60})[\s,—–-]+(?:no[,\s]+)?actually[,\s—–-]+(?:make\s+that\s+|open\s+|check\s+|show\s+|the\s+)?([A-Za-z0-9][A-Za-z0-9._-]{1,60})\b/i,
    },
    {
      cue: "i_meant",
      re: /\b([A-Za-z0-9][A-Za-z0-9._-]{1,60})[\s,—–-]+i\s+(?:mean|meant)[,\s—–-]+(?:the\s+)?([A-Za-z0-9][A-Za-z0-9._-]{1,60})\b/i,
    },
  ];

  for (const { cue, re } of pairPatterns) {
    const m = re.exec(clean);
    if (m?.[1] && m?.[2]) {
      const tailFromMatch = clean.slice(m.index);
      if (CONTROL_DIRECTIVE_TAIL_RE.test(tailFromMatch)) continue;
      const oldTarget = cleanTargetToken(m[1]);
      const newTarget = cleanTargetToken(m[2]);
      if (
        newTarget &&
        !NON_TARGET_CORRECTION_WORD_RE.test(newTarget) &&
        (!oldTarget || oldTarget.toLowerCase() !== newTarget.toLowerCase())
      ) {
        return {
          corrected: true,
          supersededTarget: oldTarget,
          finalTarget: newTarget,
          cue,
        };
      }
    }
  }

  // Pattern 2: Standalone correction clause ("actually, ...", "wait, ...", "sorry, ...", "make that ...")
  const clausePatterns: readonly { cue: string; re: RegExp }[] = [
    {
      cue: "actually",
      re: /(?:^|[,\s—–-]+)actually[,\s—–-]+(?:no[,\s]+)?(?:open|check|show|switch\s+to|use|make\s+that)?\s*(?:the\s+)?([A-Za-z0-9][A-Za-z0-9._-]{1,60})(?:\s+target\b)?/i,
    },
    {
      cue: "sorry",
      re: /(?:^|[,\s—–-]+)sorry[,\s—–-]+(?:i\s+meant\s+|make\s+that\s+)?(?:the\s+)?([A-Za-z0-9][A-Za-z0-9._-]{1,60})(?:\s+target\b)?/i,
    },
    {
      cue: "i_meant",
      re: /(?:^|[,\s—–-]+)(?:i\s+mean|i\s+meant|make\s+that)[,\s—–-]+(?:the\s+)?([A-Za-z0-9][A-Za-z0-9._-]{1,60})(?:\s+target\b)?/i,
    },
  ];

  for (const { cue, re } of clausePatterns) {
    const m = re.exec(clean);
    if (m?.[1]) {
      const tailFromMatch = clean.slice(m.index);
      if (CONTROL_DIRECTIVE_TAIL_RE.test(tailFromMatch)) continue;
      const newTarget = cleanTargetToken(m[1]);
      if (newTarget && !NON_TARGET_CORRECTION_WORD_RE.test(newTarget)) {
        return {
          corrected: true,
          supersededTarget: null,
          finalTarget: newTarget,
          cue,
        };
      }
    }
  }

  return { corrected: false, supersededTarget: null, finalTarget: null, cue: null };
}

/**
 * Produces a short, strictly neutral progress cue while a synchronous verification check is
 * pending. Rejects any phrase that claims unverified completion.
 */
export function createNeutralProgressCue(input: {
  requestRevision: number;
  operation: string;
  targetName?: string | null;
  customText?: string;
  nowMs?: number;
}): NeutralProgressCue {
  const safeOp = cleanShort(input.operation || "request", 48);
  const safeTarget = input.targetName ? cleanShort(input.targetName, 64) : null;
  const candidateText = input.customText
    ? cleanShort(input.customText, 120)
    : safeTarget
      ? `Checking ${safeTarget} before confirming...`
      : `Checking ${safeOp} before confirming...`;

  const text = UNVERIFIED_COMPLETION_CUE_RE.test(candidateText)
    ? safeTarget
      ? `Checking ${safeTarget} before confirming...`
      : "Checking before confirming..."
    : candidateText;

  return {
    cueId: randomUUID(),
    requestRevision: input.requestRevision,
    operation: safeOp,
    targetName: safeTarget,
    text,
    claimsCompletion: false,
    verified: false,
    emittedAtMs: input.nowMs ?? performance.now(),
  };
}

interface InFlightSpeculativeJob {
  jobId: string;
  requestRevision: number;
  toolName: SpeculativeReadOnlyTool;
  targetName: string | null;
  controller: AbortController;
  startedAtMs: number;
}

/**
 * Coordinates monotonic `requestRevision` + `AbortController` lifecycles for mid-speech
 * speculative read-only prep, mid-utterance self-corrections, stale-result rejection, and
 * neutral pending-verification cues.
 */
export class SpeculativeIntentCoordinator {
  private readonly nowMs: () => number;
  private readonly onResultAccepted?: (result: SpeculativeTaskResult) => void;
  private readonly onResultDiscarded?: (result: SpeculativeTaskResult) => void;
  private readonly onProgressCue?: (cue: NeutralProgressCue) => void;

  private activeRevision = 0;
  private utteranceId: string | null = null;
  private boundTarget: string | null = null;
  private lastNormalizedTranscript = "";
  private handsOff = false;

  private readonly inFlight = new Map<string, InFlightSpeculativeJob>();
  private readonly acceptedByRevision = new Map<number, SpeculativeTaskResult[]>();
  private readonly pendingChecks = new Map<string, PendingVerificationCheck>();

  private acceptedCount = 0;
  private abortedRevisions = 0;
  private staleResultsDiscarded = 0;
  private mutatingToolsRejected = 0;
  private cloudEgressRejected = 0;
  private audioTaintRejected = 0;
  private progressCuesEmitted = 0;

  constructor(options: SpeculativeIntentCoordinatorOptions = {}) {
    this.nowMs = options.nowMs ?? (() => performance.now());
    this.onResultAccepted = options.onResultAccepted;
    this.onResultDiscarded = options.onResultDiscarded;
    this.onProgressCue = options.onProgressCue;
  }

  getActiveRevision(): number {
    return this.activeRevision;
  }

  getBoundTarget(): string | null {
    return this.boundTarget;
  }

  getUtteranceId(): string | null {
    return this.utteranceId;
  }

  getTelemetry(): SpeculativeIntentTelemetry {
    return {
      activeRevision: this.activeRevision,
      utteranceId: this.utteranceId,
      boundTarget: this.boundTarget,
      inFlightCount: this.inFlight.size,
      acceptedCount: this.acceptedCount,
      abortedRevisions: this.abortedRevisions,
      staleResultsDiscarded: this.staleResultsDiscarded,
      mutatingToolsRejected: this.mutatingToolsRejected,
      cloudEgressRejected: this.cloudEgressRejected,
      audioTaintRejected: this.audioTaintRejected,
      progressCuesEmitted: this.progressCuesEmitted,
      handsOff: this.handsOff,
    };
  }

  setHandsOff(off: boolean): void {
    this.handsOff = Boolean(off);
    if (this.handsOff) {
      this.abortActive("hands_off");
      this.acceptedByRevision.clear();
    }
  }

  /**
   * Starts a brand-new utterance/turn revision, aborting any leftover in-flight work from prior turns.
   */
  beginUtterance(initialPartial = "", utteranceId = randomUUID()): {
    utteranceId: string;
    requestRevision: number;
    targetName: string | null;
  } {
    this.abortInFlightJobs("new_utterance");
    this.activeRevision += 1;
    this.utteranceId = utteranceId;
    this.boundTarget = extractCandidateTarget(initialPartial);
    this.lastNormalizedTranscript = cleanShort(initialPartial, 300).toLowerCase();
    this.acceptedByRevision.clear();
    this.expireStaleChecks();
    return {
      utteranceId: this.utteranceId,
      requestRevision: this.activeRevision,
      targetName: this.boundTarget,
    };
  }

  /**
   * Processes a live mid-speech partial or final transcript.
   *
   * If a self-correction is detected (`"Server, sorry, Editor"`, `"wait, not Server, Editor"`,
   * `"actually..."`) or the target changed, immediately aborts all superseded in-flight work,
   * bumps `requestRevision`, and binds the new target.
   */
  updateSpeech(transcript: string): {
    requestRevision: number;
    superseded: boolean;
    abortedJobs: number;
    previousTarget: string | null;
    boundTarget: string | null;
    correction: MidSpeechCorrectionResult;
  } {
    const normalized = cleanShort(transcript, 300).toLowerCase();
    if (this.activeRevision === 0 || !this.utteranceId) {
      this.beginUtterance(transcript);
    }

    const previousTarget = this.boundTarget;
    const correction = detectMidSpeechCorrection(transcript);
    const extracted = correction.corrected
      ? correction.finalTarget
      : extractCandidateTarget(transcript);

    const sameTargetAsCurrent =
      previousTarget !== null &&
      extracted !== null &&
      previousTarget.toLowerCase() === extracted.toLowerCase();
    const duplicateTranscript = normalized.length > 0 && normalized === this.lastNormalizedTranscript;

    const targetChanged = Boolean(extracted) && !sameTargetAsCurrent;

    // Avoid self-superseding when multiple read-only prefetch kinds fire for the exact same
    // already-corrected transcript or target.
    const isFreshCorrection =
      correction.corrected && !duplicateTranscript && !sameTargetAsCurrent;
    const shouldSupersede = isFreshCorrection || (Boolean(previousTarget) && targetChanged);

    let abortedJobs = 0;
    if (shouldSupersede) {
      abortedJobs = this.abortInFlightJobs(
        correction.corrected ? `self_correction:${correction.cue ?? "speech"}` : "target_changed",
      );
      this.activeRevision += 1;
      this.acceptedByRevision.clear();
      this.expireStaleChecks();
    }

    if (extracted) {
      this.boundTarget = extracted;
    }
    this.lastNormalizedTranscript = normalized;

    return {
      requestRevision: this.activeRevision,
      superseded: shouldSupersede,
      abortedJobs,
      previousTarget,
      boundTarget: this.boundTarget,
      correction,
    };
  }

  /**
   * Explicitly bumps `requestRevision` and aborts all superseded in-flight speculative jobs.
   */
  abortActive(reason = "aborted"): { requestRevision: number; abortedJobs: number } {
    const abortedJobs = this.abortInFlightJobs(reason);
    this.activeRevision += 1;
    this.acceptedByRevision.clear();
    this.expireStaleChecks();
    return { requestRevision: this.activeRevision, abortedJobs };
  }

  /**
   * Runs a strictly read-only speculative task pinned to the current `requestRevision`.
   *
   * - Refuses ANY non-read-only / mutating / side-effect tool fail-closed (never calls `executor`).
   * - Refuses cloud egress and Hands-Off fail-closed.
   * - If `requestRevision` advances before `executor` resolves (even if the executor ignored
   *   `signal.aborted`), the late-arriving result is UNCONDITIONALLY discarded!
   */
  async runSpeculativeRead<T>(
    request: SpeculativeExecutionRequest,
    executor: (ctx: SpeculativeTaskContext) => Promise<T> | T,
    externalSignal?: AbortSignal,
  ): Promise<SpeculativeTaskResult<T>> {
    const startedAtMs = this.nowMs();

    if (this.activeRevision === 0 || !this.utteranceId) {
      this.beginUtterance(request.query);
    }

    if (this.handsOff) {
      return {
        accepted: false,
        requestRevision: this.activeRevision,
        activeRevision: this.activeRevision,
        toolName: request.toolName,
        targetName: request.targetName ?? this.boundTarget,
        value: null,
        reason: "hands_off",
        durationMs: 0,
      };
    }

    if (
      !isReadOnlySpeculativeTool(request.toolName, {
        mutating: request.mutating,
        hasSideEffects: request.hasSideEffects,
      })
    ) {
      this.mutatingToolsRejected += 1;
      const blocked: SpeculativeTaskResult<T> = {
        accepted: false,
        requestRevision: this.activeRevision,
        activeRevision: this.activeRevision,
        toolName: request.toolName,
        targetName: request.targetName ?? this.boundTarget,
        value: null,
        reason: "mutating_tool_blocked",
        durationMs: 0,
      };
      this.onResultDiscarded?.(blocked);
      return blocked;
    }

    if (request.requiresCloudEgress === true) {
      this.cloudEgressRejected += 1;
      const blocked: SpeculativeTaskResult<T> = {
        accepted: false,
        requestRevision: this.activeRevision,
        activeRevision: this.activeRevision,
        toolName: request.toolName,
        targetName: request.targetName ?? this.boundTarget,
        value: null,
        reason: "cloud_egress_blocked",
        durationMs: 0,
      };
      this.onResultDiscarded?.(blocked);
      return blocked;
    }

    if (request.audioTaint === true) {
      this.audioTaintRejected += 1;
      const blocked: SpeculativeTaskResult<T> = {
        accepted: false,
        requestRevision: this.activeRevision,
        activeRevision: this.activeRevision,
        toolName: request.toolName,
        targetName: request.targetName ?? this.boundTarget,
        value: null,
        reason: "audio_taint_blocked",
        durationMs: 0,
      };
      this.onResultDiscarded?.(blocked);
      return blocked;
    }

    const capturedRevision = this.activeRevision;
    const capturedUtteranceId = this.utteranceId ?? randomUUID();
    const targetName = request.targetName ? cleanShort(request.targetName, 80) : this.boundTarget;
    const cleanQuery = cleanShort(request.query, 240);
    const controller = new AbortController();
    const jobId = randomUUID();

    const onExternalAbort = (): void => {
      controller.abort(externalSignal?.reason ?? "external_abort");
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason ?? "external_abort");
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    this.inFlight.set(jobId, {
      jobId,
      requestRevision: capturedRevision,
      toolName: request.toolName,
      targetName,
      controller,
      startedAtMs,
    });

    try {
      if (controller.signal.aborted) {
        return this.finalizeDiscarded<T>(
          capturedRevision,
          request.toolName,
          targetName,
          "aborted",
          startedAtMs,
        );
      }

      const value = await executor({
        requestRevision: capturedRevision,
        utteranceId: capturedUtteranceId,
        toolName: request.toolName,
        query: cleanQuery,
        targetName,
        signal: controller.signal,
      });

      return this.evaluateSettledResult<T>({
        requestRevision: capturedRevision,
        toolName: request.toolName,
        targetName,
        value,
        aborted: controller.signal.aborted,
        startedAtMs,
      });
    } catch {
      const reason =
        capturedRevision !== this.activeRevision
          ? "stale_revision"
          : controller.signal.aborted
            ? "aborted"
            : "executor_error";
      return this.finalizeDiscarded<T>(
        capturedRevision,
        request.toolName,
        targetName,
        reason,
        startedAtMs,
      );
    } finally {
      this.inFlight.delete(jobId);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    }
  }

  /**
   * Evaluates an out-of-band / late-arriving worker result tagged with its `requestRevision`.
   * Any result whose `requestRevision !== activeRevision` is unconditionally discarded.
   */
  ingestExternalResult<T>(input: {
    requestRevision: number;
    toolName: string;
    targetName?: string | null;
    value: T;
  }): SpeculativeTaskResult<T> {
    const startedAtMs = this.nowMs();
    if (!isReadOnlySpeculativeTool(input.toolName)) {
      this.mutatingToolsRejected += 1;
      return this.finalizeDiscarded<T>(
        input.requestRevision,
        input.toolName,
        input.targetName ?? null,
        "mutating_tool_blocked",
        startedAtMs,
      );
    }
    return this.evaluateSettledResult<T>({
      requestRevision: input.requestRevision,
      toolName: input.toolName,
      targetName: input.targetName ?? null,
      value: input.value,
      aborted: false,
      startedAtMs,
    });
  }

  /** Returns only accepted speculative results matching the CURRENT `activeRevision`. */
  getCurrentRevisionResults(): readonly SpeculativeTaskResult[] {
    return [...(this.acceptedByRevision.get(this.activeRevision) ?? [])];
  }

  /** True strictly when a result/cue/check belongs to the active revision and has not been superseded. */
  isRevisionCurrent(requestRevision: number): boolean {
    return requestRevision > 0 && requestRevision === this.activeRevision && !this.handsOff;
  }

  /**
   * Begins a synchronous verification check and emits a short neutral progress cue
   * (`claimsCompletion: false, verified: false`) while verification is pending.
   */
  beginVerificationCheck(input: {
    operation: string;
    targetName?: string | null;
    customCueText?: string;
  }): PendingVerificationCheck {
    if (this.activeRevision === 0) {
      this.beginUtterance(input.operation);
    }
    const now = this.nowMs();
    const cue = createNeutralProgressCue({
      requestRevision: this.activeRevision,
      operation: input.operation,
      targetName: input.targetName ?? this.boundTarget,
      customText: input.customCueText,
      nowMs: now,
    });
    const check: PendingVerificationCheck = {
      checkId: randomUUID(),
      requestRevision: this.activeRevision,
      operation: cue.operation,
      targetName: cue.targetName,
      startedAtMs: now,
      progressCue: cue,
      status: "pending",
    };
    this.pendingChecks.set(check.checkId, check);
    this.progressCuesEmitted += 1;
    this.onProgressCue?.(cue);
    return { ...check, progressCue: { ...cue } };
  }

  /**
   * Resolves a pending verification check. Rejects stale revisions fail-closed and guarantees a
   * declined permission/notification can NEVER produce `canReportSuccess: true`.
   */
  resolveVerificationCheck(
    checkId: string,
    outcome: { status: "verified" | "declined" | "failed"; reason?: string },
  ): VerificationResolution {
    const check = this.pendingChecks.get(checkId);
    if (!check) {
      return {
        accepted: false,
        checkId,
        requestRevision: 0,
        activeRevision: this.activeRevision,
        status: "discarded_stale",
        canReportSuccess: false,
        declined: false,
        reason: "Unknown or already-cleared verification check.",
      };
    }

    if (check.requestRevision !== this.activeRevision || this.handsOff) {
      check.status = "discarded_stale";
      this.pendingChecks.delete(checkId);
      this.staleResultsDiscarded += 1;
      return {
        accepted: false,
        checkId,
        requestRevision: check.requestRevision,
        activeRevision: this.activeRevision,
        status: "discarded_stale",
        canReportSuccess: false,
        declined: false,
        reason: "Verification check superseded by a newer requestRevision.",
      };
    }

    check.status = outcome.status;
    this.pendingChecks.delete(checkId);
    const declined = outcome.status === "declined";
    const canReportSuccess = outcome.status === "verified";
    return {
      accepted: true,
      checkId,
      requestRevision: check.requestRevision,
      activeRevision: this.activeRevision,
      status: outcome.status,
      canReportSuccess,
      declined,
      reason:
        outcome.reason ??
        (canReportSuccess
          ? "Verification confirmed for active revision."
          : declined
            ? "Request declined; must not be reported as success."
            : "Verification failed."),
    };
  }

  private evaluateSettledResult<T>(input: {
    requestRevision: number;
    toolName: string;
    targetName: string | null;
    value: T;
    aborted: boolean;
    startedAtMs: number;
  }): SpeculativeTaskResult<T> {
    if (this.handsOff) {
      return this.finalizeDiscarded<T>(
        input.requestRevision,
        input.toolName,
        input.targetName,
        "hands_off",
        input.startedAtMs,
      );
    }

    if (
      input.requestRevision <= 0 ||
      this.activeRevision <= 0 ||
      input.requestRevision !== this.activeRevision
    ) {
      return this.finalizeDiscarded<T>(
        input.requestRevision,
        input.toolName,
        input.targetName,
        "stale_revision",
        input.startedAtMs,
      );
    }

    if (input.aborted) {
      return this.finalizeDiscarded<T>(
        input.requestRevision,
        input.toolName,
        input.targetName,
        "aborted",
        input.startedAtMs,
      );
    }

    const accepted: SpeculativeTaskResult<T> = {
      accepted: true,
      requestRevision: input.requestRevision,
      activeRevision: this.activeRevision,
      toolName: input.toolName,
      targetName: input.targetName,
      value: input.value,
      reason: "accepted",
      durationMs: Math.max(0, Number((this.nowMs() - input.startedAtMs).toFixed(2))),
    };
    const bucket = this.acceptedByRevision.get(input.requestRevision) ?? [];
    bucket.push(accepted);
    this.acceptedByRevision.set(input.requestRevision, bucket);
    this.acceptedCount += 1;
    this.onResultAccepted?.(accepted);
    return accepted;
  }

  private finalizeDiscarded<T>(
    requestRevision: number,
    toolName: string,
    targetName: string | null,
    reason: SpeculativeTaskResult<T>["reason"],
    startedAtMs: number,
  ): SpeculativeTaskResult<T> {
    if (reason === "stale_revision" || reason === "aborted") {
      this.staleResultsDiscarded += 1;
    }
    const discarded: SpeculativeTaskResult<T> = {
      accepted: false,
      requestRevision,
      activeRevision: this.activeRevision,
      toolName,
      targetName,
      value: null,
      reason,
      durationMs: Math.max(0, Number((this.nowMs() - startedAtMs).toFixed(2))),
    };
    this.onResultDiscarded?.(discarded);
    return discarded;
  }

  private abortInFlightJobs(reason: string): number {
    let aborted = 0;
    for (const job of this.inFlight.values()) {
      if (!job.controller.signal.aborted) {
        job.controller.abort(reason);
        aborted += 1;
      }
    }
    this.inFlight.clear();
    if (aborted > 0) {
      this.abortedRevisions += 1;
    }
    return aborted;
  }

  private expireStaleChecks(): void {
    for (const [id, check] of this.pendingChecks.entries()) {
      if (check.requestRevision !== this.activeRevision) {
        check.status = "discarded_stale";
        this.pendingChecks.delete(id);
      }
    }
  }
}

/**
 * Wraps Electron main / voice-cascade `speculativePrefetchExecutors` with revision-pinned
 * `SpeculativeIntentCoordinator` execution so mid-speech corrections automatically abort stale
 * prefetches and unconditionally discard late-arriving superseded results.
 */
export function createRevisionPinnedPrefetchExecutors(
  coordinator: SpeculativeIntentCoordinator,
  executors: Partial<Record<SpeculativePrefetchKind, SpeculativeReadOnlyExecutor>>,
): Partial<Record<SpeculativePrefetchKind, SpeculativeReadOnlyExecutor>> {
  const wrapped: Partial<Record<SpeculativePrefetchKind, SpeculativeReadOnlyExecutor>> = {};

  for (const [rawKind, fn] of Object.entries(executors)) {
    if (typeof fn !== "function") continue;
    if (!isSpeculativePrefetchKindAllowed(rawKind)) {
      throw new Error(
        `createRevisionPinnedPrefetchExecutors refused non-read-only kind "${rawKind}".`,
      );
    }
    const kind: SpeculativePrefetchKind = rawKind;
    wrapped[kind] = async (req: SpeculativePrefetchRequest): Promise<unknown> => {
      coordinator.updateSpeech(req.query);
      const outcome = await coordinator.runSpeculativeRead(
        {
          toolName: kind,
          query: req.query,
          targetName: coordinator.getBoundTarget() ?? undefined,
        },
        async (ctx) => fn({ kind, query: ctx.query, signal: ctx.signal }),
        req.signal,
      );
      if (!outcome.accepted) {
        const abortErr = new Error(
          `Speculative prefetch "${kind}" discarded (${outcome.reason}, rev ${outcome.requestRevision} != ${outcome.activeRevision}).`,
        );
        abortErr.name = "AbortError";
        throw abortErr;
      }
      return outcome.value;
    };
  }

  return wrapped;
}
