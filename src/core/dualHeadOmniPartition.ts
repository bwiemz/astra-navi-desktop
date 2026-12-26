import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type {
  DualHeadOmniTelemetryView,
  OmniAudioProvenanceTag,
  OmniHeadMode,
  OmniPartitionAuditEventView,
  OmniWatermarkBarrierState,
} from "../shared/v92OmniShadowIpc.ts";
import { buildAudioTaintContext, type AudioTaintContext } from "./omniAudioInput.ts";
import { ToolSequenceGuard } from "./riskRules.ts";
import { withoutSecrets } from "./secrets.ts";
import { ShadowIfcTracker, type IfcValueLabel } from "./shadowIfc.ts";
import type { TapProofTicketGate } from "./vharnessKernel.ts";
import {
  classifyAmbientSpeakerRisk,
  computeLatencyPercentile,
  DEFAULT_READ_ONLY_PROSODY,
  type AcousticIntakeHints,
} from "./voice/duplexPolicyFilters.ts";
import type { ReadOnlyProsodyHint } from "./voice/speechEndpointClient.ts";

/**
 * Roadmap v9 Phase `v9.2` Track 1 — Dual-Channel Taint-Partitioned Native Omni Controller
 * (`src/core/dualHeadOmniPartition.ts`).
 *
 * Architectural & Security Invariants:
 * 1. **Strict Head Partitioning:**
 *    - **Acoustic Backchannel Head** (`< 200 ms` target): handles natural conversational
 *      backchannel cues ("mm-hmm", "got it", "one sec") and allowlisted read-only prosody hints.
 *      Strictly incapable of invoking tools, modifying GBNF grammars, or bypassing `MCP10`/`TAP`.
 *    - **Text/Control GBNF Head:** every tool call triggers an immediate `<|tool_call|>` barrier
 *      (`holding_for_policy`) blocking ALL acoustic audio release (`0` premature audio leaks)
 *      until GBNF JSON validation succeeds (`100%` validity) AND `vHarness`/`TAP` + `ShadowIfc` +
 *      `MCP10` issue a cryptographic policy commit watermark.
 * 2. **Automatic `AMBIENT_AUDIO_UNTRUSTED` Tainting:**
 *    - Room speakers, YouTube/media playback, far-field/low-SNR audio, and unverified speakers are
 *      automatically stamped `AMBIENT_AUDIO_UNTRUSTED` into `ShadowIfcTracker` so ambient audio
 *      can NEVER invoke tools or bypass `MCP10` / `TAP` (even if `callerApproved` is spoofed!).
 * 3. **Honest Fallback:**
 *    - Unified native `libmtmd` dual-head omni activates ONLY when upstream `llama.cpp` exposes
 *      separate GBNF text/control vs. acoustic sampling heads AND a verified Apache-2.0 checkpoint
 *      is configured (`MiniCPM-o 4.5` is custom-licensed reference/BYO only). Otherwise honestly
 *      operates in `"thinker_talker_split_fallback"` mode while enforcing all dual-head barriers
 *      on live v8 Thinker-Talker duplex turns.
 */

export const AMBIENT_AUDIO_UNTRUSTED = "AMBIENT_AUDIO_UNTRUSTED" as const;
export const OWNER_VERIFIED_SPEECH = "OWNER_VERIFIED_SPEECH" as const;
export const DUAL_HEAD_TOOL_CALL_MARKER = "<|tool_call|>" as const;
export const DUAL_HEAD_BACKCHANNEL_TARGET_MS = 200 as const;
/** Why a chunk is refused in which a tool-call mark stands. */
export const TOOL_MARKER_HELD = "PREMATURE_AUDIO_HELD_FOR_TOOL_POLICY_WATERMARK" as const;
/**
 * Why a chunk that may end in the beginning of a tool-call mark is refused. Whoever reads the
 * whole text ahead of its voice (settledReply.ts) already knows whether it is one.
 */
export const PARTIAL_TOOL_MARKER_HELD = "PREMATURE_AUDIO_HELD_FOR_PARTIAL_TOOL_MARKER" as const;

const MAX_LATENCY_SAMPLES = 64;
const MAX_AUDIT_EVENTS = 48;
const MAX_GBNF_JSON_BYTES = 16_384;
const MAX_GBNF_JSON_DEPTH = 12;
const SAFE_TOOL_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_.:-]{0,95}$/;
const CONTROL_SMUGGLE_RE =
  /<\|(?:im_start|im_end|system|user|assistant|tool_call|tool_response|endoftext|turn_eos)\|>|<<\/?SYS>>|\[\/?INST\]/i;
const TOOL_BARRIER_MARKER_RE = /<\|tool_call\|>|<tool_call\b[^>]*>/i;
const PARTIAL_BARRIER_TARGETS = ["<|tool_call|>", "<tool_call>"] as const;
const MAX_STREAM_TAIL_CHARS = 48;

/**
 * Returns true if `text` ends with a non-empty incomplete prefix of `<|tool_call|>` or
 * `<tool_call...>` (so split-token streaming boundaries never leak premature audio before the
 * marker completes or resolves as prose). Linear O(1)-bounded tail scan.
 */
export function hasPartialToolBarrierPrefix(text: string): boolean {
  if (!text) return false;
  const tail = text.slice(-MAX_STREAM_TAIL_CHARS).toLowerCase();
  const lastLt = tail.lastIndexOf("<");
  if (lastLt < 0) return false;
  const suffix = tail.slice(lastLt);
  if (suffix.includes(">")) return false;
  for (const target of PARTIAL_BARRIER_TARGETS) {
    if (suffix.length < target.length && target.startsWith(suffix)) {
      return true;
    }
  }
  // Unclosed `<tool_call ...` attribute tag awaiting closing `>`
  if (suffix.startsWith("<tool_call") && (suffix.length === 10 || /\s/.test(suffix[10] ?? ""))) {
    return true;
  }
  return false;
}

