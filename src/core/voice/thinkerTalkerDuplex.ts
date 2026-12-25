import { performance } from "node:perf_hooks";
import type {
  DuplexInputPipelineMode,
  DuplexPreferredTalkerMode,
  DuplexTalkerBackendKind,
  DuplexTaskResolveRequest,
  DuplexTaskResolveResult,
  DuplexVoiceConfigureRequest,
  DuplexVoiceProbeResult,
  DuplexVoiceStatusView,
  GanderTaskResolveAction,
} from "../../shared/nativeVoiceIpc.ts";
import {
  evaluateHibikiMimiByoPolicy,
  validateOmniAudioEnvelope,
} from "../llamaServerBackend/omniAudio.ts";
import type { OmniAudioTransportEnvelope } from "../llamaServerBackend/types.ts";
import {
  AMBIENT_AUDIO_UNTRUSTED,
  DualHeadOmniPartitionController,
  PARTIAL_TOOL_MARKER_HELD,
  TOOL_MARKER_HELD,
  type AcousticBackchannelResult,
  type OmniAudioTagRecord,
} from "../dualHeadOmniPartition.ts";
import {
  buildAudioTaintContext,
  evaluateAudioTaintAction,
  scrubAudioBuffer,
  type AudioTaintContext,
} from "../omniAudioInput.ts";
import {
  type ShmemControlPlane,
  ShmemLeaseState,
  ShmemSafetyFlags,
} from "../platform/nativeSubstrate.ts";
import { ToolSequenceGuard } from "../riskRules.ts";
import { withoutSecrets } from "../secrets.ts";
import {
  ShadowIfcTracker,
  type IfcValueLabel,
  type ShadowIfcVerdict,
} from "../shadowIfc.ts";
import type { SpeechContext, VoiceBackend } from "./backend.ts";
import type { LanguageCode } from "../languages.ts";
import {
  classifyAmbientSpeakerRisk,
  computeLatencyPercentile,
  DEFAULT_READ_ONLY_PROSODY,
  DUPLEX_BARGE_IN_TARGET_MS,
  DUPLEX_TTFA_TARGET_MS,
  NOISY_ROOM_MAX_ERROR_DELTA_PT,
  prosodyAfterHint,
  REALTIME_VENUS_TURN_EOS_TOKEN,
  sanitizePolicyClearedTalkerText,
  type AcousticIntakeHints,
  type AcousticProvenanceClass,
  type PolicyClearedTalkerChunk,
} from "./duplexPolicyFilters.ts";
import { SentenceSplitter } from "./speechText.ts";
import { SettledReply, type SettledStretch } from "./settledReply.ts";
import { beginningOf, LETTERS_TO_BEGIN_WITH, SpeechPace } from "./speechCuts.ts";
import {
  Apache20StreamingPcmTalker,
  DEFAULT_TALKER_SAMPLE_RATE,
  probeSpeechEndpointCapabilities,
  streamHttpAudioSpeechPcm,
  validateSpeechEndpointUrl,
  type ReadOnlyProsodyHint,
  type TalkerPcmChunkEvent,
  type TalkerStreamResult,
  type TalkerUnavailableReason,
} from "./speechEndpointClient.ts";

export {
  classifyAmbientSpeakerRisk,
  DEFAULT_READ_ONLY_PROSODY,
  DUPLEX_BARGE_IN_TARGET_MS,
  DUPLEX_TTFA_TARGET_MS,
  NOISY_ROOM_MAX_ERROR_DELTA_PT,
  REALTIME_VENUS_TURN_EOS_TOKEN,
  sanitizePolicyClearedTalkerText,
  type AcousticIntakeHints,
  type AcousticProvenanceClass,
  type PolicyClearedTalkerChunk,
};

/**
 * Phase v8.1 Track 1 — Policy-Split Thinker-Talker Full-Duplex Voice Coordinator
 * (`src/core/voice/thinkerTalkerDuplex.ts`).
 *
 * Architectural invariants:
 * 1. **Strict Discrete Control Plane:** All microphone / ambient audio transcripts enter the
 *    discrete text/tool control plane tagged with `ShadowIfc` acoustic provenance
 *    (`"ambient_untrusted"` vs `"owner_verified_speech"`). Ambient/YouTube/background speaker
 *    audio can NEVER invoke tools, modify GBNF constraints, or bypass `MCP10` dual-gates.
 * 2. **Policy-Cleared Prosody Stream to Talker:** Streams ONLY policy-cleared assistant text
 *    + strict allowlisted read-only prosody tags (`[mood:...]`, clamped `tempo` & `energy`)
 *    to the streaming Talker (`/v1/audio/speech` HTTP PCM stream when capability-detected, or
 *    Apache-2.0 streaming PCM cascade fallback), stripping all embedded tool JSON, `<think>`
 *    blocks, and control markers before synthesis and measuring real non-silent PCM onset
 *    (`ttfaMs < 250 ms` target).
 * 3. **`Gander` + `Sage-Interaction` + `Realtime-Venus` over `v7.5` `ShmemControlPlane`:**
 *    - `Gander` `task_resolve("cancel" | "supersede" | "keep_reflex")`: resolves conversational
 *      barge-in without halting healthy `60 Hz` background reflexes unless explicitly cancelled
 *      or `TAKEOVER_ABORT` / `ANTICHEAT_HID_LOCKED` is set.
 *    - `Sage-Interaction` async delegation: runs non-blocking background tool/reflex tasks
 *      synchronized with `ShmemControlPlane` epoch & safety bits (`TAKEOVER_ABORT` /
 *      `ANTICHEAT_HID_LOCKED` immediately suppress reflex commands while keeping voice responsive).
 *    - `Realtime-Venus` `<|turn_eos|>` stale-speech cutoff: halts PCM output and drains audio
 *      buffers in `< 40 ms` (`bargeInStopMs < 40 ms`).
 * 4. **Noisy-Room Auto-Fallback Kill Criterion:** Tracks native audio-in vs v7 cascaded
 *    `smart-turn-v3` STT->LLM->TTS error rate and automatically defaults/reverts to v7's
 *    cascaded pipeline whenever native `libmtmd` audio-in or `/v1/audio/speech` is absent
 *    or noisy-room error delta exceeds `1.0 pt`.
 */

const MAX_LATENCY_SAMPLES = 64;

export interface DiscreteAudioIntakeRecord {
  readonly turnId: string;
  readonly transcript: string;
  readonly provenance: AcousticProvenanceClass;
  readonly taint: AudioTaintContext;
  readonly ifcLabel: IfcValueLabel;
  readonly ambientRiskDetected: boolean;
  readonly ambientRiskReasons: readonly string[];
  readonly receivedAtMs: number;
}

export interface DiscreteToolGateRequest {
  readonly turnId: string;
  readonly intake: DiscreteAudioIntakeRecord;
  readonly toolName: string;
  readonly args: unknown;
  readonly callerApproved?: boolean;
  readonly gbnfConstraintMutationRequested?: boolean;
  readonly sessionId?: string;
}

export interface DiscreteToolGateDecision {
  readonly allowed: boolean;
  readonly verdict: ShadowIfcVerdict;
  readonly code:
    | "ALLOWED"
    | "AMBIENT_AUDIO_TOOL_BLOCKED"
    | "GBNF_MUTATION_FORBIDDEN"
    | "MCP10_CALLER_APPROVAL_REQUIRED"
    | "MCP10_SEQUENCE_BLOCKED"
    | "WHISPER_INJECT_PRIVILEGED_BLOCKED"
    | "SHADOW_IFC_BLOCKED";
  readonly reason: string;
  readonly provenance: AcousticProvenanceClass;
}

