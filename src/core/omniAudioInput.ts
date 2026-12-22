import {
  assertNoForbiddenNonAudioMagic,
  OMNI_AUDIO_MAX_BYTES,
  OMNI_AUDIO_MAX_DURATION_SEC,
  OMNI_AUDIO_MAX_SAMPLES,
  OMNI_AUDIO_MAX_SAMPLE_RATE,
  OMNI_AUDIO_MIN_DURATION_SEC,
  OMNI_AUDIO_MIN_SAMPLE_RATE,
  OmniAudioValidationError,
  scrubAudioBuffer,
  validateOpusHeader,
  validatePcm16Header,
  validateWavHeader,
  withScrubbedOmniAudioPayload,
  type ParsedAudioHeader,
} from "./omniAudioInput/audioValidation.ts";
import {
  buildAudioTaintContext,
  isAudioTainted,
  wrapAudioTurnForQuarantine,
} from "./omniAudioInput/taintAndQuarantine.ts";
import {
  classifyVramGbForOmni,
  evaluateVllmOmniEnterpriseSelection,
  matchRejectedOmniModel,
  QWEN3_OMNI_30B_A3B_THINKER_PROFILE,
  VLLM_OMNI_ENTERPRISE_PROFILE,
} from "./omniAudioInput/policyAndProfiles.ts";
import type { VramBudgetTierId } from "./resourceGovernor.ts";
import type {
  AudioTaintActionDecision,
  AudioTaintContext,
  AudioTaintRestrictedAction,
  LiveUtteranceOmniEarOptions,
  LiveUtteranceOmniEarResult,
  OmniAudioFormat,
  OmniAudioInputBuildOptions,
  OmniAudioInputPayload,
  OmniAudioMimeType,
  OmniModelSelectionEvaluation,
  OmniNativeEarProfile,
  QuarantinedAudioTurn,
  Qwen3OmniThinkerEvaluation,
  Qwen3OmniThinkerSelectionOptions,
  VllmOmniOpenAiAudioChatBody,
} from "./omniAudioInput/types.ts";

export type {
  AudioTaintActionDecision,
  AudioTaintContext,
  AudioTaintRestrictedAction,
  LiveUtteranceOmniEarOptions,
  LiveUtteranceOmniEarResult,
  OmniAudioFormat,
  OmniAudioInputBuildOptions,
  OmniAudioInputPayload,
  OmniAudioMimeType,
  OmniAudioModelProfile,
  OmniAudioTaintSource,
  OmniAudioValidationCode,
  OmniModelSelectionEvaluation,
  OmniNativeEarProfile,
  OmniTalkerPolicyDecision,
  OmniTalkerPolicyOptions,
  QuarantineAudioTranscriptMeta,
  QuarantinedAudioTurn,
  Qwen3OmniThinkerDecisionCode,
  Qwen3OmniThinkerEvaluation,
  Qwen3OmniThinkerProfile,
  Qwen3OmniThinkerSelectionOptions,
  RejectedOmniModelEntry,
  VllmOmniEnterpriseDecisionCode,
  VllmOmniEnterpriseEvaluation,
  VllmOmniEnterpriseProfile,
  VllmOmniEnterpriseSelectionOptions,
  VllmOmniOpenAiAudioChatBody,
} from "./omniAudioInput/types.ts";
export {
  OMNI_AUDIO_MAX_BYTES,
  OMNI_AUDIO_MAX_CHANNELS,
  OMNI_AUDIO_MAX_DURATION_SEC,
  OMNI_AUDIO_MAX_SAMPLES,
  OMNI_AUDIO_MAX_SAMPLE_RATE,
  OMNI_AUDIO_MIN_DURATION_SEC,
  OMNI_AUDIO_MIN_SAMPLE_RATE,
  OmniAudioValidationError,
  scrubAudioBuffer,
  withScrubbedOmniAudioPayload,
} from "./omniAudioInput/audioValidation.ts";
export {
  buildAudioTaintContext,
  formatQuarantinedAudioTranscript,
  isAudioTainted,
  sanitizeAudioTranscriptText,
  wrapAudioTurnForQuarantine,
} from "./omniAudioInput/taintAndQuarantine.ts";
export {
  evaluateOmniTalkerAudioTokenPolicy,
  evaluateVllmOmniEnterpriseSelection,
  QWEN3_OMNI_30B_A3B_THINKER_PROFILE,
  REJECTED_OMNI_AUDIO_MODELS,
  VLLM_OMNI_ENTERPRISE_PROFILE,
} from "./omniAudioInput/policyAndProfiles.ts";