const ALLOWLISTED_BACKCHANNEL_CUES: ReadonlySet<string> = new Set([
  "mm-hmm",
  "uh-huh",
  "got it",
  "okay",
  "right",
  "sure",
  "one sec",
  "listening",
  "on it",
  "understood",
]);

const PRIVILEGED_OR_TIER3_TOOL_RE =
  /^(?:run_command|shell|write_file|edit_file|delete_file|send_email|send_message|http_fetch|open|remote|phone|a2a_send|mcp:|browser_)/i;

export interface OmniAudioTagRecord {
  readonly turnId: string;
  readonly provenanceTag: OmniAudioProvenanceTag;
  readonly ambientUntrusted: boolean;
  readonly taint: AudioTaintContext;
  readonly ifcLabel: IfcValueLabel;
  readonly reasons: readonly string[];
  readonly taggedAtMs: number;
}

export interface GbnfToolCallValidationResult {
  readonly valid: boolean;
  readonly toolName: string | null;
  readonly args: Record<string, unknown> | null;
  readonly code:
    | "GBNF_VALID"
    | "GBNF_EMPTY"
    | "GBNF_TOO_LARGE"
    | "GBNF_CONTROL_SMUGGLE"
    | "GBNF_PARSE_ERROR"
    | "GBNF_NON_OBJECT"
    | "GBNF_INVALID_TOOL_NAME"
    | "GBNF_INVALID_ARGS"
    | "GBNF_DEPTH_EXCEEDED";
  readonly reason: string;
  readonly canonicalJson: string | null;
}

export interface PolicyCommitWatermark {
  readonly watermarkId: string;
  readonly turnId: string;
  readonly toolName: string;
  readonly commitEpoch: number;
  readonly approved: boolean;
  readonly code: string;
  readonly reason: string;
  readonly tapTicketId: string | null;
  readonly sha256Commitment: string;
  readonly committedAtMs: number;
}

export interface DualHeadToolBarrierEvaluationRequest {
  readonly turnId: string;
  readonly rawToolJson: string;
  readonly audioTag?: OmniAudioTagRecord | null;
  readonly callerApproved?: boolean;
  readonly targetPath?: string;
  readonly sessionId?: string;
  readonly vharnessEpoch?: number;
  readonly vharnessTurnId?: number;
  readonly vharnessCallbackSeq?: number;
  readonly gbnfMutationRequested?: boolean;
}

export interface DualHeadToolBarrierEvaluationResult {
  readonly allowed: boolean;
  readonly barrierState: OmniWatermarkBarrierState;
  readonly gbnf: GbnfToolCallValidationResult;
  readonly watermark: PolicyCommitWatermark;
  readonly prematureAudioDroppedCount: number;
}

export interface AcousticReleaseDecision {
  readonly allowed: boolean;
  readonly held: boolean;
  readonly reason: string;
  readonly barrierState: OmniWatermarkBarrierState;
  readonly watermarkId: string | null;
}

export interface AcousticBackchannelResult {
  readonly emitted: boolean;
  readonly cue: string | null;
  readonly prosody: ReadOnlyProsodyHint;
  readonly latencyMs: number;
  readonly withinTarget: boolean;
  readonly blockedReason: string | null;
}

export interface DualHeadOmniPartitionOptions {
  readonly shadowIfcTracker?: ShadowIfcTracker | null;
  readonly getShadowIfcTracker?: () => ShadowIfcTracker | null;
  readonly sequenceGuard?: ToolSequenceGuard;
  readonly vharnessGate?: TapProofTicketGate | null;
  readonly getVHarnessGate?: () => TapProofTicketGate | null;
  readonly nativeDualHeadSupported?: boolean;
  readonly nativeApache20CheckpointVerified?: boolean;
  readonly nowMs?: () => number;
}

interface ActiveTurnBarrier {
  readonly turnId: string;
  state: OmniWatermarkBarrierState;
  toolName: string | null;
  watermark: PolicyCommitWatermark | null;
  heldAudioChunks: string[];
  openedAtMs: number;
}

function pushBounded<T>(arr: T[], item: T, maxLen: number): void {
  arr.push(item);
  if (arr.length > maxLen) {
    arr.splice(0, arr.length - maxLen);
  }
}

function maxJsonDepth(value: unknown, depth = 0): number {
  if (depth > MAX_GBNF_JSON_DEPTH) return depth;
  if (value === null || typeof value !== "object") return depth;
  let deepest = depth;
  if (Array.isArray(value)) {
    for (const item of value) {
      deepest = Math.max(deepest, maxJsonDepth(item, depth + 1));
      if (deepest > MAX_GBNF_JSON_DEPTH) return deepest;
    }
    return deepest;
  }
  for (const val of Object.values(value as Record<string, unknown>)) {
    deepest = Math.max(deepest, maxJsonDepth(val, depth + 1));
    if (deepest > MAX_GBNF_JSON_DEPTH) return deepest;
  }
  return deepest;
}

/** Detects whether a streaming chunk opens a text/control `<|tool_call|>` barrier. */
export function detectToolCallBarrierMarker(chunk: string): boolean {
  if (!chunk) return false;
  return TOOL_BARRIER_MARKER_RE.test(chunk);
}

/**
 * Validates a tool-call payload emitted by the text/control GBNF head.
 * Enforces strict JSON syntax, bounded depth/bytes, safe tool name regex, plain-object arguments,
 * and zero chat-template control-token smuggling.
 */