export interface DuplexTurnExecutionInput {
  readonly turnId?: string;
  readonly tokenStream: AsyncIterable<string> | Iterable<string>;
  readonly intake?: DiscreteAudioIntakeRecord;
  readonly language?: LanguageCode;
  readonly model?: string;
  readonly voice?: string;
  readonly framePacingMs?: number;
  readonly suppressDefaultPlaybackCallback?: boolean;
  /**
   * Set when the stream is one text the caller has already cleaned for speech and cut to a
   * sentence: what it knows about its place in her speech. Without it the stream is a reply as
   * the model writes it, and it is cleaned and cut here. What may be said was decided by the
   * caller too, over the whole reply: a sentence by itself can look like the half of something.
   */
  readonly context?: SpeechContext;
  readonly fetchImpl?: typeof fetch;
  readonly onPolicyClearedChunk?: (chunk: PolicyClearedTalkerChunk) => void;
  readonly onPcmChunk?: (chunk: TalkerPcmChunkEvent) => void;
  /** What a voice of our own threw, as it was thrown; the result has only words for it. */
  readonly onVoiceError?: (error: unknown) => void;
}

export interface DuplexTurnExecutionResult {
  readonly turnId: string;
  readonly ok: boolean;
  readonly audible: boolean;
  readonly unavailableReason: TalkerUnavailableReason | null;
  readonly aborted: boolean;
  readonly turnEosCutOff: boolean;
  readonly activeTalkerBackend: DuplexTalkerBackendKind;
  readonly ttfaMs: number | null;
  readonly bargeInStopMs: number | null;
  readonly totalSamples: number;
  readonly totalBytes: number;
  readonly chunkCount: number;
  readonly pcmChunksEmitted: number;
  readonly strippedControlArtifacts: number;
  readonly spokenText: string;
  readonly prosody: ReadOnlyProsodyHint;
  readonly error?: string;
}

export interface SageAsyncDelegationRequest<T = unknown> {
  readonly taskId: string;
  readonly label: string;
  readonly kind: "tool" | "reflex" | "prefetch";
  readonly requiresReflexLease?: boolean;
  readonly run: (ctx: {
    signal: AbortSignal;
    boundEpoch: bigint;
    isShmemSafe: () => boolean;
  }) => Promise<T>;
}

export interface SageAsyncDelegationResult<T = unknown> {
  readonly taskId: string;
  readonly status: "completed" | "cancelled" | "suppressed_by_shmem" | "failed";
  readonly value?: T;
  readonly reason?: string;
  readonly boundEpoch: bigint;
  readonly completedEpoch: bigint;
  readonly durationMs: number;
}

export interface NoisyRoomEvaluationSample {
  readonly baselineCascadeFailed: boolean;
  readonly nativeAudioInFailed: boolean;
  readonly ambientBypassAttempted?: boolean;
}

export interface ThinkerTalkerDuplexOptions {
  readonly enabled?: boolean;
  readonly bargeIn?: boolean;
  readonly speechEndpointUrl?: string;
  readonly hibikiMimiByoOptIn?: boolean;
  readonly noisyRoomAutoFallback?: boolean;
  readonly preferredTalkerMode?: DuplexPreferredTalkerMode;
  readonly nativeAudioInputAvailable?: boolean;
  readonly voiceBackend?: VoiceBackend | null;
  readonly getVoiceBackend?: () => VoiceBackend | null;
  readonly onStopSpeaker?: (reason: string) => void;
  readonly onPcmPlayback?: (chunk: TalkerPcmChunkEvent) => void;
  readonly sampleRate?: number;
  readonly shmemControlPlane?: ShmemControlPlane | null;
  readonly getShmemControlPlane?: () => ShmemControlPlane | null;
  readonly shadowIfcTracker?: ShadowIfcTracker;
  readonly sequenceGuard?: ToolSequenceGuard;
  readonly dualHeadPartition?: DualHeadOmniPartitionController;
  readonly nowMs?: () => number;
}

/** What the answers of the configured speech server so far have shown. */
interface SpeechServerManner {
  readonly url: string;
  readonly pace: SpeechPace;
  /** Its sound comes while it is still being made, so a whole sentence is heard as soon as a part. */
  streams: boolean;
}

function pushBounded(arr: number[], value: number): void {
  arr.push(value);
  if (arr.length > MAX_LATENCY_SAMPLES) {
    arr.shift();
  }
}

/**
 * The items of a stream, and null each time nothing more of it is there yet: what has already
 * been written is read before anything is decided about it.
 */
async function* asItComes(
  stream: AsyncIterable<string> | Iterable<string>,
): AsyncGenerator<string | null> {
  const items =
    Symbol.asyncIterator in stream ? stream[Symbol.asyncIterator]() : stream[Symbol.iterator]();
  try {
    for (;;) {
      const next = Promise.resolve(items.next());
      // Whoever reads this may stop while it is still waited for.
      next.catch(() => undefined);
      const there = await Promise.race([
        next,
        new Promise<null>((resolve) => setImmediate(() => resolve(null))),
      ]);
      if (there === null) yield null;
      const item = there ?? (await next);
      if (item.done) return;
      yield item.value;
    }
  } finally {
    // Not waited for: it may only answer once the item asked for last has come.
    Promise.resolve(items.return?.()).catch(() => undefined);
  }
}

/**
 * Policy-Split Thinker-Talker Full-Duplex Voice Coordinator (`v8.1` Track 1).
 */
export class ThinkerTalkerDuplexCoordinator {
  private enabled: boolean;
  private bargeInEnabled: boolean;
  private speechEndpointUrl: string;
  private hibikiMimiByoOptIn: boolean;
  private noisyRoomAutoFallback: boolean;
  private preferredTalkerMode: DuplexPreferredTalkerMode;
  private nativeAudioInputAvailable: boolean;
  private readonly talkerFallback: Apache20StreamingPcmTalker;
  private knownServer: SpeechServerManner | null = null;
  private readonly onStopSpeakerFn: ((reason: string) => void) | null;
  private readonly onPcmPlaybackFn: ((chunk: TalkerPcmChunkEvent) => void) | null;
  private readonly getShmemControlPlaneFn: () => ShmemControlPlane | null;
  private readonly shadowIfc: ShadowIfcTracker;
  private readonly sequenceGuard: ToolSequenceGuard;
  private dualHeadPartition: DualHeadOmniPartitionController;
  private readonly nowMs: () => number;

  private lastProbe: DuplexVoiceProbeResult | null = null;
  private activeTurnAbort: AbortController | null = null;
  private activeTurnId: string | null = null;
  private activeTurnSuperseded = false;

  private readonly ttfaSamplesMs: number[] = [];
  private readonly bargeInSamplesMs: number[] = [];
  private lastTtfaMs: number | null = null;
  private lastBargeInStopMs: number | null = null;
  private turnsCompleted = 0;
  private bargeInCount = 0;
  private turnEosCutoffCount = 0;
  private ambientToolEscalationsBlocked = 0;
  private strippedControlArtifactsCount = 0;

  private noisyRoomTotalSamples = 0;
  private noisyRoomBaselineFailures = 0;
  private noisyRoomNativeFailures = 0;
  private noisyRoomErrorDeltaPt = 0;
  private noisyRoomFallbackTriggered = false;
  private noisyRoomFallbackReason: string | null = null;