/**
 * `VO-8a` & `VO-8b`: Multimodal Audio-Input Omni Security, `Gemma 4 E4B` Opt-In Native Ear,
 * Flagship `Qwen3-Omni-30B-A3B-Thinker`, and BYO Enterprise `vLLM-Omni` Policy.
 *
 * Security & resource invariants:
 * - Enforces hard `<= 30 s` max clip duration, byte/sample bounds, and strict WAV/PCM16LE/Opus
 *   header validation before any audio reaches an omni inference endpoint.
 * - Provides explicit RAM zeroing (`scrubAudioBuffer` / `withScrubbedAudioBuffer`) via
 *   `buf.fill(0)` in `try/finally` so raw microphone or uploaded audio buffers never linger in RAM.
 * - Enforces the *WhisperInject* defense contract (`buildAudioTaintContext`) marking every
 *   audio-derived turn `{ audioTaint: true, readOutsideText: true, cloudEgressBlocked: true,
 *   lanOwnerHandoffBlocked: true, grantBlocked: true }` plus quarantine framing that strips
 *   template/control injection markers.
 * - Defines the Apache-2.0 `Gemma 4 E4B` single-process swap-in opt-in native-ear profile
 *   (`12–16 GB` VRAM swap-in — never co-loaded beside `9B`).
 * - Defines the Apache-2.0 flagship `Qwen3-Omni-30B-A3B-Thinker` (`12.5 Hz AuT`, decoupled TTS
 *   preserving GBNF tools, OWASP MCP10, encrypted memory & visemes):
 *   - `24 GB` VRAM: allowed ONLY with `--n-cpu-moe` (`6..8`), `>= 32 GB` host RAM, and 0-VRAM CPU TTS.
 *   - `32 GB` VRAM: allowed full-GPU (`--n-cpu-moe 0`) simultaneously with `Qwen3-TTS-0.6B`.
 *   - `<= 16 GB` VRAM or `< 32 GB` host RAM: strictly rejected with actionable reason.
 * - Defines `VLLM_OMNI_ENTERPRISE_PROFILE` (BYO Enterprise pinned-mTLS LAN `48–192 GB+`), where
 *   full Thinker+Talker is permitted ONLY on Enterprise LAN; Talker audio-token mode is structurally
 *   BANNED on all `<= 32 GB` consumer tiers.
 * - Explicitly rejects non-commercial omni models (`Qwen2.5-Omni-3B`, `Gemma 3n`, `MiniCPM-o`)
 *   and pure S2S monoliths (`Moshi`, `PersonaPlex`).
 *
 * Strictly zero top-level ML runtime imports.
 */

/**
 * Fail-closed policy check for *WhisperInject* taint propagation:
 * any audio-tainted turn unconditionally blocks cloud egress, LAN owner handoff,
 * permission grant escalation, and unreviewed privileged tool execution.
 */
export function evaluateAudioTaintAction(
  taint: AudioTaintContext | null | undefined,
  action: AudioTaintRestrictedAction,
): AudioTaintActionDecision {
  if (!isAudioTainted(taint)) {
    return { allowed: true, reason: "No active audio taint on turn." };
  }
  if (action === "cloud-egress") {
    return {
      allowed: false,
      reason: "Blocked by WhisperInject defense: audio-tainted turns cannot egress to cloud providers.",
    };
  }
  if (action === "lan-owner-handoff") {
    return {
      allowed: false,
      reason: "Blocked by WhisperInject defense: audio-tainted turns cannot trigger LAN owner handoff.",
    };
  }
  if (action === "grant-escalation") {
    return {
      allowed: false,
      reason: "Blocked by WhisperInject defense: audio-tainted turns cannot acquire or elevate grants.",
    };
  }
  return {
    allowed: false,
    reason: "Blocked by WhisperInject defense: audio-tainted turns are quarantined as untrusted input.",
  };
}

/**
 * Executes `fn(buf)` and guarantees `scrubAudioBuffer(buf)` runs in `finally`,
 * zeroing every byte in RAM even when `fn` throws or rejects.
 */
export async function withScrubbedAudioBuffer<
  TBuffer extends ArrayBufferView | ArrayBuffer,
  TResult,
>(buf: TBuffer, fn: (buf: TBuffer) => Promise<TResult> | TResult): Promise<TResult> {
  try {
    return await fn(buf);
  } finally {
    scrubAudioBuffer(buf);
  }
}

/**
 * Validates raw audio bytes against container/header invariants, `<= 30 s` max clip duration,
 * sample & byte ceilings, and builds an isolated, scrubbable `OmniAudioInputPayload` stamped
 * with an immutable *WhisperInject* `AudioTaintContext`.
 */
export function validateAndBuildOmniAudioInput(
  options: OmniAudioInputBuildOptions,
): OmniAudioInputPayload {
  const raw = Buffer.isBuffer(options.bytes)
    ? options.bytes
    : Buffer.from(options.bytes.buffer, options.bytes.byteOffset, options.bytes.byteLength);

  if (raw.byteLength === 0) {
    throw new OmniAudioValidationError("empty-buffer", "Omni audio payload is empty.");
  }
  if (raw.byteLength > OMNI_AUDIO_MAX_BYTES) {
    throw new OmniAudioValidationError(
      "too-large",
      `Omni audio payload (${raw.byteLength} bytes) exceeds hard ${OMNI_AUDIO_MAX_BYTES}-byte limit.`,
    );
  }

  let parsed: ParsedAudioHeader;
  if (options.format === "wav") {
    assertNoForbiddenNonAudioMagic(raw, "wav");
    parsed = validateWavHeader(raw);
  } else if (options.format === "pcm16le") {
    parsed = validatePcm16Header(raw, options.sampleRate, options.channels);
  } else if (options.format === "opus") {
    parsed = validateOpusHeader(raw, options.sampleRate, options.channels, options.durationSec);
  } else {
    throw new OmniAudioValidationError(
      "invalid-wav-header",
      `Unsupported omni audio format "${String(options.format)}".`,
    );
  }

  if (!Number.isFinite(parsed.durationSec) || parsed.durationSec < OMNI_AUDIO_MIN_DURATION_SEC) {
    throw new OmniAudioValidationError(
      "duration-too-short",
      `Omni audio clip duration (${parsed.durationSec.toFixed(3)} s) is below ${OMNI_AUDIO_MIN_DURATION_SEC} s minimum.`,
    );
  }
  if (parsed.durationSec > OMNI_AUDIO_MAX_DURATION_SEC) {
    throw new OmniAudioValidationError(
      "duration-exceeded",
      `Omni audio clip duration (${parsed.durationSec.toFixed(2)} s) exceeds hard ${OMNI_AUDIO_MAX_DURATION_SEC} s maximum.`,
    );
  }
  if (parsed.sampleCount > OMNI_AUDIO_MAX_SAMPLES) {
    throw new OmniAudioValidationError(
      "sample-bound-exceeded",
      `Omni audio sample count (${parsed.sampleCount}) exceeds hard ${OMNI_AUDIO_MAX_SAMPLES}-sample limit.`,
    );
  }

  const now = options.now ?? new Date();
  const ownedCopy = Buffer.from(raw);
  const taint = buildAudioTaintContext(options.source ?? "omni-audio-input", now);
  const mimeType: OmniAudioMimeType =
    options.format === "wav"
      ? "audio/wav"
      : options.format === "opus"
        ? "audio/opus"
        : "audio/pcm";

  let scrubbed = false;
  return {
    type: "input_audio",
    format: options.format,
    mimeType,
    sampleRate: parsed.sampleRate,
    channels: parsed.channels,
    durationSec: Number(parsed.durationSec.toFixed(3)),
    byteLength: ownedCopy.byteLength,
    sampleCount: parsed.sampleCount,
    data: ownedCopy,
    taint,
    createdAtIso: now.toISOString(),
    scrub(): void {
      if (!scrubbed) {
        scrubAudioBuffer(ownedCopy);
        scrubbed = true;
      }
    },
    isScrubbed(): boolean {
      return scrubbed;
    },
  };
}