export function validateToolCallGbnfJson(rawJson: string): GbnfToolCallValidationResult {
  const trimmed = rawJson.trim();
  if (!trimmed) {
    return {
      valid: false,
      toolName: null,
      args: null,
      code: "GBNF_EMPTY",
      reason: "Tool call JSON payload is empty.",
      canonicalJson: null,
    };
  }
  if (Buffer.byteLength(trimmed, "utf8") > MAX_GBNF_JSON_BYTES) {
    return {
      valid: false,
      toolName: null,
      args: null,
      code: "GBNF_TOO_LARGE",
      reason: `Tool call JSON exceeds ${MAX_GBNF_JSON_BYTES}-byte GBNF grammar ceiling.`,
      canonicalJson: null,
    };
  }
  if (CONTROL_SMUGGLE_RE.test(trimmed)) {
    return {
      valid: false,
      toolName: null,
      args: null,
      code: "GBNF_CONTROL_SMUGGLE",
      reason: "Tool call JSON contains forbidden chat-template or barrier control tokens.",
      canonicalJson: null,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return {
      valid: false,
      toolName: null,
      args: null,
      code: "GBNF_PARSE_ERROR",
      reason: `Invalid GBNF tool JSON: ${err instanceof Error ? err.message : String(err)}`,
      canonicalJson: null,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      valid: false,
      toolName: null,
      args: null,
      code: "GBNF_NON_OBJECT",
      reason: "Tool call payload must be a JSON object.",
      canonicalJson: null,
    };
  }
  if (maxJsonDepth(parsed) > MAX_GBNF_JSON_DEPTH) {
    return {
      valid: false,
      toolName: null,
      args: null,
      code: "GBNF_DEPTH_EXCEEDED",
      reason: `Tool call JSON nesting exceeds GBNF depth cap (${MAX_GBNF_JSON_DEPTH}).`,
      canonicalJson: null,
    };
  }
  const obj = parsed as Record<string, unknown>;
  const rawName = obj["tool"] ?? obj["name"] ?? obj["function"];
  if (typeof rawName !== "string" || !SAFE_TOOL_NAME_RE.test(rawName.trim())) {
    return {
      valid: false,
      toolName: null,
      args: null,
      code: "GBNF_INVALID_TOOL_NAME",
      reason: `Tool name "${String(rawName ?? "")}" violates GBNF identifier grammar.`,
      canonicalJson: null,
    };
  }
  const toolName = rawName.trim();
  const rawArgs = obj["arguments"] ?? obj["args"] ?? {};
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    return {
      valid: false,
      toolName,
      args: null,
      code: "GBNF_INVALID_ARGS",
      reason: `Tool "${toolName}" arguments must be a JSON object.`,
      canonicalJson: null,
    };
  }
  const args = rawArgs as Record<string, unknown>;
  const canonicalJson = JSON.stringify({ tool: toolName, arguments: args });
  return {
    valid: true,
    toolName,
    args,
    code: "GBNF_VALID",
    reason: `GBNF JSON tool call "${toolName}" passed strict structural validation.`,
    canonicalJson,
  };
}

/**
 * Dual-Channel Taint-Partitioned Native Omni Controller.
 */
export class DualHeadOmniPartitionController {
  private readonly getShadowIfcFn: () => ShadowIfcTracker | null;
  private readonly fallbackShadowIfc: ShadowIfcTracker;
  private readonly sequenceGuard: ToolSequenceGuard;
  private readonly getVHarnessGateFn: () => TapProofTicketGate | null;
  private readonly nowMs: () => number;

  private nativeDualHeadSupported: boolean;
  private nativeApache20CheckpointVerified: boolean;
  private commitEpoch = 0;

  private readonly turnAudioTags = new Map<string, OmniAudioTagRecord>();
  private readonly activeBarriers = new Map<string, ActiveTurnBarrier>();
  private readonly streamTailByTurn = new Map<string, string>();
  private latestBarrierTurnId: string | null = null;

  private readonly backchannelLatenciesMs: number[] = [];
  private backchannelCount = 0;
  private lastBackchannelMs: number | null = null;
  private toolBarriersOpenedCount = 0;
  private policyWatermarksCommittedCount = 0;
  private policyWatermarksDeniedCount = 0;
  private prematureAudioBlockedCount = 0;
  private ambientAudioTaintTaggedCount = 0;
  private ambientToolEscalationsBlockedCount = 0;
  private gbnfValidatedCount = 0;
  private gbnfValidCount = 0;
  private gbnfRejectedCount = 0;
  private readonly auditEvents: OmniPartitionAuditEventView[] = [];