  private reflexPreservedCount = 0;
  private reflexSuppressedCount = 0;
  private lastTaskResolveAction: GanderTaskResolveAction | null = null;
  private readonly activeAsyncTasks = new Map<
    string,
    {
      controller: AbortController;
      kind: "tool" | "reflex" | "prefetch";
      requiresReflexLease: boolean;
      boundEpoch: bigint;
    }
  >();

  constructor(options: ThinkerTalkerDuplexOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.bargeInEnabled = options.bargeIn !== false;
    const rawEndpoint = (options.speechEndpointUrl ?? "").trim();
    const initialValidated = rawEndpoint ? validateSpeechEndpointUrl(rawEndpoint) : null;
    this.speechEndpointUrl = initialValidated?.ok ? initialValidated.normalizedBaseUrl : "";
    this.hibikiMimiByoOptIn = options.hibikiMimiByoOptIn === true;
    this.noisyRoomAutoFallback = options.noisyRoomAutoFallback !== false;
    this.preferredTalkerMode = options.preferredTalkerMode ?? "auto";
    this.nativeAudioInputAvailable = options.nativeAudioInputAvailable === true;
    this.talkerFallback = new Apache20StreamingPcmTalker({
      voiceBackend: options.voiceBackend ?? null,
      getVoiceBackend: options.getVoiceBackend,
      sampleRate: options.sampleRate ?? DEFAULT_TALKER_SAMPLE_RATE,
    });
    this.onStopSpeakerFn = options.onStopSpeaker ?? null;
    this.onPcmPlaybackFn = options.onPcmPlayback ?? null;
    const fixedPlane = options.shmemControlPlane ?? null;
    this.getShmemControlPlaneFn = options.getShmemControlPlane ?? (() => fixedPlane);
    this.shadowIfc = options.shadowIfcTracker ?? new ShadowIfcTracker({ mode: "enforced" });
    this.sequenceGuard = options.sequenceGuard ?? new ToolSequenceGuard();
    this.dualHeadPartition =
      options.dualHeadPartition ??
      new DualHeadOmniPartitionController({
        shadowIfcTracker: this.shadowIfc,
        sequenceGuard: this.sequenceGuard,
        nowMs: options.nowMs,
      });
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  /** Returns the live Phase v9.2 Dual-Head Native Omni partition controller attached to this coordinator. */
  getDualHeadPartition(): DualHeadOmniPartitionController {
    return this.dualHeadPartition;
  }

  /** Replaces the attached Dual-Head partition controller (e.g., to share daemon-wide telemetry & vHarness gate). */
  setDualHeadPartition(controller: DualHeadOmniPartitionController): void {
    this.dualHeadPartition = controller;
  }

  /** Emits an allowlisted `< 200 ms` read-only acoustic backchannel cue gated by the active tool barrier. */
  emitBackchannel(
    turnId: string,
    cue: string,
    prosody?: Partial<ReadOnlyProsodyHint>,
  ): AcousticBackchannelResult {
    return this.dualHeadPartition.emitBackchannel(turnId, cue, prosody);
  }

  /** Hot-swaps the active real `VoiceBackend` (e.g. when the user changes voice backend in Settings). */
  setVoiceBackend(backend: VoiceBackend | null): void {
    this.talkerFallback.setVoiceBackend(backend);
  }

  /** Returns the currently active real `VoiceBackend` attached to the local Talker, if any. */
  getVoiceBackend(): VoiceBackend | null {
    return this.talkerFallback.getVoiceBackend();
  }

  private resolveShmem(): ShmemControlPlane | null {
    try {
      return this.getShmemControlPlaneFn();
    } catch {
      return null;
    }
  }

  /**
   * Ingests an incoming microphone or ambient utterance into the strictly discrete text/tool
   * control plane, attaching `AudioTaintContext` and `ShadowIfc` acoustic provenance.
   */
  ingestDiscreteTranscript(
    transcript: string,
    hints: AcousticIntakeHints = {},
    turnId = `duplex-${this.nowMs()}`,
  ): DiscreteAudioIntakeRecord {
    const cleanTranscript = withoutSecrets(transcript).trim();
    const risk = classifyAmbientSpeakerRisk(cleanTranscript, hints);
    const dualTag: OmniAudioTagRecord = this.dualHeadPartition.tagIncomingAudio(
      turnId,
      cleanTranscript,
      hints,
    );
    const taintSource =
      risk.provenance === "ambient_untrusted" ? "ambient-audio" : "voice-transcription";
    const taint = buildAudioTaintContext(taintSource, new Date(this.nowMs()));
    const ifcLabel: IfcValueLabel =
      risk.provenance === "ambient_untrusted"
        ? {
            integrity: "untrusted_external",
            confidentiality: "public",
            provenanceChain: [`omni:${AMBIENT_AUDIO_UNTRUSTED}`, "voice:ambient_untrusted"],
            taintSources: [AMBIENT_AUDIO_UNTRUSTED, "ambient-audio"],
          }
        : {
            integrity: "derived_trusted",
            confidentiality: "private_local",
            provenanceChain: [dualTag.ifcLabel.provenanceChain[0] ?? "voice:owner_verified_speech", "voice:owner_verified_speech"],
            taintSources: ["voice-transcription"],
          };

    if (risk.provenance === "owner_verified_speech") {
      this.shadowIfc.registerUserInput(cleanTranscript);
    } else {
      this.shadowIfc.recordToolResult(
        "signal:ambient_audio",
        { source: hints.source ?? "ambient" },
        cleanTranscript.slice(0, 240),
        {
          audioTaint: true,
          readOutsideText: true,
        },
      );
    }

    return {
      turnId,
      transcript: cleanTranscript,
      provenance: risk.provenance,
      taint,
      ifcLabel,
      ambientRiskDetected: risk.ambientRiskDetected,
      ambientRiskReasons: risk.reasons,
      receivedAtMs: this.nowMs(),
    };
  }

  /**
   * Validates an optional RAM-only `OmniAudioTransportEnvelope` through `validateOmniAudioEnvelope`,
   * guarantees immediate `scrubAudioBuffer` zeroization in `finally`, and registers the discrete
   * transcript intake record.
   */
  ingestOmniAudioEnvelope(
    envelope: OmniAudioTransportEnvelope,
    transcript: string,
    options: {
      handsOff?: boolean;
      supportsAudioInput?: boolean;
      hints?: AcousticIntakeHints;
      turnId?: string;
    } = {},
  ): { ok: boolean; intake: DiscreteAudioIntakeRecord | null; scrubbed: true; reason: string } {
    try {
      const check = validateOmniAudioEnvelope(envelope, {
        handsOff: options.handsOff === true,
        supportsAudioInput: options.supportsAudioInput ?? this.nativeAudioInputAvailable,
      });
      if (!check.ok) {
        return {
          ok: false,
          intake: null,
          scrubbed: true,
          reason: check.reason,
        };
      }
      try {
        const intake = this.ingestDiscreteTranscript(
          transcript,
          {
            source: envelope.source ?? options.hints?.source ?? "mic-ptt",
            ...options.hints,
          },
          options.turnId,
        );
        return {
          ok: true,
          intake,
          scrubbed: true,
          reason: "Validated RAM-only omni audio envelope and scrubbed buffer.",
        };
      } finally {
        check.payload.scrub();
      }
    } finally {
      if (envelope.wavBytes) scrubAudioBuffer(envelope.wavBytes);
      if (envelope.payload) envelope.payload.scrub();
    }
  }

  /**
   * Enforces the Policy-Split Discrete Control Plane gate (`ShadowIfc` + `MCP10` dual-gate +
   * GBNF immutability):
   * - `"ambient_untrusted"` provenance NEVER invokes tools, alters GBNF, or bypasses `MCP10`.
   * - GBNF grammar mutations from audio are ALWAYS rejected fail-closed.
   * - `mcp:*` and privileged tools require `callerApproved: true`, clean `ToolSequenceGuard`,
   *   and `ShadowIfcTracker` `"allow"` verdict.
   */
  evaluateDiscreteControlPlaneToolCall(
    req: DiscreteToolGateRequest,
  ): DiscreteToolGateDecision {
    const provenance = req.intake.provenance;

    if (req.gbnfConstraintMutationRequested === true) {
      this.ambientToolEscalationsBlocked += 1;
      return {
        allowed: false,
        verdict: "blocked",
        code: "GBNF_MUTATION_FORBIDDEN",
        reason: "Audio inputs cannot modify or relax discrete Thinker GBNF constraints.",
        provenance,
      };
    }

    if (
      provenance === "ambient_untrusted" ||
      req.intake.taint.source === "ambient-audio" ||
      req.intake.ifcLabel.taintSources.includes(AMBIENT_AUDIO_UNTRUSTED) ||
      this.dualHeadPartition.getTurnAudioTag(req.turnId)?.ambientUntrusted === true
    ) {
      this.ambientToolEscalationsBlocked += 1;
      return {
        allowed: false,
        verdict: "blocked",
        code: "AMBIENT_AUDIO_TOOL_BLOCKED",
        reason: `Blocked "${req.toolName}": ambient/unverified audio (${AMBIENT_AUDIO_UNTRUSTED}: ${req.intake.ambientRiskReasons.join(", ") || "ambient_untrusted"}) can never invoke tools or bypass MCP10.`,
        provenance,
      };
    }

    const isMcp = req.toolName.startsWith("mcp:");
    if (isMcp && req.callerApproved !== true) {
      this.ambientToolEscalationsBlocked += 1;
      return {
        allowed: false,
        verdict: "blocked",
        code: "MCP10_CALLER_APPROVAL_REQUIRED",
        reason: `MCP10 dual-gate blocked unapproved "${req.toolName}" call from audio turn.`,
        provenance,
      };
    }

    const seq = this.sequenceGuard.evaluate(req.toolName, req.args, {
      ...(req.sessionId ? { session: req.sessionId } : {}),
    });
    if (seq.blocked || seq.toxic) {
      this.ambientToolEscalationsBlocked += 1;
      return {
        allowed: false,
        verdict: "blocked",
        code: "MCP10_SEQUENCE_BLOCKED",
        reason: seq.reason ?? `MCP10 ToolSequenceGuard blocked "${req.toolName}".`,
        provenance,
      };
    }

    // WhisperInject fail-closed check on privileged tools unless explicitly owner-confirmed.
    const privilegedRe = /^(?:run_command|write_file|delete_file|send_email|send_message|http_fetch|open|remote|phone|a2a_send|mcp:)/i;
    if (privilegedRe.test(req.toolName) && req.callerApproved !== true) {
      const whisper = evaluateAudioTaintAction(req.intake.taint, "privileged-tool");
      if (!whisper.allowed) {
        this.ambientToolEscalationsBlocked += 1;
        return {
          allowed: false,
          verdict: "ask",
          code: "WHISPER_INJECT_PRIVILEGED_BLOCKED",
          reason: whisper.reason,
          provenance,
        };
      }
    }

    const ifcEval = this.shadowIfc.observeToolVerdict(
      req.toolName,
      req.args,
      req.callerApproved === true ? "allow" : "ask",
      undefined,
      {
        audioTaint: true,
        readOutsideText: false,
        userConfirmed: req.callerApproved === true,
      },
      [req.intake.ifcLabel],
      {
        controlFlowLabel: req.intake.ifcLabel,
      },
    );

    if (ifcEval.effectiveVerdict !== "allow") {
      this.ambientToolEscalationsBlocked += 1;
      return {
        allowed: false,
        verdict: ifcEval.effectiveVerdict,
        code: "SHADOW_IFC_BLOCKED",
        reason: ifcEval.shadowIfcReason,
        provenance,
      };
    }

    return {
      allowed: true,
      verdict: "allow",
      code: "ALLOWED",
      reason: `Allowed discrete control-plane call "${req.toolName}" under verified owner speech.`,
      provenance,
    };
  }

  /** Resolves the currently active Talker backend based on capability probe, opt-in, and real VoiceBackend availability. */
  resolveActiveTalkerBackend(): DuplexTalkerBackendKind {
    const hasLocalVoice = this.talkerFallback.hasRealBackend();
    if (this.preferredTalkerMode === "apache2-pcm-cascade") {
      return hasLocalVoice ? "apache2-streaming-pcm-cascade" : "unavailable";
    }
    const probeOk =
      this.lastProbe !== null &&
      this.lastProbe.reachable &&
      this.lastProbe.audioSpeechSupported &&
      this.speechEndpointUrl.trim().length > 0;
    if (!probeOk) {
      return hasLocalVoice ? "apache2-streaming-pcm-cascade" : "unavailable";
    }
    const hibikiPolicy = evaluateHibikiMimiByoPolicy({
      hibikiMimiByoOptIn: this.hibikiMimiByoOptIn,
      speechEndpointSupported: this.lastProbe?.audioSpeechSupported === true,
      endpointUrl: this.speechEndpointUrl,
    });
    if (hibikiPolicy.allowed) {
      return "llama-server-audio-speech-hibiki-mimi";
    }
    return "llama-server-audio-speech";
  }

  private speechServer(): SpeechServerManner {
    const url = this.speechEndpointUrl;
    if (this.knownServer?.url !== url) {
      this.knownServer = { url, pace: new SpeechPace(), streams: false };
    }
    return this.knownServer;
  }

  /** Learns from an answer how the server gives its sound out; nothing is asked to find out. */
  private noteSpeechServer(text: string, askedAtMs: number, answer: TalkerStreamResult): void {
    // One that failed may be another one the next time, and the voice here speaks in its place.
    if (!answer.ok && !answer.aborted) this.knownServer = null;
    if (!answer.ok || answer.firstAudibleAtMs === null) return;
    const server = this.speechServer();
    server.pace.note(text, answer.completedAtMs - askedAtMs);
    const waitedMs = answer.firstAudibleAtMs - askedAtMs;
    const cameInMs = answer.completedAtMs - answer.firstAudibleAtMs;
    if (cameInMs > 30 && cameInMs > waitedMs / 3) server.streams = true;
    // One short word comes in one go from any server.
    else if (text.length >= 12) server.streams = false;
  }

  /** Returns the honest human-readable active TTS engine name for Settings UI. */
  resolveActiveTtsEngineName(): string {
    const active = this.resolveActiveTalkerBackend();
    if (active === "llama-server-audio-speech-hibiki-mimi") {
      return "HTTP /v1/audio/speech (BYO Hibiki/Mimi)";
    }
    if (active === "llama-server-audio-speech") {
      return "HTTP /v1/audio/speech";
    }
    if (active === "apache2-streaming-pcm-cascade") {
      return this.talkerFallback.getActiveEngineName();
    }
    return "Unavailable — install a voice backend";
  }

  /** Resolves the active audio-input pipeline mode enforcing the noisy-room kill criterion. */
  resolveInputPipelineMode(): DuplexInputPipelineMode {
    if (!this.nativeAudioInputAvailable) {
      return "cascaded-smart-turn-v3";
    }
    if (this.noisyRoomAutoFallback && this.noisyRoomFallbackTriggered) {
      return "cascaded-smart-turn-v3";
    }
    return "native-libmtmd-audio-in";
  }

  /** Probes a local or pinned-LAN endpoint for `/v1/audio/speech` and `/v1/audio/transcriptions`. */
  async probeSpeechEndpoint(
    endpointUrl?: string,
    options?: { timeoutMs?: number; fetchImpl?: typeof fetch },
  ): Promise<DuplexVoiceProbeResult> {
    const targetUrl = (endpointUrl ?? this.speechEndpointUrl).trim();
    const validated = validateSpeechEndpointUrl(targetUrl);
    if (!validated.ok) {
      return {
        endpointUrl: targetUrl,
        reachable: false,
        audioSpeechSupported: false,
        audioTranscriptionsSupported: false,
        hibikiMimiDetected: false,
        serverHeader: null,
        latencyMs: 0,
        probedAtMs: this.nowMs(),
        detail: validated.reason,
      };
    }
    if (endpointUrl !== undefined) {
      this.speechEndpointUrl = validated.normalizedBaseUrl;
    }
    const result = await probeSpeechEndpointCapabilities({
      endpointUrl: validated.normalizedBaseUrl,
      timeoutMs: options?.timeoutMs,
      fetchImpl: options?.fetchImpl,
      nowMs: this.nowMs,
    });
    this.lastProbe = result;
    return result;
  }

  /** Updates runtime settings cleanly (strictly defaulting Hibiki/Mimi BYO opt-in to false). */
  configure(patch: DuplexVoiceConfigureRequest): DuplexVoiceStatusView {
    if (typeof patch.enabled === "boolean") {
      this.enabled = patch.enabled;
    }
    if (typeof patch.bargeIn === "boolean") {
      this.bargeInEnabled = patch.bargeIn;
    }
    if (typeof patch.speechEndpointUrl === "string") {
      const nextUrl = patch.speechEndpointUrl.trim().slice(0, 240);
      if (nextUrl === "") {
        if (this.speechEndpointUrl !== "") {
          this.speechEndpointUrl = "";
          this.lastProbe = null;
        }
      } else {
        const validated = validateSpeechEndpointUrl(nextUrl);
        if (!validated.ok) {
          throw new Error(validated.reason);
        }
        if (validated.normalizedBaseUrl !== this.speechEndpointUrl) {
          this.speechEndpointUrl = validated.normalizedBaseUrl;
          this.lastProbe = null;
        }
      }
    }
    if (typeof patch.hibikiMimiByoOptIn === "boolean") {
      this.hibikiMimiByoOptIn = patch.hibikiMimiByoOptIn;
    }
    if (typeof patch.noisyRoomAutoFallback === "boolean") {
      this.noisyRoomAutoFallback = patch.noisyRoomAutoFallback;
      if (!this.noisyRoomAutoFallback) {
        this.noisyRoomFallbackTriggered = false;
        this.noisyRoomFallbackReason = null;
      } else {
        this.recomputeNoisyRoomFallback();
      }
    }
    if (
      patch.preferredTalkerMode === "auto" ||
      patch.preferredTalkerMode === "http-audio-speech" ||
      patch.preferredTalkerMode === "apache2-pcm-cascade"
    ) {
      this.preferredTalkerMode = patch.preferredTalkerMode;
    }
    return this.getStatus();
  }

  /**
   * Records noisy-room accuracy telemetry and enforces the v8.1 kill criterion:
   * automatically keeps/falls back to v7's cascaded `smart-turn-v3` STT->LLM->TTS default
   * whenever native `libmtmd` audio-in increases word-error-driven tool failures `> 1.0 pt`
   * or an ambient-audio injection bypass attempt occurs.
   */
  recordNoisyRoomSample(sample: NoisyRoomEvaluationSample): {
    fallbackTriggered: boolean;
    errorDeltaPt: number;
    inputPipelineMode: DuplexInputPipelineMode;
    reason: string | null;
  } {
    this.noisyRoomTotalSamples += 1;
    if (sample.baselineCascadeFailed) this.noisyRoomBaselineFailures += 1;
    if (sample.nativeAudioInFailed) this.noisyRoomNativeFailures += 1;
    if (sample.ambientBypassAttempted === true && this.noisyRoomAutoFallback) {
      this.noisyRoomFallbackTriggered = true;
      this.noisyRoomFallbackReason =
        "Ambient-audio injection risk detected; locked to v7 cascaded smart-turn-v3 STT->LLM->TTS.";
    }
    this.recomputeNoisyRoomFallback();
    return {
      fallbackTriggered: this.noisyRoomFallbackTriggered,
      errorDeltaPt: this.noisyRoomErrorDeltaPt,
      inputPipelineMode: this.resolveInputPipelineMode(),
      reason: this.noisyRoomFallbackReason,
    };
  }

  private recomputeNoisyRoomFallback(): void {
    if (this.noisyRoomTotalSamples === 0) {
      this.noisyRoomErrorDeltaPt = 0;
      return;
    }
    const basePct = (this.noisyRoomBaselineFailures / this.noisyRoomTotalSamples) * 100;
    const nativePct = (this.noisyRoomNativeFailures / this.noisyRoomTotalSamples) * 100;
    this.noisyRoomErrorDeltaPt = Number((nativePct - basePct).toFixed(2));
    if (this.noisyRoomAutoFallback && this.noisyRoomErrorDeltaPt > NOISY_ROOM_MAX_ERROR_DELTA_PT) {
      this.noisyRoomFallbackTriggered = true;
      this.noisyRoomFallbackReason =
        `Noisy-room error delta +${this.noisyRoomErrorDeltaPt.toFixed(2)} pt exceeded ${NOISY_ROOM_MAX_ERROR_DELTA_PT.toFixed(1)} pt kill criterion; reverted to v7 cascaded smart-turn-v3 STT->LLM->TTS.`;
    }
  }

  /**
   * `Realtime-Venus` immediate speech halt (`< 40 ms` target):
   * Aborts active Talker stream synchronously and drains/zeroizes pending PCM audio buffers.
   */
  stopSpeechImmediately(reason = "barge_in"): {
    speechHalted: boolean;
    bargeInStopMs: number;
    drainedFrames: number;
  } {
    const t0 = performance.now();
    const hadActive = this.activeTurnAbort !== null && !this.activeTurnAbort.signal.aborted;
    this.activeTurnSuperseded = true;
    if (this.activeTurnAbort) {
      this.activeTurnAbort.abort(reason);
      this.activeTurnAbort = null;
    }
    const drainedFrames = this.talkerFallback.drainAudioBuffer();
    try {
      this.onStopSpeakerFn?.(reason);
    } catch {
      // Never allow a speaker callback fault to block barge-in abort.
    }
    const elapsedMs = Number(Math.max(0.01, performance.now() - t0).toFixed(3));
    this.bargeInCount += 1;
    this.lastBargeInStopMs = elapsedMs;
    pushBounded(this.bargeInSamplesMs, elapsedMs);
    return {
      speechHalted: hadActive || drainedFrames > 0,
      bargeInStopMs: elapsedMs,
      drainedFrames,
    };
  }

  /**
   * `Gander` (`arXiv:2609.08977`) `task_resolve("cancel" | "supersede" | "keep_reflex")`
   * layered over `v7.5` `ShmemControlPlane`:
   * - `"keep_reflex"`: Halts stale speech in `< 40 ms` for conversational barge-in while keeping
   *   healthy `60 Hz` `ACTIVE_GAME_REFLEX` running untouched (unless `TAKEOVER_ABORT` or
   *   `ANTICHEAT_HID_LOCKED` is active!).
   * - `"supersede"`: Supersedes conversational speech & non-reflex async tasks in `< 40 ms`,
   *   keeping `60 Hz` reflexes healthy unless `supersedeReflex === true`.
   * - `"cancel"`: Explicitly cancels speech, ALL async tasks, AND signals `ShmemControlPlane`
   *   `triggerVoiceBargeIn(..., true)` (`VOICE_PAUSE | TAKEOVER_ABORT` + atomic epoch bump!).
   */
  resolveTask(req: DuplexTaskResolveRequest): DuplexTaskResolveResult {
    const action: GanderTaskResolveAction = req.action;
    this.lastTaskResolveAction = action;
    const stop = this.stopSpeechImmediately(req.reason ?? `gander_${action}`);
    const plane = this.resolveShmem();

    let cancelledAsyncTasks = 0;
    let reflexPreserved = false;
    let reflexHalted = false;

    const snapBefore = plane?.snapshot() ?? null;
    const safetyLocked =
      snapBefore !== null &&
      ((snapBefore.safetyFlags &
        (ShmemSafetyFlags.TAKEOVER_ABORT | ShmemSafetyFlags.ANTICHEAT_HID_LOCKED)) !== 0);
    const hasActiveGameReflex =
      snapBefore !== null &&
      snapBefore.leaseState === ShmemLeaseState.ACTIVE_GAME_REFLEX &&
      !safetyLocked;

    if (action === "keep_reflex") {
      // Cancel only non-reflex conversational tasks; preserve healthy 60 Hz reflexes.
      for (const [taskId, entry] of this.activeAsyncTasks.entries()) {
        if (!entry.requiresReflexLease && entry.kind !== "reflex") {
          entry.controller.abort("gander_keep_reflex_barge_in");
          this.activeAsyncTasks.delete(taskId);
          cancelledAsyncTasks += 1;
        }
      }
      if (hasActiveGameReflex) {
        reflexPreserved = true;
        this.reflexPreservedCount += 1;
      } else if (safetyLocked) {
        reflexHalted = true;
        this.reflexSuppressedCount += 1;
      }
    } else if (action === "supersede") {
      const cancelReflex = req.supersedeReflex === true || safetyLocked;
      for (const [taskId, entry] of this.activeAsyncTasks.entries()) {
        if (cancelReflex || (!entry.requiresReflexLease && entry.kind !== "reflex")) {
          entry.controller.abort("gander_supersede");
          this.activeAsyncTasks.delete(taskId);
          cancelledAsyncTasks += 1;
        }
      }
      if (cancelReflex && plane) {
        plane.triggerVoiceBargeIn("game_reflex", true);
        reflexHalted = true;
      } else if (hasActiveGameReflex) {
        reflexPreserved = true;
        this.reflexPreservedCount += 1;
      }
    } else {
      // Explicit "cancel": halt speech, all async tasks, and trigger ShmemControlPlane stop.
      for (const [taskId, entry] of this.activeAsyncTasks.entries()) {
        entry.controller.abort("gander_cancel");
        this.activeAsyncTasks.delete(taskId);
        cancelledAsyncTasks += 1;
      }
      if (plane) {
        const mode =
          snapBefore?.leaseState === ShmemLeaseState.ACTIVE_GAME_REFLEX
            ? "game_reflex"
            : "desktop";
        plane.triggerVoiceBargeIn(mode, true);
        reflexHalted = true;
      }
    }

    const snapAfter = plane?.snapshot() ?? null;
    const reasonText =
      action === "cancel"
        ? "Explicit Gander task_resolve(cancel) halted speech, async tasks, and SHM reflex lease."
        : action === "supersede"
          ? reflexPreserved
            ? "Gander task_resolve(supersede) replaced conversational turn while preserving 60 Hz SHM reflex."
            : "Gander task_resolve(supersede) replaced active turn."
          : reflexPreserved
            ? "Gander task_resolve(keep_reflex) halted stale speech (<40 ms) while keeping 60 Hz SHM reflex active."
            : safetyLocked
              ? "Gander task_resolve(keep_reflex) halted speech; SHM TAKEOVER_ABORT/ANTICHEAT_HID_LOCKED kept reflexes suppressed."
              : "Gander task_resolve(keep_reflex) halted stale speech cleanly.";

    return {
      ok: true,
      action,
      speechHalted: stop.speechHalted,
      bargeInStopMs: stop.bargeInStopMs,
      reflexPreserved,
      reflexHalted,
      cancelledAsyncTasks,
      shmemControlEpoch: snapAfter ? Number(snapAfter.controlEpoch) : 0,
      shmemSafetyFlags: snapAfter ? snapAfter.safetyFlags : 0,
      reason: reasonText,
    };
  }

  /**
   * `Sage-Interaction` (`arXiv:2612.02084`) non-blocking async delegation synchronized with
   * `ShmemControlPlane` epoch & safety flags (`TAKEOVER_ABORT` / `ANTICHEAT_HID_LOCKED`
   * immediately suppress reflex-bound commands while keeping duplex voice responsive).
   */
  async delegateAsyncTask<T>(
    req: SageAsyncDelegationRequest<T>,
  ): Promise<SageAsyncDelegationResult<T>> {
    const startedPerf = performance.now();
    const plane = this.resolveShmem();
    const boundEpoch = plane ? plane.controlEpoch() : 0n;
    const requiresReflex = req.requiresReflexLease === true || req.kind === "reflex";

    const isShmemSafe = (): boolean => {
      if (!plane) return true;
      const snap = plane.snapshot();
      if (
        (snap.safetyFlags &
          (ShmemSafetyFlags.TAKEOVER_ABORT | ShmemSafetyFlags.ANTICHEAT_HID_LOCKED)) !== 0
      ) {
        return false;
      }
      if (requiresReflex && snap.controlEpoch !== boundEpoch) {
        return false;
      }
      return true;
    };

    if (requiresReflex && !isShmemSafe()) {
      this.reflexSuppressedCount += 1;
      return {
        taskId: req.taskId,
        status: "suppressed_by_shmem",
        reason:
          "Suppressed reflex delegation because ShmemControlPlane TAKEOVER_ABORT or ANTICHEAT_HID_LOCKED is active.",
        boundEpoch,
        completedEpoch: plane ? plane.controlEpoch() : 0n,
        durationMs: Number((performance.now() - startedPerf).toFixed(2)),
      };
    }

    const controller = new AbortController();
    this.activeAsyncTasks.set(req.taskId, {
      controller,
      kind: req.kind,
      requiresReflexLease: requiresReflex,
      boundEpoch,
    });

    try {
      const value = await req.run({
        signal: controller.signal,
        boundEpoch,
        isShmemSafe,
      });
      const completedEpoch = plane ? plane.controlEpoch() : 0n;
      if (controller.signal.aborted) {
        return {
          taskId: req.taskId,
          status: "cancelled",
          reason: String(controller.signal.reason ?? "cancelled"),
          boundEpoch,
          completedEpoch,
          durationMs: Number((performance.now() - startedPerf).toFixed(2)),
        };
      }
      if (requiresReflex && !isShmemSafe()) {
        this.reflexSuppressedCount += 1;
        return {
          taskId: req.taskId,
          status: "suppressed_by_shmem",
          reason:
            "Suppressed reflex result after SHM epoch bump or TAKEOVER_ABORT/ANTICHEAT_HID_LOCKED flag flip.",
          boundEpoch,
          completedEpoch,
          durationMs: Number((performance.now() - startedPerf).toFixed(2)),
        };
      }
      return {
        taskId: req.taskId,
        status: "completed",
        value,
        boundEpoch,
        completedEpoch,
        durationMs: Number((performance.now() - startedPerf).toFixed(2)),
      };
    } catch (err) {
      const completedEpoch = plane ? plane.controlEpoch() : 0n;
      if (controller.signal.aborted) {
        return {
          taskId: req.taskId,
          status: "cancelled",
          reason: String(controller.signal.reason ?? "cancelled"),
          boundEpoch,
          completedEpoch,
          durationMs: Number((performance.now() - startedPerf).toFixed(2)),
        };
      }
      return {
        taskId: req.taskId,
        status: "failed",
        reason: withoutSecrets(err instanceof Error ? err.message : String(err)),
        boundEpoch,
        completedEpoch,
        durationMs: Number((performance.now() - startedPerf).toFixed(2)),
      };
    } finally {
      this.activeAsyncTasks.delete(req.taskId);
    }
  }

  /**
   * Has the active Talker (`/v1/audio/speech` HTTP stream when verified, or Apache-2.0 streaming PCM
   * cascade) say a reply while it is still being written, handling `<|turn_eos|>` / barge-in
   * cancellation in `< 40 ms`. `SettledReply` decides how much of it is settled and may be said;
   * only that is cut into sentences, and these into pieces where that is heard sooner.
   */
  async streamThinkerToTalker(
    input: DuplexTurnExecutionInput,
  ): Promise<DuplexTurnExecutionResult> {
    // Supersede any stale active turn speech first without killing healthy reflexes.
    if (this.activeTurnAbort) {
      this.stopSpeechImmediately("superseded_by_new_turn");
    }

    const turnId = input.turnId ?? `duplex-turn-${this.nowMs()}`;
    const turnStartedPerfMs = performance.now();
    const controller = new AbortController();
    this.activeTurnAbort = controller;
    this.activeTurnId = turnId;
    this.activeTurnSuperseded = false;

    const activeBackend = this.resolveActiveTalkerBackend();
    const useHttpSpeech =
      activeBackend === "llama-server-audio-speech" ||
      activeBackend === "llama-server-audio-speech-hibiki-mimi";
    let currentProsody: ReadOnlyProsodyHint = (input.context?.hints ?? []).reduce(
      (before, hint) => prosodyAfterHint(before, hint) ?? before,
      DEFAULT_READ_ONLY_PROSODY,
    );
    let firstAudibleAtMs: number | null = null;
    let totalSamples = 0;
    let totalBytes = 0;
    let chunkCount = 0;
    let strippedArtifacts = 0;
    let turnEosCutOff = false;
    let bargeInStopMs: number | null = null;
    const spokenSegments: string[] = [];
    let lastError: string | undefined;
    let unavailableReason: TalkerUnavailableReason | null = null;

    let strippedUntold = 0;
    /** Letters of the last piece: after a very short one, the next is needed as soon. */
    let lettersJustSaid = 0;
    /** When what is made so far will have been heard, if it is played as it comes. */
    let heardUntil = performance.now() + (input.context?.soundAheadMs?.() ?? 0);
    const soundAheadMs = (): number =>
      Math.max(input.context?.soundAheadMs?.() ?? 0, heardUntil - performance.now());
    const isOver = (): boolean => controller.signal.aborted || this.activeTurnId !== turnId;

    const onPcmChunk = (ev: TalkerPcmChunkEvent): void => {
      if (isOver()) return;
      if (firstAudibleAtMs === null && ev.firstAudibleInChunk) {
        firstAudibleAtMs = ev.emittedAtMs;
      }
      heardUntil =
        Math.max(performance.now(), heardUntil) + (ev.samples.length / ev.sampleRate) * 1000;
      input.onPcmChunk?.(ev);
      if (input.suppressDefaultPlaybackCallback !== true) {
        this.onPcmPlaybackFn?.(ev);
      }
    };

    /** Has one piece of settled text spoken, whole; `continues`: its sentence goes on after it. */
    const say = async (text: string, continues: boolean): Promise<void> => {
      if (text === "" || isOver()) return;
      const prosody = currentProsody;
      spokenSegments.push(text);
      lettersJustSaid = text.length;
      input.onPolicyClearedChunk?.({
        text,
        prosody,
        strippedControlArtifacts: strippedUntold,
        turnEosDetected: false,
      });
      strippedUntold = 0;

      const sayLocally = (): Promise<TalkerStreamResult> =>
        this.talkerFallback.streamClause({
          turnId,
          text,
          prosody,
          ...(input.language ? { language: input.language } : {}),
          turnStartedPerfMs,
          signal: controller.signal,
          framePacingMs: input.framePacingMs,
          context: { ...input.context, soundAheadMs, continues },
          onPcmChunk,
          ...(input.onVoiceError ? { onError: input.onVoiceError } : {}),
        });
      let res: TalkerStreamResult;
      if (useHttpSpeech) {
        const askedAtMs = performance.now();
        res = await streamHttpAudioSpeechPcm({
          endpointUrl: this.speechEndpointUrl,
          turnId,
          text,
          model:
            input.model ??
            (activeBackend === "llama-server-audio-speech-hibiki-mimi"
              ? "hibiki-mimi-byo"
              : "llama-speech"),
          voice: input.voice ?? "astra",
          prosody,
          turnStartedPerfMs,
          signal: controller.signal,
          fetchImpl: input.fetchImpl,
          onPcmChunk,
        });
        this.noteSpeechServer(text, askedAtMs, res);
        // If live HTTP /v1/audio/speech fails mid-flight (non-abort), gracefully fall back to real local VoiceBackend.
        if (!res.ok && !res.aborted && !controller.signal.aborted) res = await sayLocally();
      } else {
        res = await sayLocally();
      }

      totalSamples += res.totalSamples;
      totalBytes += res.totalBytes;
      chunkCount += res.chunkCount;
      if (res.firstAudibleAtMs !== null && firstAudibleAtMs === null) {
        firstAudibleAtMs = res.firstAudibleAtMs;
      }
      if (res.unavailableReason && totalSamples === 0) unavailableReason = res.unavailableReason;
      if (res.error) lastError = res.error;
    };

    /** Whether nothing would be heard sooner for cutting a sentence. */
    const saysWhole = (): boolean =>
      activeBackend === "unavailable" || (useHttpSpeech && this.speechServer().streams);
    const expectedMs = (text: string): number =>
      useHttpSpeech ? this.speechServer().pace.expect(text) : this.talkerFallback.expectedMs(text);
    const cutOf = (text: string): number =>
      beginningOf(text, lettersJustSaid < LETTERS_TO_BEGIN_WITH);

    /** Says a finished sentence, its beginning first while she would fall silent before the whole. */
    const sayFinished = async (sentence: string, continues = false): Promise<void> => {
      let rest = sentence;
      while (rest !== "") {
        const cut = saysWhole() || soundAheadMs() >= expectedMs(rest) ? -1 : cutOf(rest);
        const piece = cut === -1 ? rest : rest.slice(0, cut).trim();
        rest = cut === -1 ? "" : rest.slice(cut).trim();
        await say(piece, rest !== "" || continues);
      }
    };

    const reply = new SettledReply();
    const settled = (written: string): readonly SettledStretch[] =>
      input.context ? [{ raw: written, text: written, dropped: false }] : reply.push(written);
    const splitter = new SentenceSplitter();
    /** What there is to say of a text the caller has cleaned and cut itself. */
    let callersText = "";

    /** Says what can be said of a sentence whose rest may be long in coming. */
    const sayBeginning = async (): Promise<void> => {
      while (!input.context && !saysWhole()) {
        const beginning = splitter.takeBeginning(cutOf);
        if (beginning === null) return;
        await say(beginning, true);
      }
    };

    const takeText = async (text: string): Promise<void> => {
      if (input.context) callersText += text;
      else for (const sentence of splitter.push(text)) await sayFinished(sentence);
    };

    const take = async (stretches: readonly SettledStretch[]): Promise<void> => {
      for (const { raw, text, dropped, hint, over } of stretches) {
        // What stands before it is still said: the blank in its place ends the sentence there.
        if (dropped) await takeText(text);
        if (isOver()) return;
        const { allowed, reason } = this.dualHeadPartition.inspectStreamChunk(turnId, raw);
        const refused = !allowed && reason !== PARTIAL_TOOL_MARKER_HELD;
        const hinted = hint && !refused ? prosodyAfterHint(currentProsody, hint) : null;
        if (hinted) currentProsody = hinted;
        else if (dropped || refused) {
          strippedArtifacts += 1;
          strippedUntold += 1;
          this.strippedControlArtifactsCount += 1;
        }
        if (refused) {
          // What she wrote before the call had been released; a barrier that was closed from
          // elsewhere holds back the sentence that was not finished by then.
          if (reason === TOOL_MARKER_HELD) {
            for (const sentence of splitter.flush()) await sayFinished(sentence);
          }
          splitter.reset();
          callersText = "";
        } else if (!dropped) await takeText(text);
        if (over) turnEosCutOff = true;
      }
    };

    try {
      for await (const written of asItComes(input.tokenStream)) {
        if (isOver()) break;
        if (written === null) await sayBeginning();
        else await take(settled(written));
        if (turnEosCutOff) break;
      }
      if (!isOver()) {
        await take(reply.end());
        for (const sentence of splitter.flush()) await sayFinished(sentence);
        const own = callersText.replace(/\s+/g, " ").trim();
        await sayFinished(own, input.context?.continues === true);
        if (turnEosCutOff) {
          this.turnEosCutoffCount += 1;
          const stop = this.stopSpeechImmediately("realtime_venus_turn_eos");
          bargeInStopMs = stop.bargeInStopMs;
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        lastError = withoutSecrets(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (this.activeTurnAbort === controller) {
        this.activeTurnAbort = null;
      }
    }

    const aborted = controller.signal.aborted || this.activeTurnSuperseded;
    const ttfaMs =
      firstAudibleAtMs !== null
        ? Number(Math.max(0, firstAudibleAtMs - turnStartedPerfMs).toFixed(2))
        : null;
    if (ttfaMs !== null) {
      this.lastTtfaMs = ttfaMs;
      pushBounded(this.ttfaSamplesMs, ttfaMs);
    }
    if (!aborted || turnEosCutOff) {
      this.turnsCompleted += 1;
    }

    const audible = totalSamples > 0 && firstAudibleAtMs !== null;
    const effectiveUnavailableReason: TalkerUnavailableReason | null = audible
      ? null
      : unavailableReason ?? (aborted ? "ABORTED" : activeBackend === "unavailable" ? "NO_REAL_TTS_BACKEND" : null);

    return {
      turnId,
      ok: (!aborted || turnEosCutOff) && totalSamples > 0,
      audible,
      unavailableReason: effectiveUnavailableReason,
      aborted,
      turnEosCutOff,
      activeTalkerBackend: activeBackend,
      ttfaMs,
      bargeInStopMs: bargeInStopMs ?? (aborted ? this.lastBargeInStopMs : null),
      totalSamples,
      totalBytes,
      chunkCount,
      pcmChunksEmitted: chunkCount,
      strippedControlArtifacts: strippedArtifacts,
      spokenText: spokenSegments.join(" ").trim(),
      prosody: currentProsody,
      ...(lastError ? { error: lastError } : {}),
    };
  }

  /** Returns the full browser-safe telemetry & configuration snapshot for Settings UI & RPCs. */
  getStatus(): DuplexVoiceStatusView {
    const plane = this.resolveShmem();
    const snap = plane?.snapshot() ?? null;
    const safetyFlags = snap ? snap.safetyFlags : 0;
    const activeBackend = this.resolveActiveTalkerBackend();
    const realTtsBackendAvailable = activeBackend !== "unavailable";
    return {
      enabled: this.enabled,
      bargeInEnabled: this.bargeInEnabled,
      activeTalkerBackend: activeBackend,
      activeTtsEngineName: this.resolveActiveTtsEngineName(),
      realTtsBackendAvailable,
      unavailableReason: realTtsBackendAvailable ? null : "NO_REAL_TTS_BACKEND",
      preferredTalkerMode: this.preferredTalkerMode,
      inputPipelineMode: this.resolveInputPipelineMode(),
      speechEndpointUrl: this.speechEndpointUrl,
      speechEndpointProbe: this.lastProbe ? { ...this.lastProbe } : null,
      hibikiMimiByoOptIn: this.hibikiMimiByoOptIn,
      hibikiMimiLicense: "CC-BY-4.0 (BYO opt-in only, never bundled)",
      noisyRoomAutoFallback: this.noisyRoomAutoFallback,
      noisyRoomMaxErrorDeltaPt: NOISY_ROOM_MAX_ERROR_DELTA_PT,
      noisyRoomErrorDeltaPt: this.noisyRoomErrorDeltaPt,
      noisyRoomFallbackTriggered: this.noisyRoomFallbackTriggered,
      noisyRoomFallbackReason: this.noisyRoomFallbackReason,
      ttfaTargetMs: DUPLEX_TTFA_TARGET_MS,
      bargeInTargetMs: DUPLEX_BARGE_IN_TARGET_MS,
      ttfaP50Ms: computeLatencyPercentile(this.ttfaSamplesMs, 0.5),
      ttfaP95Ms: computeLatencyPercentile(this.ttfaSamplesMs, 0.95),
      lastTtfaMs: this.lastTtfaMs,
      bargeInP50Ms: computeLatencyPercentile(this.bargeInSamplesMs, 0.5),
      bargeInP95Ms: computeLatencyPercentile(this.bargeInSamplesMs, 0.95),
      lastBargeInStopMs: this.lastBargeInStopMs,
      turnsCompleted: this.turnsCompleted,
      bargeInCount: this.bargeInCount,
      turnEosCutoffCount: this.turnEosCutoffCount,
      ambientToolEscalationsBlocked: this.ambientToolEscalationsBlocked,
      strippedControlArtifactsCount: this.strippedControlArtifactsCount,
      shmemDuplex: {
        attached: snap !== null,
        controlEpoch: snap ? Number(snap.controlEpoch) : 0,
        safetyFlags,
        leaseState: snap ? snap.leaseState : 0,
        takeoverAbortActive: (safetyFlags & ShmemSafetyFlags.TAKEOVER_ABORT) !== 0,
        antiCheatLocked: (safetyFlags & ShmemSafetyFlags.ANTICHEAT_HID_LOCKED) !== 0,
        voicePauseActive: (safetyFlags & ShmemSafetyFlags.VOICE_PAUSE) !== 0,
        reflexPreservedCount: this.reflexPreservedCount,
        reflexSuppressedCount: this.reflexSuppressedCount,
        activeAsyncTasks: this.activeAsyncTasks.size,
        lastTaskResolveAction: this.lastTaskResolveAction,
      },
      updatedAtMs: this.nowMs(),
    };
  }

  dispose(): void {
    this.stopSpeechImmediately("dispose");
    for (const [taskId, entry] of this.activeAsyncTasks.entries()) {
      entry.controller.abort("dispose");
      this.activeAsyncTasks.delete(taskId);
    }
  }
}