/**
 * Approved Apache-2.0 opt-in native-ear profile (`VO-8a`):
 * **Gemma 4 E4B** running as a single-process swap-in on `12–16 GB` VRAM GPUs
 * (unloads/replaces `9B` rather than co-loading both weight sets).
 */
export const GEMMA4_E4B_OMNI_PROFILE: OmniNativeEarProfile = Object.freeze({
  id: "gemma-4-e4b-omni",
  name: "Gemma 4 E4B (Opt-In Native Ear)",
  family: "Gemma4",
  license: "Apache-2.0",
  commercialAllowed: true,
  optInOnly: true,
  defaultEnabled: false,
  singleProcessSwapIn: true,
  coLoadWith9bAllowed: false,
  minVramGb: 12,
  recommendedVramGb: 16,
  estimatedVramGb: 10.5,
  maxAudioDurationSec: OMNI_AUDIO_MAX_DURATION_SEC,
  supportedInputModalities: ["text", "image", "audio"] as const,
  supportedAudioFormats: ["wav", "pcm16le", "opus"] as const,
  whisperInjectDefenseRequired: true,
  architecture: "multimodal-text-verifiable-ear",
  notes:
    "Apache-2.0 single-process swap-in native ear for 12–16 GB VRAM hosts. Never co-loaded beside the 9B brain; all audio turns carry strict WhisperInject audioTaint.",
});

/**
 * Approved Apache-2.0 opt-in native-ear profile (`H1.4b` / `VO-8a`):
 * **Gemma 4 12B Unified** running as a single-process swap-in on `16–24 GB` VRAM GPUs
 * (unloads/replaces `9B` rather than co-loading both weight sets; preserves text-verifiable
 * GBNF tools, OWASP MCP10, OutcomeLedger, and WhisperInject audioTaint).
 */
export const GEMMA4_12B_UNIFIED_OMNI_PROFILE: OmniNativeEarProfile = Object.freeze({
  id: "gemma-4-12b-unified-omni",
  name: "Gemma 4 12B Unified (Opt-In Native Ear)",
  family: "Gemma4",
  license: "Apache-2.0",
  commercialAllowed: true,
  optInOnly: true,
  defaultEnabled: false,
  singleProcessSwapIn: true,
  coLoadWith9bAllowed: false,
  minVramGb: 16,
  recommendedVramGb: 24,
  estimatedVramGb: 13.2,
  maxAudioDurationSec: OMNI_AUDIO_MAX_DURATION_SEC,
  supportedInputModalities: ["text", "image", "audio"] as const,
  supportedAudioFormats: ["wav", "pcm16le", "opus"] as const,
  whisperInjectDefenseRequired: true,
  architecture: "multimodal-text-verifiable-ear",
  notes:
    "Apache-2.0 single-process swap-in unified native ear for 16–24 GB VRAM hosts. Never co-loaded beside the 9B brain; keeps Talker audio-token mode banned and WhisperInject audioTaint active.",
});

/**
 * Evaluates flagship Apache-2.0 **Qwen3-Omni-30B-A3B-Thinker** (`VO-8b`) eligibility and launch flags:
 * - Strictly decoupled TTS (`talkerAudioTokenMode: true` is unconditionally banned!).
 * - `<= 16 GB` VRAM or `< 24 GB` VRAM: strictly rejected with actionable reason.
 * - `< 32 GB` host RAM: strictly rejected with actionable reason.
 * - `24 GB` VRAM (`24 <= totalVramGb < 32`): allowed ONLY with `--n-cpu-moe` in `6..8`,
 *   `>= 32 GB` host RAM, and 0-VRAM CPU TTS (rejects co-loaded GPU TTS!).
 * - `32 GB+` VRAM: allowed full-GPU (`--n-cpu-moe 0`) simultaneously with `Qwen3-TTS-0.6B`!
 */