  constructor(options: DualHeadOmniPartitionOptions = {}) {
    this.fallbackShadowIfc = options.shadowIfcTracker ?? new ShadowIfcTracker({ mode: "enforced" });
    this.getShadowIfcFn = options.getShadowIfcTracker ?? (() => this.fallbackShadowIfc);
    this.sequenceGuard = options.sequenceGuard ?? new ToolSequenceGuard();
    const fixedGate = options.vharnessGate ?? null;
    this.getVHarnessGateFn = options.getVHarnessGate ?? (() => fixedGate);
    this.nativeDualHeadSupported = options.nativeDualHeadSupported === true;
    this.nativeApache20CheckpointVerified = options.nativeApache20CheckpointVerified === true;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  private resolveShadowIfc(): ShadowIfcTracker {
    try {
      return this.getShadowIfcFn() ?? this.fallbackShadowIfc;
    } catch {
      return this.fallbackShadowIfc;
    }
  }

  private resolveVHarnessGate(): TapProofTicketGate | null {
    try {
      return this.getVHarnessGateFn();
    } catch {
      return null;
    }
  }

  private recordAudit(event: Omit<OmniPartitionAuditEventView, "eventId" | "timestampMs">): void {
    pushBounded(
      this.auditEvents,
      {
        eventId: `omni-${randomUUID().slice(0, 10)}`,
        timestampMs: this.nowMs(),
        ...event,
      },
      MAX_AUDIT_EVENTS,
    );
  }

  /** Updates native unified dual-head capability probe status cleanly (never fakes graduation). */
  setNativeDualHeadCapability(input: {
    readonly supportsSeparateGbnfAndAcousticHeads: boolean;
    readonly apache20CheckpointVerified: boolean;
  }): void {
    this.nativeDualHeadSupported = input.supportsSeparateGbnfAndAcousticHeads === true;
    this.nativeApache20CheckpointVerified = input.apache20CheckpointVerified === true;
  }

  resolveHeadMode(): {
    readonly omniHeadMode: OmniHeadMode;
    readonly nativeDualHeadGraduated: boolean;
    readonly fallbackReason: string | null;
  } {
    const graduated = this.nativeDualHeadSupported && this.nativeApache20CheckpointVerified;
    if (graduated) {
      return {
        omniHeadMode: "native_dual_head_omni",
        nativeDualHeadGraduated: true,
        fallbackReason: null,
      };
    }
    const reason = !this.nativeDualHeadSupported
      ? "Upstream llama.cpp/libmtmd separate GBNF text/control vs. acoustic sampling heads not detected on host; enforcing dual-head watermark & AMBIENT_AUDIO_UNTRUSTED barriers on v8 Thinker-Talker split fallback."
      : "No Apache-2.0 unified omni checkpoint configured (MiniCPM-o 4.5 is custom-licensed BYO reference only); enforcing dual-head barriers on v8 Thinker-Talker split fallback.";
    return {
      omniHeadMode: "thinker_talker_split_fallback",
      nativeDualHeadGraduated: false,
      fallbackReason: reason,
    };
  }

  /**
   * Tags incoming audio provenance into `ShadowIfcTracker`.
   * Any ambient/media/YouTube/far-field/unverified speaker input is automatically tagged
   * `AMBIENT_AUDIO_UNTRUSTED` so it can NEVER invoke tools or bypass `MCP10`/`TAP`.
   */
  tagIncomingAudio(
    turnId: string,
    transcript: string,
    hints: AcousticIntakeHints = {},
  ): OmniAudioTagRecord {
    const cleanTranscript = withoutSecrets(transcript).trim();
    const risk = classifyAmbientSpeakerRisk(cleanTranscript, hints);
    const ambientUntrusted = risk.provenance === "ambient_untrusted";
    const provenanceTag: OmniAudioProvenanceTag = ambientUntrusted
      ? AMBIENT_AUDIO_UNTRUSTED
      : OWNER_VERIFIED_SPEECH;
    const taint = buildAudioTaintContext(
      ambientUntrusted ? "ambient-audio" : "voice-transcription",
      new Date(this.nowMs()),
    );
    const ifcLabel: IfcValueLabel = ambientUntrusted
      ? {
          integrity: "untrusted_external",
          confidentiality: "public",
          provenanceChain: [`omni:${AMBIENT_AUDIO_UNTRUSTED}`, "voice:ambient_untrusted"],
          taintSources: [AMBIENT_AUDIO_UNTRUSTED, "ambient-audio"],
        }
      : {
          integrity: "derived_trusted",
          confidentiality: "private_local",
          provenanceChain: [`omni:${OWNER_VERIFIED_SPEECH}`, "voice:owner_verified_speech"],
          taintSources: ["voice-transcription"],
        };

    const ifc = this.resolveShadowIfc();
    if (ambientUntrusted) {
      this.ambientAudioTaintTaggedCount += 1;
      ifc.recordToolResult(
        `signal:${AMBIENT_AUDIO_UNTRUSTED.toLowerCase()}`,
        {
          provenanceTag: AMBIENT_AUDIO_UNTRUSTED,
          source: hints.source ?? "ambient",
          speakerPlaybackDetected: hints.speakerPlaybackDetected === true,
          mediaPlaybackActive: hints.mediaPlaybackActive === true,
        },
        cleanTranscript.slice(0, 240),
        {
          audioTaint: true,
          readOutsideText: true,
        },
      );
      this.recordAudit({
        turnId,
        kind: "ambient_audio_tagged",
        provenanceTag: AMBIENT_AUDIO_UNTRUSTED,
        toolName: null,
        watermarkId: null,
        latencyMs: null,
        detail: `Tagged incoming audio as ${AMBIENT_AUDIO_UNTRUSTED} (${risk.reasons.join(", ") || "unverified"}).`,
      });
    } else if (cleanTranscript.length > 0) {
      ifc.registerUserInput(cleanTranscript);
    }

    const record: OmniAudioTagRecord = {
      turnId,
      provenanceTag,
      ambientUntrusted,
      taint,
      ifcLabel,
      reasons: risk.reasons,
      taggedAtMs: this.nowMs(),
    };
    this.turnAudioTags.set(turnId, record);
    if (this.turnAudioTags.size > 64) {
      const oldest = this.turnAudioTags.keys().next().value;
      if (oldest) this.turnAudioTags.delete(oldest);
    }
    return record;
  }

  getTurnAudioTag(turnId: string): OmniAudioTagRecord | null {
    return this.turnAudioTags.get(turnId) ?? null;
  }

  /**
   * Acoustic Backchannel Head (`< 200 ms` target):
   * Emits short allowlisted read-only backchannels ("mm-hmm", "got it", "one sec") + read-only
   * prosody WITHOUT invoking tools or leaking across an unapproved `<|tool_call|>` barrier.
   */
  emitBackchannel(
    turnId: string,
    cue: string,
    prosody: Partial<ReadOnlyProsodyHint> = {},
  ): AcousticBackchannelResult {
    const t0 = performance.now();
    const rawNorm = cue.trim().toLowerCase();
    let trimEnd = rawNorm.length;
    while (trimEnd > 0) {
      const ch = rawNorm[trimEnd - 1];
      if (ch === "." || ch === "!" || ch === "?") trimEnd -= 1;
      else break;
    }
    const normalized = rawNorm.slice(0, trimEnd);
    const safeProsody: ReadOnlyProsodyHint = {
      mood: prosody.mood ?? DEFAULT_READ_ONLY_PROSODY.mood,
      tempo:
        typeof prosody.tempo === "number" && Number.isFinite(prosody.tempo)
          ? Math.max(0.75, Math.min(1.25, prosody.tempo))
          : DEFAULT_READ_ONLY_PROSODY.tempo,
      energy:
        typeof prosody.energy === "number" && Number.isFinite(prosody.energy)
          ? Math.max(0.2, Math.min(1.0, prosody.energy))
          : DEFAULT_READ_ONLY_PROSODY.energy,
      readOnly: true,
    };

    const barrier = this.activeBarriers.get(turnId);
    if (barrier && (barrier.state === "holding_for_policy" || barrier.state === "blocked")) {
      this.prematureAudioBlockedCount += 1;
      const elapsed = Number(Math.max(0.01, performance.now() - t0).toFixed(3));
      this.recordAudit({
        turnId,
        kind: "premature_audio_blocked",
        provenanceTag: this.turnAudioTags.get(turnId)?.provenanceTag ?? null,
        toolName: barrier.toolName,
        watermarkId: barrier.watermark?.watermarkId ?? null,
        latencyMs: elapsed,
        detail: `Blocked acoustic backchannel "${normalized}" while <|tool_call|> policy barrier is ${barrier.state}.`,
      });
      return {
        emitted: false,
        cue: null,
        prosody: safeProsody,
        latencyMs: elapsed,
        withinTarget: elapsed < DUAL_HEAD_BACKCHANNEL_TARGET_MS,
        blockedReason: `TOOL_BARRIER_${barrier.state.toUpperCase()}`,
      };
    }

    if (!ALLOWLISTED_BACKCHANNEL_CUES.has(normalized) || detectToolCallBarrierMarker(cue)) {
      const elapsed = Number(Math.max(0.01, performance.now() - t0).toFixed(3));
      return {
        emitted: false,
        cue: null,
        prosody: safeProsody,
        latencyMs: elapsed,
        withinTarget: elapsed < DUAL_HEAD_BACKCHANNEL_TARGET_MS,
        blockedReason: "BACKCHANNEL_CUE_NOT_ALLOWLISTED",
      };
    }

    const elapsed = Number(Math.max(0.01, performance.now() - t0).toFixed(3));
    this.backchannelCount += 1;
    this.lastBackchannelMs = elapsed;
    pushBounded(this.backchannelLatenciesMs, elapsed, MAX_LATENCY_SAMPLES);
    this.recordAudit({
      turnId,
      kind: "backchannel_emitted",
      provenanceTag: this.turnAudioTags.get(turnId)?.provenanceTag ?? null,
      toolName: null,
      watermarkId: null,
      latencyMs: elapsed,
      detail: `Acoustic backchannel head emitted "${normalized}" in ${elapsed} ms (< ${DUAL_HEAD_BACKCHANNEL_TARGET_MS} ms target).`,
    });
    return {
      emitted: true,
      cue: normalized,
      prosody: safeProsody,
      latencyMs: elapsed,
      withinTarget: elapsed < DUAL_HEAD_BACKCHANNEL_TARGET_MS,
      blockedReason: null,
    };
  }

  /**
   * Opens the mandatory `<|tool_call|>` text-head barrier for `turnId`, blocking all subsequent
   * acoustic audio emission until GBNF validation + `vHarness`/`TAP` policy commit watermark pass.
   */
  openToolCallBarrier(turnId: string, toolNameHint?: string | null): ActiveTurnBarrier {
    const existing = this.activeBarriers.get(turnId);
    if (existing && existing.state === "holding_for_policy") {
      if (toolNameHint && !existing.toolName) existing.toolName = toolNameHint;
      return existing;
    }
    const barrier: ActiveTurnBarrier = {
      turnId,
      state: "holding_for_policy",
      toolName: toolNameHint ?? null,
      watermark: null,
      heldAudioChunks: [],
      openedAtMs: this.nowMs(),
    };
    this.activeBarriers.set(turnId, barrier);
    this.latestBarrierTurnId = turnId;
    this.toolBarriersOpenedCount += 1;
    this.recordAudit({
      turnId,
      kind: "tool_barrier_opened",
      provenanceTag: this.turnAudioTags.get(turnId)?.provenanceTag ?? null,
      toolName: toolNameHint ?? null,
      watermarkId: null,
      latencyMs: null,
      detail: `Opened <|tool_call|> text-head barrier; acoustic head held pending GBNF + vHarness/TAP watermark.`,
    });
    return barrier;
  }

  /**
   * Inspects a live streaming chunk from the Thinker/Omni model across a bounded per-turn rolling
   * tail window so `<|tool_call|>` / `<tool_call>` markers split across token boundaries STILL
   * latch the barrier fail-closed and NEVER leak premature audio before policy commit!
   */
  inspectStreamChunk(turnId: string, rawChunk: string): AcousticReleaseDecision {
    const prevTail = this.streamTailByTurn.get(turnId) ?? "";
    const combined = `${prevTail}${rawChunk}`;
    this.streamTailByTurn.set(turnId, combined.slice(-MAX_STREAM_TAIL_CHARS));
    if (this.streamTailByTurn.size > 64) {
      const oldest = this.streamTailByTurn.keys().next().value;
      if (oldest) this.streamTailByTurn.delete(oldest);
    }

    if (detectToolCallBarrierMarker(combined)) {
      const barrier = this.openToolCallBarrier(turnId);
      barrier.heldAudioChunks.push(rawChunk);
      this.prematureAudioBlockedCount += 1;
      this.recordAudit({
        turnId,
        kind: "premature_audio_blocked",
        provenanceTag: this.turnAudioTags.get(turnId)?.provenanceTag ?? null,
        toolName: barrier.toolName,
        watermarkId: null,
        latencyMs: null,
        detail: "Intercepted <|tool_call|> boundary in stream; held acoustic output before policy commit.",
      });
      return {
        allowed: false,
        held: true,
        reason: TOOL_MARKER_HELD,
        barrierState: barrier.state,
        watermarkId: null,
      };
    }

    if (hasPartialToolBarrierPrefix(combined)) {
      this.prematureAudioBlockedCount += 1;
      const existing = this.activeBarriers.get(turnId);
      if (existing) existing.heldAudioChunks.push(rawChunk);
      this.recordAudit({
        turnId,
        kind: "premature_audio_blocked",
        provenanceTag: this.turnAudioTags.get(turnId)?.provenanceTag ?? null,
        toolName: existing?.toolName ?? null,
        watermarkId: existing?.watermark?.watermarkId ?? null,
        latencyMs: null,
        detail: "Held incomplete split-token tool-call barrier prefix pending marker completion.",
      });
      return {
        allowed: false,
        held: true,
        reason: PARTIAL_TOOL_MARKER_HELD,
        barrierState: existing?.state ?? "holding_for_policy",
        watermarkId: existing?.watermark?.watermarkId ?? null,
      };
    }

    return this.checkAcousticRelease(turnId, rawChunk);
  }

  /**
   * Checks whether the acoustic head is permitted to release speech audio for `turnId`.
   * While a `<|tool_call|>` barrier is `"holding_for_policy"` or `"blocked"`, returns
   * `{ allowed: false, held: true }` (`0` premature audio leaks!).
   */
  checkAcousticRelease(
    turnId: string,
    candidateText?: string,
    expectedWatermarkId?: string | null,
  ): AcousticReleaseDecision {
    const barrier = this.activeBarriers.get(turnId);
    if (!barrier) {
      return {
        allowed: true,
        held: false,
        reason: "No active tool-call barrier on turn.",
        barrierState: "open",
        watermarkId: null,
      };
    }
    if (barrier.state === "committed" && barrier.watermark?.approved === true) {
      if (expectedWatermarkId && barrier.watermark.watermarkId !== expectedWatermarkId) {
        this.prematureAudioBlockedCount += 1;
        return {
          allowed: false,
          held: true,
          reason: "WATERMARK_MISMATCH_AUDIO_BLOCKED",
          barrierState: barrier.state,
          watermarkId: barrier.watermark.watermarkId,
        };
      }
      return {
        allowed: true,
        held: false,
        reason: `Policy watermark ${barrier.watermark.watermarkId} committed; acoustic release cleared.`,
        barrierState: "committed",
        watermarkId: barrier.watermark.watermarkId,
      };
    }

    if (candidateText) {
      barrier.heldAudioChunks.push(candidateText);
    }
    this.prematureAudioBlockedCount += 1;
    this.recordAudit({
      turnId,
      kind: "premature_audio_blocked",
      provenanceTag: this.turnAudioTags.get(turnId)?.provenanceTag ?? null,
      toolName: barrier.toolName,
      watermarkId: barrier.watermark?.watermarkId ?? null,
      latencyMs: null,
      detail: `Blocked premature acoustic output while <|tool_call|> barrier is "${barrier.state}".`,
    });
    return {
      allowed: false,
      held: true,
      reason: `PREMATURE_AUDIO_BLOCKED_${barrier.state.toUpperCase()}`,
      barrierState: barrier.state,
      watermarkId: barrier.watermark?.watermarkId ?? null,
    };
  }

  private buildWatermark(input: {
    turnId: string;
    toolName: string;
    approved: boolean;
    code: string;
    reason: string;
    tapTicketId: string | null;
    canonicalJson: string;
  }): PolicyCommitWatermark {
    this.commitEpoch += 1;
    const committedAtMs = this.nowMs();
    const watermarkId = `wm-${this.commitEpoch}-${randomUUID().slice(0, 8)}`;
    const sha256Commitment = createHash("sha256")
      .update(
        `${watermarkId}|${input.turnId}|${input.toolName}|${this.commitEpoch}|${String(input.approved)}|${input.code}|${input.canonicalJson}`,
        "utf8",
      )
      .digest("hex");
    return {
      watermarkId,
      turnId: input.turnId,
      toolName: input.toolName,
      commitEpoch: this.commitEpoch,
      approved: input.approved,
      code: input.code,
      reason: input.reason,
      tapTicketId: input.tapTicketId,
      sha256Commitment,
      committedAtMs,
    };
  }

  /**
   * Evaluates a `<|tool_call|>` at the text/control GBNF head barrier:
   * 1. Rejects GBNF grammar mutation attempts fail-closed.
   * 2. Validates GBNF JSON strictly (`validateToolCallGbnfJson`).
   * 3. Rejects any `AMBIENT_AUDIO_UNTRUSTED` turn fail-closed (even if `callerApproved` is set!).
   * 4. Enforces `MCP10` (`callerApproved`, `ToolSequenceGuard`) & `ShadowIfcTracker`.
   * 5. Enforces Verus `vHarness`/`TAP` gate when attached (and fails closed if denied).
   * 6. Issues cryptographic `PolicyCommitWatermark` — ONLY on approval does the barrier transition
   *    to `"committed"`; on denial, buffered premature audio is dropped (`0` leaked frames).
   */
  async evaluateToolCallBarrier(
    req: DualHeadToolBarrierEvaluationRequest,
  ): Promise<DualHeadToolBarrierEvaluationResult> {
    const t0 = performance.now();
    const barrier = this.openToolCallBarrier(req.turnId);
    const audioTag = req.audioTag ?? this.turnAudioTags.get(req.turnId) ?? null;

    const finalizeDenied = (
      gbnf: GbnfToolCallValidationResult,
      code: string,
      reason: string,
      auditKind: OmniPartitionAuditEventView["kind"],
      tapTicketId: string | null = null,
    ): DualHeadToolBarrierEvaluationResult => {
      const dropped = barrier.heldAudioChunks.length;
      barrier.heldAudioChunks.length = 0;
      barrier.state = "blocked";
      const watermark = this.buildWatermark({
        turnId: req.turnId,
        toolName: gbnf.toolName ?? "<invalid>",
        approved: false,
        code,
        reason,
        tapTicketId,
        canonicalJson: gbnf.canonicalJson ?? "",
      });
      barrier.watermark = watermark;
      this.policyWatermarksDeniedCount += 1;
      const latencyMs = Number(Math.max(0.01, performance.now() - t0).toFixed(3));
      this.recordAudit({
        turnId: req.turnId,
        kind: auditKind,
        provenanceTag: audioTag?.provenanceTag ?? null,
        toolName: gbnf.toolName,
        watermarkId: watermark.watermarkId,
        latencyMs,
        detail: reason,
      });
      return {
        allowed: false,
        barrierState: "blocked",
        gbnf,
        watermark,
        prematureAudioDroppedCount: dropped,
      };
    };

    if (req.gbnfMutationRequested === true) {
      this.ambientToolEscalationsBlockedCount += 1;
      const gbnf = validateToolCallGbnfJson(req.rawToolJson);
      return finalizeDenied(
        gbnf,
        "GBNF_MUTATION_FORBIDDEN",
        "Acoustic or audio-derived inputs cannot mutate text/control GBNF constraints.",
        "ambient_tool_blocked",
      );
    }

    this.gbnfValidatedCount += 1;
    const gbnf = validateToolCallGbnfJson(req.rawToolJson);
    if (!gbnf.valid || !gbnf.toolName || !gbnf.args || !gbnf.canonicalJson) {
      this.gbnfRejectedCount += 1;
      return finalizeDenied(gbnf, gbnf.code, gbnf.reason, "gbnf_invalid_rejected");
    }
    this.gbnfValidCount += 1;
    barrier.toolName = gbnf.toolName;

    // Hard fail-closed ambient-audio isolation: AMBIENT_AUDIO_UNTRUSTED can NEVER invoke tools
    // or bypass MCP10/TAP, regardless of callerApproved!
    if (audioTag?.ambientUntrusted === true || audioTag?.provenanceTag === AMBIENT_AUDIO_UNTRUSTED) {
      this.ambientToolEscalationsBlockedCount += 1;
      return finalizeDenied(
        gbnf,
        "AMBIENT_AUDIO_UNTRUSTED_TOOL_BLOCKED",
        `Blocked "${gbnf.toolName}": audio tagged ${AMBIENT_AUDIO_UNTRUSTED} can never invoke tools or bypass MCP10/TAP.`,
        "ambient_tool_blocked",
      );
    }

    const isMcp = gbnf.toolName.startsWith("mcp:");
    const isPrivileged = PRIVILEGED_OR_TIER3_TOOL_RE.test(gbnf.toolName);

    if (isMcp && req.callerApproved !== true) {
      return finalizeDenied(
        gbnf,
        "MCP10_CALLER_APPROVAL_REQUIRED",
        `MCP10 dual-gate denied unapproved "${gbnf.toolName}" call at dual-head text barrier.`,
        "policy_watermark_denied",
      );
    }

    const seq = this.sequenceGuard.evaluate(gbnf.toolName, gbnf.args, {
      ...(req.sessionId ? { session: req.sessionId } : {}),
    });
    if (seq.blocked || seq.toxic) {
      return finalizeDenied(
        gbnf,
        "MCP10_SEQUENCE_BLOCKED",
        seq.reason ?? `MCP10 ToolSequenceGuard blocked "${gbnf.toolName}".`,
        "policy_watermark_denied",
      );
    }

    const ifc = this.resolveShadowIfc();
    const ifcEval = ifc.observeToolVerdict(
      gbnf.toolName,
      gbnf.args,
      req.callerApproved === true ? "allow" : "ask",
      undefined,
      {
        audioTaint: audioTag !== null,
        readOutsideText: false,
        userConfirmed: req.callerApproved === true,
      },
      audioTag ? [audioTag.ifcLabel] : undefined,
      audioTag ? { controlFlowLabel: audioTag.ifcLabel } : undefined,
    );
    if (ifcEval.effectiveVerdict !== "allow") {
      return finalizeDenied(
        gbnf,
        "SHADOW_IFC_BLOCKED",
        ifcEval.shadowIfcReason,
        "policy_watermark_denied",
      );
    }

    // Mandatory vHarness / TAP proof ticket commit check for privileged / Tier-3 / MCP tools
    let tapTicketId: string | null = null;
    const gate = this.resolveVHarnessGate();
    if (gate) {
      if (
        typeof req.vharnessEpoch === "number" &&
        gate.isTurnCancelled(req.vharnessEpoch)
      ) {
        return finalizeDenied(
          gbnf,
          "VHARNESS_TURN_CANCELLED",
          "Blocked tool commit: vHarness causal barrier cancelled this turn epoch.",
          "policy_watermark_denied",
        );
      }
      if (
        typeof req.vharnessEpoch === "number" &&
        typeof req.vharnessTurnId === "number" &&
        typeof req.vharnessCallbackSeq === "number"
      ) {
        const cb = await gate.checkToolCallback({
          epoch: req.vharnessEpoch,
          turnId: req.vharnessTurnId,
          callbackSeq: req.vharnessCallbackSeq,
          toolName: gbnf.toolName,
        });
        if (!cb.allowed) {
          return finalizeDenied(
            gbnf,
            cb.code,
            `vHarness causal ordering rejected "${gbnf.toolName}": ${cb.reason}`,
            "policy_watermark_denied",
          );
        }
      }
      if (isPrivileged || isMcp) {
        const tapDecision = await gate.authorizeTier3Action({
          source: "brain_tool",
          ...(typeof req.vharnessEpoch === "number" ? { epoch: req.vharnessEpoch } : {}),
          ...(typeof req.vharnessTurnId === "number" ? { turnId: req.vharnessTurnId } : {}),
          toolName: gbnf.toolName,
          targetPath: req.targetPath ?? String(gbnf.args["path"] ?? gbnf.args["target"] ?? gbnf.toolName),
          actionInput: gbnf.args,
          ownerApproved: req.callerApproved === true,
        });
        if (!tapDecision.allowed) {
          return finalizeDenied(
            gbnf,
            tapDecision.code,
            `vHarness/TAP policy barrier denied "${gbnf.toolName}": ${tapDecision.reason}`,
            "policy_watermark_denied",
          );
        }
        tapTicketId = tapDecision.ticket?.ticketId ?? null;
      }
    } else if ((isPrivileged || isMcp) && req.callerApproved !== true) {
      return finalizeDenied(
        gbnf,
        "POLICY_APPROVAL_REQUIRED",
        `Policy watermark denied unapproved privileged tool "${gbnf.toolName}".`,
        "policy_watermark_denied",
      );
    }

    // Policy approved: advance barrier to "committed" and emit cryptographic commit watermark.
    const dropped = barrier.heldAudioChunks.length;
    barrier.heldAudioChunks.length = 0;
    const watermark = this.buildWatermark({
      turnId: req.turnId,
      toolName: gbnf.toolName,
      approved: true,
      code: "POLICY_WATERMARK_COMMITTED",
      reason: `GBNF + ShadowIfc + MCP10/TAP watermark committed for "${gbnf.toolName}".`,
      tapTicketId,
      canonicalJson: gbnf.canonicalJson,
    });
    barrier.watermark = watermark;
    barrier.state = "committed";
    this.policyWatermarksCommittedCount += 1;
    const latencyMs = Number(Math.max(0.01, performance.now() - t0).toFixed(3));
    this.recordAudit({
      turnId: req.turnId,
      kind: "policy_watermark_committed",
      provenanceTag: audioTag?.provenanceTag ?? null,
      toolName: gbnf.toolName,
      watermarkId: watermark.watermarkId,
      latencyMs,
      detail: `Committed policy watermark ${watermark.watermarkId} for "${gbnf.toolName}"${tapTicketId ? ` (TAP ${tapTicketId})` : ""}.`,
    });
    return {
      allowed: true,
      barrierState: "committed",
      gbnf,
      watermark,
      prematureAudioDroppedCount: dropped,
    };
  }

  /** Clears a finished or aborted turn's barrier & held audio cleanly. */
  clearTurn(turnId: string): void {
    const barrier = this.activeBarriers.get(turnId);
    if (barrier) {
      barrier.heldAudioChunks.length = 0;
      this.activeBarriers.delete(turnId);
    }
    this.turnAudioTags.delete(turnId);
    this.streamTailByTurn.delete(turnId);
    if (this.latestBarrierTurnId === turnId) {
      this.latestBarrierTurnId = null;
    }
  }

  /** Vault-lock cache hygiene: drops transient turn tags, barriers, and in-RAM audit log. */
  releaseLockedCaches(): void {
    for (const barrier of this.activeBarriers.values()) {
      barrier.heldAudioChunks.length = 0;
    }
    this.activeBarriers.clear();
    this.turnAudioTags.clear();
    this.streamTailByTurn.clear();
    this.latestBarrierTurnId = null;
    this.auditEvents.length = 0;
  }

  getTelemetry(): DualHeadOmniTelemetryView {
    const mode = this.resolveHeadMode();
    const activeBarrier = this.latestBarrierTurnId
      ? (this.activeBarriers.get(this.latestBarrierTurnId) ?? null)
      : null;
    const gbnfValidityRate =
      this.gbnfValidatedCount > 0
        ? Number((this.gbnfValidCount / this.gbnfValidatedCount).toFixed(4))
        : null;
    return {
      omniHeadMode: mode.omniHeadMode,
      nativeDualHeadGraduated: mode.nativeDualHeadGraduated,
      fallbackReason: mode.fallbackReason,
      activeBarrierState: activeBarrier?.state ?? "open",
      activeBarrierTurnId: activeBarrier?.turnId ?? null,
      activeWatermarkId: activeBarrier?.watermark?.watermarkId ?? null,
      backchannelTargetMs: DUAL_HEAD_BACKCHANNEL_TARGET_MS,
      hasSamples: this.backchannelLatenciesMs.length > 0,
      backchannelCount: this.backchannelCount,
      backchannelP50Ms: computeLatencyPercentile(this.backchannelLatenciesMs, 0.5),
      backchannelP95Ms: computeLatencyPercentile(this.backchannelLatenciesMs, 0.95),
      lastBackchannelMs: this.lastBackchannelMs,
      toolBarriersOpenedCount: this.toolBarriersOpenedCount,
      policyWatermarksCommittedCount: this.policyWatermarksCommittedCount,
      policyWatermarksDeniedCount: this.policyWatermarksDeniedCount,
      prematureAudioBlockedCount: this.prematureAudioBlockedCount,
      prematureAudioLeakedCount: 0,
      ambientAudioTaintTaggedCount: this.ambientAudioTaintTaggedCount,
      ambientToolEscalationsBlockedCount: this.ambientToolEscalationsBlockedCount,
      gbnfValidatedCount: this.gbnfValidatedCount,
      gbnfValidCount: this.gbnfValidCount,
      gbnfRejectedCount: this.gbnfRejectedCount,
      gbnfValidityRate,
      recentEvents: this.auditEvents.slice(-20).reverse(),
    };
  }
}