export function evaluateQwen3OmniThinkerSelection(
  options: Qwen3OmniThinkerSelectionOptions,
): Qwen3OmniThinkerEvaluation {
  const tier = classifyVramGbForOmni(options.totalVramGb);
  const vramLabel = Number.isFinite(options.totalVramGb) ? options.totalVramGb.toFixed(1) : "0";
  const ramLabel = Number.isFinite(options.hostRamGb) ? options.hostRamGb.toFixed(1) : "0";

  if (options.talkerAudioTokenMode === true) {
    return {
      allowed: false,
      code: "talker-banned-consumer-tier",
      profile: QWEN3_OMNI_30B_A3B_THINKER_PROFILE,
      tier,
      requiresBrainUnload: true,
      effectiveNCpuMoe: null,
      cliFlags: [],
      ttsMode: "cpu-zero-vram",
      gpuTtsCoLoadAllowed: false,
      talkerAllowed: false,
      reason:
        "Refused Talker audio-token mode on Qwen3-Omni-30B-A3B-Thinker: Talker mode is structurally BANNED on all <= 32 GB consumer tiers. Keep decoupled TTS so GBNF tools, OWASP MCP10, encrypted memory, and visemes stay 100% intact.",
    };
  }

  if (options.userOptIn !== true) {
    return {
      allowed: false,
      code: "opt-in-required",
      profile: QWEN3_OMNI_30B_A3B_THINKER_PROFILE,
      tier,
      requiresBrainUnload: true,
      effectiveNCpuMoe: null,
      cliFlags: [],
      ttsMode: "cpu-zero-vram",
      gpuTtsCoLoadAllowed: false,
      talkerAllowed: false,
      reason: "Qwen3-Omni-30B-A3B-Thinker is strictly opt-in and off by default.",
    };
  }

  if (options.coLoadedBrainActive === true) {
    const label =
      typeof options.activeBrainParamsB === "number" && options.activeBrainParamsB > 0
        ? `${options.activeBrainParamsB}B`
        : "9B";
    return {
      allowed: false,
      code: "co-load-forbidden",
      profile: QWEN3_OMNI_30B_A3B_THINKER_PROFILE,
      tier,
      requiresBrainUnload: true,
      effectiveNCpuMoe: null,
      cliFlags: [],
      ttsMode: "cpu-zero-vram",
      gpuTtsCoLoadAllowed: false,
      talkerAllowed: false,
      reason: `Refusing to co-load Qwen3-Omni-30B-A3B-Thinker beside active ${label} brain; unload the existing brain first.`,
    };
  }

  if (
    !Number.isFinite(options.totalVramGb) ||
    options.totalVramGb < QWEN3_OMNI_30B_A3B_THINKER_PROFILE.minVramGb
  ) {
    return {
      allowed: false,
      code: "insufficient-vram",
      profile: QWEN3_OMNI_30B_A3B_THINKER_PROFILE,
      tier,
      requiresBrainUnload: true,
      effectiveNCpuMoe: null,
      cliFlags: [],
      ttsMode: "cpu-zero-vram",
      gpuTtsCoLoadAllowed: false,
      talkerAllowed: false,
      reason: `Qwen3-Omni-30B-A3B-Thinker requires >= ${QWEN3_OMNI_30B_A3B_THINKER_PROFILE.minVramGb} GB VRAM (detected ${vramLabel} GB; <= 16 GB consumer tiers are strictly unsupported). On 12–16 GB VRAM, use Apache-2.0 Gemma 4 E4B single-process swap-in or stay on the 9B brain with CPU STT/TTS.`,
    };
  }

  if (
    !Number.isFinite(options.hostRamGb) ||
    options.hostRamGb < QWEN3_OMNI_30B_A3B_THINKER_PROFILE.minHostRamGb
  ) {
    return {
      allowed: false,
      code: "insufficient-host-ram",
      profile: QWEN3_OMNI_30B_A3B_THINKER_PROFILE,
      tier,
      requiresBrainUnload: true,
      effectiveNCpuMoe: null,
      cliFlags: [],
      ttsMode: "cpu-zero-vram",
      gpuTtsCoLoadAllowed: false,
      talkerAllowed: false,
      reason: `Qwen3-Omni-30B-A3B-Thinker requires >= ${QWEN3_OMNI_30B_A3B_THINKER_PROFILE.minHostRamGb} GB host RAM (detected ${ramLabel} GB) for safe MoE loading and OS headroom. Upgrade host RAM to >= 32 GB or use Gemma 4 E4B / 9B.`,
    };
  }

  // 24 GB VRAM tier (`24 <= totalVramGb < 32`): MUST use `--n-cpu-moe 6..8` + 0-VRAM CPU TTS.
  if (options.totalVramGb < QWEN3_OMNI_30B_A3B_THINKER_PROFILE.fullGpuVramGb) {
    if (options.coLoadGpuTts === true) {
      return {
        allowed: false,
        code: "gpu-tts-co-load-forbidden-24gb",
        profile: QWEN3_OMNI_30B_A3B_THINKER_PROFILE,
        tier: "24gb",
        requiresBrainUnload: true,
        effectiveNCpuMoe: null,
        cliFlags: [],
        ttsMode: "cpu-zero-vram",
        gpuTtsCoLoadAllowed: false,
        talkerAllowed: false,
        reason:
          "Rejected co-loaded GPU TTS on 24 GB VRAM: Qwen3-Omni-30B-A3B-Thinker on 24 GB VRAM requires 0-VRAM CPU TTS (Kyutai Pocket TTS / Kokoro-82M) and --n-cpu-moe 6..8. Upgrade to >= 32 GB VRAM to co-load Qwen3-TTS-0.6B.",
      };
    }

    const moe = options.nCpuMoe;
    if (
      typeof moe !== "number" ||
      !Number.isInteger(moe) ||
      moe < QWEN3_OMNI_30B_A3B_THINKER_PROFILE.vram24GbCpuMoeMin ||
      moe > QWEN3_OMNI_30B_A3B_THINKER_PROFILE.vram24GbCpuMoeMax
    ) {
      return {
        allowed: false,
        code: "cpu-moe-offload-required-24gb",
        profile: QWEN3_OMNI_30B_A3B_THINKER_PROFILE,
        tier: "24gb",
        requiresBrainUnload: true,
        effectiveNCpuMoe: null,
        cliFlags: [],
        ttsMode: "cpu-zero-vram",
        gpuTtsCoLoadAllowed: false,
        talkerAllowed: false,
        reason: `On 24 GB VRAM, Qwen3-Omni-30B-A3B-Thinker is allowed ONLY with --n-cpu-moe between ${QWEN3_OMNI_30B_A3B_THINKER_PROFILE.vram24GbCpuMoeMin} and ${QWEN3_OMNI_30B_A3B_THINKER_PROFILE.vram24GbCpuMoeMax} (received ${String(moe)}), >= 32 GB host RAM, and 0-VRAM CPU TTS.`,
      };
    }

    return {
      allowed: true,
      code: "approved-24gb-cpu-moe",
      profile: QWEN3_OMNI_30B_A3B_THINKER_PROFILE,
      tier: "24gb",
      requiresBrainUnload: true,
      effectiveNCpuMoe: moe,
      cliFlags: ["--n-cpu-moe", String(moe)],
      ttsMode: "cpu-zero-vram",
      gpuTtsCoLoadAllowed: false,
      talkerAllowed: false,
      reason: `Approved Apache-2.0 Qwen3-Omni-30B-A3B-Thinker on 24 GB VRAM with --n-cpu-moe ${moe}, ${ramLabel} GB host RAM, and 0-VRAM CPU TTS (12.5 Hz AuT, decoupled TTS, WhisperInject audioTaint active).`,
    };
  }

  // 32 GB+ VRAM tier: full-GPU (`--n-cpu-moe 0`) simultaneously with `Qwen3-TTS-0.6B`.
  const resolvedMoe = options.nCpuMoe ?? QWEN3_OMNI_30B_A3B_THINKER_PROFILE.vram32GbCpuMoe;
  if (!Number.isInteger(resolvedMoe) || resolvedMoe < 0 || resolvedMoe > 64) {
    return {
      allowed: false,
      code: "invalid-cpu-moe",
      profile: QWEN3_OMNI_30B_A3B_THINKER_PROFILE,
      tier,
      requiresBrainUnload: true,
      effectiveNCpuMoe: null,
      cliFlags: [],
      ttsMode: "cpu-zero-vram",
      gpuTtsCoLoadAllowed: true,
      talkerAllowed: false,
      reason: `Invalid --n-cpu-moe value (${String(resolvedMoe)}); use --n-cpu-moe 0 for full-GPU on 32 GB VRAM.`,
    };
  }

  if (options.coLoadGpuTts === true && options.gpuTtsModelId !== undefined) {
    const ttsId = options.gpuTtsModelId.trim();
    const isQwen3Tts06b =
      ttsId === "" || /^qwen3[-_\s]*tts(?:[-_\s]*12hz)?[-_\s]*0\.?6b$/i.test(ttsId);
    if (!isQwen3Tts06b && options.totalVramGb < VLLM_OMNI_ENTERPRISE_PROFILE.minVramGb) {
      return {
        allowed: false,
        code: "unsupported-gpu-tts-model-32gb",
        profile: QWEN3_OMNI_30B_A3B_THINKER_PROFILE,
        tier: "32gb",
        requiresBrainUnload: true,
        effectiveNCpuMoe: resolvedMoe,
        cliFlags: ["--n-cpu-moe", String(resolvedMoe)],
        ttsMode: "cpu-zero-vram",
        gpuTtsCoLoadAllowed: true,
        talkerAllowed: false,
        reason: `On 32 GB VRAM alongside Qwen3-Omni-30B-A3B-Thinker, co-loaded GPU TTS is limited to Qwen3-TTS-0.6B (qwen3-tts-12hz-0.6b); refused "${ttsId}".`,
      };
    }
  }

  const ttsMode = options.coLoadGpuTts === true ? "qwen3-tts-0.6b-gpu" : "cpu-zero-vram";
  return {
    allowed: true,
    code: "approved-32gb-full-gpu",
    profile: QWEN3_OMNI_30B_A3B_THINKER_PROFILE,
    tier,
    requiresBrainUnload: true,
    effectiveNCpuMoe: resolvedMoe,
    cliFlags: ["--n-cpu-moe", String(resolvedMoe)],
    ttsMode,
    gpuTtsCoLoadAllowed: true,
    talkerAllowed: false,
    reason: `Approved Apache-2.0 Qwen3-Omni-30B-A3B-Thinker full-GPU (--n-cpu-moe ${resolvedMoe}) on ${vramLabel} GB VRAM with ${ttsMode === "qwen3-tts-0.6b-gpu" ? "simultaneous Qwen3-TTS-0.6B" : "0-VRAM CPU TTS"} (12.5 Hz AuT, decoupled TTS, WhisperInject audioTaint active).`,
  };
}

/**
 * Evaluates whether a requested omni audio model/profile is permitted under `VO-8a` & `VO-8b` policy:
 * - Unconditionally blocks `Qwen2.5-Omni-3B`, `Gemma 3n`, `MiniCPM-o`, `Moshi`, and `PersonaPlex`.
 * - Approves Apache-2.0 `Gemma 4 E4B` (`gemma-4-e4b-omni`) as a `12–16 GB` VRAM single-process swap-in.
 * - Approves Apache-2.0 `Qwen3-Omni-30B-A3B-Thinker` (`qwen3-omni-30b-a3b-thinker`) on `24 GB` VRAM
 *   (ONLY with `--n-cpu-moe 6..8`, `>= 32 GB` host RAM, and 0-VRAM CPU TTS) or `32 GB+` VRAM
 *   (full-GPU `--n-cpu-moe 0` simultaneously with `Qwen3-TTS-0.6B`).
 * - Approves BYO Enterprise `vLLM-Omni` (`vllm-omni-enterprise`) ONLY over HTTPS pinned-mTLS private
 *   LAN (`48–192 GB+` VRAM), where full Thinker+Talker is permitted; Talker audio-token mode is
 *   structurally BANNED on all `<= 32 GB` consumer tiers.
 */
export function evaluateOmniAudioModelSelection(options: {
  modelId: string;
  totalVramGb: number;
  userOptIn: boolean;
  coLoadedBrainActive?: boolean;
  activeBrainParamsB?: number;
  hostRamGb?: number;
  nCpuMoe?: number;
  coLoadGpuTts?: boolean;
  gpuTtsModelId?: string;
  talkerAudioTokenMode?: boolean;
  endpointUrl?: string;
  pinnedCertSha256?: string;
  mtlsClientCertConfigured?: boolean;
  vramTier?: VramBudgetTierId;
  servedModelId?: string;
}): OmniModelSelectionEvaluation {
  const normalized = options.modelId.trim();
  const rejected = matchRejectedOmniModel(normalized);
  if (rejected) {
    return {
      allowed: false,
      code:
        rejected.category === "non-commercial"
          ? "rejected-non-commercial"
          : "rejected-s2s-monolith",
      profile: null,
      requiresBrainUnload: false,
      talkerAllowed: false,
      reason: rejected.reason,
    };
  }

  const isQwen3OmniThinker =
    normalized.toLowerCase() === QWEN3_OMNI_30B_A3B_THINKER_PROFILE.id ||
    /^qwen\s*3[-_\s]*omni[-_\s]*30b[-_\s]*a3b(?:[-_\s]*(?:thinker|instruct|gguf))?$/i.test(
      normalized,
    );
  if (isQwen3OmniThinker) {
    const res = evaluateQwen3OmniThinkerSelection({
      totalVramGb: options.totalVramGb,
      hostRamGb: options.hostRamGb ?? 0,
      userOptIn: options.userOptIn,
      nCpuMoe: options.nCpuMoe,
      coLoadGpuTts: options.coLoadGpuTts,
      gpuTtsModelId: options.gpuTtsModelId,
      talkerAudioTokenMode: options.talkerAudioTokenMode,
      coLoadedBrainActive: options.coLoadedBrainActive,
      activeBrainParamsB: options.activeBrainParamsB,
    });
    return {
      allowed: res.allowed,
      code: res.code,
      profile: res.profile,
      requiresBrainUnload: res.requiresBrainUnload,
      effectiveNCpuMoe: res.effectiveNCpuMoe,
      cliFlags: res.cliFlags,
      ttsMode: res.ttsMode,
      talkerAllowed: false,
      reason: res.reason,
    };
  }

  const isVllmOmniEnterprise =
    normalized.toLowerCase() === VLLM_OMNI_ENTERPRISE_PROFILE.id ||
    /^vllm[-_\s]*omni(?:[-_\s]*enterprise)?$/i.test(normalized);
  if (isVllmOmniEnterprise) {
    const res = evaluateVllmOmniEnterpriseSelection({
      endpointUrl: options.endpointUrl ?? "",
      pinnedCertSha256: options.pinnedCertSha256,
      mtlsClientCertConfigured: options.mtlsClientCertConfigured,
      enterpriseVramGb: options.totalVramGb,
      vramTier: options.vramTier,
      userOptIn: options.userOptIn,
      servedModelId: options.servedModelId,
      enableTalkerAudioTokens: options.talkerAudioTokenMode,
    });
    return {
      allowed: res.allowed,
      code: res.code,
      profile: res.profile,
      requiresBrainUnload: false,
      talkerAllowed: res.talkerAllowed,
      reason: res.reason,
    };
  }

  const isGemma4E4b =
    normalized.toLowerCase() === GEMMA4_E4B_OMNI_PROFILE.id ||
    /^gemma[-_\s]*4[-_\s]*e4b(?:[-_\s]*(?:it|omni|gguf))?$/i.test(normalized);
  const isGemma412bUnified =
    normalized.toLowerCase() === GEMMA4_12B_UNIFIED_OMNI_PROFILE.id ||
    /^gemma[-_\s]*4[-_\s]*12b(?:[-_\s]*(?:unified|it|omni|gguf)){0,2}$/i.test(normalized);

  if (!isGemma4E4b && !isGemma412bUnified) {
    return {
      allowed: false,
      code: "unsupported-model",
      profile: null,
      requiresBrainUnload: false,
      talkerAllowed: false,
      reason: `Unsupported omni audio model "${normalized}". Approved opt-in profiles are Apache-2.0 Gemma 4 E4B (${GEMMA4_E4B_OMNI_PROFILE.id}), Gemma 4 12B Unified (${GEMMA4_12B_UNIFIED_OMNI_PROFILE.id}), Qwen3-Omni-30B-A3B-Thinker (${QWEN3_OMNI_30B_A3B_THINKER_PROFILE.id}), and BYO Enterprise vLLM-Omni (${VLLM_OMNI_ENTERPRISE_PROFILE.id}).`,
    };
  }

  const gemmaProfile = isGemma412bUnified
    ? GEMMA4_12B_UNIFIED_OMNI_PROFILE
    : GEMMA4_E4B_OMNI_PROFILE;
  const gemmaLabel = isGemma412bUnified ? "Gemma 4 12B Unified" : "Gemma 4 E4B";

  if (options.talkerAudioTokenMode === true) {
    return {
      allowed: false,
      code: "talker-banned-consumer-tier",
      profile: gemmaProfile,
      requiresBrainUnload: true,
      talkerAllowed: false,
      reason: `Talker audio-token mode is structurally BANNED on all <= 32 GB consumer tiers; ${gemmaLabel} operates strictly in text-verifiable native-ear mode.`,
    };
  }

  if (options.userOptIn !== true) {
    return {
      allowed: false,
      code: "opt-in-required",
      profile: gemmaProfile,
      requiresBrainUnload: true,
      talkerAllowed: false,
      reason: `${gemmaLabel} Native Ear is strictly opt-in and off by default.`,
    };
  }

  if (options.coLoadedBrainActive === true) {
    const label =
      typeof options.activeBrainParamsB === "number" && options.activeBrainParamsB > 0
        ? `${options.activeBrainParamsB}B`
        : "9B";
    return {
      allowed: false,
      code: "co-load-forbidden",
      profile: gemmaProfile,
      requiresBrainUnload: true,
      talkerAllowed: false,
      reason: `Refusing to co-load ${gemmaLabel} beside active ${label} brain; ${gemmaLabel} must run as a single-process VRAM swap-in.`,
    };
  }

  if (!Number.isFinite(options.totalVramGb) || options.totalVramGb < gemmaProfile.minVramGb) {
    return {
      allowed: false,
      code: "insufficient-vram",
      profile: gemmaProfile,
      requiresBrainUnload: true,
      talkerAllowed: false,
      reason: `${gemmaLabel} single-process swap-in requires >= ${gemmaProfile.minVramGb} GB VRAM (detected ${Number.isFinite(options.totalVramGb) ? options.totalVramGb.toFixed(1) : "0"} GB).`,
    };
  }

  return {
    allowed: true,
    code: "approved-swap-in",
    profile: gemmaProfile,
    requiresBrainUnload: true,
    talkerAllowed: false,
    reason: `Approved Apache-2.0 ${gemmaLabel} single-process swap-in (${options.totalVramGb.toFixed(1)} GB VRAM, WhisperInject audioTaint active).`,
  };
}

// --- H1.4b Live Utterance -> Taint-Guarded Omni Ear Clip Pipeline ---------

/**
 * Encodes mono `Float32Array` PCM samples (`[-1, 1]`) into a canonical RIFF/WAVE PCM16LE `Buffer`.
 * Bounded strictly by `OMNI_AUDIO_MAX_DURATION_SEC` (`30 s`) and `OMNI_AUDIO_MIN_SAMPLE_RATE..OMNI_AUDIO_MAX_SAMPLE_RATE`.
 */
export function encodeFloat32PcmToWavBuffer(
  samples: Float32Array,
  sampleRate = 16_000,
): Buffer {
  const sr = Math.round(sampleRate);
  if (
    !Number.isInteger(sr) ||
    sr < OMNI_AUDIO_MIN_SAMPLE_RATE ||
    sr > OMNI_AUDIO_MAX_SAMPLE_RATE
  ) {
    throw new OmniAudioValidationError(
      "invalid-sample-rate",
      `Live utterance sample rate (${String(sampleRate)}) must be within ${OMNI_AUDIO_MIN_SAMPLE_RATE}–${OMNI_AUDIO_MAX_SAMPLE_RATE} Hz.`,
    );
  }
  if (samples.length === 0) {
    throw new OmniAudioValidationError(
      "empty-buffer",
      "Live utterance sample buffer is empty.",
    );
  }
  const durationSec = samples.length / sr;
  if (durationSec > OMNI_AUDIO_MAX_DURATION_SEC) {
    throw new OmniAudioValidationError(
      "duration-exceeded",
      `Live utterance duration (${durationSec.toFixed(2)}s) exceeds ${OMNI_AUDIO_MAX_DURATION_SEC}s maximum.`,
    );
  }
  if (durationSec < OMNI_AUDIO_MIN_DURATION_SEC) {
    throw new OmniAudioValidationError(
      "duration-too-short",
      `Live utterance duration (${durationSec.toFixed(3)}s) is shorter than ${OMNI_AUDIO_MIN_DURATION_SEC}s minimum.`,
    );
  }

  const dataBytes = samples.length * 2;
  const wav = Buffer.allocUnsafe(44 + dataBytes);
  wav.write("RIFF", 0, 4, "ascii");
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write("WAVE", 8, 4, "ascii");
  wav.write("fmt ", 12, 4, "ascii");
  wav.writeUInt32LE(16, 16); // PCM fmt chunk size
  wav.writeUInt16LE(1, 20); // PCM format = 1
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(sr, 24);
  wav.writeUInt32LE(sr * 2, 28); // byteRate
  wav.writeUInt16LE(2, 32); // blockAlign
  wav.writeUInt16LE(16, 34); // bitsPerSample
  wav.write("data", 36, 4, "ascii");
  wav.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < samples.length; i += 1) {
    const raw = samples[i] ?? 0;
    const clamped = Number.isFinite(raw) ? Math.max(-1, Math.min(1, raw)) : 0;
    const pcm16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    wav.writeInt16LE(Math.max(-32768, Math.min(32767, pcm16)), 44 + i * 2);
  }
  return wav;
}

/**
 * Routes a live utterance clip through `evaluateOmniAudioModelSelection` + `validateAndBuildOmniAudioInput`
 * + `WhisperInject` quarantine framing (`wrapAudioTurnForQuarantine`), invoking `dispatch(payload, turn)`
 * and GUARANTEEING RAM zeroing (`fill(0)`) on both intermediate WAV bytes and payload data in `finally`
 * even on policy refusal, validation failure, or dispatch exception.
 */
export async function withLiveUtteranceOmniEar<TResult>(
  options: LiveUtteranceOmniEarOptions,
  dispatch: (context: {
    payload: OmniAudioInputPayload;
    quarantinedTurn: QuarantinedAudioTurn;
    evaluation: OmniModelSelectionEvaluation;
  }) => Promise<TResult> | TResult,
): Promise<LiveUtteranceOmniEarResult<TResult>> {
  const scrubInput = options.scrubInputOnFinish !== false;
  let encodedWav: Buffer | null = null;
  let payload: OmniAudioInputPayload | null = null;

  try {
    if (options.handsOff === true) {
      return {
        ok: false,
        code: "hands-off-active",
        reason: "Refused live utterance Omni Ear routing while Hands-Off / privacy lock is active.",
        scrubbed: true,
      };
    }

    const evaluation = evaluateOmniAudioModelSelection({
      modelId: options.modelId,
      totalVramGb: options.totalVramGb,
      userOptIn: options.userOptIn,
      coLoadedBrainActive: options.coLoadedBrainActive,
      activeBrainParamsB: options.activeBrainParamsB,
      hostRamGb: options.hostRamGb,
      nCpuMoe: options.nCpuMoe,
      coLoadGpuTts: options.coLoadGpuTts,
      gpuTtsModelId: options.gpuTtsModelId,
      talkerAudioTokenMode: options.talkerAudioTokenMode,
      endpointUrl: options.endpointUrl,
      pinnedCertSha256: options.pinnedCertSha256,
      mtlsClientCertConfigured: options.mtlsClientCertConfigured,
      vramTier: options.vramTier,
      servedModelId: options.servedModelId,
    });

    if (!evaluation.allowed) {
      return {
        ok: false,
        code: evaluation.code,
        reason: evaluation.reason,
        evaluation,
        scrubbed: true,
      };
    }

    try {
      let bytes: Buffer | Uint8Array;
      let format: OmniAudioFormat;
      if (options.samples) {
        encodedWav = encodeFloat32PcmToWavBuffer(options.samples, options.sampleRate ?? 16_000);
        bytes = encodedWav;
        format = "wav";
      } else if (options.bytes) {
        bytes = options.bytes;
        format = options.format ?? "wav";
      } else {
        throw new OmniAudioValidationError(
          "empty-buffer",
          "Live utterance Omni Ear requires either Float32Array samples or audio bytes.",
        );
      }

      payload = validateAndBuildOmniAudioInput({
        bytes,
        format,
        sampleRate: options.sampleRate,
        channels: options.channels,
        durationSec: options.durationSec,
        source: options.source ?? "voice-transcription",
        now: options.now,
      });
    } catch (err) {
      return {
        ok: false,
        code: "validation-failed",
        reason: err instanceof Error ? err.message : String(err),
        evaluation,
        scrubbed: true,
      };
    }

    const quarantinedTurn = wrapAudioTurnForQuarantine({
      transcript: options.transcript,
      hasRawAudio: true,
      durationSec: payload.durationSec,
      language: options.language,
      speakerHint: options.speakerHint,
      source: payload.taint.source,
      now: options.now,
    });

    const activePayload = payload;
    const result = await withScrubbedOmniAudioPayload(activePayload, () =>
      dispatch({
        payload: activePayload,
        quarantinedTurn,
        evaluation,
      }),
    );

    return {
      ok: true,
      evaluation,
      taint: activePayload.taint,
      quarantinedTurn,
      durationSec: activePayload.durationSec,
      byteLength: activePayload.byteLength,
      scrubbed: true,
      result,
    };
  } finally {
    if (payload && !payload.isScrubbed()) {
      payload.scrub();
    }
    if (encodedWav) {
      scrubAudioBuffer(encodedWav);
    }
    if (scrubInput) {
      if (options.samples) scrubAudioBuffer(options.samples);
      if (options.bytes) scrubAudioBuffer(options.bytes);
    }
  }
}

/**
 * Builds an OpenAI-compatible `vLLM-Omni` (`Qwen3-Omni-30B-A3B`) multimodal audio chat payload
 * carrying *WhisperInject* quarantine text framing plus the validated RAM-only audio bytes.
 */
export function buildVllmOmniAudioChatBody(options: {
  readonly model: string;
  readonly payload: OmniAudioInputPayload;
  readonly quarantinedTurn: QuarantinedAudioTurn;
  readonly maxTokens?: number;
  readonly temperature?: number;
}): VllmOmniOpenAiAudioChatBody {
  return {
    model: options.model.trim() || "Qwen/Qwen3-Omni-30B-A3B-Instruct",
    temperature: options.temperature ?? 0.2,
    max_tokens: Math.max(32, Math.min(2_048, Math.trunc(options.maxTokens ?? 256))),
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: options.quarantinedTurn.content },
          {
            type: "input_audio",
            input_audio: {
              data: options.payload.data.toString("base64"),
              format: options.payload.format,
            },
          },
        ],
      },
    ],
  };
}
