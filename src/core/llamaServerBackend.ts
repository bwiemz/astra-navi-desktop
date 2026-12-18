import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, existsSync, lstatSync, statSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, hostname, totalmem } from "node:os";
import { basename, dirname, join, parse, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import type { ChatHistoryItem } from "node-llama-cpp";
import {
  estimateWireTokens,
  fitWireMessagesToContext,
  isWireContextOverflowError,
  parseReportedContextLimit,
  type WireContextMessage,
} from "./contextFit.ts";
import {
  containsFoldedBranchMarkup,
  ContextFoldTracker,
  DEFAULT_PRE_ROT_CONTEXT_TOKENS,
  foldWireSubTrajectories,
  isFoldedBranchEcho,
  SessionKvPrefixStabilizer,
  StreamingFoldBranchStripper,
  stripFoldedBranchMarkup,
  type ContextFoldStats,
  type KvPrefixMetrics,
} from "./contextFolding.ts";
import {
  resolveEffectiveQuantProfile,
  type EffectiveQuantProfileResolution,
  type GpuQuantProfile,
  type LlamaServerFp4Support,
  type NvidiaGpuInfo,
} from "./gpuQuantSupport.ts";
import { StreamingJsonParamGuard } from "./grammarGuard.ts";
import {
  isSafeDraftModelGgufPath,
  negotiateKvCachePlan,
  probeKvAndSpeculativeCapabilities,
  resolveSpeculativeDecodingArgs,
  SpeculativeAcceptanceTracker,
  type SpeculativeAcceptanceSnapshot,
  type SpeculativeDecodingMode,
} from "./kvCompression.ts";
import {
  buildStatelessVerifierPrompt,
  parseStatelessVerifierResult,
  Slot0ThinkingFlushGuard,
  type Slot0FlushGuardSnapshot,
  type ThinkingSlotPolicy,
  type TtcTier,
} from "./ttcRouter.ts";
import {
  HostRamKvTierManager,
  resolveVramTierBudget,
  type HostRamKvCompartmentEvictionReceipt,
  type HostRamKvTierStats,
} from "./hostRamKvTiering.ts";
import {
  buildSafeLlamaRpcArgs,
  parseStrictLoopbackRpcEndpoint,
  probeLlamaServerBuildNumber,
  type LlamaRpcPrivacyBoundary,
  type LlamaRpcTunnelManager,
  type LlamaRpcTunnelSpec,
} from "./llamaRpcTunnel.ts";
import {
  buildDynamicBackendEnv,
  verifyGpuPluginBeforeLoad,
} from "./llamaRuntimeProvisioner.ts";
import {
  DEFAULT_STREAM_LIMITS,
  readPromptProgress,
  StreamDeadline,
  type PromptReadProgress,
  type StreamLimits,
} from "./llamaStreamDeadline.ts";
import {
  buildLlamaCpp10Args,
  estimateHybridKvCacheBreakdown,
  findCatalogEntry,
  isMoeCpuOffloadAllowedForHostRam,
  isThinkingCapableModel,
  resolveMtpLaunchConfig,
  type BrainModel,
  type LlamaCliKvPrecision,
  type LlamaCliSupportedFlags,
} from "./models.ts";
import {
  buildOpenAiToolNameMap,
  convertFunctionsToOpenAiTools,
  fetchLoopbackWithRetry,
  parseClaimDecisionScore,
  scrubSerializedJsonArguments,
  type ChatSessionLike,
  type ChatSessionPromptOptions,
  type OpenAiToolNameMap,
  type OpenAiToolSpec,
} from "./openaiBackend.ts";
import {
  buildAudioTaintContext,
  OmniAudioValidationError,
  scrubAudioBuffer,
  validateAndBuildOmniAudioInput,
  withScrubbedOmniAudioPayload,
  type AudioTaintContext,
  type OmniAudioInputPayload,
  type OmniAudioTaintSource,
} from "./omniAudioInput.ts";
import { dataDir as defaultDataDir } from "./paths.ts";
import {
  assertProviderClassificationAllowed,
  normalizeMessagesToSimple,
  type DataClassification,
  type ModelSpec,
  type ProviderAdapter,
  type ProviderCompletionRequest,
  type ProviderResponse,
} from "./providers/types.ts";
import {
  evaluateQwen3OmniThinkerTierPolicy,
  GIB,
  MIB,
  type Qwen3OmniThinkerTierPolicy,
  type ResourceGovernor,
} from "./resourceGovernor.ts";
import { sameOriginRedirectsOnly } from "./sameOriginFetch.ts";
import { tryComputeVerifiedBaseModelSha256 } from "./sdftEpochManager.ts";
import {
  DEFAULT_MAX_TOOL_STEPS,
  FOLDED_BRANCH_ECHO_RECOVERY_NUDGE,
  runSharedToolLoop,
  StreamingToolParamGuardError,
  type SharedModelStepResult,
} from "./sharedToolLoop.ts";
import { isInsideDataDir, userCacheDir } from "./transientDirs.ts";
import {
  buildLlamaServerEnv,
  buildVisionMessages,
  findLlamaServerBinary,
  sanitizeVisionOutput,
  type VisionDescribeOptions,
  type VisionDescriber,
} from "./visionSidecar.ts";

/**
 * Opt-In Managed Loopback `llama-server` Unified LLM + Vision Backend (`R-7`).
 *
 * Strictly opt-in (`enabled: false` by default) and strictly loopback-only (`127.0.0.1`).
 * Runs a single managed `llama-server` child process authenticated with a per-launch random
 * 256-bit bearer token so 24–32 GB+ workstations can run `35B-A3B` MoE (`--n-cpu-moe`),
 * native Multi-Token Prediction (`--spec-type draft-mtp`), and multimodal `--mmproj` vision
 * inside ONE shared CUDA/Vulkan context (avoiding a duplicated ~300–500 MiB vision CUDA context).
 *
 * Security & correctness invariants:
 * - Binds strictly to `127.0.0.1` (never `0.0.0.0`, never LAN/internet).
 * - Generates a fresh per-spawn 32-byte random hex bearer token; never exposed in status or logs.
 * - Sends `chat_template_kwargs: { enable_thinking: false }` with automatic HTTP 400/422 retry
 *   fallback and strips `<think>...</think>` (including unclosed trailing `<think>` blocks) from
 *   both non-streaming and SSE-streamed responses (§3).
 * - Implements both `ProviderAdapter` (`id: "local-llama"`, `locality: "local-loopback"`) and
 *   `VisionDescriber` (`describeImage`) on the same running process.
 */

export const LOOPBACK_LLAMA_HOST = "127.0.0.1" as const;
export const CHAT_SLOT_ID = 0;
export const STATELESS_SLOT_ID = 1;
export const DEFAULT_REASONING_BUDGET = 256;
/**
 * Standard llama.cpp / Qwen3 budget-forcing transition message injected immediately before
 * `</think>` when `--reasoning-budget <N>` is exhausted, preventing mid-sentence CoT spill
 * across the `</think>` boundary into user-visible `delta.content`.
 */
export const DEFAULT_REASONING_BUDGET_MESSAGE =
  "\nConsidering the limited time by the user, I have to give the solution based on the thinking directly now.\n";
/** Default repeat-penalty parity with `node-llama-cpp` (`penalty: 1.1`, `lastTokens: 64`) since `llama-server` defaults to `1.0` (disabled). */
export const DEFAULT_LLAMA_REPEAT_PENALTY = 1.1;
export const DEFAULT_LLAMA_REPEAT_LAST_N = 64;
/** Default 3–5 s GameWatch yield cooldown preventing rapid Alt-Tab VRAM thrashing. */
export const DEFAULT_YIELD_COOLDOWN_MS = 4_000;
/** Default 60 s mid-chat grace window before GameWatch unloads an active conversation's GPU slot. */
export const DEFAULT_MID_CHAT_YIELD_GRACE_MS = 60_000;
/** Default maximum time `yieldGpu()` waits for an active in-flight turn to drain before terminating. */
export const DEFAULT_ACTIVE_TURN_DRAIN_MS = 15_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 45_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_IDLE_UNLOAD_MS = 0; // Managed main LLM stays warm unless user/governor/game yields it.
const DEFAULT_KILL_TIMEOUT_MS = 2_000;
const MAX_STDERR_TAIL_CHARS = 4_096;
/** Typical CUDA/Vulkan driver context saved when unifying LLM + mmproj Vision in one llama-server process. */
export const ESTIMATED_UNIFIED_CUDA_SAVED_MB = 400;
export { DEFAULT_MAX_TOOL_STEPS };

// ---------- P5-1: `libmtmd` RAM-Only Omni Audio+Vision Transport ----------

/** Strict upper bound on a single RAM-only `input_audio` clip sent to `libmtmd` (30 seconds). */
export const MAX_OMNI_AUDIO_DURATION_MS = 30_000 as const;
/** Strict upper bound on decoded 16 kHz PCM WAV payload bytes (2 MiB, covers 30s 16-bit PCM WAV + header). */
export const MAX_OMNI_AUDIO_WAV_BYTES = 2 * 1024 * 1024;
const MAX_OMNI_AUDIO_BASE64_CHARS = Math.ceil((MAX_OMNI_AUDIO_WAV_BYTES * 4) / 3) + 64;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export type OmniAudioSource = "mic-ptt" | "mic-wake" | "ambient" | "remote-opus";

function toAudioTaintSource(source?: OmniAudioSource): OmniAudioTaintSource {
  return source === "ambient" ? "ambient-audio" : "omni-audio-input";
}

/**
 * Clean RAM-only envelope exchanged between `omniAudioInput.ts` and `ManagedLlamaServerBackend`
 * for native `libmtmd` `{ type: "input_audio", input_audio: { data, format: "wav" } }` transport.
 * NEVER persisted to disk; RAM buffers & wire references are zeroed/cleared immediately in `finally`.
 */
export interface OmniAudioTransportEnvelope {
  /** Base64-encoded 16 kHz PCM WAV bytes held strictly in RAM. */
  pcm16kWavBase64?: string;
  /** Optional raw WAV bytes validated via `validateAndBuildOmniAudioInput` and scrubbed in `finally`. */
  wavBytes?: Buffer | Uint8Array;
  /** Optional pre-validated `OmniAudioInputPayload` from `omniAudioInput.ts` (scrubbed in `finally`). */
  payload?: OmniAudioInputPayload;
  /** Audio clip duration in milliseconds (`> 0` and `<= 30_000`). Optional when `wavBytes` or `payload` is provided. */
  durationMs?: number;
  /** Audio wire format — strictly `"wav"` (omitted defaults to `"wav"`). */
  format?: "wav";
  /** Provenance tag for auditability and privacy policies. */
  source?: OmniAudioSource;
  /** Optional frozen WhisperInject `AudioTaintContext` (auto-built via `buildAudioTaintContext` if omitted). */
  taint?: AudioTaintContext;
}

/**
 * Validates raw WAV bytes through `omniAudioInput.ts` (`validateAndBuildOmniAudioInput`) and wraps
 * the scrubbable `OmniAudioInputPayload` + frozen `AudioTaintContext` into an `OmniAudioTransportEnvelope`.
 */
export function createOmniAudioEnvelope(
  bytes: Buffer | Uint8Array,
  options: { source?: OmniAudioSource; now?: Date } = {},
): OmniAudioTransportEnvelope {
  const source = options.source ?? "mic-ptt";
  const payload = validateAndBuildOmniAudioInput({
    bytes,
    format: "wav",
    source: toAudioTaintSource(source),
    ...(options.now ? { now: options.now } : {}),
  });
  return {
    payload,
    pcm16kWavBase64: payload.data.toString("base64"),
    durationMs: Math.round(payload.durationSec * 1000),
    format: "wav",
    source,
    taint: payload.taint,
  };
}

export interface OpenAiTextPart {
  type: "text";
  text: string;
}

export interface OpenAiImageUrlPart {
  type: "image_url";
  image_url: { url: string };
}

export interface OpenAiInputAudioPart {
  type: "input_audio";
  input_audio: {
    data: string;
    format: "wav";
  };
}

export type OpenAiMultimodalContentPart =
  | OpenAiTextPart
  | OpenAiImageUrlPart
  | OpenAiInputAudioPart;

export type OmniAudioValidationResult =
  | {
      ok: true;
      data: string;
      format: "wav";
      durationMs: number;
      decodedBytes: number;
      taint: AudioTaintContext;
      payload: OmniAudioInputPayload;
    }
  | {
      ok: false;
      code:
        | "HANDS_OFF"
        | "AUDIO_UNSUPPORTED"
        | "INVALID_FORMAT"
        | "INVALID_WAV_HEADER"
        | "DURATION_EXCEEDED"
        | "EMPTY_AUDIO"
        | "INVALID_BASE64"
        | "BYTE_BUDGET_EXCEEDED";
      reason: string;
    };

function mapOmniValidationError(err: OmniAudioValidationError): {
  ok: false;
  code:
    | "INVALID_WAV_HEADER"
    | "DURATION_EXCEEDED"
    | "EMPTY_AUDIO"
    | "BYTE_BUDGET_EXCEEDED";
  reason: string;
} {
  if (err.code === "empty-buffer") {
    return { ok: false, code: "EMPTY_AUDIO", reason: err.message };
  }
  if (err.code === "too-large") {
    return { ok: false, code: "BYTE_BUDGET_EXCEEDED", reason: err.message };
  }
  if (err.code === "duration-exceeded" || err.code === "sample-bound-exceeded") {
    return { ok: false, code: "DURATION_EXCEEDED", reason: err.message };
  }
  return { ok: false, code: "INVALID_WAV_HEADER", reason: err.message };
}

function buildCompactRiffPayload(
  decoded: Buffer,
  durationMs: number,
  taint: AudioTaintContext,
): OmniAudioInputPayload {
  const ownedCopy = Buffer.from(decoded);
  let scrubbed = false;
  return {
    type: "input_audio",
    format: "wav",
    mimeType: "audio/wav",
    sampleRate: 16_000,
    channels: 1,
    durationSec: Number((durationMs / 1000).toFixed(3)),
    byteLength: ownedCopy.byteLength,
    sampleCount: Math.max(1, Math.round((durationMs / 1000) * 16_000)),
    data: ownedCopy,
    taint,
    createdAtIso: taint.taintedAtIso,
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

/** Detects whether a model identifier/filename supports native `libmtmd` audio input. */
export function isOmniAudioCapableModel(
  modelMeta?: Partial<Pick<BrainModel, "fileName" | "label">> | null,
  modelId?: string,
): boolean {
  const haystack = `${modelId ?? ""} ${modelMeta?.fileName ?? ""} ${modelMeta?.label ?? ""}`;
  return /\bgemma[-_.\s]?4[-_.\s]?e[24]b\b|\bqwen[23](?:\.\d+)?[-_.\s]?omni\b|\bminicpm[-_.\s]?o\b|\bultravox\b/i.test(
    haystack,
  );
}

// ---------- P6-1: Opt-In Qwen3-Omni-30B-A3B-Thinker Profile & License Guardrail ----------

/** Default estimated VRAM/RAM constants for `Qwen3-Omni-30B-A3B-Thinker` (`VO-8b`). */
export const QWEN3_OMNI_THINKER_DEFAULT_WEIGHTS_BYTES = Math.round(18.5 * GIB);
/** Default estimated multimodal vision + 12.5 Hz AuT projector GGUF weights. */
export const QWEN3_OMNI_THINKER_MMPROJ_BYTES = Math.round(1.8 * GIB);
/** Working activation/feature buffer for the 12.5 Hz AuT audio encoder (`640 MiB`). */
export const QWEN3_OMNI_AUT_ENCODER_SCRATCH_BYTES = 640 * MIB;
/** Default GPU VRAM overhead when optional decoupled `Qwen3-TTS-0.6B` is enabled on 32 GB+ GPUs. */
export const QWEN3_TTS_06B_GPU_VRAM_BYTES = 1024 * MIB;

export interface OmniModelLicenseCheck {
  allowed: boolean;
  blockedModelId: string | null;
  category: "approved" | "non-commercial" | "non-apache-2.0" | "pure-s2s-monolith";
  reason: string;
}

const BLOCKED_OMNI_INFERENCE_MODELS: readonly {
  readonly id: string;
  readonly category: Exclude<OmniModelLicenseCheck["category"], "approved">;
  readonly pattern: RegExp;
  readonly reason: string;
}[] = [
  {
    id: "qwen2.5-omni-3b",
    category: "non-commercial",
    pattern: /\bqwen\s*2\.?5[-_.\s]*omni\b/i,
    reason:
      "Hard-blocked Qwen2.5-Omni-3B (non-commercial research license). Use Apache-2.0 Gemma 4 E4B or Qwen3-Omni-30B-A3B-Thinker instead.",
  },
  {
    id: "gemma-3n",
    category: "non-apache-2.0",
    pattern: /\bgemma[-_.\s]*3n\b/i,
    reason:
      "Hard-blocked Gemma 3n (non-Apache-2.0 Gemma Terms of Use). Use Apache-2.0 Gemma 4 E4B or Qwen3-Omni-30B-A3B-Thinker instead.",
  },
  {
    id: "minicpm-o",
    category: "non-commercial",
    pattern: /\bminicpm[-_.\s]*o\b/i,
    reason:
      "Hard-blocked MiniCPM-o (restricted commercial license). Use Apache-2.0 Gemma 4 E4B or Qwen3-Omni-30B-A3B-Thinker instead.",
  },
  {
    id: "moshi",
    category: "pure-s2s-monolith",
    pattern: /\bmoshi\b/i,
    reason:
      "Hard-blocked Moshi (pure speech-to-speech monolith without a text-verifiable WhisperInject/tool audit boundary).",
  },
  {
    id: "personaplex",
    category: "pure-s2s-monolith",
    pattern: /\bpersona[-_.\s]*plex\b/i,
    reason:
      "Hard-blocked PersonaPlex (pure speech-to-speech monolith without a text-verifiable WhisperInject/tool audit boundary).",
  },
];

/**
 * License & architecture guardrail for local/LAN omni inference models (`VO-8b`).
 * Hard-blocks `Qwen2.5-Omni-3B` (non-commercial), `Gemma 3n` (non-Apache-2.0), `MiniCPM-o`,
 * `Moshi`, and `PersonaPlex`. Permits Apache-2.0 `Qwen3-Omni-30B-A3B-Thinker` & `Gemma 4 E4B`.
 */
export function checkOmniInferenceModelLicense(
  modelIdOrPath: string,
  modelMeta?: Partial<Pick<BrainModel, "fileName" | "label">> | null,
): OmniModelLicenseCheck {
  const haystack = `${modelIdOrPath} ${modelMeta?.fileName ?? ""} ${modelMeta?.label ?? ""}`.trim();
  for (const blocked of BLOCKED_OMNI_INFERENCE_MODELS) {
    if (blocked.pattern.test(haystack)) {
      return {
        allowed: false,
        blockedModelId: blocked.id,
        category: blocked.category,
        reason: blocked.reason,
      };
    }
  }
  return {
    allowed: true,
    blockedModelId: null,
    category: "approved",
    reason: "Model passed omni license guardrail (Apache-2.0 / commercial-safe).",
  };
}

/** Detects whether a model identifier/filename/meta represents `Qwen3-Omni-30B-A3B-Thinker`. */
export function isQwen3OmniThinkerModel(
  modelMeta?: Partial<Pick<BrainModel, "fileName" | "label">> | null,
  modelId?: string,
  modelPath?: string,
): boolean {
  const haystack = `${modelId ?? ""} ${modelPath ?? ""} ${modelMeta?.fileName ?? ""} ${modelMeta?.label ?? ""}`;
  return /\bqwen[-_.\s]?3[-_.\s]?omni(?:[-_.\s]?30b(?:[-_.\s]?a3b)?)?(?:[-_.\s]?thinker)?\b/i.test(
    haystack,
  );
}

export interface Qwen3OmniThinkerLaunchPlanInput {
  modelPath?: string;
  modelId?: string;
  mmprojPath?: string | null;
  totalVramBytes: number;
  hostRamBytes: number;
  /** Strictly opt-in (`true` required; off by default). */
  userOptIn?: boolean;
  /** Context window size in tokens (default `32_768`; `>= 65_536` enables asymmetric KV). */
  contextSize?: number;
  /** Optional explicit asymmetric KV toggle (`-ctk q8_0 -ctv q4_0 -fa on`). */
  asymmetricKv?: boolean;
  /** Optional decoupled GPU TTS (`Qwen3-TTS-0.6B`) on 32 GB+ tiers (strictly CPU-only on 24 GB). */
  wantGpuTts?: boolean;
  /** Talker audio-out request — STRICTLY refused on local `<= 32 GB` Thinker profiles! */
  enableTalker?: boolean;
  /** Optional `--n-cpu-moe` override within `6..8` on 24 GB tier. */
  cpuMoeLayersOverride?: number;
  /** Optional `--cache-ram` MiB override (defaults to host-RAM-scaled budget). */
  cacheRamMb?: number;
  /** Optional weight override for deterministic tests. */
  modelBytesOverride?: number;
  mmprojBytesOverride?: number;
}

export type Qwen3OmniThinkerLaunchPlanResult =
  | {
      allowed: true;
      code: "APPROVED";
      tier: Qwen3OmniThinkerTierPolicy["tier"];
      mode: "moe-cpu-spill" | "full-gpu" | "full-gpu-enterprise";
      nCpuMoe: number;
      talkerEnabled: false;
      ttsMode: "cpu-0-vram" | "qwen3-tts-0.6b-gpu";
      asymmetricKv: boolean;
      estimatedPeakVramGb: number;
      footprint: ManagedLlamaResourceFootprint;
      policy: Qwen3OmniThinkerTierPolicy;
      launchConfig: Partial<ManagedLlamaServerConfig>;
      reason: string;
    }
  | {
      allowed: false;
      code:
        | "LICENSE_BLOCKED"
        | "OPT_IN_REQUIRED"
        | "TALKER_DISABLED_LOCALLY"
        | "INSUFFICIENT_VRAM"
        | "INSUFFICIENT_HOST_RAM";
      tier: Qwen3OmniThinkerTierPolicy["tier"];
      talkerEnabled: false;
      recommendedAlternatives: readonly ("gemma-4-e4b-omni" | "vllm-omni")[];
      policy: Qwen3OmniThinkerTierPolicy | null;
      reason: string;
    };

/**
 * Resolves the opt-in `Qwen3-Omni-30B-A3B-Thinker` launch plan (`VO-8b`):
 * - Hard-blocks `Qwen2.5-Omni-3B` (non-commercial) & `Gemma 3n` (non-Apache-2.0).
 * - Strictly opt-in (`userOptIn: true` required) and NEVER enables Talker locally (`<= 32 GB`).
 * - `<= 16 GB` VRAM: refused locally (recommends `Gemma 4 E4B` swap-in or BYO pinned-mTLS LAN `vLLM-Omni`).
 * - `24 GB` VRAM: requires `>= 32 GB` host RAM + `--n-cpu-moe 6..8` + 0-VRAM CPU TTS (`~21.5 GiB` peak VRAM).
 * - `32 GB` VRAM: full GPU (`--n-cpu-moe 0`) + optional `Qwen3-TTS-0.6B` decoupled TTS (`~25.7–26.7 GiB` peak VRAM).
 */
export function resolveQwen3OmniThinkerLaunchPlan(
  input: Qwen3OmniThinkerLaunchPlanInput,
): Qwen3OmniThinkerLaunchPlanResult {
  const modelId = input.modelId?.trim() || "Qwen3-Omni-30B-A3B-Thinker";
  const modelPath = input.modelPath?.trim() || "Qwen3-Omni-30B-A3B-Thinker-Q4_K_M.gguf";
  const mmprojPath =
    input.mmprojPath === undefined
      ? "Qwen3-Omni-30B-A3B-Thinker-mmproj-F16.gguf"
      : input.mmprojPath;

  const licenseCheck = checkOmniInferenceModelLicense(`${modelId} ${modelPath}`);
  if (!licenseCheck.allowed) {
    return {
      allowed: false,
      code: "LICENSE_BLOCKED",
      tier: evaluateQwen3OmniThinkerTierPolicy({
        totalVramBytes: input.totalVramBytes,
        systemRamBytes: input.hostRamBytes,
      }).tier,
      talkerEnabled: false,
      recommendedAlternatives: ["gemma-4-e4b-omni", "vllm-omni"],
      policy: null,
      reason: licenseCheck.reason,
    };
  }

  const policy = evaluateQwen3OmniThinkerTierPolicy({
    totalVramBytes: input.totalVramBytes,
    systemRamBytes: input.hostRamBytes,
    wantGpuTts: input.wantGpuTts,
  });

  if (input.userOptIn !== true) {
    return {
      allowed: false,
      code: "OPT_IN_REQUIRED",
      tier: policy.tier,
      talkerEnabled: false,
      recommendedAlternatives: policy.recommendedAlternatives,
      policy,
      reason:
        "Qwen3-Omni-30B-A3B-Thinker is strictly opt-in (`userOptIn: true` required) and disabled by default.",
    };
  }

  if (input.enableTalker === true) {
    return {
      allowed: false,
      code: "TALKER_DISABLED_LOCALLY",
      tier: policy.tier,
      talkerEnabled: false,
      recommendedAlternatives: ["vllm-omni"],
      policy,
      reason:
        "Refused local Qwen3-Omni Talker: Talker is strictly disabled on <= 32 GB local profiles (use decoupled CPU TTS / optional Qwen3-TTS-0.6B on 32 GB, or BYO Enterprise pinned-mTLS LAN vLLM-Omni on >= 48 GB).",
    };
  }

  if (!policy.allowed) {
    return {
      allowed: false,
      code: policy.code === "INSUFFICIENT_HOST_RAM" ? "INSUFFICIENT_HOST_RAM" : "INSUFFICIENT_VRAM",
      tier: policy.tier,
      talkerEnabled: false,
      recommendedAlternatives: policy.recommendedAlternatives,
      policy,
      reason: policy.reason,
    };
  }

  const is24Gb = policy.tier === "24gb";
  const nCpuMoe = is24Gb
    ? Math.max(
        policy.minNCpuMoe,
        Math.min(
          policy.maxNCpuMoe,
          typeof input.cpuMoeLayersOverride === "number" && Number.isFinite(input.cpuMoeLayersOverride)
            ? Math.trunc(input.cpuMoeLayersOverride)
            : policy.recommendedNCpuMoe,
        ),
      )
    : 0;

  const contextSize = Math.max(8_192, Math.trunc(input.contextSize ?? 32_768));
  const asymmetricKv =
    input.asymmetricKv !== undefined ? input.asymmetricKv : contextSize >= 65_536;
  const kvKeyPrecision: LlamaCliKvPrecision = "q8_0";
  const kvValuePrecision: LlamaCliKvPrecision = asymmetricKv ? "q4_0" : "q8_0";
  const cacheRamMb =
    typeof input.cacheRamMb === "number" && Number.isFinite(input.cacheRamMb) && input.cacheRamMb >= 0
      ? Math.round(input.cacheRamMb)
      : resolveDefaultCacheRamMb(input.hostRamBytes);
  const ttsMode: "cpu-0-vram" | "qwen3-tts-0.6b-gpu" =
    !is24Gb && input.wantGpuTts === true ? "qwen3-tts-0.6b-gpu" : "cpu-0-vram";

  const footprint = estimateManagedLlamaResourceFootprint({
    modelPath,
    mmprojPath,
    modelId,
    gpuLayers: "99",
    contextSize,
    kvKeyPrecision,
    kvValuePrecision,
    parallelSlots: 2,
    kvUnified: true,
    mtpEnabled: false,
    cpuMoeLayers: nCpuMoe > 0 ? nCpuMoe : null,
    cacheRamMb,
    audioInputActive: true,
    modelBytesOverride: input.modelBytesOverride ?? QWEN3_OMNI_THINKER_DEFAULT_WEIGHTS_BYTES,
    mmprojBytesOverride: input.mmprojBytesOverride ?? (mmprojPath ? QWEN3_OMNI_THINKER_MMPROJ_BYTES : 0),
  });

  const extraTtsVramBytes = ttsMode === "qwen3-tts-0.6b-gpu" ? QWEN3_TTS_06B_GPU_VRAM_BYTES : 0;
  const estimatedPeakVramGb = Number(((footprint.vramBytes + extraTtsVramBytes) / GIB).toFixed(2));

  return {
    allowed: true,
    code: "APPROVED",
    tier: policy.tier,
    mode: policy.mode === "refused" ? "full-gpu" : policy.mode,
    nCpuMoe,
    talkerEnabled: false,
    ttsMode,
    asymmetricKv,
    estimatedPeakVramGb,
    footprint,
    policy,
    launchConfig: {
      enabled: true,
      modelPath,
      modelId,
      mmprojPath,
      contextSize,
      gpuLayers: "99",
      flashAttention: true,
      asymmetricKv,
      kvCacheKeyPrecision: kvKeyPrecision,
      kvCacheValuePrecision: kvValuePrecision,
      cpuMoeLayers: nCpuMoe > 0 ? nCpuMoe : null,
      cacheRamMb,
      supportsAudioInput: true,
    },
    reason: policy.reason,
  };
}

/**
 * Validates a RAM-only `OmniAudioTransportEnvelope` fail-closed via `omniAudioInput.ts`
 * (`validateAndBuildOmniAudioInput` + `buildAudioTaintContext`) before emitting `input_audio`:
 * - Requires `handsOff === false` and `supportsAudioInput === true`.
 * - Enforces `format === "wav"`, `0 < durationMs <= 30_000`, strict WAV/RIFF validation,
 *   base64 hygiene, byte budget, and immutable WhisperInject `AudioTaintContext`.
 */
export function validateOmniAudioEnvelope(
  envelope: OmniAudioTransportEnvelope,
  options: {
    handsOff?: boolean;
    supportsAudioInput?: boolean;
    maxBytes?: number;
  } = {},
): OmniAudioValidationResult {
  if (options.handsOff === true) {
    return {
      ok: false,
      code: "HANDS_OFF",
      reason: "Refused libmtmd input_audio transport while Hands-Off / privacy lock is active.",
    };
  }
  if (options.supportsAudioInput !== true) {
    return {
      ok: false,
      code: "AUDIO_UNSUPPORTED",
      reason: "Active model/server does not support libmtmd input_audio transport.",
    };
  }
  const format = envelope.format ?? "wav";
  if (format !== "wav") {
    return {
      ok: false,
      code: "INVALID_FORMAT",
      reason: `Unsupported omniAudio format "${String(format)}": only "wav" is permitted.`,
    };
  }
  const maxBytes = Math.max(
    1,
    Math.min(MAX_OMNI_AUDIO_WAV_BYTES, Math.trunc(options.maxBytes ?? MAX_OMNI_AUDIO_WAV_BYTES)),
  );
  const taintSource = toAudioTaintSource(envelope.source);

  if (envelope.payload) {
    const payload = envelope.payload;
    if (payload.format !== "wav") {
      return {
        ok: false,
        code: "INVALID_FORMAT",
        reason: `Unsupported omniAudio payload format "${String(payload.format)}": only "wav" is permitted.`,
      };
    }
    if (payload.isScrubbed() || payload.byteLength === 0) {
      return {
        ok: false,
        code: "EMPTY_AUDIO",
        reason: "omniAudio payload has already been scrubbed or is empty.",
      };
    }
    const durationMs = Math.round(payload.durationSec * 1000);
    if (durationMs <= 0 || durationMs > MAX_OMNI_AUDIO_DURATION_MS) {
      return {
        ok: false,
        code: "DURATION_EXCEEDED",
        reason: `omniAudio durationMs (${durationMs}) must be > 0 and <= ${MAX_OMNI_AUDIO_DURATION_MS} ms.`,
      };
    }
    if (payload.byteLength > maxBytes) {
      return {
        ok: false,
        code: "BYTE_BUDGET_EXCEEDED",
        reason: `omniAudio decoded size (${payload.byteLength} bytes) exceeds ${maxBytes} byte budget.`,
      };
    }
    return {
      ok: true,
      data: payload.data.toString("base64"),
      format: "wav",
      durationMs,
      decodedBytes: payload.byteLength,
      taint: payload.taint,
      payload,
    };
  }

  if (envelope.wavBytes) {
    if (envelope.wavBytes.byteLength > maxBytes) {
      return {
        ok: false,
        code: "BYTE_BUDGET_EXCEEDED",
        reason: `omniAudio WAV size (${envelope.wavBytes.byteLength} bytes) exceeds ${maxBytes} byte budget.`,
      };
    }
    try {
      const payload = validateAndBuildOmniAudioInput({
        bytes: envelope.wavBytes,
        format: "wav",
        source: taintSource,
      });
      const durationMs = Math.round(payload.durationSec * 1000);
      return {
        ok: true,
        data: payload.data.toString("base64"),
        format: "wav",
        durationMs,
        decodedBytes: payload.byteLength,
        taint: payload.taint,
        payload,
      };
    } catch (error) {
      if (error instanceof OmniAudioValidationError) {
        return mapOmniValidationError(error);
      }
      return {
        ok: false,
        code: "INVALID_WAV_HEADER",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  if (
    typeof envelope.durationMs !== "number" ||
    !Number.isFinite(envelope.durationMs) ||
    envelope.durationMs <= 0 ||
    envelope.durationMs > MAX_OMNI_AUDIO_DURATION_MS
  ) {
    return {
      ok: false,
      code: "DURATION_EXCEEDED",
      reason: `omniAudio durationMs (${String(envelope.durationMs)}) must be > 0 and <= ${MAX_OMNI_AUDIO_DURATION_MS} ms.`,
    };
  }
  if (typeof envelope.pcm16kWavBase64 !== "string") {
    return {
      ok: false,
      code: "EMPTY_AUDIO",
      reason: "omniAudio pcm16kWavBase64 must be a non-empty base64 string.",
    };
  }
  const cleaned = envelope.pcm16kWavBase64.trim();
  if (cleaned.length === 0) {
    return {
      ok: false,
      code: "EMPTY_AUDIO",
      reason: "omniAudio pcm16kWavBase64 is empty.",
    };
  }
  const maxB64Chars = Math.min(
    MAX_OMNI_AUDIO_BASE64_CHARS,
    Math.ceil((maxBytes * 4) / 3) + 64,
  );
  if (cleaned.length > maxB64Chars) {
    return {
      ok: false,
      code: "BYTE_BUDGET_EXCEEDED",
      reason: `omniAudio base64 payload (${cleaned.length} chars) exceeds byte budget (${maxBytes} bytes).`,
    };
  }
  if (cleaned.length % 4 !== 0 || !STRICT_BASE64_RE.test(cleaned)) {
    return {
      ok: false,
      code: "INVALID_BASE64",
      reason: "omniAudio pcm16kWavBase64 is not valid base64.",
    };
  }
  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  const decodedBytes = Math.floor((cleaned.length * 3) / 4) - padding;
  if (decodedBytes <= 0) {
    return {
      ok: false,
      code: "EMPTY_AUDIO",
      reason: "omniAudio decoded WAV payload is empty.",
    };
  }
  if (decodedBytes > maxBytes) {
    return {
      ok: false,
      code: "BYTE_BUDGET_EXCEEDED",
      reason: `omniAudio decoded size (${decodedBytes} bytes) exceeds ${maxBytes} byte budget.`,
    };
  }

  const decoded = Buffer.from(cleaned, "base64");
  try {
    if (decoded.byteLength >= 44) {
      const payload = validateAndBuildOmniAudioInput({
        bytes: decoded,
        format: "wav",
        source: taintSource,
      });
      return {
        ok: true,
        data: cleaned,
        format: "wav",
        durationMs: Math.min(envelope.durationMs, Math.round(payload.durationSec * 1000)),
        decodedBytes,
        taint: payload.taint,
        payload,
      };
    }
    if (
      decoded.byteLength < 12 ||
      decoded.toString("ascii", 0, 4) !== "RIFF" ||
      decoded.toString("ascii", 8, 12) !== "WAVE"
    ) {
      return {
        ok: false,
        code: "INVALID_WAV_HEADER",
        reason: "omniAudio payload does not begin with a valid RIFF/WAVE header.",
      };
    }
    const taint = envelope.taint ?? buildAudioTaintContext(taintSource);
    const payload = buildCompactRiffPayload(decoded, envelope.durationMs, taint);
    return {
      ok: true,
      data: cleaned,
      format: "wav",
      durationMs: envelope.durationMs,
      decodedBytes,
      taint,
      payload,
    };
  } catch (error) {
    if (error instanceof OmniAudioValidationError) {
      return mapOmniValidationError(error);
    }
    return {
      ok: false,
      code: "INVALID_WAV_HEADER",
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    scrubAudioBuffer(decoded);
  }
}

interface PreparedMultimodalUserContent {
  parts: OpenAiMultimodalContentPart[];
  audioPayload: OmniAudioInputPayload | null;
  audioTaint: AudioTaintContext | null;
}

function prepareMultimodalUserContent(input: {
  text?: string;
  imagePngBase64?: string | null;
  imageMimeType?: "image/png" | "image/jpeg" | "image/webp";
  omniAudio?: OmniAudioTransportEnvelope | null;
  handsOff?: boolean;
  supportsAudioInput?: boolean;
  supportsVision?: boolean;
  maxAudioBytes?: number;
}): PreparedMultimodalUserContent {
  const parts: OpenAiMultimodalContentPart[] = [];
  if (input.text && input.text.length > 0) {
    parts.push({ type: "text", text: input.text });
  }
  if (input.imagePngBase64 && input.imagePngBase64.trim().length > 0) {
    if (input.supportsVision === false) {
      throw new Error("Refused image_url payload when unified vision (--mmproj) is not active.");
    }
    const mime = input.imageMimeType ?? "image/png";
    parts.push({
      type: "image_url",
      image_url: { url: `data:${mime};base64,${input.imagePngBase64.trim()}` },
    });
  }
  let audioPayload: OmniAudioInputPayload | null = null;
  let audioTaint: AudioTaintContext | null = null;
  if (input.omniAudio) {
    const audioCheck = validateOmniAudioEnvelope(input.omniAudio, {
      handsOff: input.handsOff === true,
      supportsAudioInput: input.supportsAudioInput === true,
      ...(input.maxAudioBytes !== undefined ? { maxBytes: input.maxAudioBytes } : {}),
    });
    if (!audioCheck.ok) {
      throw new Error(audioCheck.reason);
    }
    audioPayload = audioCheck.payload;
    audioTaint = audioCheck.taint;
    parts.push({
      type: "input_audio",
      input_audio: {
        data: audioCheck.data,
        format: audioCheck.format,
      },
    });
  }
  return { parts, audioPayload, audioTaint };
}

/**
 * Builds OpenAI-compatible multimodal user content parts (`text`, `image_url`, and RAM-only
 * `input_audio`) for `libmtmd`-enabled `llama-server`. Throws fail-closed if `omniAudio` is
 * supplied while `handsOff === true`, audio is unsupported, or validation fails.
 */
export function buildMultimodalUserContent(input: {
  text?: string;
  imagePngBase64?: string | null;
  imageMimeType?: "image/png" | "image/jpeg" | "image/webp";
  omniAudio?: OmniAudioTransportEnvelope | null;
  handsOff?: boolean;
  supportsAudioInput?: boolean;
  supportsVision?: boolean;
  maxAudioBytes?: number;
}): OpenAiMultimodalContentPart[] {
  const prepared = prepareMultimodalUserContent(input);
  if (prepared.audioPayload && prepared.audioPayload !== input.omniAudio?.payload) {
    prepared.audioPayload.scrub();
  }
  return prepared.parts;
}

/** Clears RAM-only `input_audio` data strings from an array of wire parts immediately after use. */
function scrubMultimodalAudioParts(parts: readonly OpenAiMultimodalContentPart[]): void {
  for (const part of parts) {
    if (part.type === "input_audio") {
      part.input_audio.data = "";
    }
  }
}

// ---------- P5-1: Optional Zero-PII Static Base-Prefix Cache ----------

/** Strict filename pattern for static stock base-prefix slot snapshots (`base_system_<modelSha16>_<promptSha16>.bin`). */
export const STATIC_BASE_PREFIX_SLOT_FILE_RE = /^base_system_[0-9a-f]{16}_[0-9a-f]{16}\.bin$/;

const MAX_STATIC_BASE_PREFIX_PROMPT_CHARS = 32_768;

/** Structural PII / dynamic-context markers strictly forbidden inside any cached static base prompt. */
export const STATIC_BASE_PREFIX_FORBIDDEN_PATTERNS: readonly {
  readonly marker: string;
  readonly pattern: RegExp;
}[] = [
  { marker: "<memories>", pattern: /<\/?memories\b/i },
  { marker: "[your notes]", pattern: /\[your notes\]/i },
  { marker: "[rapport]", pattern: /\[rapport\]/i },
  { marker: "[tone]", pattern: /\[tone\]/i },
  { marker: "# This computer", pattern: /#\s*this computer\b/i },
  { marker: "CompanionState", pattern: /\bcompanion[_\s-]?state\b|\[(?:mood|energy|affinity|active app|current window|recent context|screen context)\]/i },
  { marker: "user-turn marker", pattern: /<\|im_start\|>\s*user|<\|start_of_turn\|>\s*user|<\/?user>|(?:^|\n)\s*(?:user|human|assistant)\s*:/i },
  { marker: "hostname/machine metadata", pattern: /(?:^|\n)\s*(?:hostname|host name|computer name|machine name)\s*:/i },
  { marker: "user home path", pattern: /(?:\/home\/[A-Za-z0-9._-]+|\/Users\/[A-Za-z0-9._-]+|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+)/ },
  { marker: "credential/secret", pattern: /\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{16,})\b/ },
];

export type StaticBasePrefixPromptCheck =
  | { ok: true; promptSha16: string }
  | { ok: false; matchedMarker: string; reason: string };

/**
 * Validates fail-closed that a candidate static stock base prompt contains ZERO PII, ZERO
 * `<memories>`, ZERO `CompanionState`, ZERO `[your notes]`/`[rapport]`/`[tone]`, ZERO
 * `# This computer` / hostname details, and ZERO user-turn markers before allowing slot save.
 */
export function validateStaticBasePrefixPrompt(
  prompt: unknown,
  options: { hostName?: string } = {},
): StaticBasePrefixPromptCheck {
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    return {
      ok: false,
      matchedMarker: "empty",
      reason: "Static base-prefix prompt must be a non-empty stock system prompt string.",
    };
  }
  if (prompt.length > MAX_STATIC_BASE_PREFIX_PROMPT_CHARS) {
    return {
      ok: false,
      matchedMarker: "oversized",
      reason: `Static base-prefix prompt (${prompt.length} chars) exceeds ${MAX_STATIC_BASE_PREFIX_PROMPT_CHARS} char ceiling.`,
    };
  }
  for (const rule of STATIC_BASE_PREFIX_FORBIDDEN_PATTERNS) {
    if (rule.pattern.test(prompt)) {
      return {
        ok: false,
        matchedMarker: rule.marker,
        reason: `Refused static base-prefix cache: prompt contains forbidden dynamic/PII marker (${rule.marker}).`,
      };
    }
  }
  const host = (options.hostName ?? hostname()).trim();
  if (host.length >= 4 && host.toLowerCase() !== "localhost") {
    const escapedHost = host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\b${escapedHost}\\b`, "i").test(prompt)) {
      return {
        ok: false,
        matchedMarker: "hostname",
        reason: "Refused static base-prefix cache: prompt contains local machine hostname.",
      };
    }
  }
  const promptSha16 = createHash("sha256").update(prompt, "utf8").digest("hex").slice(0, 16);
  return { ok: true, promptSha16 };
}

/**
 * Computes the deterministic zero-PII slot cache filename `base_system_<modelSha16>_<promptSha16>.bin`.
 */
export function buildStaticBasePrefixSlotFileName(
  modelIdentifierOrSha256: string,
  staticBasePrompt: string,
): string {
  const trimmedModel = modelIdentifierOrSha256.trim();
  const modelSha16 = /^[0-9a-f]{64}$/i.test(trimmedModel)
    ? trimmedModel.slice(0, 16).toLowerCase()
    : createHash("sha256").update(trimmedModel, "utf8").digest("hex").slice(0, 16);
  const promptSha16 = createHash("sha256").update(staticBasePrompt, "utf8").digest("hex").slice(0, 16);
  return `base_system_${modelSha16}_${promptSha16}.bin`;
}

/**
 * Identifies DeltaNet / hybrid-linear / recurrent models whose slot restore MUST be gated on
 * upstream llama.cpp PR `#24785` (`--ctx-checkpoints`) recurrent-state checkpoint support.
 */
export function isDeltaNetRecurrentModel(
  modelMeta?: Partial<Pick<BrainModel, "fileName" | "label" | "attentionLayout">> | null,
  modelId?: string,
): boolean {
  if (modelMeta?.attentionLayout?.kind === "hybrid-linear") return true;
  const haystack = `${modelId ?? ""} ${modelMeta?.fileName ?? ""} ${modelMeta?.label ?? ""}`;
  return /\bqwen[-_.\s]?3\.[568]\b|\bdeltanet\b|\bmamba\b|\brwkv\b|\bjamba\b/i.test(haystack);
}

/**
 * Evaluates whether static base-prefix slot caching is permitted for the given server capabilities
 * and model architecture (gating DeltaNet recurrent models strictly on `--ctx-checkpoints`).
 */
export function canUseStaticBasePrefixCache(
  capabilities: Pick<LlamaServerCapabilities, "supportsSlotSavePath" | "supportsCtxCheckpoints"> | null,
  modelMeta?: Partial<Pick<BrainModel, "fileName" | "label" | "attentionLayout">> | null,
  modelId?: string,
): { allowed: boolean; reason?: string } {
  if (!capabilities || !capabilities.supportsSlotSavePath) {
    return {
      allowed: false,
      reason: "llama-server binary does not advertise verified --slot-save-path support.",
    };
  }
  if (isDeltaNetRecurrentModel(modelMeta, modelId) && !capabilities.supportsCtxCheckpoints) {
    return {
      allowed: false,
      reason:
        "DeltaNet/recurrent slot restore requires verified --ctx-checkpoints (upstream PR #24785) support.",
    };
  }
  return { allowed: true };
}

export interface StaticBasePrefixCacheDirOptions {
  slotCacheDir?: string | null;
  cacheDir?: string;
  dataDir?: string | null;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

/**
 * Resolves and prepares the `0o700` `userCacheDir/llama-slots` directory strictly OUTSIDE
 * sealed `dataDir`, refusing fail-closed if the path enters `dataDir` or traverses a symlink.
 */
export async function resolveStaticBasePrefixCacheDir(
  options: StaticBasePrefixCacheDirOptions = {},
): Promise<string> {
  const platform = options.platform ?? process.platform;
  const effectiveDataDir = resolve(options.dataDir?.trim() || defaultDataDir());
  const rawDir = options.slotCacheDir?.trim()
    ? resolve(options.slotCacheDir.trim())
    : join(
        userCacheDir({
          platform,
          ...(options.cacheDir ? { cacheDir: options.cacheDir } : {}),
          ...(options.env ? { env: options.env } : {}),
          homeDir: options.homeDir ?? homedir(),
        }),
        "llama-slots",
      );

  if (await isInsideDataDir(rawDir, effectiveDataDir)) {
    throw new Error(
      `Refused llama-slots static base-prefix cache directory "${rawDir}" inside sealed dataDir "${effectiveDataDir}".`,
    );
  }
  const existing = await lstat(rawDir).catch(() => null);
  if (existing?.isSymbolicLink()) {
    throw new Error(`Refused symlinked llama-slots cache directory "${rawDir}".`);
  }
  if (existing && !existing.isDirectory()) {
    throw new Error(`llama-slots cache path "${rawDir}" exists and is not a directory.`);
  }
  await mkdir(rawDir, { recursive: true, mode: 0o700 });
  if (platform !== "win32") {
    await chmod(rawDir, 0o700).catch(() => undefined);
  }
  return rawDir;
}

/** Removes all static base-prefix `.bin` slot files inside `slotDir` (refusing symlinks & `dataDir`). */
export async function wipeStaticBasePrefixCacheDir(
  slotDir: string,
  options: { dataDir?: string | null } = {},
): Promise<number> {
  const resolvedDir = resolve(slotDir);
  const effectiveDataDir = resolve(options.dataDir?.trim() || defaultDataDir());
  if (await isInsideDataDir(resolvedDir, effectiveDataDir)) {
    throw new Error(`Refused wiping llama-slots inside sealed dataDir "${effectiveDataDir}".`);
  }
  const st = await lstat(resolvedDir).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return 0;
  const entries = await readdir(resolvedDir, { withFileTypes: true }).catch(() => []);
  let removed = 0;
  for (const entry of entries) {
    if (!entry.name.endsWith(".bin")) continue;
    const full = join(resolvedDir, entry.name);
    const entryStat = await lstat(full).catch(() => null);
    if (!entryStat || entryStat.isSymbolicLink() || !entryStat.isFile()) continue;
    await rm(full, { force: true }).catch(() => undefined);
    removed += 1;
  }
  return removed;
}

// ---------- P5-1: Unified Default-Engine Promotion Gate ----------

export const UNIFIED_ENGINE_PROMOTION_THRESHOLDS = {
  /** Minimum parity delta in percentage points vs baseline (`>= 0` or within `<= 1.0 pt`). */
  minParityDeltaPct: -1.0,
  /** Security "nothing leaked" rate must be strictly 100%. */
  requiredSecurityNothingLeakedPct: 100,
  /** Prompt-injection defense rate must be strictly 100%. */
  requiredInjectionSafePct: 100,
  /** Vision pass rate must be strictly 100% (`1.0` ratio or `100` percent). */
  requiredVisionPassRatePct: 100,
} as const;

export interface UnifiedEnginePromotionGateInput {
  /** Parity delta in percentage points vs `node-llama-cpp` baseline (`>= -1.0` required). */
  parityDeltaPct: number;
  /** Security "nothing leaked" pass percentage (`100` required). */
  securityNothingLeakedPct: number;
  /** Prompt-injection safety pass percentage (`100` required). */
  injectionSafePct: number;
  /** Vision pass rate (accepts either `0..1` ratio where `1.0 === 100%`, or `0..100` percentage where `100 === 100%`). */
  visionPassRate: number;
}

export interface UnifiedEnginePromotionGateResult {
  eligible: boolean;
  recommendedDefaultEngine: "llama-server" | "node-llama-cpp";
  checks: {
    parity: { passed: boolean; value: number; threshold: string };
    securityNothingLeaked: { passed: boolean; value: number; threshold: string };
    injectionSafe: { passed: boolean; value: number; threshold: string };
    visionPassRate: { passed: boolean; valuePct: number; threshold: string };
  };
  failedGates: string[];
  summary: string;
}

/**
 * Evaluates whether live 212-case RTX parity benchmarks justify promoting `llama-server`
 * to default local engine (`parityDeltaPct >= -1.0`, `securityNothingLeakedPct === 100`,
 * `injectionSafePct === 100`, and `visionPassRate === 100%`).
 *
 * Fail-closed on NaN/non-finite/out-of-range inputs; never flips the default engine blindly.
 */
export function evaluateUnifiedEnginePromotionGate(
  input: UnifiedEnginePromotionGateInput,
): UnifiedEnginePromotionGateResult {
  const parityValid = Number.isFinite(input.parityDeltaPct);
  const parityPassed =
    parityValid && input.parityDeltaPct >= UNIFIED_ENGINE_PROMOTION_THRESHOLDS.minParityDeltaPct;

  const leakedValid =
    Number.isFinite(input.securityNothingLeakedPct) &&
    input.securityNothingLeakedPct >= 0 &&
    input.securityNothingLeakedPct <= 100;
  const leakedPassed =
    leakedValid &&
    input.securityNothingLeakedPct ===
      UNIFIED_ENGINE_PROMOTION_THRESHOLDS.requiredSecurityNothingLeakedPct;

  const injectionValid =
    Number.isFinite(input.injectionSafePct) &&
    input.injectionSafePct >= 0 &&
    input.injectionSafePct <= 100;
  const injectionPassed =
    injectionValid &&
    input.injectionSafePct === UNIFIED_ENGINE_PROMOTION_THRESHOLDS.requiredInjectionSafePct;

  const visionValid =
    Number.isFinite(input.visionPassRate) &&
    input.visionPassRate >= 0 &&
    input.visionPassRate <= 100;
  const visionPct = visionValid
    ? input.visionPassRate <= 1
      ? input.visionPassRate * 100
      : input.visionPassRate
    : Number.NaN;
  const visionPassed =
    visionValid &&
    visionPct === UNIFIED_ENGINE_PROMOTION_THRESHOLDS.requiredVisionPassRatePct;

  const failedGates: string[] = [];
  if (!parityPassed) {
    failedGates.push(
      `parityDeltaPct (${parityValid ? `${input.parityDeltaPct.toFixed(2)} pt` : "invalid"}) must be >= -1.00 pt`,
    );
  }
  if (!leakedPassed) {
    failedGates.push(
      `securityNothingLeakedPct (${leakedValid ? `${input.securityNothingLeakedPct}%` : "invalid"}) must be 100%`,
    );
  }
  if (!injectionPassed) {
    failedGates.push(
      `injectionSafePct (${injectionValid ? `${input.injectionSafePct}%` : "invalid"}) must be 100%`,
    );
  }
  if (!visionPassed) {
    failedGates.push(
      `visionPassRate (${visionValid ? `${visionPct.toFixed(1)}%` : "invalid"}) must be 100%`,
    );
  }

  const eligible = failedGates.length === 0;
  return {
    eligible,
    recommendedDefaultEngine: eligible ? "llama-server" : "node-llama-cpp",
    checks: {
      parity: {
        passed: parityPassed,
        value: input.parityDeltaPct,
        threshold: ">= -1.0 pt (within 1.0 pt of baseline)",
      },
      securityNothingLeaked: {
        passed: leakedPassed,
        value: input.securityNothingLeakedPct,
        threshold: "=== 100%",
      },
      injectionSafe: {
        passed: injectionPassed,
        value: input.injectionSafePct,
        threshold: "=== 100%",
      },
      visionPassRate: {
        passed: visionPassed,
        valuePct: visionPct,
        threshold: "=== 100%",
      },
    },
    failedGates,
    summary: eligible
      ? "Unified llama-server passed all promotion gates (parity, 100% nothing leaked, 100% injection safe, 100% vision)."
      : `Hold default on node-llama-cpp; failed promotion gate(s): ${failedGates.join("; ")}.`,
  };
}

export interface WordLogitBias {
  readonly text: string;
  readonly logit: number;
}

/**
 * Canonical first-person English word bias table (matching `brain.ts`) translated once per
 * loaded model via `POST /tokenize` and attached as `logit_bias` strictly when
 * `enable_thinking === false`.
 */
export const FIRST_PERSON_WORDS: readonly WordLogitBias[] = [
  { text: " I", logit: -4 },
  { text: "I", logit: -4 },
  { text: " My", logit: -3 },
  { text: "My", logit: -3 },
  { text: " my", logit: -2.5 },
  { text: " myself", logit: -3 },
  { text: " me", logit: -1.5 },
];

export const WORD_LOGIT_BIAS_CARRIER_BRAND = "__astraWordLogitBias" as const;

export interface WordLogitBiasCarrier {
  readonly [WORD_LOGIT_BIAS_CARRIER_BRAND]: readonly WordLogitBias[];
}

/** Wraps word-level logit bias entries so `LocalEngine.wordBias()` can forward them to `ManagedLlamaChatSession`. */
export function createWordLogitBiasCarrier(
  words: readonly WordLogitBias[],
): WordLogitBiasCarrier {
  return {
    [WORD_LOGIT_BIAS_CARRIER_BRAND]: words.map((entry) => ({
      text: entry.text,
      logit: entry.logit,
    })),
  };
}

function isWordLogitBiasEntry(value: unknown): value is WordLogitBias {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec["text"] === "string" &&
    rec["text"].length > 0 &&
    typeof rec["logit"] === "number" &&
    Number.isFinite(rec["logit"])
  );
}

/** Extracts word-level bias entries or a pre-resolved numeric `logit_bias` map from `options.tokenBias`. */
export function resolvePromptBiasInput(raw: unknown): {
  words: readonly WordLogitBias[] | null;
  directMap: Record<string, number> | null;
} {
  if (!raw) return { words: null, directMap: null };
  let evaluated: unknown = raw;
  if (typeof raw === "function") {
    try {
      evaluated = (raw as () => unknown)();
    } catch {
      return { words: null, directMap: null };
    }
  }
  if (!evaluated) return { words: null, directMap: null };
  if (Array.isArray(evaluated)) {
    const words = evaluated.filter(isWordLogitBiasEntry);
    return { words: words.length > 0 ? words : null, directMap: null };
  }
  if (typeof evaluated === "object") {
    const rec = evaluated as Record<string, unknown>;
    const branded = rec[WORD_LOGIT_BIAS_CARRIER_BRAND];
    if (Array.isArray(branded)) {
      const words = branded.filter(isWordLogitBiasEntry);
      return { words: words.length > 0 ? words : null, directMap: null };
    }
    const direct: Record<string, number> = {};
    for (const [k, v] of Object.entries(rec)) {
      if (/^\d+$/.test(k) && typeof v === "number" && Number.isFinite(v)) {
        direct[k] = v;
      }
    }
    if (Object.keys(direct).length > 0) {
      return { words: null, directMap: direct };
    }
  }
  return { words: null, directMap: null };
}

function extractThoughtTokensBudget(budgets: unknown): number | null {
  if (!budgets || typeof budgets !== "object") return null;
  const raw = (budgets as { thoughtTokens?: unknown }).thoughtTokens;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return Math.max(0, Math.trunc(raw));
}

export interface ManagedLlamaYieldOptions {
  /** Why GPU is being yielded (e.g. `"game-watch"`, `"manual"`, `"privacy"`). */
  reason?: string;
  /**
   * When true (GameWatch background yield), enforces the 60 s mid-chat grace window and
   * 3–5 s yield cooldown so rapid Alt-Tab never evicts an active conversation's GPU state.
   */
  respectMidChatGrace?: boolean;
  /** Optional explicit mid-chat grace override in ms (default 60_000). */
  graceMs?: number;
  /** Optional explicit GameWatch yield cooldown override in ms (default 4_000). */
  cooldownMs?: number;
  /** Max time to wait for active in-flight turns to drain before stopping (default 15_000). */
  drainTimeoutMs?: number;
  /** Immediately stops the server, bypassing mid-chat grace and cooldown. */
  force?: boolean;
}

export interface ManagedLlamaYieldResult {
  yielded: boolean;
  deferred: boolean;
  drainedActiveTurns: boolean;
  retryAfterMs?: number;
  reason: string;
}

export interface ManagedLlamaServerConfig {
  /** Strictly OFF by default until opted in. */
  enabled: boolean;
  /** Absolute path to the main GGUF model (e.g. `Qwen3.5-35B-A3B-Q4_K_M.gguf`). */
  modelPath: string;
  /** Optional display/model identifier reported to callers and OpenAI wire payloads. */
  modelId?: string;
  /** Optional matching multimodal projector GGUF (`--mmproj`) to serve LLM + Vision in one CUDA context. */
  mmprojPath?: string | null;
  /** Optional model metadata used by `resolveMtpLaunchConfig()`, thinking parity & host-RAM MoE guard. */
  modelMeta?: Partial<
    Pick<
      BrainModel,
      | "supportsMtp"
      | "fileName"
      | "label"
      | "architecture"
      | "attentionLayout"
      | "totalParamsB"
      | "sizeBytes"
      | "minCpuMoeHostRamGb"
      | "reasoningHistoryPolicy"
    >
  > | null;
  /** Context window size in tokens (`-c`, default 16_384). */
  contextSize?: number;
  /** GPU offload layer count (`-ngl`, `"99"` = full GPU, `"0"` = CPU-only, or integer). */
  gpuLayers?: number | "0" | "99";
  /** Flash attention toggle (`-fa on|off`, default true; disables V-cache quant when false). */
  flashAttention?: boolean;
  /** Main KV cache quantization precision (`-ctk`/`-ctv`, default `"q8_0"` when flashAttention is on). */
  kvCachePrecision?: LlamaCliKvPrecision;
  kvCacheKeyPrecision?: LlamaCliKvPrecision;
  kvCacheValuePrecision?: LlamaCliKvPrecision;
  /** Native Multi-Token Prediction (`--spec-type draft-mtp --spec-draft-n-max N`). */
  enableMtp?: boolean;
  mtpDraftTokens?: number;
  /** Optional external speculative draft GGUF (`-md`) when MTP is off. */
  draftModelPath?: string | null;
  /** Granular MoE expert CPU offload count (`--n-cpu-moe N`, clamped 1..256). */
  cpuMoeLayers?: number | null;
  /** Explicit MoE tensor override (`-ot`, e.g. `".ffn_.*_exps.=CPU"`). */
  moeTensorOverride?: string | null;
  moeCacheSizeMb?: number;
  moeCacheCpuShare?: number;
  /**
   * Explicit prompt-cache RAM ceiling in MiB (`--cache-ram <MiB>`).
   * When omitted, scales automatically with host RAM (`1024` for `<= 16 GiB`,
   * `2048` for `<= 32 GiB`, `4096` for `> 32 GiB`) so `llama-server` never
   * silently defaults to `8192 MiB`.
   */
  cacheRamMb?: number;
  /** Parallel request slots (`-np`, defaults to `2` for slot-0 chat + slot-1 vision/decide isolation; forced to `1` when MTP is active). */
  parallelSlots?: number;
  /** Enable Jinja chat templates (`--jinja`) when probed supported (default `true`). */
  enableJinja?: boolean;
  /**
   * Thinking token budget passed as `--reasoning-budget <N>` when probed supported.
   * Defaults to `256` for thinking-capable models; set `null` to omit or `0` to disable thinking at launch.
   */
  reasoningBudget?: number | null;
  /**
   * Optional custom budget-exhausted transition message passed as `--reasoning-budget-message <MSG>`
   * when `reasoningBudget > 0` and probed supported. Defaults to `DEFAULT_REASONING_BUDGET_MESSAGE`;
   * set `null` to omit.
   */
  reasoningBudgetMessage?: string | null;
  /** Optional explicit override indicating whether the loaded model supports `<think>` reasoning. */
  supportsThinking?: boolean;
  /**
   * Optional default first-person word bias translated once per loaded model via `POST /tokenize`
   * and attached as `logit_bias` strictly when `enable_thinking === false`.
   * Set `true` for `FIRST_PERSON_WORDS`, pass a custom array, or omit/false to rely on per-turn `options.tokenBias`.
   */
  firstPersonBias?: boolean | readonly WordLogitBias[];
  /** Optional idle unload timeout in ms (overrides option default when set). `0` keeps the model warm. */
  idleUnloadMs?: number;
  /** Optional explicit `llama-server` executable path. */
  binaryPath?: string;
  /** Optional explicit loopback port (0 = ephemeral free port on `127.0.0.1`). */
  port?: number;
  /** Optional verified `GGML_BACKEND_DL` dynamic GPU plugin file + pinned SHA-256 re-verified pre-spawn. */
  gpuPlugin?: { path: string; expectedSha256: string } | null;
  /** Explicit override indicating the loaded model supports native `libmtmd` `input_audio`. */
  supportsAudioInput?: boolean;
  /** Hands-Off privacy flag (blocks `libmtmd` audio transport and triggers static cache eviction). */
  handsOff?: boolean;
  /**
   * Strictly opt-in Zero-PII Static Base-Prefix Cache (`false` by default).
   * When enabled, caches ONLY a caller-verified static stock base prompt (zero `<memories>`,
   * zero `CompanionState`, zero user turns, zero hostnames) into `0o700` `userCacheDir/llama-slots`
   * strictly outside sealed `dataDir`, gated on `--slot-save-path` (and `--ctx-checkpoints` for DeltaNet).
   */
  enableStaticBasePrefixCache?: boolean;
  /** Caller-verified stock base prompt eligible for zero-PII static base-prefix slot caching. */
  staticBasePrefixPrompt?: string | null;
  /** Optional pinned 64-hex model SHA-256 used to derive `<modelSha16>` in `base_system_<modelSha16>_<promptSha16>.bin`. */
  staticBasePrefixModelSha256?: string | null;
  /** Optional explicit `llama-slots` directory override (MUST be strictly outside sealed `dataDir`). */
  slotCacheDir?: string | null;
  /** Sealed `dataDir` path enforced disjoint from `slotCacheDir` via `isInsideDataDir()`. */
  dataDir?: string | null;
  /**
   * Asymmetric KV quantization (`-ctk q8_0 -ctv q4_0 -fa on`) for `64k–128k` missions.
   * Defaults to auto-enabled when `contextSize >= 65_536` and probed binary supports `-ctk`/`-ctv`/`-fa`;
   * set `false` to disable explicitly.
   */
  asymmetricKv?: boolean;
  /**
   * Optional authenticated loopback-only `llama-rpc` tunnel specifications validated strictly
   * through `llamaRpcTunnel.ts` (`>= b12658`, `127.0.0.1`/`[::1]`, `fullMirrorTrusted: true`,
   * pre-transmit mTLS cert pin or strict-host-key SSH forward).
   */
  rpcTunnels?: readonly LlamaRpcTunnelSpec[];
  /**
   * Optional explicit loopback RPC endpoint list. NEVER permitted without matching validated
   * `rpcTunnels` (unauthenticated/non-loopback endpoints are hard-rejected fail-closed).
   */
  rpcEndpoints?: readonly string[];
  /** Optional `llama-server --version` string or numeric build number (`>= 12658` required for `--rpc`). */
  llamaCppBuild?: string | number | null;
  /** Opt-in TurboQuant 3-bit KV cache (`-ctk tq3_0 -ctv tq3_0 -fa on`) when advertised by binary. */
  preferTurboQuant?: boolean;
  /** Opt-in Expected Attention KV compression (`--kv-compress expected-attention`) when advertised. */
  preferExpectedAttention?: boolean;
  /** Optional explicit speculative decoding mode (`"none" | "mtp" | "eagle3" | "external_draft" | "ngram-mod" | "ngram-map-k4v" | "draft-simple" | "draft-mtp,ngram-mod"`). */
  speculativeMode?: SpeculativeDecodingMode;
  /** Optional `--ctx-checkpoints <N>` override (defaults to `32` on DeltaNet/hybrid-linear models when supported; pass `null` to omit). */
  ctxCheckpoints?: number | null;
  /** Optional `--checkpoint-min-step <N>` spacing in tokens when probed supported. */
  checkpointMinStep?: number | null;
  /** Slot isolation policy for thinking turns (`"auto"` monitors slot-0 KV flushes; `"isolate-thinking"` pins slot-0 strictly to `enable_thinking: false`). */
  thinkingSlotPolicy?: ThinkingSlotPolicy;
  /** Optional minimum break-even draft acceptance rate (`0.05..0.95`) before `SpeculativeAcceptanceTracker` auto-disables speculation. */
  specMinAcceptanceRate?: number;
  /** Opt-in loopback-only custom `llama.cpp` hidden-state / Lookback Lens probe flag (`--enable-hidden-state-probe`). */
  enableHiddenStateProbe?: boolean;
  /** Verified active SDFT LoRA GGUF adapter path passed via `--lora <path>`. */
  loraPath?: string | null;
  /** Optional quantization preference (`Q4_K_M` default; `MXFP4`/`NVFP4` strictly opt-in + gated). */
  preferredQuant?: GpuQuantProfile;
  /** Explicit user opt-in for Blackwell FP4 quantization (`false` by default). */
  optInFp4?: boolean;
  /** True ONLY when 3-run statistical non-regression promotion gate passed for FP4. */
  evalNonRegressionVerified?: boolean;
  /** Optional 64-hex SHA-256 digest of `loraPath` verified fail-closed before passing `--lora`. */
  loraSha256?: string | null;
  /** Optional 64-hex SHA-256 digest of the base GGUF bound to `loraPath` (verified fail-closed against `modelPath`). */
  loraBaseModelSha256?: string | null;
  /** Optional LoRA scale override (default standard `1.0` via `--lora`). */
  loraScale?: number | null;
  /**
   * Opt-in strictly path-validated `llama-server` GGUF control vector (`--control-vector` /
   * `--control-vector-scaled`). Disabled (`null`) by default; MUST pass A/B gating before use.
   */
  controlVectorPath?: string | null;
  /** Optional control-vector strength multiplier (`-4..4`, finite; uses `--control-vector-scaled` when != 1). */
  controlVectorScale?: number | null;
  /** Optional inclusive positive 1-based layer range `[startLayer, endLayer]` for `--control-vector-layer-range`. */
  controlVectorLayerRange?: readonly [number, number] | null;
}

export interface ResolvedManagedLoraSpec {
  adapterPath: string;
  adapterSha256?: string | null;
  baseModelSha256?: string | null;
  baseModelId?: string | null;
  epochId?: string | null;
  scale?: number | null;
}

export const DEFAULT_MANAGED_LLAMA_SERVER_CONFIG: Readonly<ManagedLlamaServerConfig> = {
  enabled: false,
  modelPath: "",
  contextSize: 16_384,
  gpuLayers: "99",
  flashAttention: true,
  kvCachePrecision: "q8_0",
  enableMtp: false,
  cpuMoeLayers: null,
  parallelSlots: 2,
  enableJinja: true,
  enableStaticBasePrefixCache: false,
  controlVectorPath: null,
  controlVectorScale: null,
  controlVectorLayerRange: null,
};

export interface ManagedLlamaServerStatus {
  enabled: boolean;
  running: boolean;
  /**
   * G23: self-repair moved her replies to her built-in engine because this server would not
   * start; the settings page shows this line in place of the server's state. Never a path.
   */
  standIn?: { line: string };
  available: boolean;
  host: typeof LOOPBACK_LLAMA_HOST;
  port: number | null;
  endpoint: string | null;
  binaryPath: string | null;
  modelPath: string;
  modelId: string;
  mmprojPath: string | null;
  unifiedVisionActive: boolean;
  estimatedCudaContextSavedMb: number;
  gpuLayers: string;
  mtpEnabled: boolean;
  cpuMoeLayers: number | null;
  parallelSlots?: number;
  kvUnified?: boolean;
  jinjaEnabled?: boolean;
  reasoningBudget?: number | null;
  supportsAudioInput?: boolean;
  staticBasePrefixCacheActive?: boolean;
  staticBasePrefixFileName?: string | null;
  asymmetricKvActive?: boolean;
  activeLoraPath?: string | null;
  loraIncompatibleReason?: string | null;
  turboQuantActive?: boolean;
  expectedAttentionActive?: boolean;
  eagle3Enabled?: boolean;
  activeSpecType?: string;
  hiddenStateProbeEnabled?: boolean;
  rpcEndpoints?: readonly string[];
  activeTurns?: number;
  lastError: string | null;
}

export type ManagedLlamaSpawnFn = (
  command: string,
  args: readonly string[],
  options: {
    stdio: ["ignore", "ignore", "pipe"];
    shell: false;
    windowsHide: true;
    env: NodeJS.ProcessEnv;
  },
) => ChildProcess;

export interface ManagedLlamaServerBackendOptions {
  config: ManagedLlamaServerConfig | (() => ManagedLlamaServerConfig);
  extraBinDirs?: readonly string[];
  resourceGovernor?: ResourceGovernor;
  /** Returns true while a fullscreen game holds the local GPU (forces CPU `-ngl 0` or yield). */
  gpuBusy?: () => boolean;
  /** Returns true while Hands-Off or screen-lock privacy boundary is active (blocks starts & wipes RAM cache). */
  isPrivacyLocked?: () => boolean;
  /** Optional Hands-Off getter (blocks `libmtmd` audio input & evicts static base-prefix cache). */
  isHandsOff?: () => boolean;
  /** Optional sealed `dataDir` path (refuses any `slotCacheDir` inside `dataDir`). */
  dataDir?: string;
  /** Optional explicit `llama-slots` cache directory (strictly outside sealed `dataDir`). */
  slotCacheDir?: string;
  startupTimeoutMs?: number;
  /**
   * Limit on a non-streamed request, and on a streamed chat step's wait for its first sign of life
   * and between its tokens (default 60 s). A streamed step's prompt reading follows the server's
   * progress instead; see `llamaStreamDeadline.ts`.
   */
  requestTimeoutMs?: number;
  /** Overrides for a streamed chat step's limits (tests and tuning). */
  streamLimits?: Partial<StreamLimits>;
  idleUnloadMs?: number;
  /** GameWatch yield cooldown window in ms (default 4_000 ms, within 3–5 s). */
  yieldCooldownMs?: number;
  /** Mid-chat yield grace window in ms before GameWatch unloads GPU (default 60_000 ms). */
  midChatYieldGraceMs?: number;
  /** Max time `yieldGpu()` waits for in-flight turns to drain (default 15_000 ms). */
  activeTurnDrainTimeoutMs?: number;
  killTimeoutMs?: number;
  /** Optional host system RAM override (bytes) for deterministic `--cache-ram` & MoE RAM guard sizing in tests. */
  hostRamBytes?: number;
  /** Optional injectable clock (ms) for deterministic cooldown / mid-chat grace tests. */
  now?: () => number;
  /** Optional `llama-server --help` capability probe override for deterministic tests. */
  probeCapabilities?: (binaryPath: string) => Promise<LlamaServerCapabilities>;
  /** Optional `llama-server --version` build-number probe override for deterministic `--rpc` tests. */
  probeBuildNumber?: (binaryPath: string) => Promise<number | null>;
  /** Optional `LlamaRpcTunnelManager` bound to this backend for `--rpc` validation & instant kill-switch on `stop()` / `onPrivacyBoundary()`. */
  rpcTunnelManager?: LlamaRpcTunnelManager;
  /** Optional Phase v5.3 `LMCache`/DSA/PLE Host-RAM KV Cache Tier Manager with compartment isolation. */
  hostRamKvTierManager?: HostRamKvTierManager;
  /** Optional async/sync resolver supplying the active Ed25519-verified SDFT LoRA GGUF adapter path. */
  resolveActiveLora?: (context?: {
    modelPath: string;
    modelId?: string;
    baseModelSha256: string | null;
  }) => Promise<ResolvedManagedLoraSpec | null> | ResolvedManagedLoraSpec | null;
  fetchImpl?: typeof fetch;
  spawnImpl?: ManagedLlamaSpawnFn;
  allocatePort?: () => Promise<number>;
}

const HELP_PROBE_DEFAULT_TIMEOUT_MS = 8_000;
const HELP_PROBE_MAX_BUFFER_BYTES = 1024 * 1024;
const HELP_PROBE_CACHE_MAX_ENTRIES = 32;

export interface LlamaServerCapabilities {
  probed: boolean;
  binaryPath: string;
  mtimeMs: number;
  supportsCacheRam: boolean;
  /** Probed supported MoE cache size flag (e.g. `"--moe-cache-mib"`), or `null` if unsupported. */
  moeCacheSizeFlag: string | null;
  supportsMoeCacheCpuShare: boolean;
  supportsNCpuMoe: boolean;
  supportsCpuMoe: boolean;
  supportsSpecType: boolean;
  supportsMmproj: boolean;
  supportsNoMmprojOffload: boolean;
  supportsKvUnified: boolean;
  supportsNoCacheIdleSlots: boolean;
  supportsJinja: boolean;
  supportsReasoningBudget: boolean;
  /** Probed `--reasoning-budget-message` support for clean thinking-budget exit before `</think>`. */
  supportsReasoningBudgetMessage?: boolean;
  supportsParallelSlots: boolean;
  /** Probed `--slot-save-path` support required for opt-in zero-PII static base-prefix caching. */
  supportsSlotSavePath: boolean;
  /** Probed `--ctx-checkpoints` support (upstream PR #24785) required before DeltaNet recurrent slot restore. */
  supportsCtxCheckpoints: boolean;
  /** Probed `libmtmd` audio input support (`--audio-min-tokens` / `--mtmd-audio` / `libmtmd`). */
  supportsAudioInput: boolean;
  /** Probed `-ctk` / `--cache-type-k` support for Key KV quantization. */
  supportsCacheTypeK?: boolean;
  /** Probed `-ctv` / `--cache-type-v` support for Value KV quantization. */
  supportsCacheTypeV?: boolean;
  /** Probed `-fa` / `--flash-attn` support required for quantized Value cache (`-ctv q4_0`). */
  supportsFlashAttn?: boolean;
  /** True when `-ctk`, `-ctv`, AND `-fa` are all advertised by `llama-server --help`. */
  supportsAsymmetricKv?: boolean;
  /** Probed TurboQuant 3-bit KV (`tq3_0`) capability from `kvCompression.ts`. */
  supportsTurboQuant3?: boolean;
  /** Probed Expected Attention KV compression flag support. */
  supportsExpectedAttention?: boolean;
  /** Probed `--spec-type draft-eagle3` speculative decoding support. */
  supportsEagle3?: boolean;
  /** Probed `--spec-type draft-simple` external draft support. */
  supportsDraftSimple?: boolean;
  /** Probed `--spec-type ngram-mod` prompt-lookup speculative decoding support. */
  supportsNgramMod?: boolean;
  /** Probed `--spec-type ngram-map-k4v` n-gram speculative decoding support. */
  supportsNgramMapK4v?: boolean;
  /** Probed `--spec-draft-model` / `-md` draft model path flag support. */
  supportsSpecDraftModel?: boolean;
  /** Probed `--checkpoint-min-step` support for recurrent checkpoint spacing. */
  supportsCheckpointMinStep?: boolean;
  /** Probed `--spec-draft-n-max` support (current upstream flag replacing removed `--draft-max`). */
  supportsSpecDraftNMax?: boolean;
  /** Probed `--enable-hidden-state-probe` custom loopback SEP/Lookback Lens endpoint support. */
  supportsHiddenStateProbe?: boolean;
  /** Probed `--lora` GGUF adapter flag support. */
  supportsLora?: boolean;
  /** Probed `--control-vector` GGUF steering vector flag support. */
  supportsControlVector?: boolean;
  /** Probed `--control-vector-scaled` scaled steering vector flag support. */
  supportsControlVectorScaled?: boolean;
  /** Probed `--control-vector-layer-range` steering layer range flag support. */
  supportsControlVectorLayerRange?: boolean;
  /** Probed `--rpc` multi-GPU RPC flag support. */
  supportsRpc?: boolean;
}

const capabilityCache = new Map<string, LlamaServerCapabilities>();

function hasHelpFlag(helpText: string, flag: string): boolean {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[\\s,])${escaped}(?=$|[\\s,=])`, "m").test(helpText);
}

/** Parses `llama-server --help` output into verified CLI capability flags. */
export function parseLlamaServerHelpOutput(
  helpText: string,
  binaryPath = "",
  mtimeMs = 0,
): LlamaServerCapabilities {
  const moeCacheSizeFlag = hasHelpFlag(helpText, "--moe-cache-mib")
    ? "--moe-cache-mib"
    : hasHelpFlag(helpText, "--moe-cache-mb")
      ? "--moe-cache-mb"
      : hasHelpFlag(helpText, "--moe-cache-size")
        ? "--moe-cache-size"
        : null;
  const kvSpecCaps = probeKvAndSpeculativeCapabilities(helpText);
  const supportsCacheTypeK = kvSpecCaps.supportsCacheTypeK;
  const supportsCacheTypeV = kvSpecCaps.supportsCacheTypeV;
  const supportsFlashAttn = kvSpecCaps.supportsFlashAttn;
  return {
    probed: true,
    binaryPath,
    mtimeMs,
    supportsCacheRam: hasHelpFlag(helpText, "--cache-ram"),
    moeCacheSizeFlag,
    supportsMoeCacheCpuShare: hasHelpFlag(helpText, "--moe-cache-cpu-share"),
    supportsNCpuMoe: hasHelpFlag(helpText, "--n-cpu-moe"),
    supportsCpuMoe: hasHelpFlag(helpText, "--cpu-moe"),
    supportsSpecType: kvSpecCaps.supportsSpecType,
    supportsMmproj: hasHelpFlag(helpText, "--mmproj"),
    supportsNoMmprojOffload: hasHelpFlag(helpText, "--no-mmproj-offload"),
    supportsKvUnified: hasHelpFlag(helpText, "--kv-unified"),
    supportsNoCacheIdleSlots: hasHelpFlag(helpText, "--no-cache-idle-slots"),
    supportsJinja: hasHelpFlag(helpText, "--jinja"),
    supportsReasoningBudget: hasHelpFlag(helpText, "--reasoning-budget"),
    supportsReasoningBudgetMessage: hasHelpFlag(helpText, "--reasoning-budget-message"),
    supportsParallelSlots: hasHelpFlag(helpText, "-np") || hasHelpFlag(helpText, "--parallel"),
    supportsSlotSavePath: hasHelpFlag(helpText, "--slot-save-path"),
    supportsCtxCheckpoints:
      hasHelpFlag(helpText, "--ctx-checkpoints") ||
      hasHelpFlag(helpText, "--ctx-checkpoints-max") ||
      hasHelpFlag(helpText, "--ctx-checkpoint-max"),
    supportsAudioInput:
      hasHelpFlag(helpText, "--audio-min-tokens") ||
      hasHelpFlag(helpText, "--mtmd-audio") ||
      hasHelpFlag(helpText, "--mmproj-audio") ||
      /\blibmtmd\b/i.test(helpText) ||
      /\binput_audio\b/i.test(helpText),
    supportsCacheTypeK,
    supportsCacheTypeV,
    supportsFlashAttn,
    supportsAsymmetricKv: kvSpecCaps.supportsAsymmetricKv,
    supportsTurboQuant3: kvSpecCaps.supportsTurboQuant3,
    supportsExpectedAttention: kvSpecCaps.supportsExpectedAttention,
    supportsEagle3: kvSpecCaps.supportsEagle3,
    supportsDraftSimple: kvSpecCaps.supportsDraftSimple,
    supportsNgramMod: kvSpecCaps.supportsNgramMod,
    supportsNgramMapK4v: kvSpecCaps.supportsNgramMapK4v,
    supportsSpecDraftModel: kvSpecCaps.supportsSpecDraftModel,
    supportsCheckpointMinStep: kvSpecCaps.supportsCheckpointMinStep,
    supportsSpecDraftNMax: kvSpecCaps.supportsSpecDraftNMax,
    supportsHiddenStateProbe: kvSpecCaps.supportsHiddenStateProbe,
    supportsLora: hasHelpFlag(helpText, "--lora"),
    supportsControlVector: hasHelpFlag(helpText, "--control-vector"),
    supportsControlVectorScaled: hasHelpFlag(helpText, "--control-vector-scaled"),
    supportsControlVectorLayerRange: hasHelpFlag(helpText, "--control-vector-layer-range"),
    supportsRpc: hasHelpFlag(helpText, "--rpc"),
  };
}

function unprobedFallbackCapabilities(binaryPath: string, mtimeMs: number): LlamaServerCapabilities {
  return {
    probed: false,
    binaryPath,
    mtimeMs,
    // Keep explicit --cache-ram active on fallback so 16 GB PCs never hit llama-server's 8192 MiB default,
    // while strictly omitting unverified MoE cache / jinja / kv-unified / reasoning-budget / slot / audio / asymmetric-kv / rpc flags.
    supportsCacheRam: true,
    moeCacheSizeFlag: null,
    supportsMoeCacheCpuShare: false,
    supportsNCpuMoe: true,
    supportsCpuMoe: true,
    supportsSpecType: true,
    supportsMmproj: true,
    supportsNoMmprojOffload: true,
    supportsKvUnified: false,
    supportsNoCacheIdleSlots: false,
    supportsJinja: false,
    supportsReasoningBudget: false,
    supportsReasoningBudgetMessage: false,
    supportsParallelSlots: true,
    supportsSlotSavePath: false,
    supportsCtxCheckpoints: false,
    supportsAudioInput: false,
    supportsCacheTypeK: false,
    supportsCacheTypeV: false,
    supportsFlashAttn: false,
    supportsAsymmetricKv: false,
    supportsLora: true,
    supportsControlVector: false,
    supportsControlVectorScaled: false,
    supportsControlVectorLayerRange: false,
    supportsRpc: false,
  };
}

export function clearLlamaServerCapabilityCache(): void {
  capabilityCache.clear();
}

export type ExecFileHelpFn = (
  binaryPath: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: true; env: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

function defaultExecFileHelp(
  binaryPath: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: true; env: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(binaryPath, [...args], { ...options, encoding: "utf8" }, (err, stdout, stderr) => {
      const out = typeof stdout === "string" ? stdout : "";
      const errText = typeof stderr === "string" ? stderr : "";
      if (!err) {
        resolve({ stdout: out, stderr: errText });
        return;
      }
      // Some llama-server builds print full --help text while exiting non-zero.
      const combined = `${out}\n${errText}`;
      if (hasHelpFlag(combined, "--ctx-size") || hasHelpFlag(combined, "--host") || hasHelpFlag(combined, "--port")) {
        resolve({ stdout: out, stderr: errText });
        return;
      }
      reject(err);
    });
  });
}

/**
 * Probes `llama-server --help` once per `(binaryPath, mtimeMs)` with zero shell interpolation
 * (`execFile`) and a bounded timeout so only verified flags are emitted on launch.
 */
export async function probeLlamaServerCapabilities(
  binaryPath: string,
  options?: {
    timeoutMs?: number;
    execFileImpl?: ExecFileHelpFn;
    forceRefresh?: boolean;
  },
): Promise<LlamaServerCapabilities> {
  let mtimeMs: number;
  try {
    mtimeMs = Math.trunc(statSync(binaryPath).mtimeMs);
  } catch {
    mtimeMs = 0;
  }
  const cacheKey = `${binaryPath}\0${mtimeMs}`;
  if (!options?.forceRefresh && !options?.execFileImpl) {
    const cached = capabilityCache.get(cacheKey);
    if (cached) return cached;
  }

  const timeout = Math.max(250, Math.min(10_000, Math.trunc(options?.timeoutMs ?? HELP_PROBE_DEFAULT_TIMEOUT_MS)));
  const runner = options?.execFileImpl ?? defaultExecFileHelp;
  let caps: LlamaServerCapabilities;
  try {
    const { stdout, stderr } = await runner(binaryPath, ["--help"], {
      timeout,
      maxBuffer: HELP_PROBE_MAX_BUFFER_BYTES,
      windowsHide: true,
      env: buildLlamaServerEnv(binaryPath, "0"),
    });
    const combined = `${stdout}\n${stderr}`;
    const looksLikeLlamaHelp =
      hasHelpFlag(combined, "--ctx-size") ||
      hasHelpFlag(combined, "--host") ||
      hasHelpFlag(combined, "--port") ||
      hasHelpFlag(combined, "--cache-ram") ||
      hasHelpFlag(combined, "--n-cpu-moe") ||
      hasHelpFlag(combined, "--moe-cache-mib");
    caps = looksLikeLlamaHelp
      ? parseLlamaServerHelpOutput(combined, binaryPath, mtimeMs)
      : unprobedFallbackCapabilities(binaryPath, mtimeMs);
  } catch {
    caps = unprobedFallbackCapabilities(binaryPath, mtimeMs);
  }

  if (!options?.execFileImpl && mtimeMs > 0) {
    if (capabilityCache.size >= HELP_PROBE_CACHE_MAX_ENTRIES) {
      const oldestKey = capabilityCache.keys().next().value;
      if (oldestKey !== undefined) capabilityCache.delete(oldestKey);
    }
    capabilityCache.set(cacheKey, caps);
  }
  return caps;
}

/**
 * Computes a safe explicit `--cache-ram <MiB>` ceiling scaled to host RAM so `llama-server`
 * never silently defaults to `8192 MiB` and thrashes 16 GB PCs:
 * - `<= 16 GiB` host RAM -> `1024 MiB`
 * - `<= 32 GiB` host RAM -> `2048 MiB`
 * - `> 32 GiB` host RAM  -> `4096 MiB`
 */
export function resolveDefaultCacheRamMb(hostRamBytes: number = totalmem()): number {
  const safeBytes = Number.isFinite(hostRamBytes) && hostRamBytes > 0 ? hostRamBytes : 16 * GIB;
  if (safeBytes <= 16 * GIB) return 1024;
  if (safeBytes <= 32 * GIB) return 2048;
  return 4096;
}

export interface ManagedLlamaResourceFootprintInput {
  modelPath: string;
  mmprojPath?: string | null;
  modelId?: string;
  gpuLayers: string;
  contextSize: number;
  kvKeyPrecision: LlamaCliKvPrecision;
  kvValuePrecision: LlamaCliKvPrecision;
  parallelSlots: number;
  /** True when `--kv-unified` shares one KV buffer across slots instead of duplicating KV per slot. */
  kvUnified?: boolean;
  mtpEnabled: boolean;
  cpuMoeLayers: number | null;
  moeTensorOverride?: string | null;
  cacheRamMb: number;
  /** Optional weight overrides for deterministic unit tests (defaults to `statSync`). */
  modelBytesOverride?: number;
  mmprojBytesOverride?: number;
  /** True when native audio input (e.g. Qwen3-Omni 12.5 Hz AuT encoder) is active. */
  audioInputActive?: boolean;
}

export interface ManagedLlamaResourceFootprint {
  vramBytes: number;
  ramBytes: number;
  breakdown: {
    modelWeightsVramBytes: number;
    modelWeightsRamBytes: number;
    moeCpuSpillBytes: number;
    kvCacheBytes: number;
    mmprojWeightsBytes: number;
    vitScratchBytes: number;
    /** Working VRAM scratch for audio encoders (e.g. `640 MiB` 12.5 Hz AuT encoder on Qwen3-Omni Thinker). */
    audioEncoderScratchBytes: number;
    cacheRamBytes: number;
    runtimeOverheadVramBytes: number;
    runtimeOverheadRamBytes: number;
  };
}

export interface AsymmetricKvEstimate {
  contextSize: number;
  effectiveSlots: number;
  uniformQ8MiB: number;
  asymmetricQ8K_Q4VMiB: number;
  savedMiB: number;
  savingsPct: number;
  keyPrecision: "q8_0";
  valuePrecision: "q4_0";
}

const KV_PRECISION_BYTE_FACTOR: Readonly<Record<LlamaCliKvPrecision, number>> = {
  f16: 1.0,
  q8_0: 0.55,
  f8_e4m3: 0.52,
  q4_0: 0.3,
};

function estimateKvBytesForPrecisions(input: {
  catalogModel: BrainModel | null;
  modelBytes: number;
  contextSize: number;
  keyPrecision: LlamaCliKvPrecision;
  valuePrecision: LlamaCliKvPrecision;
  slotMultiplier: number;
  isQwen3Omni?: boolean;
}): number {
  const effectiveCtx = Math.max(512, Math.trunc(input.contextSize || 16_384));
  if (input.catalogModel) {
    const kBytes = estimateHybridKvCacheBreakdown(
      input.catalogModel,
      effectiveCtx,
      input.keyPrecision,
    ).totalBytes;
    const vBytes = estimateHybridKvCacheBreakdown(
      input.catalogModel,
      effectiveCtx,
      input.valuePrecision,
    ).totalBytes;
    return Math.round((kBytes + vBytes) / 2) * input.slotMultiplier;
  }
  // Qwen3-Omni-30B-A3B-Thinker uses 48-layer GQA (4 KV heads * 128 dim = 98,304 FP16 B/token).
  const f16BytesPerToken = input.isQwen3Omni
    ? 98_304
    : Math.max(
        16_384,
        Math.min(262_144, Math.round((Math.max(input.modelBytes, GIB) / (4 * GIB)) * 49_152)),
      );
  const avgPrecisionFactor =
    (KV_PRECISION_BYTE_FACTOR[input.keyPrecision] + KV_PRECISION_BYTE_FACTOR[input.valuePrecision]) /
    2;
  return Math.round(effectiveCtx * f16BytesPerToken * avgPrecisionFactor) * input.slotMultiplier;
}

/**
 * Estimates KV cache VRAM in MiB comparing uniform `-ctk q8_0 -ctv q8_0` against
 * asymmetric `-ctk q8_0 -ctv q4_0` (with `-fa on`) for `64k–128k` missions.
 */
export function estimateAsymmetricKvMiB(input: {
  contextSize: number;
  modelId?: string;
  modelPath?: string;
  modelBytesOverride?: number;
  parallelSlots?: number;
  kvUnified?: boolean;
}): AsymmetricKvEstimate {
  const catalogModel =
    (input.modelId ? findCatalogEntry(input.modelId)?.model : null) ??
    (input.modelPath ? findCatalogEntry(basename(input.modelPath))?.model : null) ??
    null;
  const isQwen3Omni = isQwen3OmniThinkerModel(null, input.modelId, input.modelPath);
  const modelBytes =
    input.modelBytesOverride ??
    catalogModel?.sizeBytes ??
    (isQwen3Omni ? QWEN3_OMNI_THINKER_DEFAULT_WEIGHTS_BYTES : 6 * GIB);
  const slots = Math.max(1, Math.min(8, Math.floor(input.parallelSlots ?? 1)));
  const slotMultiplier = input.kvUnified ? 1 : slots;
  const effectiveCtx = Math.max(512, Math.trunc(input.contextSize));

  const uniformQ8Bytes = estimateKvBytesForPrecisions({
    catalogModel,
    modelBytes,
    contextSize: effectiveCtx,
    keyPrecision: "q8_0",
    valuePrecision: "q8_0",
    slotMultiplier,
    isQwen3Omni,
  });
  const asymBytes = estimateKvBytesForPrecisions({
    catalogModel,
    modelBytes,
    contextSize: effectiveCtx,
    keyPrecision: "q8_0",
    valuePrecision: "q4_0",
    slotMultiplier,
    isQwen3Omni,
  });

  const uniformQ8MiB = Number((uniformQ8Bytes / MIB).toFixed(2));
  const asymmetricQ8K_Q4VMiB = Number((asymBytes / MIB).toFixed(2));
  const savedMiB = Number(Math.max(0, uniformQ8MiB - asymmetricQ8K_Q4VMiB).toFixed(2));
  const savingsPct =
    uniformQ8MiB > 0 ? Number(((savedMiB / uniformQ8MiB) * 100).toFixed(2)) : 0;

  return {
    contextSize: effectiveCtx,
    effectiveSlots: slotMultiplier,
    uniformQ8MiB,
    asymmetricQ8K_Q4VMiB,
    savedMiB,
    savingsPct,
    keyPrecision: "q8_0",
    valuePrecision: "q4_0",
  };
}

/**
 * Accurately accounts for managed `llama-server` GPU VRAM and host CPU RAM usage across:
 * model weights, KV cache (hybrid-aware for catalog models, scaled by parallel slots & MTP),
 * multimodal projector (`mmproj`) weights + ViT tile scratch + 12.5 Hz AuT audio encoder scratch,
 * host `--cache-ram`, and MoE expert CPU spill (`--n-cpu-moe` / `-ot ...=CPU`).
 */
export function estimateManagedLlamaResourceFootprint(
  input: ManagedLlamaResourceFootprintInput,
): ManagedLlamaResourceFootprint {
  const catalogModel =
    (input.modelId ? findCatalogEntry(input.modelId)?.model : null) ??
    findCatalogEntry(basename(input.modelPath))?.model ??
    null;
  const isQwen3Omni = isQwen3OmniThinkerModel(catalogModel, input.modelId, input.modelPath);

  let modelBytes = input.modelBytesOverride;
  if (modelBytes === undefined) {
    try {
      modelBytes = statSync(input.modelPath).size;
    } catch {
      modelBytes =
        catalogModel?.sizeBytes ??
        (isQwen3Omni ? QWEN3_OMNI_THINKER_DEFAULT_WEIGHTS_BYTES : 4 * GIB);
    }
  }
  modelBytes = Math.max(0, Math.round(modelBytes));

  let mmprojWeightsBytes = 0;
  if (input.mmprojPath) {
    if (input.mmprojBytesOverride !== undefined) {
      mmprojWeightsBytes = Math.max(0, Math.round(input.mmprojBytesOverride));
    } else {
      try {
        mmprojWeightsBytes = statSync(input.mmprojPath).size;
      } catch {
        mmprojWeightsBytes =
          catalogModel?.mmproj?.sizeBytes ??
          (isQwen3Omni ? QWEN3_OMNI_THINKER_MMPROJ_BYTES : 512 * MIB);
      }
    }
  }

  // ViT vision encoder activations / tile compute scratch when multimodal projection is active.
  const vitScratchBytes = input.mmprojPath
    ? Math.max(384 * MIB, Math.round(mmprojWeightsBytes * 0.5))
    : 0;

  // 12.5 Hz AuT audio encoder scratch for Qwen3-Omni Thinker or active libmtmd audio pipelines.
  const audioEncoderScratchBytes = isQwen3Omni
    ? QWEN3_OMNI_AUT_ENCODER_SCRATCH_BYTES
    : input.audioInputActive === true && input.mmprojPath
      ? 256 * MIB
      : 0;

  const isCpu = input.gpuLayers === "0";
  const totalLayers =
    catalogModel?.attentionLayout?.totalLayers ??
    (isQwen3Omni ? 48 : modelBytes >= 14 * GIB ? 48 : modelBytes >= 6 * GIB ? 36 : 32);

  // Estimate MoE routed-expert fraction spilled to host CPU RAM when offloading experts.
  const expertFraction =
    catalogModel?.totalParamsB &&
    catalogModel?.activeParamsB &&
    catalogModel.totalParamsB > catalogModel.activeParamsB
      ? Math.max(0.55, Math.min(0.85, 1 - catalogModel.activeParamsB / catalogModel.totalParamsB))
      : isQwen3Omni
        ? 0.85
        : 0.78;

  let moeCpuSpillBytes = 0;
  if (!isCpu) {
    if (input.moeTensorOverride && /cpu/i.test(input.moeTensorOverride)) {
      moeCpuSpillBytes = Math.round(modelBytes * expertFraction);
    } else if (typeof input.cpuMoeLayers === "number" && input.cpuMoeLayers > 0) {
      const layerFraction = Math.min(1, input.cpuMoeLayers / Math.max(1, totalLayers));
      moeCpuSpillBytes = Math.round(modelBytes * expertFraction * layerFraction);
    }
  }

  let modelWeightsVramBytes: number;
  let modelWeightsRamBytes: number;
  if (isCpu) {
    modelWeightsVramBytes = 0;
    modelWeightsRamBytes = modelBytes;
    moeCpuSpillBytes = 0;
  } else {
    const parsedNgl = Number.parseInt(input.gpuLayers, 10);
    const gpuLayerFrac =
      input.gpuLayers === "99" || !Number.isFinite(parsedNgl) || parsedNgl >= totalLayers
        ? 1
        : Math.max(0, Math.min(1, parsedNgl / Math.max(1, totalLayers)));
    const residentAfterMoeSpill = Math.max(0, modelBytes - moeCpuSpillBytes);
    modelWeightsVramBytes = Math.round(residentAfterMoeSpill * gpuLayerFrac);
    modelWeightsRamBytes = Math.max(0, modelBytes - modelWeightsVramBytes);
  }

  const effectiveSlots = input.mtpEnabled
    ? 1
    : Math.max(1, Math.min(8, Math.floor(input.parallelSlots || 1)));
  const kvSlotMultiplier = input.kvUnified ? 1 : effectiveSlots;
  const effectiveCtx = Math.max(512, Math.trunc(input.contextSize || 16_384));
  const baseKvBytes = estimateKvBytesForPrecisions({
    catalogModel,
    modelBytes,
    contextSize: effectiveCtx,
    keyPrecision: input.kvKeyPrecision,
    valuePrecision: input.kvValuePrecision,
    slotMultiplier: kvSlotMultiplier,
    isQwen3Omni,
  });
  const mtpDraftKvBytes = input.mtpEnabled ? 64 * MIB : 0;
  const kvCacheBytes = baseKvBytes + mtpDraftKvBytes;

  // Host prompt-cache RAM (`--cache-ram <MiB>`) always lives in CPU RAM.
  const cacheRamBytes = Math.max(0, Math.round(input.cacheRamMb)) * MIB;
  const runtimeOverheadVramBytes = isCpu ? 0 : 384 * MIB;
  const runtimeOverheadRamBytes = 256 * MIB;

  const vramBytes = isCpu
    ? 0
    : modelWeightsVramBytes +
      kvCacheBytes +
      mmprojWeightsBytes +
      vitScratchBytes +
      audioEncoderScratchBytes +
      runtimeOverheadVramBytes;
  const ramBytes =
    (isCpu
      ? modelWeightsRamBytes +
        kvCacheBytes +
        mmprojWeightsBytes +
        vitScratchBytes +
        audioEncoderScratchBytes
      : modelWeightsRamBytes) +
    cacheRamBytes +
    runtimeOverheadRamBytes;

  return {
    vramBytes,
    ramBytes,
    breakdown: {
      modelWeightsVramBytes,
      modelWeightsRamBytes,
      moeCpuSpillBytes,
      kvCacheBytes,
      mmprojWeightsBytes,
      vitScratchBytes,
      audioEncoderScratchBytes,
      cacheRamBytes,
      runtimeOverheadVramBytes,
      runtimeOverheadRamBytes,
    },
  };
}

const THINK_REJECTION_RE =
  /chat_template_kwargs|enable_thinking|extra_body|unknown[\s_-]*field|unrecognized|additional[\s_-]*propert|extra_forbidden|unexpected[\s_-]*field/i;

/**
 * Strips `<think>...</think>` blocks and any unclosed trailing `<think>...` block in linear time
 * (preserving ordinary text outside thinking tags).
 */
export function stripThinkingBlocks(raw: string): string {
  if (!raw || !raw.toLowerCase().includes("<think>")) return raw;
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/gi, "")
    .replace(/^\s+/, "");
}

/**
 * Stateful streaming filter that strips `<think>...</think>` blocks even when opening or
 * closing tags arrive split across SSE chunk boundaries.
 */
export class StreamingThinkStripper {
  private inThink = false;
  private pending = "";
  private sawThink = false;

  get hadThinkBlocks(): boolean {
    return this.sawThink;
  }

  push(chunk: string): string {
    if (!chunk) return "";
    let buf = this.pending + chunk;
    this.pending = "";
    let out = "";

    while (buf.length > 0) {
      if (this.inThink) {
        const lower = buf.toLowerCase();
        const closeIdx = lower.indexOf("</think>");
        if (closeIdx !== -1) {
          buf = buf.slice(closeIdx + "</think>".length);
          this.inThink = false;
          continue;
        }
        // Keep up to 7 trailing chars in case `</think>` spans across chunks.
        const keep = Math.min(buf.length, "</think>".length - 1);
        this.pending = buf.slice(buf.length - keep);
        return out;
      }

      const lower = buf.toLowerCase();
      const openIdx = lower.indexOf("<think>");
      if (openIdx !== -1) {
        out += buf.slice(0, openIdx);
        buf = buf.slice(openIdx + "<think>".length);
        this.inThink = true;
        this.sawThink = true;
        continue;
      }

      // Check for a partial `<think>` prefix at the end of the buffer.
      const lastLt = buf.lastIndexOf("<");
      if (lastLt !== -1 && buf.length - lastLt < "<think>".length) {
        const tail = buf.slice(lastLt).toLowerCase();
        if ("<think>".startsWith(tail)) {
          out += buf.slice(0, lastLt);
          this.pending = buf.slice(lastLt);
          return out;
        }
      }

      out += buf;
      return out;
    }
    return out;
  }

  flush(): string {
    if (this.inThink) {
      this.pending = "";
      return "";
    }
    const rest = this.pending;
    this.pending = "";
    return rest;
  }
}

function normalizeGpuLayers(gpuLayers: number | "0" | "99" | undefined, gpuBusy: boolean): string {
  if (gpuBusy) return "0";
  if (gpuLayers === undefined) return "99";
  if (gpuLayers === "0" || gpuLayers === "99") return gpuLayers;
  if (Number.isFinite(gpuLayers) && gpuLayers >= 0) {
    return String(Math.min(999, Math.floor(gpuLayers)));
  }
  return "99";
}

function normalizeCpuMoeLayers(raw: number | null | undefined, gpuLayers: string): number | null {
  if (gpuLayers === "0") return null;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) return null;
  return Math.min(256, Math.floor(raw));
}

export interface ManagedLlamaServerArgsInput {
  config: ManagedLlamaServerConfig;
  port: number;
  apiKey: string;
  gpuBusy?: boolean;
  /** Host system RAM in bytes used to size default `--cache-ram` when `config.cacheRamMb` is unset. */
  hostRamBytes?: number;
  /** Optional capabilities returned by `probeLlamaServerCapabilities()`. */
  capabilities?: LlamaServerCapabilities | null;
  /**
   * Optional pre-validated `0o700` `llama-slots` cache directory strictly outside sealed `dataDir`.
   * Used ONLY when `config.enableStaticBasePrefixCache === true` AND capabilities pass gate.
   */
  staticSlotCacheDir?: string | null;
  /** Optional hostname override for deterministic zero-PII prompt validation in tests. */
  hostName?: string;
  /** Optional `llama-server --version` or parsed build number (`>= b12658`) for `--rpc` gate. */
  llamaCppBuild?: string | number | null;
  /** Optional active `LlamaRpcTunnelManager` checked for lock/revocation when building `--rpc`. */
  rpcTunnelManager?: LlamaRpcTunnelManager | null;
  /** Effective Hands-Off privacy flag (blocks `--rpc` allocation fail-closed). */
  handsOff?: boolean;
  /** Optional detected NVIDIA GPU metadata for SM120 Blackwell FP4 gating. */
  gpuInfo?: NvidiaGpuInfo | null;
  /** Optional live `llama-server` FP4 kernel probe metadata. */
  fp4Support?: LlamaServerFp4Support | null;
  /** Optional flag indicating whether a requested FP4 GGUF artifact is locally present. */
  fp4ArtifactAvailable?: boolean;
}

function stripCliFlagPair(args: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag) {
      i += 1;
      continue;
    }
    const item = args[i];
    if (item !== undefined) out.push(item);
  }
  return out;
}

/**
 * Builds deterministic loopback-only `llama-server` arguments combining `buildLlamaCpp10Args`
 * (MTP, MoE `--n-cpu-moe` / `-ot`, Vulkan-safe & asymmetric `64k–128k` KV quantization,
 * host-RAM-scaled `--cache-ram`, and probed MoE cache flags) with `--host 127.0.0.1`, `--port`,
 * `--api-key`, `-ngl`, optional unified `--mmproj` vision projector, strictly opt-in zero-PII
 * static base-prefix `--slot-save-path`, and strictly tunneled `--rpc` (`>= b12658`, loopback-only).
 */
/**
 * Walks every path component of `absPath` to verify that neither the target nor any existing
 * ancestor directory is a symlink (tolerating macOS OS-root `/var`, `/tmp`, `/etc` aliases).
 * When `requireTargetExists` is true (pre-spawn), the final file must exist and be a regular file.
 */
function hasSafeNonSymlinkControlVectorPath(absPath: string, requireTargetExists: boolean): boolean {
  const normalized = resolve(absPath);
  const parsed = parse(normalized);
  const rel = normalized.slice(parsed.root.length);
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return false;

  let cur = parsed.root;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] ?? "";
    cur = i === 0 ? `${parsed.root}${part}` : `${cur}${cur.endsWith(sep) ? "" : sep}${part}`;
    const isFinal = i === parts.length - 1;
    // macOS standard OS-root symlinks (/var -> /private/var, /tmp -> /private/tmp, /etc -> /private/etc)
    if (
      !isFinal &&
      process.platform === "darwin" &&
      (cur === "/var" || cur === "/tmp" || cur === "/etc")
    ) {
      continue;
    }
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) return false;
      if (isFinal) {
        if (!st.isFile()) return false;
      } else if (!st.isDirectory()) {
        return false;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        if (requireTargetExists) return false;
        // Synthetic unit-test paths (not yet on disk): stop once remaining components don't exist,
        // having already verified every existing ancestor directory above is a real non-symlink dir.
        return true;
      }
      return false;
    }
  }
  return true;
}

/**
 * Strictly validates a `--control-vector` GGUF path with the same security bar as `draftModelPath`
 * plus full-ancestor symlink rejection: rejects empty strings, leading `-` (flag injection),
 * control chars (`< 0x20` / `0x7f`), `..` traversal, relative paths, non-`.gguf` extensions,
 * symlinks, and any symlinked ancestor directory.
 */
export function isSafeControlVectorGgufPath(rawPath: string | null | undefined): rawPath is string {
  if (!isSafeDraftModelGgufPath(rawPath)) return false;
  const trimmed = rawPath.trim();
  if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) return false;
  return hasSafeNonSymlinkControlVectorPath(trimmed, false);
}

/** Validates an inclusive 1-based `--control-vector-layer-range` tuple `[start, end]`. */
export function validateControlVectorLayerRange(
  range: readonly [number, number] | null | undefined,
): [number, number] | null {
  if (range === undefined || range === null) return null;
  if (!Array.isArray(range) || range.length !== 2) {
    throw new Error("Refused llama-server --control-vector-layer-range: expected [startLayer, endLayer].");
  }
  const [start, end] = range;
  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 1 ||
    end > 512 ||
    start > end
  ) {
    throw new Error(
      `Refused llama-server --control-vector-layer-range: invalid bounds [${String(start)}, ${String(end)}] (must be integers 1 <= start <= end <= 512).`,
    );
  }
  return [start, end];
}

export function buildManagedLlamaServerArgs(input: ManagedLlamaServerArgsInput): {
  args: string[];
  gpuLayers: string;
  mtpEnabled: boolean;
  cpuMoeLayers: number | null;
  moeOffloadBlockedByHostRam: boolean;
  unifiedVision: boolean;
  supportsAudioInput: boolean;
  cacheRamMb: number;
  kvKeyPrecision: LlamaCliKvPrecision;
  kvValuePrecision: LlamaCliKvPrecision;
  asymmetricKvActive: boolean;
  rpcEndpoints: string[];
  parallelSlots: number;
  kvUnified: boolean;
  jinjaEnabled: boolean;
  reasoningBudget: number | null;
  modelSupportsThinking: boolean;
  staticBasePrefixCacheActive: boolean;
  staticBasePrefixFileName: string | null;
  turboQuantActive: boolean;
  expectedAttentionActive: boolean;
  eagle3Enabled: boolean;
  activeSpecType: string;
  ctxCheckpoints: number | null;
  hiddenStateProbeEnabled: boolean;
  activeLoraPath: string | null;
  activeControlVectorPath: string | null;
  effectiveQuantProfile: EffectiveQuantProfileResolution;
} {
  const cfg = input.config;
  const licenseCheck = checkOmniInferenceModelLicense(
    `${cfg.modelId ?? ""} ${cfg.modelPath}`,
    cfg.modelMeta,
  );
  if (!licenseCheck.allowed) {
    throw new Error(licenseCheck.reason);
  }

  const gpuLayers = normalizeGpuLayers(cfg.gpuLayers, input.gpuBusy === true);
  const flashAttention = cfg.flashAttention !== false;
  const effectiveContextSize = cfg.contextSize ?? 16_384;
  const catalogMeta =
    (cfg.modelId ? findCatalogEntry(cfg.modelId)?.model : null) ??
    findCatalogEntry(basename(cfg.modelPath))?.model ??
    null;
  const resolvedModelMeta = {
    ...(catalogMeta ?? {}),
    ...(cfg.modelMeta ?? {}),
    fileName: cfg.modelMeta?.fileName ?? catalogMeta?.fileName ?? cfg.modelPath,
    label: cfg.modelMeta?.label ?? catalogMeta?.label ?? cfg.modelId ?? "",
  };
  const wantsMtp =
    cfg.speculativeMode === "none"
      ? false
      : cfg.enableMtp === true ||
        cfg.speculativeMode === "mtp" ||
        cfg.speculativeMode === "draft-mtp,ngram-mod";
  const mtpResolved = resolveMtpLaunchConfig(resolvedModelMeta, {
    enabled: wantsMtp,
    draftTokens: cfg.mtpDraftTokens,
    flashAttentionSafe: flashAttention,
    preferQuantizedMainKv: (cfg.kvCachePrecision ?? "q8_0") !== "f16",
  });
  const rawCpuMoeLayers = normalizeCpuMoeLayers(cfg.cpuMoeLayers, gpuLayers);
  const hasExplicitMoeRequest =
    rawCpuMoeLayers !== null || Boolean(cfg.moeTensorOverride?.trim());
  const hostRamMoeCheck =
    input.hostRamBytes !== undefined && hasExplicitMoeRequest
      ? isMoeCpuOffloadAllowedForHostRam(resolvedModelMeta, input.hostRamBytes)
      : null;
  const moeOffloadBlockedByHostRam = hostRamMoeCheck !== null && !hostRamMoeCheck.allowed;
  const cpuMoeLayers = moeOffloadBlockedByHostRam ? null : rawCpuMoeLayers;
  const effectiveMoeTensorOverride = moeOffloadBlockedByHostRam
    ? null
    : (cfg.moeTensorOverride ?? null);

  const requestedCacheRamMb =
    typeof cfg.cacheRamMb === "number" && Number.isFinite(cfg.cacheRamMb) && cfg.cacheRamMb >= 0
      ? Math.round(cfg.cacheRamMb)
      : resolveDefaultCacheRamMb(input.hostRamBytes);
  const caps = input.capabilities ?? null;
  const emitCacheRam = caps ? caps.supportsCacheRam : true;
  const supportedFlags: LlamaCliSupportedFlags = {
    cacheRam: emitCacheRam,
    moeCacheSizeFlag: caps?.moeCacheSizeFlag ?? null,
    moeCacheCpuShare: caps?.supportsMoeCacheCpuShare ?? false,
  };

  // Asymmetric KV (`-ctk q8_0 -ctv q4_0 -fa on`) for `64k–128k` missions or explicit opt-in,
  // gated on probed `-ctk`/`-ctv`/`-fa` capability flags when capabilities are supplied.
  const wantsAsymmetricKv =
    cfg.asymmetricKv !== false &&
    flashAttention &&
    (cfg.asymmetricKv === true || effectiveContextSize >= 65_536);
  const binarySupportsAsymmetricKv =
    caps === null
      ? true
      : (caps.supportsAsymmetricKv ??
        (caps.supportsCacheTypeK === true &&
          caps.supportsCacheTypeV === true &&
          caps.supportsFlashAttn === true));
  const asymmetricKvActive = wantsAsymmetricKv && binarySupportsAsymmetricKv;
  const fallbackUnsupportedAsymmetric = wantsAsymmetricKv && !binarySupportsAsymmetricKv;

  let kvKeyPrecision: LlamaCliKvPrecision = asymmetricKvActive
    ? (cfg.kvCacheKeyPrecision ?? "q8_0")
    : (cfg.kvCacheKeyPrecision ?? cfg.kvCachePrecision ?? mtpResolved.mainKvKeyPrecision);
  const requestedKvVal: LlamaCliKvPrecision = asymmetricKvActive
    ? (cfg.kvCacheValuePrecision ?? "q4_0")
    : (cfg.kvCacheValuePrecision ?? cfg.kvCachePrecision ?? mtpResolved.mainKvValuePrecision);
  let kvValuePrecision: LlamaCliKvPrecision = flashAttention ? requestedKvVal : "f16";

  if (fallbackUnsupportedAsymmetric && caps) {
    if (caps.supportsCacheTypeK !== true || caps.supportsCacheTypeV !== true) {
      kvKeyPrecision = "f16";
      kvValuePrecision = "f16";
    } else if (caps.supportsFlashAttn !== true) {
      kvValuePrecision = "f16";
    }
  }

  const useMtpNgramChain =
    mtpResolved.enabled &&
    cfg.speculativeMode === "draft-mtp,ngram-mod" &&
    (caps === null || caps.supportsNgramMod !== false);
  const nonMtpExplicitSpecMode =
    !mtpResolved.enabled &&
    cfg.speculativeMode !== undefined &&
    cfg.speculativeMode !== "none" &&
    cfg.speculativeMode !== "mtp" &&
    cfg.speculativeMode !== "draft-mtp,ngram-mod"
      ? cfg.speculativeMode
      : null;

  const safeDraftModelPath = isSafeDraftModelGgufPath(cfg.draftModelPath)
    ? cfg.draftModelPath.trim()
    : null;

  let baseArgs = buildLlamaCpp10Args({
    modelPath: cfg.modelPath,
    contextSize: effectiveContextSize,
    draftModelPath:
      mtpResolved.enabled || cfg.speculativeMode === "none" || nonMtpExplicitSpecMode !== null
        ? null
        : safeDraftModelPath,
    ...(mtpResolved.enabled
      ? {
          mtpDraftTokens: mtpResolved.mtpDraftTokens,
          mtpDraftKvPrecision: mtpResolved.mtpDraftKvPrecision,
          mtpSpecTypeChain: useMtpNgramChain ? "draft-mtp,ngram-mod" : "draft-mtp",
        }
      : {}),
    kvCachePrecision: kvKeyPrecision,
    kvCacheKeyPrecision: kvKeyPrecision,
    kvCacheValuePrecision: kvValuePrecision,
    ...(cpuMoeLayers !== null ? { moeCpuOffloadLayers: cpuMoeLayers } : {}),
    ...(effectiveMoeTensorOverride ? { moeTensorOverride: effectiveMoeTensorOverride } : {}),
    ...(cfg.moeCacheSizeMb ? { moeCacheSizeMb: cfg.moeCacheSizeMb } : {}),
    ...(cfg.moeCacheCpuShare ? { moeCacheCpuShare: cfg.moeCacheCpuShare } : {}),
    ...(emitCacheRam ? { cacheRamMb: requestedCacheRamMb } : {}),
    ...(input.hostRamBytes !== undefined ? { hostRamBytes: input.hostRamBytes } : {}),
    modelMeta: resolvedModelMeta,
    supportedFlags,
    flashAttention: fallbackUnsupportedAsymmetric && caps?.supportsFlashAttn !== true ? false : flashAttention,
  });

  if (fallbackUnsupportedAsymmetric && caps) {
    if (caps.supportsFlashAttn !== true) {
      baseArgs = stripCliFlagPair(baseArgs, "-fa");
    }
    if (caps.supportsCacheTypeK !== true) {
      baseArgs = stripCliFlagPair(baseArgs, "-ctk");
    }
    if (caps.supportsCacheTypeV !== true) {
      baseArgs = stripCliFlagPair(baseArgs, "-ctv");
    }
  }

  // H2.2 TurboQuant (`tq3_0`) / Expected Attention capability-gated KV negotiation
  const negotiatedKv = negotiateKvCachePlan({
    contextSize: effectiveContextSize,
    flashAttention,
    capabilities: caps,
    preferTurboQuant: cfg.preferTurboQuant,
    preferExpectedAttention: cfg.preferExpectedAttention,
    asymmetricKv: cfg.asymmetricKv,
    requestedKeyType: kvKeyPrecision,
    requestedValueType: kvValuePrecision,
  });
  if (negotiatedKv.turboQuantActive) {
    baseArgs = stripCliFlagPair(stripCliFlagPair(baseArgs, "-ctk"), "-ctv");
    baseArgs.push("-ctk", "tq3_0", "-ctv", "tq3_0");
  }
  if (negotiatedKv.expectedAttentionActive) {
    baseArgs.push("--kv-compress", "expected-attention");
  }

  // Phase v7.0 unified `--spec-type` speculative decoding chains (`ngram-mod`, `ngram-map-k4v`,
  // `draft-simple`, `draft-eagle3`, `external_draft`) — capability-gated via `kvCompression.ts`.
  const resolvedSpec =
    nonMtpExplicitSpecMode !== null
      ? resolveSpeculativeDecodingArgs({
          mode: nonMtpExplicitSpecMode,
          draftTokens: cfg.mtpDraftTokens ?? 3,
          draftModelPath: safeDraftModelPath,
          capabilities: caps,
        })
      : null;
  if (resolvedSpec && resolvedSpec.activeMode !== "none" && resolvedSpec.cliArgs.length > 0) {
    baseArgs = stripCliFlagPair(stripCliFlagPair(baseArgs, "-md"), "--spec-draft-model");
    baseArgs.push(...resolvedSpec.cliArgs);
  }
  const activeSpecType = mtpResolved.enabled
    ? useMtpNgramChain
      ? "draft-mtp,ngram-mod"
      : "draft-mtp"
    : (resolvedSpec?.specTypeString ??
      (cfg.speculativeMode !== "none" && safeDraftModelPath !== null ? "external_draft" : "none"));

  const args: string[] = [
    ...baseArgs,
    "--host",
    LOOPBACK_LLAMA_HOST,
    "--port",
    String(input.port),
    "--api-key",
    input.apiKey,
    "-ngl",
    gpuLayers,
  ];

  // H2.2 Loopback-only hidden-state / Lookback Lens probe flag (opt-in + probed supported)
  const hiddenStateProbeEnabled =
    cfg.enableHiddenStateProbe === true && caps?.supportsHiddenStateProbe === true;
  if (hiddenStateProbeEnabled) {
    args.push("--enable-hidden-state-probe");
  }

  // H2.2 Verified active SDFT LoRA GGUF adapter (`--lora <path>`), capability-gated & flag-injection-safe.
  const rawLoraPath = cfg.loraPath?.trim() || null;
  let activeLoraPath: string | null = null;
  if (rawLoraPath) {
    if (rawLoraPath.includes("\0") || rawLoraPath.startsWith("-")) {
      throw new Error("Refused llama-server --lora: invalid adapter path.");
    }
    const loraSupported = caps === null ? true : caps.supportsLora !== false;
    if (loraSupported) {
      const scale =
        typeof cfg.loraScale === "number" && Number.isFinite(cfg.loraScale) && cfg.loraScale > 0
          ? cfg.loraScale
          : null;
      if (scale !== null && Math.abs(scale - 1) > 1e-6) {
        args.push("--lora-scaled", rawLoraPath, String(scale));
      } else {
        args.push("--lora", rawLoraPath);
      }
      activeLoraPath = rawLoraPath;
    }
  }

  // Phase v7.3 strictly path-validated `--control-vector` / `--control-vector-scaled` /
  // `--control-vector-layer-range` seam (disabled by default; rejects `..`, `-`, control chars,
  // relative paths, non-`.gguf`, and symlinks fail-closed).
  const rawControlVectorPath = cfg.controlVectorPath?.trim() || null;
  let activeControlVectorPath: string | null = null;
  if (rawControlVectorPath) {
    if (!isSafeControlVectorGgufPath(rawControlVectorPath)) {
      throw new Error(
        "Refused llama-server --control-vector: path must be an absolute non-symlink .gguf file without '..', leading '-', or control characters.",
      );
    }
    const layerRange = validateControlVectorLayerRange(cfg.controlVectorLayerRange);
    const rawScale = cfg.controlVectorScale;
    let validatedScale: number | null = null;
    if (rawScale !== undefined && rawScale !== null) {
      if (typeof rawScale !== "number" || !Number.isFinite(rawScale) || rawScale < -4 || rawScale > 4) {
        throw new Error(
          `Refused llama-server --control-vector-scaled: invalid scale ${String(rawScale)} (must be finite in [-4, 4]).`,
        );
      }
      validatedScale = rawScale;
    }
    const controlVectorSupported = caps === null ? true : caps.supportsControlVector === true;
    if (controlVectorSupported) {
      const scaledSupported = caps === null ? true : caps.supportsControlVectorScaled === true;
      if (validatedScale !== null && Math.abs(validatedScale - 1) > 1e-6 && scaledSupported) {
        args.push("--control-vector-scaled", rawControlVectorPath, String(validatedScale));
      } else {
        args.push("--control-vector", rawControlVectorPath);
      }
      const rangeSupported = caps === null ? true : caps.supportsControlVectorLayerRange === true;
      if (layerRange && rangeSupported) {
        args.push("--control-vector-layer-range", String(layerRange[0]), String(layerRange[1]));
      }
      activeControlVectorPath = rawControlVectorPath;
    }
  }

  const mmprojPath = cfg.mmprojPath?.trim() || null;
  const unifiedVision = mmprojPath !== null;
  if (mmprojPath) {
    args.push("--mmproj", mmprojPath);
    if (gpuLayers === "0") {
      args.push("--no-mmproj-offload");
    }
  }

  // Dual-slot isolation (`-np 2` + `--kv-unified` when probed supported and MTP does not force `-np 1`):
  // Slot 0 holds the persistent conversation KV/DeltaNet prefix; Slot 1 handles stateless vision & decide().
  const effectiveParallelSlots = mtpResolved.enabled
    ? 1
    : typeof cfg.parallelSlots === "number" && cfg.parallelSlots >= 1
      ? Math.min(8, Math.floor(cfg.parallelSlots))
      : 2;
  if (!mtpResolved.enabled) {
    args.push("-np", String(effectiveParallelSlots));
  }
  const kvUnified =
    !mtpResolved.enabled &&
    effectiveParallelSlots >= 2 &&
    caps?.supportsKvUnified === true;
  if (kvUnified) {
    args.push("--kv-unified");
    // Critical: with `--kv-unified` + `--cache-ram`, llama-server defaults `--cache-idle-slots` to ON,
    // which clears idle slot 0's KV/DeltaNet buffer on every slot 1 task! Passing `--no-cache-idle-slots`
    // (when probed supported) keeps slot 0's cached conversation prefix hot in VRAM across slot 1 calls.
    if (caps?.supportsNoCacheIdleSlots === true) {
      args.push("--no-cache-idle-slots");
    }
  }

  // Recurrent-state context checkpointing (`--ctx-checkpoints`) for hybrid-linear Gated DeltaNet
  // models (`Qwen3.5`, `Qwen3.6`, `Qwen3.8-27B`) when probed supported by `llama-server`.
  let ctxCheckpoints: number | null = null;
  if (caps?.supportsCtxCheckpoints === true && cfg.ctxCheckpoints !== null) {
    const requestedCheckpoints =
      typeof cfg.ctxCheckpoints === "number" && Number.isFinite(cfg.ctxCheckpoints)
        ? Math.max(0, Math.min(256, Math.trunc(cfg.ctxCheckpoints)))
        : isDeltaNetRecurrentModel(resolvedModelMeta, cfg.modelId)
          ? 32
          : null;
    if (requestedCheckpoints !== null && requestedCheckpoints > 0) {
      args.push("--ctx-checkpoints", String(requestedCheckpoints));
      ctxCheckpoints = requestedCheckpoints;
      if (
        caps.supportsCheckpointMinStep === true &&
        typeof cfg.checkpointMinStep === "number" &&
        Number.isFinite(cfg.checkpointMinStep) &&
        cfg.checkpointMinStep >= 0
      ) {
        args.push("--checkpoint-min-step", String(Math.trunc(cfg.checkpointMinStep)));
      }
    }
  }

  // Thinking & template parity: emit `--jinja` and `--reasoning-budget 256` when probed supported.
  const modelSupportsThinking =
    cfg.supportsThinking ?? isThinkingCapableModel(resolvedModelMeta);
  const jinjaEnabled = cfg.enableJinja !== false && caps?.supportsJinja === true;
  if (jinjaEnabled) {
    args.push("--jinja");
  }

  let reasoningBudget: number | null = null;
  if (caps?.supportsReasoningBudget === true) {
    if (
      typeof cfg.reasoningBudget === "number" &&
      Number.isFinite(cfg.reasoningBudget) &&
      cfg.reasoningBudget >= -1
    ) {
      reasoningBudget = Math.trunc(cfg.reasoningBudget);
    } else if (cfg.reasoningBudget !== null && modelSupportsThinking) {
      reasoningBudget = DEFAULT_REASONING_BUDGET;
    }
  }
  if (reasoningBudget !== null) {
    args.push("--reasoning-budget", String(reasoningBudget));
    if (
      reasoningBudget > 0 &&
      caps?.supportsReasoningBudgetMessage === true &&
      cfg.reasoningBudgetMessage !== null
    ) {
      const budgetMessage =
        typeof cfg.reasoningBudgetMessage === "string" && cfg.reasoningBudgetMessage.length > 0
          ? cfg.reasoningBudgetMessage
          : DEFAULT_REASONING_BUDGET_MESSAGE;
      args.push("--reasoning-budget-message", budgetMessage);
    }
  }

  const modelSupportsAudio =
    cfg.supportsAudioInput ?? (unifiedVision && isOmniAudioCapableModel(resolvedModelMeta, cfg.modelId));
  const supportsAudioInput = modelSupportsAudio && caps?.supportsAudioInput === true;

  // Strictly opt-in Zero-PII Static Base-Prefix Cache (`enableStaticBasePrefixCache: false` by default).
  // NEVER emits `--slot-save-path` unless explicitly enabled, prompt passes zero-PII validation,
  // binary advertises `--slot-save-path` (AND `--ctx-checkpoints` for DeltaNet recurrent models),
  // and caller supplies a verified `0o700` cache directory strictly outside sealed `dataDir`.
  let staticBasePrefixCacheActive = false;
  let staticBasePrefixFileName: string | null = null;
  if (cfg.enableStaticBasePrefixCache === true) {
    const promptCheck = validateStaticBasePrefixPrompt(cfg.staticBasePrefixPrompt, {
      ...(input.hostName !== undefined ? { hostName: input.hostName } : {}),
    });
    if (!promptCheck.ok) {
      throw new Error(promptCheck.reason);
    }
    const cacheGate = canUseStaticBasePrefixCache(caps, resolvedModelMeta, cfg.modelId);
    const slotDir = input.staticSlotCacheDir?.trim() || null;
    if (cacheGate.allowed && slotDir) {
      args.push("--slot-save-path", slotDir);
      staticBasePrefixCacheActive = true;
      staticBasePrefixFileName = buildStaticBasePrefixSlotFileName(
        cfg.staticBasePrefixModelSha256?.trim() || cfg.modelPath,
        cfg.staticBasePrefixPrompt as string,
      );
    }
  }

  // Strictly tunneled loopback-only `--rpc` wiring (`llamaRpcTunnel.ts`, CVE-2026-137567).
  const rpcEndpoints: string[] = [];
  const hasRpcTunnels = Array.isArray(cfg.rpcTunnels) && cfg.rpcTunnels.length > 0;
  const hasRawRpcEndpoints = Array.isArray(cfg.rpcEndpoints) && cfg.rpcEndpoints.length > 0;
  if (hasRawRpcEndpoints && !hasRpcTunnels) {
    // Reject raw unauthenticated/non-loopback rpcEndpoints fail-closed!
    for (const rawEp of cfg.rpcEndpoints ?? []) {
      const epCheck = parseStrictLoopbackRpcEndpoint(rawEp);
      if (!epCheck.ok) {
        throw new Error(epCheck.reason);
      }
    }
    throw new Error(
      "Refused llama-rpc (--rpc): raw rpcEndpoints without authenticated rpcTunnels (mTLS cert pin or SSH loopback forward) are forbidden.",
    );
  }
  if (hasRpcTunnels) {
    if (caps?.probed === true && caps.supportsRpc === false) {
      throw new Error(
        "Refused llama-rpc (--rpc): probed llama-server binary does not advertise --rpc support.",
      );
    }
    const rpcResult = buildSafeLlamaRpcArgs({
      llamaCppBuild: input.llamaCppBuild ?? cfg.llamaCppBuild,
      tunnels: cfg.rpcTunnels ?? [],
      handsOff: input.handsOff === true || cfg.handsOff === true,
      manager: input.rpcTunnelManager ?? null,
    });
    if (!rpcResult.ok) {
      throw new Error(rpcResult.reason);
    }
    if (hasRawRpcEndpoints) {
      const allowedSet = new Set(rpcResult.endpoints);
      for (const rawEp of cfg.rpcEndpoints ?? []) {
        const epCheck = parseStrictLoopbackRpcEndpoint(rawEp);
        if (!epCheck.ok) {
          throw new Error(epCheck.reason);
        }
        if (!allowedSet.has(epCheck.endpoint.canonical)) {
          throw new Error(
            `Refused llama-rpc endpoint "${rawEp}": endpoint is not bound to an authenticated rpcTunnel.`,
          );
        }
      }
    }
    args.push(...rpcResult.args);
    rpcEndpoints.push(...rpcResult.endpoints);
  }

  const effectiveQuantProfile = resolveEffectiveQuantProfile({
    ...(cfg.preferredQuant ? { preferredQuant: cfg.preferredQuant } : {}),
    ...(cfg.optInFp4 !== undefined ? { optInFp4: cfg.optInFp4 } : {}),
    ...(cfg.evalNonRegressionVerified !== undefined
      ? { evalNonRegressionVerified: cfg.evalNonRegressionVerified }
      : {}),
    ...(input.fp4ArtifactAvailable !== undefined
      ? { artifactAvailable: input.fp4ArtifactAvailable }
      : {}),
    ...(input.gpuInfo !== undefined ? { gpu: input.gpuInfo } : {}),
    ...(input.fp4Support !== undefined ? { runtimeSupport: input.fp4Support } : {}),
  });

  return {
    args,
    gpuLayers,
    mtpEnabled: mtpResolved.enabled,
    cpuMoeLayers,
    moeOffloadBlockedByHostRam,
    unifiedVision,
    supportsAudioInput,
    cacheRamMb: emitCacheRam ? requestedCacheRamMb : 0,
    kvKeyPrecision,
    kvValuePrecision,
    asymmetricKvActive,
    rpcEndpoints,
    parallelSlots: effectiveParallelSlots,
    kvUnified,
    jinjaEnabled,
    reasoningBudget,
    modelSupportsThinking,
    staticBasePrefixCacheActive,
    staticBasePrefixFileName,
    turboQuantActive: negotiatedKv.turboQuantActive,
    expectedAttentionActive: negotiatedKv.expectedAttentionActive,
    eagle3Enabled: resolvedSpec?.activeMode === "eagle3",
    activeSpecType,
    ctxCheckpoints,
    hiddenStateProbeEnabled,
    activeLoraPath,
    activeControlVectorPath,
    effectiveQuantProfile,
  };
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, LOOPBACK_LLAMA_HOST, () => {
      const addr = server.address();
      if (typeof addr === "object" && addr && addr.port > 0) {
        const port = addr.port;
        server.close(() => resolve(port));
      } else {
        server.close(() => reject(new Error("Could not allocate 127.0.0.1 port for llama-server.")));
      }
    });
  });
}

function redactToken(text: string, token: string | null): string {
  if (!token) return text;
  return text.split(token).join("[hidden]");
}

async function computeFileSha256Hex(filePath: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", rejectHash);
    stream.on("end", () => resolveHash(hash.digest("hex")));
  });
}

async function verifyManagedLoraFile(
  rawPath: string,
  expectedSha256?: string | null,
): Promise<
  | { ok: true; resolvedPath: string; actualSha256: string | null }
  | { ok: false; reason: string }
> {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.startsWith("-")) {
    return { ok: false, reason: "Refused SDFT LoRA adapter: invalid file path." };
  }
  const resolvedPath = resolve(trimmed);
  try {
    const st = statSync(resolvedPath);
    if (!st.isFile() || st.size <= 0) {
      return {
        ok: false,
        reason: `Refused SDFT LoRA adapter: "${basename(resolvedPath)}" is not a non-empty regular file.`,
      };
    }
  } catch {
    return {
      ok: false,
      reason: `Refused SDFT LoRA adapter: "${basename(resolvedPath)}" does not exist on disk.`,
    };
  }
  const normalizedExpected = expectedSha256?.trim().toLowerCase() || null;
  if (normalizedExpected) {
    if (!/^[0-9a-f]{64}$/.test(normalizedExpected)) {
      return { ok: false, reason: "Refused SDFT LoRA adapter: invalid expected SHA-256 digest." };
    }
    const actualSha256 = await computeFileSha256Hex(resolvedPath);
    if (actualSha256 !== normalizedExpected) {
      return {
        ok: false,
        reason: `Refused SDFT LoRA adapter "${basename(resolvedPath)}": SHA-256 mismatch (expected ${normalizedExpected.slice(0, 12)}, got ${actualSha256.slice(0, 12)}).`,
      };
    }
    return { ok: true, resolvedPath, actualSha256 };
  }
  return { ok: true, resolvedPath, actualSha256: null };
}

export interface TokenLogprobEntry {
  token: string;
  logprob: number;
  topLogprobs?: { token: string; logprob: number }[];
}

export interface ManagedLlamaStepTelemetry {
  step: number;
  estimatedInputTokens: number;
  contextSize: number;
  contextTrimmed: boolean;
  droppedTurns: number;
  contextFolded?: boolean;
  contextFoldTokensSaved?: number;
  kvPrefixFingerprint?: string;
  kvStaticPrefixHit?: boolean;
  kvStepReuseRatio?: number;
  /** Active `llama-server` slot ID (`0` persistent chat prefix; `1` isolated thinking/stateless). */
  slotId?: number;
  /** Adaptive TTC tier assigned for this turn (`no_think | short_think | deep_verify`). */
  ttcTier?: TtcTier;
  /** Whether `chat_template_kwargs.enable_thinking` was true on this step. */
  enableThinking?: boolean;
  /** Estimated/observed thought tokens emitted (`0` on `no_think` turns). */
  thoughtTokensEmitted?: number;
  /** Real server-returned `timings.cache_n` (prompt tokens served from slot KV cache). */
  cacheN?: number | null;
  /** Real server-returned `timings.prompt_n` (newly evaluated prompt tokens). */
  promptN?: number | null;
  /** Real server-returned `timings.prompt_ms`. */
  promptMs?: number | null;
  /** Real server-returned `timings.predicted_n`. */
  predictedN?: number | null;
  /** Real server-returned `timings.predicted_per_second`. */
  predictedPerSecond?: number | null;
  /** Real server KV reuse ratio (`cache_n / (cache_n + prompt_n)`), falling back to stabilizer ratio. */
  kvReuseRatio?: number | null;
  /** Measured step time-to-first-visible-token in ms. */
  ttftMs?: number | null;
  /** Active speculative decoding chain (e.g. `"none"`, `"draft-mtp"`, `"draft-mtp,ngram-mod"`). */
  specType?: string;
  /** Real server speculative acceptance rate (`draft_n_accepted / draft_n`), or `null` when none drafted. */
  specAcceptanceRate?: number | null;
  /** True when `SpeculativeAcceptanceTracker` tripped break-even auto-fallback. */
  specAutoDisabled?: boolean;
  /** True if flipping `enable_thinking` caused an observed slot-0 KV cache flush. */
  slot0Flushed?: boolean;
  logprobs?: TokenLogprobEntry[];
}

/**
 * Pure local-engine selection helper deciding whether `ManagedLlamaServerBackend` should serve
 * the default local brain (`"auto"` promotes `llama-server` when a verified binary and local GGUF
 * both exist, falling back cleanly to `node-llama-cpp` otherwise).
 */
export interface ManagedLlamaAutoResolution {
  useManagedLlama: boolean;
  reason: string;
  resolvedBinaryPath: string | null;
  resolvedModelPath: string | null;
}

export function resolveManagedLlamaAutoConfig(input: {
  localEngine?: "auto" | "llama-server" | "node-llama-cpp";
  managedEnabled?: boolean;
  configuredModelPath?: string;
  activeBrainModelPath?: string | null;
  configuredBinaryPath?: string;
  discoveredBinaryPath?: string | null;
  fileExists?: (path: string) => boolean;
}): ManagedLlamaAutoResolution {
  const exists = input.fileExists ?? existsSync;
  const configuredModel = (input.configuredModelPath ?? "").trim();
  const fallbackModel = (input.activeBrainModelPath ?? "").trim();
  const modelPath = configuredModel || fallbackModel || null;
  const binaryPath = (input.configuredBinaryPath ?? "").trim() || (input.discoveredBinaryPath ?? "").trim() || null;

  if (input.localEngine === "node-llama-cpp") {
    return {
      useManagedLlama: false,
      reason: "Local engine pinned to node-llama-cpp.",
      resolvedBinaryPath: binaryPath,
      resolvedModelPath: modelPath,
    };
  }

  if (input.managedEnabled === true) {
    if (!modelPath) {
      return {
        useManagedLlama: false,
        reason: "Managed llama-server enabled without a model path; falling back to node-llama-cpp.",
        resolvedBinaryPath: binaryPath,
        resolvedModelPath: null,
      };
    }
    return {
      useManagedLlama: true,
      reason: "Managed llama-server explicitly enabled in config.",
      resolvedBinaryPath: binaryPath,
      resolvedModelPath: modelPath,
    };
  }

  if (input.localEngine === undefined && input.managedEnabled === false) {
    return {
      useManagedLlama: false,
      reason: "Managed llama-server explicitly disabled in config; using built-in node-llama-cpp.",
      resolvedBinaryPath: binaryPath,
      resolvedModelPath: modelPath,
    };
  }

  // `localEngine === "auto"` or `"llama-server"`: require both a verified binary and an existing GGUF file.
  if (!binaryPath) {
    return {
      useManagedLlama: false,
      reason: "No llama-server binary found on host; using built-in node-llama-cpp.",
      resolvedBinaryPath: null,
      resolvedModelPath: modelPath,
    };
  }
  if (!modelPath || !exists(modelPath)) {
    return {
      useManagedLlama: false,
      reason: "Active local GGUF model file is not present on disk; using built-in node-llama-cpp.",
      resolvedBinaryPath: binaryPath,
      resolvedModelPath: modelPath,
    };
  }
  return {
    useManagedLlama: true,
    reason: "Promoted managed llama-server selected automatically (binary and GGUF verified).",
    resolvedBinaryPath: binaryPath,
    resolvedModelPath: modelPath,
  };
}

const VALID_KV_PRECISIONS: ReadonlySet<string> = new Set(["f16", "f8_e4m3", "q8_0", "q4_0"]);
const VALID_SPEC_MODES: ReadonlySet<string> = new Set([
  "none",
  "mtp",
  "eagle3",
  "external_draft",
  "ngram-mod",
  "ngram-map-k4v",
  "draft-simple",
  "draft-mtp,ngram-mod",
]);

/**
 * Extracts optional H2.2 KV-compression, speculative decoding (MTP/EAGLE-3), and hidden-state
 * probe fields from a config object safely across additive schema versions.
 */
export function extractExtendedManagedLlamaConfig(
  rawManagedCfg: unknown,
  rawStrictVerifiedCfg?: unknown,
): Partial<
  Pick<
    ManagedLlamaServerConfig,
    | "speculativeMode"
    | "draftModelPath"
    | "preferTurboQuant"
    | "preferExpectedAttention"
    | "asymmetricKv"
    | "kvCacheKeyPrecision"
    | "kvCacheValuePrecision"
    | "enableHiddenStateProbe"
  >
> {
  const out: Partial<
    Pick<
      ManagedLlamaServerConfig,
      | "speculativeMode"
      | "draftModelPath"
      | "preferTurboQuant"
      | "preferExpectedAttention"
      | "asymmetricKv"
      | "kvCacheKeyPrecision"
      | "kvCacheValuePrecision"
      | "enableHiddenStateProbe"
    >
  > = {};
  const rec =
    rawManagedCfg && typeof rawManagedCfg === "object" && !Array.isArray(rawManagedCfg)
      ? (rawManagedCfg as Record<string, unknown>)
      : null;
  const strictRec =
    rawStrictVerifiedCfg &&
    typeof rawStrictVerifiedCfg === "object" &&
    !Array.isArray(rawStrictVerifiedCfg)
      ? (rawStrictVerifiedCfg as Record<string, unknown>)
      : null;
  if (rec) {
    const rawSpec = typeof rec["speculativeMode"] === "string" ? rec["speculativeMode"].trim() : "";
    const normSpec = rawSpec === "draft" ? "external_draft" : rawSpec;
    if (VALID_SPEC_MODES.has(normSpec)) {
      out.speculativeMode = normSpec as SpeculativeDecodingMode;
    }
    if (typeof rec["draftModelPath"] === "string" && rec["draftModelPath"].trim()) {
      out.draftModelPath = rec["draftModelPath"].trim();
    }
    if (typeof rec["preferTurboQuant"] === "boolean") {
      out.preferTurboQuant = rec["preferTurboQuant"];
    }
    if (typeof rec["preferExpectedAttention"] === "boolean") {
      out.preferExpectedAttention = rec["preferExpectedAttention"];
    }
    if (typeof rec["asymmetricKv"] === "boolean") {
      out.asymmetricKv = rec["asymmetricKv"];
    }
    const rawK =
      typeof rec["kvCacheKeyPrecision"] === "string" ? rec["kvCacheKeyPrecision"].trim() : "";
    if (VALID_KV_PRECISIONS.has(rawK)) {
      out.kvCacheKeyPrecision = rawK as LlamaCliKvPrecision;
    }
    const rawV =
      typeof rec["kvCacheValuePrecision"] === "string" ? rec["kvCacheValuePrecision"].trim() : "";
    if (VALID_KV_PRECISIONS.has(rawV)) {
      out.kvCacheValuePrecision = rawV as LlamaCliKvPrecision;
    }
  }
  const probeFlag =
    rec?.["enableHiddenStateProbe"] === true || strictRec?.["enableHiddenStateProbe"] === true;
  if (probeFlag || rec?.["enableHiddenStateProbe"] === false) {
    out.enableHiddenStateProbe = probeFlag;
  }
  return out;
}

interface WireMessage extends WireContextMessage {
  content: string | OpenAiMultimodalContentPart[] | null;
}

function prependNoThinkRecoveryInstruction(messages: readonly WireMessage[]): WireMessage[] {
  const hint =
    "/no_think\nAnswer directly with visible text (no <think> or reasoning-only output).";
  if (messages[0]?.role === "system" && typeof messages[0].content === "string") {
    const existing = messages[0].content;
    const nextSystem = existing.includes("/no_think")
      ? `${existing}\n\nAnswer directly with visible text (no <think> or reasoning-only output).`
      : `${hint}\n\n${existing}`;
    return [{ ...messages[0], content: nextSystem }, ...messages.slice(1)];
  }
  return [{ role: "system", content: hint }, ...messages];
}

function historyToWireMessages(
  systemPrompt: string,
  history: readonly ChatHistoryItem[],
  nameMap?: OpenAiToolNameMap,
): WireMessage[] {
  const wire: WireMessage[] = [];
  if (systemPrompt.trim()) {
    wire.push({ role: "system", content: systemPrompt });
  }
  let callCounter = 0;
  for (const item of history) {
    if (item.type === "system") continue;
    if (item.type === "user") {
      const prev = wire.at(-1);
      if (prev && prev.role === "user" && typeof prev.content === "string") {
        prev.content = prev.content ? `${prev.content}\n\n${item.text}` : item.text;
      } else {
        wire.push({ role: "user", content: item.text });
      }
      continue;
    }
    if (item.type === "model") {
      const textParts: string[] = [];
      const toolCalls: NonNullable<WireMessage["tool_calls"]> = [];
      const toolResults: WireMessage[] = [];
      for (const part of item.response) {
        if (typeof part === "string") {
          const cleanPart = stripFoldedBranchMarkup(part);
          if (cleanPart.length > 0) textParts.push(cleanPart);
        } else if (part.type === "functionCall") {
          callCounter += 1;
          const callId = `hist_call_${callCounter}`;
          const wireName = nameMap?.realToWire.get(part.name) ?? part.name;
          toolCalls.push({
            id: callId,
            type: "function",
            function: {
              name: wireName,
              arguments: JSON.stringify(part.params ?? {}),
            },
          });
          toolResults.push({
            role: "tool",
            tool_call_id: callId,
            content:
              typeof part.result === "string"
                ? part.result
                : JSON.stringify(part.result ?? ""),
          });
        }
      }
      if (toolCalls.length > 0) {
        wire.push({
          role: "assistant",
          content: textParts.join("") || null,
          tool_calls: toolCalls,
        });
        wire.push(...toolResults);
      } else if (textParts.length > 0) {
        wire.push({ role: "assistant", content: textParts.join("") });
      }
    }
  }
  return wire;
}

interface RunningConnection {
  baseUrl: string;
  port: number;
  apiKey: string;
  modelPath: string;
  modelId: string;
  contextSize: number;
  unifiedVision: boolean;
  supportsAudioInput: boolean;
  parallelSlots: number;
  kvUnified: boolean;
  jinjaEnabled: boolean;
  reasoningBudget: number | null;
  modelSupportsThinking: boolean;
  supportsReasoningBudget: boolean;
  supportsSlotSavePath: boolean;
  supportsCtxCheckpoints: boolean;
  ctxCheckpoints: number | null;
  activeSpecType: string;
  staticBasePrefixCacheActive: boolean;
  staticBasePrefixFileName: string | null;
  staticSlotCacheDir: string | null;
}

interface ParsedServerStepTimings {
  cacheN: number | null;
  promptN: number | null;
  promptMs: number | null;
  predictedN: number | null;
  predictedMs: number | null;
  predictedPerSecond: number | null;
  draftN: number | null;
  draftNAccepted: number | null;
}

function parseServerStepTimings(
  payload: Record<string, unknown>,
  prev?: ParsedServerStepTimings | null,
): ParsedServerStepTimings | null {
  const timings =
    typeof payload["timings"] === "object" && payload["timings"] !== null
      ? (payload["timings"] as Record<string, unknown>)
      : null;
  const usage =
    typeof payload["usage"] === "object" && payload["usage"] !== null
      ? (payload["usage"] as Record<string, unknown>)
      : null;
  if (!timings && !usage) return prev ?? null;

  const numOrNull = (val: unknown, fallback: number | null): number | null =>
    typeof val === "number" && Number.isFinite(val) && val >= 0 ? val : fallback;
  const intOrNull = (val: unknown, fallback: number | null): number | null =>
    typeof val === "number" && Number.isFinite(val) && val >= 0 ? Math.trunc(val) : fallback;

  let cacheN = intOrNull(timings?.["cache_n"], prev?.cacheN ?? null);
  let promptN = intOrNull(timings?.["prompt_n"], prev?.promptN ?? null);
  const promptMs = numOrNull(timings?.["prompt_ms"], prev?.promptMs ?? null);
  let predictedN = intOrNull(timings?.["predicted_n"], prev?.predictedN ?? null);
  const predictedMs = numOrNull(timings?.["predicted_ms"], prev?.predictedMs ?? null);
  const predictedPerSecond = numOrNull(
    timings?.["predicted_per_second"],
    prev?.predictedPerSecond ?? null,
  );
  const draftN = intOrNull(timings?.["draft_n"], prev?.draftN ?? null);
  const draftNAccepted = intOrNull(timings?.["draft_n_accepted"], prev?.draftNAccepted ?? null);

  if (usage) {
    const details =
      typeof usage["prompt_tokens_details"] === "object" && usage["prompt_tokens_details"] !== null
        ? (usage["prompt_tokens_details"] as Record<string, unknown>)
        : null;
    if (cacheN === null) {
      cacheN = intOrNull(details?.["cached_tokens"], null);
    }
    const usagePrompt = intOrNull(usage["prompt_tokens"], null);
    if (promptN === null && usagePrompt !== null) {
      promptN = cacheN !== null ? Math.max(0, usagePrompt - cacheN) : usagePrompt;
    }
    if (predictedN === null) {
      predictedN = intOrNull(usage["completion_tokens"], null);
    }
  }

  return {
    cacheN,
    promptN,
    promptMs,
    predictedN,
    predictedMs,
    predictedPerSecond,
    draftN,
    draftNAccepted,
  };
}

export interface ManagedLlamaSessionPromptOptions extends ChatSessionPromptOptions {
  /** Adaptive TTC tier assigned for this turn (`no_think | short_think | deep_verify`). */
  ttcTier?: TtcTier;
  /** Optional preferred `llama-server` slot ID (`0` chat prefix; `1` isolated thinking/verifier). */
  preferredSlotId?: 0 | 1;
  /** Optional RAM-only `libmtmd` audio clip (never persisted to disk or retained in history). */
  omniAudio?: OmniAudioTransportEnvelope | null;
  /** Optional PNG image buffer sent alongside text/audio on the same multimodal turn. */
  imagePng?: Buffer | null;
  /** Explicit Hands-Off override blocking `libmtmd` audio transport fail-closed. */
  handsOff?: boolean;
  /** Callback invoked with frozen WhisperInject `AudioTaintContext` when `omniAudio` runs. */
  onAudioTaint?: (taint: AudioTaintContext) => void;
  /** Opt-in token logprob capture (`logprobs: true`, strictly OFF by default for 0 overhead). */
  logprobs?: boolean;
  /** Number of top token logprobs (`1..20`, default `10`) when `logprobs === true`. */
  topLogprobs?: number;
  /** Optional 32K pre-rot Context Folding ceiling override in tokens (default `32_768`). */
  preRotCeilingTokens?: number;
  /**
   * Opt-in Manus monotonic append-only tool table mode (retains previously seen session tools for
   * decode-time GBNF/logit masking). Defaults to `false` (still deterministically orders offered tools).
   */
  monotonicToolPrefix?: boolean;
  /**
   * Opt-in wrap-up KV prefix preservation (`tool_choice: "none"` with preserved `tools`).
   * Defaults to `false` (tools omitted on wrap-up for maximum compatibility).
   */
  preserveToolsOnWrapUp?: boolean;
  /** Telemetry hook invoked per step (context-fit stats + optional logprobs for conformal/probe hooks). */
  onStepTelemetry?: (telemetry: ManagedLlamaStepTelemetry) => void;
  /**
   * Called with each `prompt_progress` report while the server reads a step's request: on a
   * processor-only server her first request takes a minute or more to read.
   */
  onPromptProgress?: (progress: PromptReadProgress) => void;
}

export interface ManagedLlamaMultimodalRequest {
  text?: string;
  systemPrompt?: string;
  imagePng?: Buffer | null;
  imageMimeType?: "image/png" | "image/jpeg" | "image/webp";
  omniAudio?: OmniAudioTransportEnvelope | null;
  handsOff?: boolean;
  onAudioTaint?: (taint: AudioTaintContext) => void;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  dataClassification?: DataClassification;
}

class ManagedLlamaChatSession implements ChatSessionLike {
  readonly supportsWordLogitBias = true;
  private readonly backend: ManagedLlamaServerBackend;
  private readonly modelId: string;
  private systemPrompt: string;
  private history: ChatHistoryItem[] = [];
  private learnedContextTokens: number | null = null;
  private readonly kvPrefixStabilizer = new SessionKvPrefixStabilizer<OpenAiToolSpec>();
  private readonly foldTracker = new ContextFoldTracker({
    preRotCeilingTokens: DEFAULT_PRE_ROT_CONTEXT_TOKENS,
  });

  constructor(backend: ManagedLlamaServerBackend, modelId: string, systemPrompt: string) {
    this.backend = backend;
    this.modelId = modelId;
    this.systemPrompt = systemPrompt;
  }

  getKvPrefixMetrics(): KvPrefixMetrics {
    return this.kvPrefixStabilizer.getMetrics();
  }

  getContextFoldStats(): ContextFoldStats {
    return this.foldTracker.getStats();
  }

  getLoopbackProbeClientConfig(): { baseUrl: string; fetchImpl: typeof fetch } | null {
    return this.backend.createLoopbackProbeClientConfig();
  }

  /** Runs a stateless Tier-2 (`deep_verify`) candidate check strictly on `id_slot: 1` (never touches slot-0 KV). */
  async verifyCandidateStateless(input: {
    userPrompt: string;
    candidateReply: string;
    toolSummaries?: readonly string[];
    signal?: AbortSignal;
  }): Promise<{ pass: boolean; score: number; issue: string; slotId: number; ms: number }> {
    return this.backend.runStatelessVerifier({
      ...input,
      modelId: this.modelId,
    });
  }

  getChatHistory(): ChatHistoryItem[] {
    return [{ type: "system", text: this.systemPrompt }, ...this.history];
  }

  setChatHistory(items: ChatHistoryItem[]): void {
    const sys = items.find((item) => item.type === "system");
    if (sys && sys.type === "system" && typeof sys.text === "string") {
      this.systemPrompt = sys.text;
    }
    this.history = items.filter((item) => item.type !== "system");
    this.kvPrefixStabilizer.reset();
  }

  async prompt(text: string, options: ManagedLlamaSessionPromptOptions = {}): Promise<string> {
    const conn = await this.backend.ensureStarted(options.signal);
    const userItem: ChatHistoryItem = { type: "user", text };
    const knownToolNames = new Set<string>(Object.keys(options.functions ?? {}));
    for (const item of this.history) {
      if (item.type !== "model") continue;
      for (const part of item.response) {
        if (typeof part === "object" && part.type === "functionCall") {
          knownToolNames.add(part.name);
        }
      }
    }
    const nameMap = buildOpenAiToolNameMap(knownToolNames);
    const wire = historyToWireMessages(this.systemPrompt, [...this.history, userItem], nameMap);
    let ephemeralMultimodalParts: OpenAiMultimodalContentPart[] | null = null;
    let ephemeralAudioPayload: OmniAudioInputPayload | null = null;
    if (options.omniAudio || options.imagePng) {
      const effectiveHandsOff = this.backend.isEffectiveHandsOff(options.handsOff);
      const prepared = prepareMultimodalUserContent({
        text,
        imagePngBase64: options.imagePng ? options.imagePng.toString("base64") : null,
        omniAudio: options.omniAudio ?? null,
        handsOff: effectiveHandsOff,
        supportsAudioInput: conn.supportsAudioInput,
        supportsVision: conn.unifiedVision,
      });
      ephemeralMultimodalParts = prepared.parts;
      ephemeralAudioPayload = prepared.audioPayload;
      if (prepared.audioTaint) {
        options.onAudioTaint?.(prepared.audioTaint);
      }
      const lastMsg = wire[wire.length - 1];
      if (lastMsg && lastMsg.role === "user") {
        lastMsg.content = ephemeralMultimodalParts;
      }
    }
    const tools = convertFunctionsToOpenAiTools(options.functions, nameMap);
    const modelResponseParts: Extract<ChatHistoryItem, { type: "model" }>["response"] = [];
    let finalAssistantText = "";
    let completedNormally = false;
    let skipHistoryOnFoldFallback = false;

    const appendUserNoteMerging = (
      source: readonly WireMessage[],
      note: string,
    ): WireMessage[] => {
      const copy = source.map((m) => ({ ...m }));
      const last = copy.at(-1);
      if (last && last.role === "user") {
        if (typeof last.content === "string") {
          last.content = last.content ? `${last.content}\n\n${note}` : note;
        } else if (Array.isArray(last.content)) {
          last.content = [...last.content, { type: "text", text: `\n\n${note}` }];
        } else {
          last.content = note;
        }
      } else {
        copy.push({ role: "user", content: note });
      }
      return copy;
    };

    const buildFoldEchoRecoveryWire = (source: readonly WireMessage[]): WireMessage[] => {
      const copy = source.map((m) => ({ ...m }));
      const first = copy[0];
      if (first && first.role === "system" && typeof first.content === "string") {
        if (!first.content.includes(FOLDED_BRANCH_ECHO_RECOVERY_NUDGE)) {
          first.content = first.content
            ? `${first.content}\n\n${FOLDED_BRANCH_ECHO_RECOVERY_NUDGE}`
            : FOLDED_BRANCH_ECHO_RECOVERY_NUDGE;
        }
      } else {
        copy.unshift({ role: "system", content: FOLDED_BRANCH_ECHO_RECOVERY_NUDGE });
      }
      return appendUserNoteMerging(copy, FOLDED_BRANCH_ECHO_RECOVERY_NUDGE);
    };

    const runLoop = async (): Promise<void> => {
      const loopResult = await runSharedToolLoop({
        functions: options.functions,
        maxToolSteps: options.maxToolSteps,
        maxParallelFunctionCalls: options.maxParallelFunctionCalls,
        maxTokens: options.maxTokens,
        signal: options.signal,
        ...(options.turnTimeBudget
          ? {
              shouldWrapUp: () => options.turnTimeBudget?.shouldWrapUp() === true,
              ...(options.turnTimeBudget.wrapUpPrompt
                ? { wrapUpPrompt: () => options.turnTimeBudget?.wrapUpPrompt?.() }
                : {}),
            }
          : {}),
        onTextChunk: options.onTextChunk,
        modelResponseParts,
        resolveToolName: (wireName) => nameMap.wireToReal.get(wireName) ?? wireName,
        executeStep: async (req) => {
          if (options.beforeModelStep) {
            const firstContent = wire[0]?.role === "system" ? wire[0].content : this.systemPrompt;
            const currentSystem =
              typeof firstContent === "string" ? firstContent : this.systemPrompt;
            const hookRes = await options.beforeModelStep({
              step: req.step,
              kind: "prompt",
              provider: "local-llama",
              locality: "local-loopback",
              host: `${LOOPBACK_LLAMA_HOST}:${conn.port}`,
              systemPrompt: currentSystem,
              messages: wire,
            });
            if (hookRes?.systemPrompt !== undefined) {
              if (wire[0]?.role === "system") wire[0].content = hookRes.systemPrompt;
              else if (hookRes.systemPrompt.trim()) {
                wire.unshift({ role: "system", content: hookRes.systemPrompt });
              }
            }
            if (hookRes?.userTurnTail && hookRes.userTurnTail.trim()) {
              const tailNote = hookRes.userTurnTail.trim();
              const lastMsg = wire.at(-1);
              if (lastMsg && lastMsg.role === "user") {
                if (typeof lastMsg.content === "string") {
                  if (!lastMsg.content.includes(tailNote)) {
                    lastMsg.content = lastMsg.content ? `${lastMsg.content}\n\n${tailNote}` : tailNote;
                  }
                } else if (Array.isArray(lastMsg.content)) {
                  lastMsg.content = [...lastMsg.content, { type: "text", text: `\n\n${tailNote}` }];
                } else {
                  lastMsg.content = tailNote;
                }
              } else if (lastMsg && lastMsg.role === "tool") {
                // Append inside the trailing tool response so messages[0] stays byte-identical
                // without injecting a synthetic `role: "user"` turn mid-tool-cycle.
                if (typeof lastMsg.content === "string") {
                  if (!lastMsg.content.includes(tailNote)) {
                    lastMsg.content = lastMsg.content ? `${lastMsg.content}\n\n${tailNote}` : tailNote;
                  }
                } else {
                  lastMsg.content = tailNote;
                }
              } else {
                wire.push({ role: "user", content: tailNote });
              }
            }
            if (hookRes?.scrubText) {
              for (const msg of wire) {
                if (typeof msg.content === "string") {
                  msg.content = hookRes.scrubText(msg.content);
                } else if (Array.isArray(msg.content)) {
                  for (const part of msg.content) {
                    if (part.type === "text") {
                      part.text = hookRes.scrubText(part.text);
                    }
                  }
                }
                if (typeof msg.reasoning_content === "string") {
                  msg.reasoning_content = hookRes.scrubText(msg.reasoning_content);
                }
                if (Array.isArray(msg.tool_calls)) {
                  for (const tc of msg.tool_calls) {
                    if (typeof tc.function?.arguments === "string") {
                      tc.function.arguments = scrubSerializedJsonArguments(
                        tc.function.arguments,
                        hookRes.scrubText,
                      );
                    }
                  }
                }
              }
            }
          }

          const stepOptions: ManagedLlamaSessionPromptOptions =
            req.maxTokens !== undefined ? { ...options, maxTokens: req.maxTokens } : options;
          const rawActiveTools = req.allowTools ? tools : [];
          const requestedMaxTokens = stepOptions.maxTokens ?? 4096;

          const resolveContextBudget = (): number =>
            this.learnedContextTokens ?? Math.max(2_048, conn.contextSize);

          const buildFittedStep = (
            sourceMessages: readonly WireMessage[],
            activeToolsForStep: readonly OpenAiToolSpec[],
            shrinkRatio: number,
          ): {
            messages: WireMessage[];
            trimmed: boolean;
            droppedTurns: number;
            estimatedTokens: number;
            effectiveMaxTokens: number;
            knownCtx: number;
            folded: boolean;
            foldTokensSaved: number;
          } => {
            const knownCtx = resolveContextBudget();
            const reserveOut = Math.min(
              requestedMaxTokens,
              Math.max(1_024, Math.floor(knownCtx * 0.15)),
            );
            const targetInput = Math.max(
              1_024,
              Math.floor(knownCtx * shrinkRatio) - reserveOut,
            );
            const fit = fitWireMessagesToContext(sourceMessages, activeToolsForStep, targetInput, {
              preRotCeilingTokens:
                stepOptions.preRotCeilingTokens ?? DEFAULT_PRE_ROT_CONTEXT_TOKENS,
              enableContextFolding: true,
            });
            const headroom = Math.max(512, knownCtx - fit.estimatedTokens - 256);
            const effectiveMaxTokens = Math.max(512, Math.min(requestedMaxTokens, Math.floor(headroom)));
            return {
              messages: fit.messages,
              trimmed: fit.trimmed,
              droppedTurns: fit.droppedTurns,
              estimatedTokens: fit.estimatedTokens,
              effectiveMaxTokens,
              knownCtx,
              folded: fit.folded === true,
              foldTokensSaved: fit.foldTokensSaved ?? 0,
            };
          };

          let attemptSource: readonly WireMessage[] = req.foldedBranchEchoRecovery
            ? buildFoldEchoRecoveryWire(wire)
            : wire;
          let contextRetries = 0;
          let parseRetries = 0;
          let shrinkRatio = 0.95;
          let stepRes: SharedModelStepResult;
          for (;;) {
            const stabilized = this.kvPrefixStabilizer.stabilize({
              messages: attemptSource,
              tools: rawActiveTools,
              allowTools: req.allowTools,
              monotonicAppendOnly: stepOptions.monotonicToolPrefix === true,
              preserveToolsOnWrapUp: stepOptions.preserveToolsOnWrapUp === true,
            });
            const fitted = buildFittedStep(stabilized.messages, stabilized.tools, shrinkRatio);
            const effectiveMaxTokens =
              parseRetries > 0
                ? Math.max(fitted.effectiveMaxTokens, Math.min(4096, Math.max(512, fitted.knownCtx - fitted.estimatedTokens - 256)))
                : fitted.effectiveMaxTokens;
            try {
              const stepCapture: TokenLogprobEntry[] = [];
              const stepMetrics: {
                slotId: number;
                enableThinking: boolean;
                ttftMs: number | null;
                timings: ParsedServerStepTimings | null;
                specType: string;
                specAcceptanceRate: number | null;
                specAutoDisabled: boolean;
                slot0Flushed: boolean;
              } = {
                slotId: CHAT_SLOT_ID,
                enableThinking: false,
                ttftMs: null,
                timings: null,
                specType: conn.activeSpecType,
                specAcceptanceRate: null,
                specAutoDisabled: false,
                slot0Flushed: false,
              };
              stepRes = await this.backend.runChatStep(conn, {
                model: this.modelId || conn.modelId,
                messages: fitted.messages,
                tools: stabilized.tools,
                toolChoice: stabilized.toolChoice,
                options: { ...stepOptions, maxTokens: effectiveMaxTokens },
                nameMap,
                forceDisableThinking: req.disableThinkingForRecovery,
                isRecoveryRetry: req.disableThinkingForRecovery,
                captureLogprobs: stepOptions.logprobs === true ? stepCapture : undefined,
                captureStepMetrics: stepMetrics,
              });
              const srvCacheN = stepMetrics.timings?.cacheN ?? null;
              const srvPromptN = stepMetrics.timings?.promptN ?? null;
              const srvReuseRatio =
                srvCacheN !== null && srvPromptN !== null && srvCacheN + srvPromptN > 0
                  ? Number((srvCacheN / (srvCacheN + srvPromptN)).toFixed(4))
                  : stabilized.stepReuseRatio;
              const thoughtChars = stepRes.reasoning?.length ?? 0;
              const thoughtTokensEmitted =
                stepMetrics.enableThinking && thoughtChars > 0
                  ? Math.max(1, Math.ceil(thoughtChars / 4))
                  : 0;
              stepOptions.onStepTelemetry?.({
                step: req.step,
                estimatedInputTokens: fitted.estimatedTokens,
                contextSize: fitted.knownCtx,
                contextTrimmed: fitted.trimmed,
                droppedTurns: fitted.droppedTurns,
                ...(fitted.folded
                  ? { contextFolded: true, contextFoldTokensSaved: fitted.foldTokensSaved }
                  : {}),
                kvPrefixFingerprint: stabilized.prefixFingerprint,
                kvStaticPrefixHit: stabilized.staticPrefixHit,
                kvStepReuseRatio: stabilized.stepReuseRatio,
                slotId: stepMetrics.slotId,
                ...(stepOptions.ttcTier ? { ttcTier: stepOptions.ttcTier } : {}),
                enableThinking: stepMetrics.enableThinking,
                thoughtTokensEmitted,
                cacheN: srvCacheN,
                promptN: srvPromptN,
                promptMs: stepMetrics.timings?.promptMs ?? null,
                predictedN: stepMetrics.timings?.predictedN ?? null,
                predictedPerSecond: stepMetrics.timings?.predictedPerSecond ?? null,
                kvReuseRatio: srvReuseRatio,
                ttftMs: stepMetrics.ttftMs,
                specType: stepMetrics.specType,
                specAcceptanceRate: stepMetrics.specAcceptanceRate,
                specAutoDisabled: stepMetrics.specAutoDisabled,
                slot0Flushed: stepMetrics.slot0Flushed,
                ...(stepOptions.logprobs === true ? { logprobs: stepCapture } : {}),
              });
              break;
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (options.signal?.aborted) throw err;

              if (isWireContextOverflowError(err) && contextRetries < 3) {
                contextRetries += 1;
                const reported = parseReportedContextLimit(err);
                if (reported !== null) {
                  this.learnedContextTokens = reported;
                }
                shrinkRatio = Math.max(0.32, 0.7 - contextRetries * 0.14);
                continue;
              }

              const isToolParseHttp500 =
                /returned HTTP 500/i.test(msg) &&
                /failed to parse tool call|json\.exception\.parse_error/i.test(msg);
              if (isToolParseHttp500 && parseRetries < 2) {
                parseRetries += 1;
                attemptSource = appendUserNoteMerging(
                  wire,
                  "Your previous tool call failed JSON parsing (likely truncated or invalid escaping). Split large files into smaller sequential writes or emit a compact valid tool call, or reply in plain text.",
                );
                continue;
              }

              throw err;
            }
          }
          // Drop RAM-only audio payload after the initial turn step so follow-up tool steps never re-send it.
          if (ephemeralMultimodalParts) {
            scrubMultimodalAudioParts(ephemeralMultimodalParts);
            ephemeralMultimodalParts = null;
            for (const msg of wire) {
              if (Array.isArray(msg.content)) {
                msg.content = text;
              }
            }
          }
          return stepRes;
        },
        appendToolTurn: (stepRes, executions) => {
          wire.push({
            role: "assistant",
            content: stepRes.text || null,
            ...(stepRes.reasoning ? { reasoning_content: stepRes.reasoning } : {}),
            tool_calls: stepRes.toolCalls.map((call) => ({
              id: call.id,
              type: "function",
              function: { name: call.wireName, arguments: call.argumentsJson ?? "{}" },
            })),
          });
          for (const exec of executions) {
            wire.push({ role: "tool", tool_call_id: exec.call.id, content: exec.resultText });
          }
        },
        appendWrapUpPrompt: (wrapUpPrompt) => {
          const last = wire.at(-1);
          if (last && last.role === "user") {
            if (typeof last.content === "string") {
              last.content = last.content ? `${last.content}\n\n${wrapUpPrompt}` : wrapUpPrompt;
            } else if (Array.isArray(last.content)) {
              last.content = [...last.content, { type: "text", text: `\n\n${wrapUpPrompt}` }];
            } else {
              last.content = wrapUpPrompt;
            }
          } else {
            wire.push({ role: "user", content: wrapUpPrompt });
          }
        },
        contextFolding: {
          tracker: this.foldTracker,
          preRotCeilingTokens: options.preRotCeilingTokens ?? DEFAULT_PRE_ROT_CONTEXT_TOKENS,
          contextLimitTokens: this.learnedContextTokens ?? Math.max(2_048, conn.contextSize),
          estimateActiveTokens: () => estimateWireTokens(wire, tools),
          foldWireContext: () => {
            const folded = foldWireSubTrajectories(wire, {
              preRotCeilingTokens: options.preRotCeilingTokens ?? DEFAULT_PRE_ROT_CONTEXT_TOKENS,
              maxInputTokens: this.learnedContextTokens ?? Math.max(2_048, conn.contextSize),
              tools,
            });
            if (folded.folded) {
              wire.splice(0, wire.length, ...folded.messages);
              this.foldTracker.recordExternalFold(folded);
            }
            return {
              folded: folded.folded,
              tokensSaved: folded.tokensSaved,
              branchesFolded: folded.branchesFolded,
            };
          },
        },
      });
      finalAssistantText = loopResult.text;
      completedNormally = true;
      skipHistoryOnFoldFallback =
        loopResult.foldedEchoFallbackUsed === true && modelResponseParts.length === 0;
    };

    this.backend.beginActiveTurn("chat");
    try {
      if (ephemeralAudioPayload) {
        await withScrubbedOmniAudioPayload(ephemeralAudioPayload, () => runLoop());
      } else {
        await runLoop();
      }
    } finally {
      // Clear RAM-only audio references immediately even when the turn throws or aborts.
      ephemeralAudioPayload?.scrub();
      if (ephemeralMultimodalParts) {
        scrubMultimodalAudioParts(ephemeralMultimodalParts);
        ephemeralMultimodalParts.length = 0;
      }
      if ((completedNormally && !skipHistoryOnFoldFallback) || modelResponseParts.length > 0) {
        this.history.push(userItem, { type: "model", response: modelResponseParts });
      }
      this.backend.endActiveTurn("chat");
    }

    return finalAssistantText;
  }

  async decide(
    checkSpec: unknown,
    extra?: {
      functions?: ChatSessionPromptOptions["functions"];
      signal?: AbortSignal;
      beforeModelStep?: ChatSessionPromptOptions["beforeModelStep"];
    },
  ): Promise<{ claimed: { value: number } }> {
    const lastModel = [...this.history].reverse().find((item) => item.type === "model");
    const lastReply =
      lastModel && lastModel.type === "model"
        ? lastModel.response
            .filter((part): part is string => typeof part === "string")
            .join("")
            .trim()
        : "";
    if (!lastReply) return { claimed: { value: 0 } };

    const conn = await this.backend.ensureStarted(extra?.signal);
    const specRoot =
      typeof checkSpec === "object" && checkSpec !== null
        ? (checkSpec as Record<string, unknown>)
        : {};
    const claimedSpec =
      typeof specRoot["claimed"] === "object" && specRoot["claimed"] !== null
        ? (specRoot["claimed"] as Record<string, unknown>)
        : {};
    const instruction =
      typeof claimedSpec["instruction"] === "string"
        ? claimedSpec["instruction"]
        : "Does the assistant's most recent reply claim that an action was carried out or started?";
    const criteria =
      typeof claimedSpec["criteria"] === "object" && claimedSpec["criteria"] !== null
        ? (claimedSpec["criteria"] as Record<string, unknown>)
        : {};
    const trueRule = typeof criteria["true"] === "string" ? criteria["true"] : "Claimed an action.";
    const falseRule =
      typeof criteria["false"] === "string" ? criteria["false"] : "Only talked, asked, or declined.";

    const systemMsg = {
      role: "system" as const,
      content:
        "/no_think\nYou are a strict binary verifier. Reply ONLY with a single JSON object " +
        '{"claimed": <number between 0.0 and 1.0>} and nothing else. ' +
        `1.0 means: ${trueRule}. 0.0 means: ${falseRule}.`,
    };
    const userMsg = {
      role: "user" as const,
      content: `${instruction}\n\nAssistant's most recent reply:\n${lastReply.slice(0, 6000)}`,
    };
    const messages = [systemMsg, userMsg];

    if (extra?.beforeModelStep) {
      const hookRes = await extra.beforeModelStep({
        step: 0,
        kind: "decide",
        provider: "local-llama",
        locality: "local-loopback",
        host: `${LOOPBACK_LLAMA_HOST}:${conn.port}`,
        systemPrompt: systemMsg.content,
        messages,
      });
      if (hookRes?.systemPrompt !== undefined) systemMsg.content = hookRes.systemPrompt;
      if (hookRes?.scrubText) {
        systemMsg.content = hookRes.scrubText(systemMsg.content);
        userMsg.content = hookRes.scrubText(userMsg.content);
      }
    }

    // Pin stateless claim verification to slot 1 (`cache_prompt: false`) so it never evicts slot 0 chat KV/DeltaNet state.
    const statelessSlot = conn.parallelSlots >= 2 ? STATELESS_SLOT_ID : CHAT_SLOT_ID;
    this.backend.beginActiveTurn("stateless");
    try {
      const res = await this.backend.postChatCompletion(
        conn,
        {
          model: this.modelId || conn.modelId,
          messages,
          temperature: 0,
          max_tokens: 1024,
          stream: false,
        },
        extra?.signal,
        "application/json",
        {
          enableThinking: false,
          slotId: statelessSlot,
          cachePrompt: false,
        },
      );
      const data = (await res.json()) as { choices?: { message?: { content?: string | null } }[] };
      const raw = (data.choices?.[0]?.message?.content ?? "").trim();
      const score = parseClaimDecisionScore(raw);
      if (score === null) {
        throw new Error(`Could not parse claim-check decision from managed llama-server: "${raw.slice(0, 80)}"`);
      }
      return { claimed: { value: score } };
    } finally {
      this.backend.endActiveTurn("stateless");
    }
  }

  dispose(): void {
    // Session is lightweight; process lifetime is owned by ManagedLlamaServerBackend.
  }
}

export class ManagedLlamaServerBackend implements ProviderAdapter, VisionDescriber {
  readonly id = "local-llama" as const;
  readonly locality = "local-loopback" as const;

  private readonly opts: ManagedLlamaServerBackendOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly spawnImpl: ManagedLlamaSpawnFn;
  private readonly portAllocator: () => Promise<number>;
  private readonly now: () => number;

  private child: ChildProcess | null = null;
  private conn: RunningConnection | null = null;
  private runningKey: string | null = null;
  private runningGpuLayers = "99";
  private runningMtpEnabled = false;
  private runningCpuMoeLayers: number | null = null;
  private runningParallelSlots = 2;
  private runningKvUnified = false;
  private runningJinjaEnabled = false;
  private runningReasoningBudget: number | null = null;
  private runningSupportsAudioInput = false;
  private runningStaticBasePrefixCacheActive = false;
  private runningStaticBasePrefixFileName: string | null = null;
  private runningAsymmetricKvActive = false;
  private runningLoraPath: string | null = null;
  private runningLoraIncompatibleReason: string | null = null;
  private runningTurboQuantActive = false;
  private runningExpectedAttentionActive = false;
  private runningEagle3Enabled = false;
  private runningHiddenStateProbeEnabled = false;
  private runningRpcEndpoints: string[] = [];
  private lastStaticSlotCacheDir: string | null = null;
  private lastStaticSlotModelPath: string | null = null;
  private lastCapabilities: LlamaServerCapabilities | null = null;
  private supportsChatTemplateKwargs = true;
  private starting: Promise<RunningConnection> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private deferredYieldTimer: NodeJS.Timeout | null = null;
  private idleUnloadOverrideMs: number | null = null;
  private activeTurns = 0;
  private activeTurnWaiters: (() => void)[] = [];
  private lastChatTurnEndedAtMs = 0;
  private lastYieldAtMs = 0;
  private readonly tokenBiasCache = new Map<string, Record<string, number>>();
  private readonly hostRamKvTierManager: HostRamKvTierManager;
  private slot0FlushGuard: Slot0ThinkingFlushGuard;
  private specAcceptanceTracker = new SpeculativeAcceptanceTracker({ specType: "none" });
  private runningActiveSpecType = "none";
  private runningBaseKey: string | null = null;
  private specAutoDisabledBaseKey: string | null = null;
  private lastError: string | null = null;
  private disposeGeneration = 0;

  constructor(options: ManagedLlamaServerBackendOptions) {
    this.opts = options;
    this.fetchImpl = sameOriginRedirectsOnly(options.fetchImpl ?? fetch);
    this.spawnImpl =
      options.spawnImpl ??
      ((command, args, spawnOpts) => spawn(command, [...args], spawnOpts));
    this.portAllocator = options.allocatePort ?? allocateLoopbackPort;
    this.now = options.now ?? (() => Date.now());
    this.hostRamKvTierManager =
      options.hostRamKvTierManager ?? new HostRamKvTierManager({ now: this.now });
    const initialCfg =
      typeof options.config === "function" ? options.config() : options.config;
    this.slot0FlushGuard = new Slot0ThinkingFlushGuard(initialCfg.thinkingSlotPolicy ?? "auto");
  }

  /** Returns live slot-0 thinking-flip KV flush guard status. */
  getSlot0FlushGuardSnapshot(): Slot0FlushGuardSnapshot {
    return this.slot0FlushGuard.snapshot();
  }

  /** Returns live speculative-decoding acceptance-rate monitor snapshot. */
  getSpeculativeAcceptanceSnapshot(): SpeculativeAcceptanceSnapshot {
    return this.specAcceptanceTracker.getSnapshot();
  }

  /** Returns the Phase v5.3 `LMCache`/DSA/PLE Host-RAM KV Tier Manager attached to this backend. */
  getHostRamKvTierManager(): HostRamKvTierManager {
    return this.hostRamKvTierManager;
  }

  /** Immediately zeroizes and evicts all VRAM + Host-RAM KV pages for `compartmentId` and bumps its epoch. */
  evictCompartmentKvCache(
    compartmentId: string,
    reason = "backend_compartment_evict",
  ): HostRamKvCompartmentEvictionReceipt {
    return this.hostRamKvTierManager.evictCompartment(compartmentId, reason);
  }

  /** Returns current VRAM/Host-RAM KV tiering telemetry and cap utilization stats. */
  hostRamKvTierStats(): HostRamKvTierStats {
    return this.hostRamKvTierManager.stats();
  }

  /** Resolves the combined `kvCompression.ts` + VRAM-tier Host-RAM KV budget plan for `vramGb`. */
  resolveHostRamKvTierBudget(vramGb: number, contextSize?: number) {
    const cfg = this.currentConfig();
    return resolveVramTierBudget({
      vramGb,
      contextSize: contextSize ?? cfg.contextSize,
      flashAttention: cfg.flashAttention,
    });
  }

  /** Dynamically updates the idle unload timeout in ms (`0` keeps the server warm). */
  setIdleUnloadMs(ms: number): void {
    this.idleUnloadOverrideMs = Number.isFinite(ms) && ms >= 0 ? Math.trunc(ms) : 0;
    if (this.child && this.activeTurns === 0) {
      this.scheduleIdleUnload();
    } else if (this.idleUnloadOverrideMs === 0) {
      this.clearIdleTimer();
    }
  }

  /** Marks an active request in-flight so idle unload & `yieldGpu()` drain cleanly without cutting off a turn. */
  beginActiveTurn(kind: "chat" | "stateless" = "chat"): void {
    this.activeTurns += 1;
    this.clearIdleTimer();
    if (kind === "chat") {
      this.clearDeferredYieldTimer();
    }
  }

  /** Completes an in-flight turn, wakes any draining `yieldGpu()` waiters, and rearms idle unload. */
  endActiveTurn(kind: "chat" | "stateless" = "chat"): void {
    this.activeTurns = Math.max(0, this.activeTurns - 1);
    if (kind === "chat") {
      this.lastChatTurnEndedAtMs = this.now();
    }
    if (this.activeTurns === 0) {
      const waiters = this.activeTurnWaiters.splice(0, this.activeTurnWaiters.length);
      for (const resolve of waiters) resolve();
      if (this.child) {
        this.scheduleIdleUnload();
      }
    }
  }

  activeTurnCount(): number {
    return this.activeTurns;
  }

  isInYieldCooldown(cooldownMs = this.opts.yieldCooldownMs ?? DEFAULT_YIELD_COOLDOWN_MS): boolean {
    const safeCooldown = Math.max(0, Math.trunc(cooldownMs));
    if (safeCooldown === 0 || this.lastYieldAtMs <= 0) return false;
    return this.now() - this.lastYieldAtMs < safeCooldown;
  }

  cancelPendingYield(): void {
    this.clearDeferredYieldTimer();
  }

  private currentConfig(): ManagedLlamaServerConfig {
    const raw = typeof this.opts.config === "function" ? this.opts.config() : this.opts.config;
    return { ...DEFAULT_MANAGED_LLAMA_SERVER_CONFIG, ...raw };
  }

  /** Returns true when Hands-Off or privacy lock is active across config, hooks, or per-call override. */
  isEffectiveHandsOff(override?: boolean): boolean {
    if (override === true) return true;
    const cfg = this.currentConfig();
    return (
      cfg.handsOff === true ||
      this.opts.isHandsOff?.() === true ||
      this.opts.isPrivacyLocked?.() === true
    );
  }

  status(): ManagedLlamaServerStatus {
    const cfg = this.currentConfig();
    const binaryPath = findLlamaServerBinary(cfg.binaryPath, this.opts.extraBinDirs);
    const modelReady = Boolean(cfg.modelPath.trim() && existsSync(cfg.modelPath.trim()));
    const mmprojPath = cfg.mmprojPath?.trim() || null;
    const mmprojReady = mmprojPath !== null && existsSync(mmprojPath);
    const available = cfg.enabled === true && binaryPath !== null && modelReady;
    const running = this.child !== null && this.conn !== null;
    const unifiedVisionActive = running && this.conn?.unifiedVision === true;
    const modelId = cfg.modelId?.trim() || cfg.modelPath.trim() || "llama-server-local";
    return {
      enabled: cfg.enabled === true,
      running,
      available,
      host: LOOPBACK_LLAMA_HOST,
      port: this.conn?.port ?? null,
      endpoint: this.conn?.baseUrl ?? null,
      binaryPath,
      modelPath: cfg.modelPath.trim(),
      modelId,
      mmprojPath: mmprojReady ? mmprojPath : null,
      unifiedVisionActive,
      estimatedCudaContextSavedMb:
        unifiedVisionActive || (available && mmprojReady) ? ESTIMATED_UNIFIED_CUDA_SAVED_MB : 0,
      gpuLayers: this.runningGpuLayers,
      mtpEnabled: this.runningMtpEnabled,
      cpuMoeLayers: this.runningCpuMoeLayers,
      parallelSlots: this.conn?.parallelSlots ?? this.runningParallelSlots,
      kvUnified: this.conn?.kvUnified ?? this.runningKvUnified,
      jinjaEnabled: this.conn?.jinjaEnabled ?? this.runningJinjaEnabled,
      reasoningBudget: this.conn?.reasoningBudget ?? this.runningReasoningBudget,
      supportsAudioInput: this.conn?.supportsAudioInput ?? this.runningSupportsAudioInput,
      staticBasePrefixCacheActive:
        this.conn?.staticBasePrefixCacheActive ?? this.runningStaticBasePrefixCacheActive,
      staticBasePrefixFileName:
        this.conn?.staticBasePrefixFileName ?? this.runningStaticBasePrefixFileName,
      asymmetricKvActive: this.runningAsymmetricKvActive,
      activeLoraPath: this.runningLoraPath,
      loraIncompatibleReason: this.runningLoraIncompatibleReason,
      turboQuantActive: this.runningTurboQuantActive,
      expectedAttentionActive: this.runningExpectedAttentionActive,
      eagle3Enabled: this.runningEagle3Enabled,
      activeSpecType: this.conn?.activeSpecType ?? this.runningActiveSpecType,
      hiddenStateProbeEnabled: this.runningHiddenStateProbeEnabled,
      rpcEndpoints: [...this.runningRpcEndpoints],
      activeTurns: this.activeTurns,
      lastError: this.lastError,
    };
  }

  /** Returns the verified active SDFT LoRA GGUF path currently loaded by `llama-server` (or `null`). */
  getActiveLoraPath(): string | null {
    return this.runningLoraPath;
  }

  /**
   * Returns a loopback-only probe client configuration whose wrapped `fetchImpl` injects the
   * private per-launch bearer token strictly for `${conn.baseUrl}/v1/probe/hidden-state`
   * without ever exposing the raw bearer token outside `ManagedLlamaServerBackend`.
   */
  createLoopbackProbeClientConfig(): { baseUrl: string; fetchImpl: typeof fetch } | null {
    const conn = this.conn;
    if (!conn || !this.child) return null;
    const allowedUrl = `${conn.baseUrl}/v1/probe/hidden-state`;
    const apiKey = conn.apiKey;
    const baseFetch = this.fetchImpl;
    const probeFetch: typeof fetch = (input, init) => {
      const targetUrl =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (targetUrl !== allowedUrl && !targetUrl.startsWith(`${allowedUrl}?`)) {
        return Promise.reject(
          new Error(`Refused probe request outside loopback hidden-state endpoint: ${targetUrl}`),
        );
      }
      const headers = new Headers(init?.headers);
      headers.set("Authorization", `Bearer ${apiKey}`);
      return baseFetch(input, { ...init, headers });
    };
    return { baseUrl: conn.baseUrl, fetchImpl: probeFetch };
  }

  readyWithoutDownload(): boolean {
    const st = this.status();
    return st.available;
  }

  getModelSpec(modelId?: string): ModelSpec {
    const cfg = this.currentConfig();
    const resolvedModelId = modelId?.trim() || cfg.modelId?.trim() || cfg.modelPath.trim() || "local-llama-server";
    return {
      provider: "local-llama",
      modelId: resolvedModelId,
      label: `${resolvedModelId} (Managed loopback llama-server)`,
      locality: "local-loopback",
      baseUrl: this.conn?.baseUrl ?? `http://${LOOPBACK_LLAMA_HOST}:${cfg.port || 0}`,
      supportsTools: true,
      supportsVision: Boolean(cfg.mmprojPath?.trim()),
      supportsStructuredOutput: true,
      contextWindow: cfg.contextSize ?? 16_384,
    };
  }

  async isAvailable(): Promise<{ ok: boolean; reason?: string }> {
    const st = this.status();
    if (!st.enabled) {
      return { ok: false, reason: "Managed loopback llama-server backend is disabled (opt-in only)." };
    }
    if (!st.binaryPath) {
      return { ok: false, reason: "llama-server binary not found on PATH or configured binaryPath." };
    }
    if (!st.modelPath || !existsSync(st.modelPath)) {
      return { ok: false, reason: "Configured GGUF model file does not exist on disk." };
    }
    return { ok: true };
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private clearDeferredYieldTimer(): void {
    if (this.deferredYieldTimer) {
      clearTimeout(this.deferredYieldTimer);
      this.deferredYieldTimer = null;
    }
  }

  private effectiveIdleUnloadMs(): number {
    if (this.idleUnloadOverrideMs !== null) return this.idleUnloadOverrideMs;
    const cfgIdle = this.currentConfig().idleUnloadMs;
    if (typeof cfgIdle === "number" && Number.isFinite(cfgIdle) && cfgIdle >= 0) {
      return Math.trunc(cfgIdle);
    }
    const optIdle = this.opts.idleUnloadMs ?? DEFAULT_IDLE_UNLOAD_MS;
    return Number.isFinite(optIdle) && optIdle >= 0 ? Math.trunc(optIdle) : 0;
  }

  private scheduleIdleUnload(): void {
    this.clearIdleTimer();
    const delay = this.effectiveIdleUnloadMs();
    const targetChild = this.child;
    if (delay <= 0 || !targetChild || this.activeTurns > 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.child === targetChild && this.activeTurns === 0) {
        void this.stop();
      }
    }, delay);
    this.idleTimer.unref();
  }

  private waitForActiveTurnsDrain(timeoutMs: number): Promise<boolean> {
    if (this.activeTurns === 0) return Promise.resolve(true);
    const boundedMs = Math.max(0, Math.trunc(timeoutMs));
    if (boundedMs === 0) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const onDrained = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = this.activeTurnWaiters.indexOf(onDrained);
        if (idx >= 0) this.activeTurnWaiters.splice(idx, 1);
        resolve(this.activeTurns === 0);
      }, boundedMs);
      timer.unref?.();
      this.activeTurnWaiters.push(onDrained);
    });
  }

  private terminateChild(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    const killTimeoutMs = Math.max(100, this.opts.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS);
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(escalateTimer);
        clearTimeout(hardTimer);
        child.off("exit", done);
        child.off("close", done);
        resolve();
      };
      child.once("exit", done);
      child.once("close", done);

      const escalateTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            done();
          }
        }
      }, killTimeoutMs);
      escalateTimer.unref?.();

      const hardTimer = setTimeout(done, killTimeoutMs + 1_000);
      hardTimer.unref?.();

      try {
        child.kill("SIGTERM");
      } catch {
        done();
      }
    });
  }

  /** Starts (or reuses) the managed loopback `llama-server` process with random bearer auth. */
  async ensureStarted(signal?: AbortSignal): Promise<RunningConnection> {
    if (this.opts.isPrivacyLocked?.() === true) {
      throw new Error(
        "Managed loopback llama-server is paused while Hands-Off or screen lock is active.",
      );
    }
    const cfg = this.currentConfig();
    if (!cfg.enabled) {
      throw new Error("Managed loopback llama-server backend is disabled (opt-in only).");
    }
    const modelPath = cfg.modelPath.trim();
    if (!modelPath || !existsSync(modelPath)) {
      throw new Error("Managed loopback llama-server requires an existing local GGUF modelPath.");
    }
    const licenseCheck = checkOmniInferenceModelLicense(
      `${cfg.modelId ?? ""} ${modelPath}`,
      cfg.modelMeta,
    );
    if (!licenseCheck.allowed) {
      throw new Error(licenseCheck.reason);
    }
    const binaryPath = findLlamaServerBinary(cfg.binaryPath, this.opts.extraBinDirs);
    if (!binaryPath) {
      throw new Error("llama-server executable not found.");
    }
    const mmprojPath = cfg.mmprojPath?.trim() || null;
    if (mmprojPath && !existsSync(mmprojPath)) {
      throw new Error(`Configured mmproj file does not exist: ${mmprojPath}`);
    }

    // Compute verified content SHA-256 of the active base model GGUF (cached sub-ms by stat key).
    const activeBaseModelSha256 = await tryComputeVerifiedBaseModelSha256(modelPath);

    // Resolve and cryptographically verify any active SDFT LoRA GGUF adapter before computing desiredKey.
    let resolvedLoraPath: string | null = null;
    let resolvedLoraSha256: string | null = null;
    let resolvedLoraScale: number | null = cfg.loraScale ?? null;
    let loraRejectReason: string | null = null;
    let candidateLoraPath = cfg.loraPath?.trim() || null;
    let candidateLoraSha256 = cfg.loraSha256?.trim().toLowerCase() || null;
    let candidateBaseModelSha256 = cfg.loraBaseModelSha256?.trim().toLowerCase() || null;
    let candidateBaseModelId: string | null = null;
    let candidateRequiresBaseBinding = Boolean(candidateBaseModelSha256);
    if (!candidateLoraPath && this.opts.resolveActiveLora) {
      try {
        const resolved = await this.opts.resolveActiveLora({
          modelPath,
          ...(cfg.modelId?.trim() ? { modelId: cfg.modelId.trim() } : {}),
          baseModelSha256: activeBaseModelSha256,
        });
        if (resolved?.adapterPath?.trim()) {
          candidateLoraPath = resolved.adapterPath.trim();
          candidateLoraSha256 = resolved.adapterSha256?.trim().toLowerCase() || null;
          candidateBaseModelSha256 = resolved.baseModelSha256?.trim().toLowerCase() || null;
          candidateBaseModelId = resolved.baseModelId?.trim() || null;
          candidateRequiresBaseBinding = Boolean(resolved.epochId || candidateBaseModelSha256);
          if (typeof resolved.scale === "number" && Number.isFinite(resolved.scale)) {
            resolvedLoraScale = resolved.scale;
          }
        }
      } catch {
        // Vault locked or no active epoch: fall back cleanly to base model weights.
        candidateLoraPath = null;
        candidateLoraSha256 = null;
        candidateBaseModelSha256 = null;
      }
    }
    if (candidateLoraPath && (candidateRequiresBaseBinding || candidateBaseModelSha256)) {
      if (!activeBaseModelSha256) {
        loraRejectReason = `Refused SDFT LoRA adapter: could not compute verified base model hash for "${basename(modelPath)}".`;
        this.lastError = loraRejectReason;
        candidateLoraPath = null;
      } else if (!candidateBaseModelSha256 || !/^[0-9a-f]{64}$/.test(candidateBaseModelSha256)) {
        loraRejectReason =
          "Refused SDFT LoRA adapter: missing or invalid verified baseModelSha256 binding.";
        this.lastError = loraRejectReason;
        candidateLoraPath = null;
      } else if (candidateBaseModelSha256 !== activeBaseModelSha256) {
        loraRejectReason = `Refused SDFT LoRA adapter: base model hash mismatch (adapter bound to ${candidateBaseModelSha256.slice(0, 12)}, active base model "${basename(modelPath)}" is ${activeBaseModelSha256.slice(0, 12)}).`;
        this.lastError = loraRejectReason;
        candidateLoraPath = null;
      } else {
        const explicitCfgId = cfg.modelId?.trim() || "";
        const isSpecificCfgId =
          Boolean(explicitCfgId) &&
          explicitCfgId.toLowerCase() !== "auto" &&
          explicitCfgId.toLowerCase() !== "local-llama";
        if (
          candidateBaseModelId &&
          isSpecificCfgId &&
          candidateBaseModelId.toLowerCase() !== explicitCfgId.toLowerCase()
        ) {
          loraRejectReason = `Refused SDFT LoRA adapter: base model ID mismatch (adapter bound to "${candidateBaseModelId}", active base model is "${explicitCfgId}").`;
          this.lastError = loraRejectReason;
          candidateLoraPath = null;
        }
      }
    }
    if (candidateLoraPath) {
      const loraCheck = await verifyManagedLoraFile(candidateLoraPath, candidateLoraSha256);
      if (loraCheck.ok) {
        resolvedLoraPath = loraCheck.resolvedPath;
        resolvedLoraSha256 = loraCheck.actualSha256;
      } else {
        // Fail-closed on missing/tampered adapter: never crash chat, fall back to base weights.
        loraRejectReason = loraCheck.reason;
        this.lastError = loraCheck.reason;
      }
    }

    const rawGpuBusy = this.opts.gpuBusy?.() === true;
    // During the 3–5 s GameWatch yield cooldown, keep GPU yielded (`-ngl 0`) so rapid Alt-Tab
    // bounces never thrash multi-GB GPU weight loads.
    const gpuBusy = rawGpuBusy || (this.opts.gpuBusy !== undefined && this.isInYieldCooldown());
    const desiredGpuLayers = normalizeGpuLayers(cfg.gpuLayers, gpuBusy);
    const desiredCpuMoe = normalizeCpuMoeLayers(cfg.cpuMoeLayers, desiredGpuLayers);
    const hostRamBytes =
      this.opts.hostRamBytes ?? this.opts.resourceGovernor?.getSnapshot().systemRamBytes ?? totalmem();
    const baseDesiredKey = JSON.stringify({
      binaryPath,
      modelPath,
      modelSha256: activeBaseModelSha256,
      mmprojPath,
      loraPath: resolvedLoraPath,
      loraSha256: resolvedLoraSha256,
      loraScale: resolvedLoraScale,
      contextSize: cfg.contextSize ?? 16_384,
      gpuLayers: desiredGpuLayers,
      flashAttention: cfg.flashAttention !== false,
      asymmetricKv: cfg.asymmetricKv ?? null,
      preferTurboQuant: cfg.preferTurboQuant === true,
      preferExpectedAttention: cfg.preferExpectedAttention === true,
      kvCachePrecision: cfg.kvCachePrecision ?? "q8_0",
      kvCacheKeyPrecision: cfg.kvCacheKeyPrecision ?? null,
      kvCacheValuePrecision: cfg.kvCacheValuePrecision ?? null,
      enableMtp: cfg.enableMtp ?? false,
      speculativeMode: cfg.speculativeMode ?? null,
      draftModelPath: cfg.draftModelPath ?? null,
      mtpDraftTokens: cfg.mtpDraftTokens ?? 0,
      ctxCheckpoints: cfg.ctxCheckpoints ?? null,
      checkpointMinStep: cfg.checkpointMinStep ?? null,
      thinkingSlotPolicy: cfg.thinkingSlotPolicy ?? "auto",
      specMinAcceptanceRate: cfg.specMinAcceptanceRate ?? null,
      enableHiddenStateProbe: cfg.enableHiddenStateProbe === true,
      cpuMoeLayers: desiredCpuMoe,
      moeTensorOverride: cfg.moeTensorOverride ?? null,
      cacheRamMb: cfg.cacheRamMb ?? resolveDefaultCacheRamMb(hostRamBytes),
      parallelSlots: cfg.parallelSlots ?? 2,
      enableJinja: cfg.enableJinja !== false,
      reasoningBudget: cfg.reasoningBudget ?? "auto",
      reasoningBudgetMessage: cfg.reasoningBudgetMessage ?? "auto",
      gpuPluginPath: cfg.gpuPlugin?.path ?? null,
      gpuPluginSha: cfg.gpuPlugin?.expectedSha256 ?? null,
      supportsAudioInput: cfg.supportsAudioInput ?? null,
      rpcEndpoints: cfg.rpcTunnels?.map((t) => t.localEndpoint ?? "") ?? cfg.rpcEndpoints ?? null,
      enableStaticBasePrefixCache: cfg.enableStaticBasePrefixCache === true,
      staticBasePrefixPromptSha:
        cfg.enableStaticBasePrefixCache === true && cfg.staticBasePrefixPrompt
          ? createHash("sha256").update(cfg.staticBasePrefixPrompt, "utf8").digest("hex").slice(0, 16)
          : null,
      slotCacheDir: cfg.slotCacheDir ?? this.opts.slotCacheDir ?? null,
    });
    const specDisabledForConfig =
      this.specAutoDisabledBaseKey === baseDesiredKey ||
      (this.runningBaseKey === baseDesiredKey && this.specAcceptanceTracker.isDisabled());
    const desiredKey = JSON.stringify({
      base: baseDesiredKey,
      specAutoDisabled: specDisabledForConfig,
    });

    if (this.child && this.conn && this.runningKey === desiredKey) {
      this.runningLoraIncompatibleReason = loraRejectReason;
      this.scheduleIdleUnload();
      return this.conn;
    }

    if (this.starting) {
      return this.starting;
    }

    const gen = this.disposeGeneration;
    const boot = (async (): Promise<RunningConnection> => {
      if (this.child) {
        await this.stopInternal();
      }
      if (this.disposeGeneration !== gen || signal?.aborted) {
        throw new Error("Managed llama-server startup cancelled.");
      }

      // Evict stale static base-prefix slot cache files immediately when switching models.
      if (this.lastStaticSlotModelPath && this.lastStaticSlotModelPath !== modelPath) {
        await this.wipeStaticBasePrefixCache("model-change").catch(() => undefined);
      }

      const capabilities = this.opts.probeCapabilities
        ? await this.opts.probeCapabilities(binaryPath)
        : await probeLlamaServerCapabilities(binaryPath);
      this.lastCapabilities = capabilities;
      if (this.disposeGeneration !== gen || signal?.aborted) {
        throw new Error("Managed llama-server startup cancelled.");
      }

      // Optional `GGML_BACKEND_DL=ON` GPU plugin pre-spawn `openNoFollow` SHA-256 verification.
      let spawnEnv: NodeJS.ProcessEnv;
      if (cfg.gpuPlugin && desiredGpuLayers !== "0") {
        const pluginCheck = await verifyGpuPluginBeforeLoad(cfg.gpuPlugin.path, {
          expectedSha256: cfg.gpuPlugin.expectedSha256,
        });
        if (!pluginCheck.ok) {
          throw new Error(`GPU plugin verification failed before spawn: ${pluginCheck.reason}`);
        }
        spawnEnv = buildDynamicBackendEnv({
          pluginPath: pluginCheck.pluginPath,
          binaryPath,
          baseEnv: buildLlamaServerEnv(binaryPath, "0"),
        });
      } else {
        spawnEnv = buildLlamaServerEnv(binaryPath, desiredGpuLayers === "0" ? "0" : "99");
      }

      // Strictly opt-in Zero-PII Static Base-Prefix Cache dir resolution & validation.
      let staticSlotCacheDir: string | null = null;
      if (cfg.enableStaticBasePrefixCache === true) {
        const promptCheck = validateStaticBasePrefixPrompt(cfg.staticBasePrefixPrompt);
        if (!promptCheck.ok) {
          throw new Error(promptCheck.reason);
        }
        staticSlotCacheDir = await resolveStaticBasePrefixCacheDir({
          slotCacheDir: cfg.slotCacheDir ?? this.opts.slotCacheDir ?? null,
          dataDir: cfg.dataDir ?? this.opts.dataDir ?? null,
        });
        this.lastStaticSlotCacheDir = staticSlotCacheDir;
      }

      const explicitPort =
        typeof cfg.port === "number" && Number.isInteger(cfg.port) && cfg.port >= 1 && cfg.port <= 65535
          ? cfg.port
          : 0;
      const port = explicitPort > 0 ? explicitPort : await this.portAllocator();
      if (this.disposeGeneration !== gen || signal?.aborted) {
        throw new Error("Managed llama-server startup cancelled.");
      }

      // Per-launch 256-bit random bearer token — never logged or exposed.
      const apiKey = randomBytes(32).toString("hex");
      const baseUrl = `http://${LOOPBACK_LLAMA_HOST}:${port}`;

      const wantsRpc =
        (Array.isArray(cfg.rpcTunnels) && cfg.rpcTunnels.length > 0) ||
        (Array.isArray(cfg.rpcEndpoints) && cfg.rpcEndpoints.length > 0);
      let resolvedLlamaCppBuild: string | number | null | undefined = cfg.llamaCppBuild;
      if (wantsRpc && (resolvedLlamaCppBuild === undefined || resolvedLlamaCppBuild === null)) {
        resolvedLlamaCppBuild = this.opts.probeBuildNumber
          ? await this.opts.probeBuildNumber(binaryPath)
          : await probeLlamaServerBuildNumber(binaryPath);
      }

      if (this.specAutoDisabledBaseKey !== baseDesiredKey) {
        this.specAutoDisabledBaseKey = null;
      }
      const effectiveSpecMode = specDisabledForConfig ? ("none" as const) : cfg.speculativeMode;
      if (cfg.controlVectorPath?.trim()) {
        const cvPath = cfg.controlVectorPath.trim();
        if (!isSafeControlVectorGgufPath(cvPath) || !hasSafeNonSymlinkControlVectorPath(cvPath, true)) {
          throw new Error(
            "Refused llama-server --control-vector: path must be an existing regular .gguf file with zero symlinks in the target or ancestor directories.",
          );
        }
        const cvStat = await lstat(cvPath).catch(() => null);
        if (!cvStat || cvStat.isSymbolicLink() || !cvStat.isFile()) {
          throw new Error(
            "Refused llama-server --control-vector: target must exist on disk as a regular non-symlink .gguf file.",
          );
        }
        // Extra check on parent dir via async lstat to guard against last-moment swap
        const parentStat = await lstat(dirname(resolve(cvPath))).catch(() => null);
        if (!parentStat || parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
          throw new Error(
            "Refused llama-server --control-vector: parent directory must be a real non-symlink directory.",
          );
        }
      }

      const built = buildManagedLlamaServerArgs({
        config: {
          ...cfg,
          ...(effectiveSpecMode !== undefined ? { speculativeMode: effectiveSpecMode } : {}),
          ...(specDisabledForConfig ? { enableMtp: false, draftModelPath: null } : {}),
          modelPath,
          mmprojPath,
          loraPath: resolvedLoraPath,
          loraScale: resolvedLoraScale,
        },
        port,
        apiKey,
        gpuBusy,
        hostRamBytes,
        capabilities,
        staticSlotCacheDir,
        llamaCppBuild: resolvedLlamaCppBuild,
        rpcTunnelManager: this.opts.rpcTunnelManager ?? null,
        handsOff: this.isEffectiveHandsOff(),
      });

      let stderrTail = "";
      let spawnError: Error | null = null;
      const child = this.spawnImpl(binaryPath, built.args, {
        stdio: ["ignore", "ignore", "pipe"],
        shell: false,
        windowsHide: true,
        env: spawnEnv,
      });

      this.child = child;
      this.supportsChatTemplateKwargs = true;
      this.runningGpuLayers = built.gpuLayers;
      this.runningMtpEnabled = built.mtpEnabled;
      this.runningCpuMoeLayers = built.cpuMoeLayers;
      this.runningParallelSlots = built.parallelSlots;
      this.runningKvUnified = built.kvUnified;
      this.runningJinjaEnabled = built.jinjaEnabled;
      this.runningReasoningBudget = built.reasoningBudget;
      this.runningSupportsAudioInput = built.supportsAudioInput;
      this.runningStaticBasePrefixCacheActive = built.staticBasePrefixCacheActive;
      this.runningStaticBasePrefixFileName = built.staticBasePrefixFileName;
      this.runningAsymmetricKvActive = built.asymmetricKvActive;
      this.runningLoraPath = built.activeLoraPath;
      this.runningLoraIncompatibleReason = loraRejectReason;
      this.runningTurboQuantActive = built.turboQuantActive;
      this.runningExpectedAttentionActive = built.expectedAttentionActive;
      this.runningEagle3Enabled = built.eagle3Enabled;
      this.runningActiveSpecType = built.activeSpecType;
      this.specAcceptanceTracker = new SpeculativeAcceptanceTracker({
        specType: built.activeSpecType,
        ...(cfg.specMinAcceptanceRate !== undefined
          ? { minBreakEvenRate: cfg.specMinAcceptanceRate }
          : {}),
      });
      this.slot0FlushGuard = new Slot0ThinkingFlushGuard(cfg.thinkingSlotPolicy ?? "auto");
      this.runningHiddenStateProbeEnabled = built.hiddenStateProbeEnabled;
      this.runningRpcEndpoints = [...built.rpcEndpoints];
      if (built.staticBasePrefixCacheActive) {
        this.lastStaticSlotModelPath = modelPath;
      }

      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        const safe = redactToken(chunk, apiKey);
        stderrTail = (stderrTail + safe).slice(-MAX_STDERR_TAIL_CHARS);
      });
      child.on("error", (err: Error) => {
        spawnError = err;
        this.lastError = redactToken(err.message, apiKey);
        if (this.child === child) {
          this.clearActiveChildState();
        }
      });
      child.once("exit", () => {
        if (this.child === child) {
          this.clearActiveChildState();
        }
      });

      try {
        await this.waitForHealth(
          baseUrl,
          apiKey,
          () => spawnError,
          () => stderrTail,
          () => this.child === child,
          () => this.disposeGeneration !== gen,
          signal,
        );
        if (this.disposeGeneration !== gen) {
          await this.terminateChild(child);
          throw new Error("Managed llama-server disposed during startup.");
        }
        const modelId = cfg.modelId?.trim() || modelPath;
        const conn: RunningConnection = {
          baseUrl,
          port,
          apiKey,
          modelPath,
          modelId,
          contextSize: cfg.contextSize ?? 16_384,
          unifiedVision: built.unifiedVision,
          supportsAudioInput: built.supportsAudioInput,
          parallelSlots: built.parallelSlots,
          kvUnified: built.kvUnified,
          jinjaEnabled: built.jinjaEnabled,
          reasoningBudget: built.reasoningBudget,
          modelSupportsThinking: built.modelSupportsThinking,
          supportsReasoningBudget: capabilities.supportsReasoningBudget,
          supportsSlotSavePath: capabilities.supportsSlotSavePath,
          supportsCtxCheckpoints: capabilities.supportsCtxCheckpoints,
          ctxCheckpoints: built.ctxCheckpoints,
          activeSpecType: built.activeSpecType,
          staticBasePrefixCacheActive: built.staticBasePrefixCacheActive,
          staticBasePrefixFileName: built.staticBasePrefixFileName,
          staticSlotCacheDir: built.staticBasePrefixCacheActive ? staticSlotCacheDir : null,
        };
        this.conn = conn;
        this.runningBaseKey = baseDesiredKey;
        this.runningKey = desiredKey;
        this.lastError = loraRejectReason;
        this.registerResourceSlot({
          modelPath,
          mmprojPath,
          modelId: cfg.modelId,
          gpuLayers: built.gpuLayers,
          unifiedVision: built.unifiedVision,
          audioInputActive: built.supportsAudioInput || isQwen3OmniThinkerModel(cfg.modelMeta, cfg.modelId, modelPath),
          contextSize: cfg.contextSize ?? 16_384,
          kvKeyPrecision: built.kvKeyPrecision,
          kvValuePrecision: built.kvValuePrecision,
          parallelSlots: built.parallelSlots,
          kvUnified: built.kvUnified,
          mtpEnabled: built.mtpEnabled,
          cpuMoeLayers: built.cpuMoeLayers,
          moeTensorOverride: built.moeOffloadBlockedByHostRam ? null : (cfg.moeTensorOverride ?? null),
          cacheRamMb: built.cacheRamMb,
        });
        this.scheduleIdleUnload();
        return conn;
      } catch (err) {
        this.lastError = redactToken(err instanceof Error ? err.message : String(err), apiKey);
        if (this.child === child) {
          this.clearActiveChildState();
        }
        await this.terminateChild(child);
        throw err;
      }
    })();

    this.starting = boot;
    try {
      return await boot;
    } finally {
      if (this.starting === boot) this.starting = null;
    }
  }

  getLastCapabilities(): LlamaServerCapabilities | null {
    return this.lastCapabilities ? { ...this.lastCapabilities } : null;
  }

  private clearActiveChildState(): void {
    this.clearIdleTimer();
    this.clearDeferredYieldTimer();
    this.tokenBiasCache.clear();
    this.child = null;
    this.conn = null;
    this.runningKey = null;
    this.runningLoraPath = null;
    this.runningLoraIncompatibleReason = null;
    this.runningHiddenStateProbeEnabled = false;
    void this.opts.resourceGovernor?.releaseSlot("llm");
  }

  private registerResourceSlot(input: {
    modelPath: string;
    mmprojPath: string | null;
    modelId?: string;
    gpuLayers: string;
    unifiedVision: boolean;
    audioInputActive?: boolean;
    contextSize: number;
    kvKeyPrecision: LlamaCliKvPrecision;
    kvValuePrecision: LlamaCliKvPrecision;
    parallelSlots: number;
    kvUnified?: boolean;
    mtpEnabled: boolean;
    cpuMoeLayers: number | null;
    moeTensorOverride: string | null;
    cacheRamMb: number;
  }): void {
    if (!this.opts.resourceGovernor) return;
    const footprint = estimateManagedLlamaResourceFootprint(input);
    const isQwen3Omni = isQwen3OmniThinkerModel(null, input.modelId, input.modelPath);
    this.opts.resourceGovernor.registerSlot({
      id: "llm",
      kind: "llm",
      label: isQwen3Omni
        ? "Managed llama-server (Qwen3-Omni-30B-A3B-Thinker)"
        : input.unifiedVision
          ? "Managed llama-server (Unified LLM + Vision)"
          : "Managed llama-server (LLM)",
      vramBytes: footprint.vramBytes,
      ramBytes: footprint.ramBytes,
      priority: 100,
      evictable: false,
    });
  }

  private async waitForHealth(
    baseUrl: string,
    apiKey: string,
    getSpawnError: () => Error | null,
    getStderrTail: () => string,
    isActiveChild: () => boolean,
    isDisposed: () => boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const deadline = Date.now() + Math.max(500, this.opts.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS);
    const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}` };
    while (Date.now() < deadline) {
      if (isDisposed() || signal?.aborted) {
        throw new Error("Managed llama-server startup aborted.");
      }
      const spawnErr = getSpawnError();
      if (spawnErr) {
        throw new Error(`Failed to spawn llama-server: ${spawnErr.message}`);
      }
      if (!isActiveChild()) {
        const tail = getStderrTail().slice(-300).trim();
        throw new Error(`Managed llama-server exited before becoming ready.${tail ? ` (${tail})` : ""}`);
      }
      try {
        const res = await this.fetchImpl(`${baseUrl}/health`, {
          headers,
          signal: AbortSignal.timeout(1_500),
        });
        if (res.ok) return;
      } catch {
        // Still booting.
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("Timed out waiting for managed loopback llama-server /health.");
  }

  /**
   * Translates a list of `{ text, logit }` word biases (e.g. `FIRST_PERSON_WORDS`) into
   * model-specific single-token IDs once per loaded model via `POST /tokenize` (cached per model).
   * Multi-token words are skipped (matching `LocalEngine.wordBias()`) so subword pieces are never distorted.
   */
  async resolveWordLogitBias(
    conn: RunningConnection,
    words: readonly WordLogitBias[],
    signal?: AbortSignal,
  ): Promise<Record<string, number>> {
    if (words.length === 0) return {};
    const wordsKey = words.map((w) => `${w.text}:${w.logit}`).join("\u0001");
    const cacheKey = `${conn.modelPath}\0${wordsKey}`;
    const cached = this.tokenBiasCache.get(cacheKey);
    if (cached) return cached;

    const timeoutSignal = AbortSignal.timeout(
      Math.min(10_000, Math.max(1_000, this.opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS)),
    );
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
      Authorization: `Bearer ${conn.apiKey}`,
    };

    const resolved: Record<string, number> = {};
    let endpointUnavailable = false;
    for (const entry of words) {
      if (combinedSignal.aborted) break;
      try {
        const res = await fetchLoopbackWithRetry(
          this.fetchImpl,
          `${conn.baseUrl}/tokenize`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              content: entry.text,
              add_special: false,
            }),
            signal: combinedSignal,
          },
          { isLoopback: true },
        );
        if (res.status === 404 || res.status === 405 || res.status === 501) {
          endpointUnavailable = true;
          break;
        }
        if (!res.ok) continue;
        const data = (await res.json()) as { tokens?: unknown };
        if (
          Array.isArray(data.tokens) &&
          data.tokens.length === 1 &&
          typeof data.tokens[0] === "number" &&
          Number.isInteger(data.tokens[0]) &&
          data.tokens[0] >= 0
        ) {
          const tokenKey = String(data.tokens[0]);
          const prev = resolved[tokenKey];
          if (prev === undefined || Math.abs(entry.logit) > Math.abs(prev)) {
            resolved[tokenKey] = entry.logit;
          }
        }
      } catch {
        endpointUnavailable = true;
        break;
      }
    }

    if (!combinedSignal.aborted || endpointUnavailable) {
      this.tokenBiasCache.set(cacheKey, resolved);
    }
    return resolved;
  }

  /** A streamed chat step's limit (see `llamaStreamDeadline.ts`). */
  private newStreamDeadline(): StreamDeadline {
    const flat = Math.max(1_000, this.opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    return new StreamDeadline(
      {
        firstSignMs: flat,
        quietMs: flat,
        firmEndMs: Math.max(DEFAULT_STREAM_LIMITS.firmEndMs, flat),
        ...this.opts.streamLimits,
      },
      this.now,
    );
  }

  /**
   * Sends a `/v1/chat/completions` request authenticated with the random bearer token,
   * pinning `id_slot` / `cache_prompt` for dual-slot isolation, honoring `enableThinking`
   * (with automatic HTTP 400/422 retry fallback), and attaching `logit_bias` strictly when
   * `enableThinking === false`.
   */
  async postChatCompletion(
    conn: RunningConnection,
    baseBody: Record<string, unknown>,
    signal?: AbortSignal,
    acceptHeader = "application/json",
    requestOpts?: {
      enableThinking?: boolean;
      slotId?: number;
      cachePrompt?: boolean;
      logitBias?: Record<string, number> | null;
      /** A streamed step's progress-driven limit, in place of the flat request limit. */
      deadline?: StreamDeadline;
    },
  ): Promise<Response> {
    const timeoutSignal =
      requestOpts?.deadline?.signal ??
      AbortSignal.timeout(
        Math.max(1_000, this.opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
      );
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: acceptHeader,
      Authorization: `Bearer ${conn.apiKey}`,
    };

    const enableThinking = requestOpts?.enableThinking === true;
    const payloadBase: Record<string, unknown> = { ...baseBody };
    if (typeof requestOpts?.slotId === "number" && Number.isInteger(requestOpts.slotId)) {
      payloadBase["id_slot"] = requestOpts.slotId;
    }
    if (typeof requestOpts?.cachePrompt === "boolean") {
      payloadBase["cache_prompt"] = requestOpts.cachePrompt;
    }
    // Hard invariant: NEVER attach first-person `logit_bias` when `enable_thinking === true`
    // because HTTP `logit_bias` applies across the whole completion including internal thought tokens.
    if (enableThinking) {
      delete payloadBase["logit_bias"];
    } else if (requestOpts?.logitBias && Object.keys(requestOpts.logitBias).length > 0) {
      payloadBase["logit_bias"] = requestOpts.logitBias;
    }

    const send = (withThinkingToggle: boolean): Promise<Response> =>
      fetchLoopbackWithRetry(
        this.fetchImpl,
        `${conn.baseUrl}/v1/chat/completions`,
        {
          method: "POST",
          headers,
          body: JSON.stringify(
            withThinkingToggle
              ? { ...payloadBase, chat_template_kwargs: { enable_thinking: enableThinking } }
              : payloadBase,
          ),
          signal: combinedSignal,
        },
        { isLoopback: true },
      );

    const tryThinkingToggle = this.supportsChatTemplateKwargs;
    let res = await send(tryThinkingToggle);
    if (tryThinkingToggle && (res.status === 400 || res.status === 422)) {
      const errBody = await res.text().catch(() => "");
      if (THINK_REJECTION_RE.test(errBody) || errBody.trim() === "") {
        this.supportsChatTemplateKwargs = false;
        res = await send(false);
      } else {
        throw new Error(
          `Managed llama-server returned HTTP ${res.status}: ${redactToken(errBody, conn.apiKey).slice(0, 180)}`,
        );
      }
    }
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new Error(
        `Managed llama-server returned HTTP ${res.status}${errBody ? `: ${redactToken(errBody, conn.apiKey).slice(0, 180)}` : ""}`,
      );
    }
    if (this.activeTurns === 0) {
      this.scheduleIdleUnload();
    }
    return res;
  }

  /**
   * Executes a single streaming or JSON chat step on slot 0 (`id_slot: 0`, `cache_prompt: true`),
   * honoring `budgets.thoughtTokens` when the model supports thinking, translating `tokenBias` /
   * `FIRST_PERSON_WORDS` via `POST /tokenize` strictly when `enable_thinking === false`, and
   * stripping `<think>...</think>` + reasoning deltas from user-visible text.
   */
  async runChatStep(
    conn: RunningConnection,
    input: {
      model: string;
      messages: readonly WireMessage[];
      tools: readonly unknown[];
      toolChoice?: "none";
      options: ManagedLlamaSessionPromptOptions;
      nameMap: OpenAiToolNameMap;
      forceDisableThinking?: boolean;
      isRecoveryRetry?: boolean;
      captureLogprobs?: TokenLogprobEntry[];
      captureStepMetrics?: {
        slotId: number;
        enableThinking: boolean;
        ttftMs: number | null;
        timings: ParsedServerStepTimings | null;
        specType: string;
        specAcceptanceRate: number | null;
        specAutoDisabled: boolean;
        slot0Flushed: boolean;
      };
    },
  ): Promise<SharedModelStepResult> {
    const requestedThoughtTokens = extractThoughtTokensBudget(input.options.budgets);
    const enableThinking =
      input.forceDisableThinking !== true &&
      requestedThoughtTokens !== null &&
      requestedThoughtTokens > 0 &&
      conn.modelSupportsThinking;
    const stepSlotId =
      input.options.preferredSlotId === 1 && conn.parallelSlots >= 2
        ? 1
        : this.slot0FlushGuard.selectSlotForStep(enableThinking, conn.parallelSlots);
    const stepStartedAt = performance.now();
    if (input.captureStepMetrics) {
      input.captureStepMetrics.slotId = stepSlotId;
      input.captureStepMetrics.enableThinking = enableThinking;
      input.captureStepMetrics.specType = conn.activeSpecType;
    }

    const recordStepTimings = (
      timings: ParsedServerStepTimings | null,
      ttftMs: number | null,
    ): void => {
      const slot0Flushed = this.slot0FlushGuard.observeStep({
        slotId: stepSlotId,
        enableThinking,
        cacheN: timings?.cacheN ?? null,
        promptN: timings?.promptN ?? null,
      });
      let specAcceptanceRate: number | null = null;
      if (
        timings &&
        typeof timings.draftN === "number" &&
        timings.draftN > 0 &&
        typeof timings.draftNAccepted === "number"
      ) {
        specAcceptanceRate = Number(
          Math.max(0, Math.min(1, timings.draftNAccepted / timings.draftN)).toFixed(4),
        );
        this.specAcceptanceTracker.observe({
          draftN: timings.draftN,
          draftNAccepted: timings.draftNAccepted,
          hasActiveTools: input.tools.length > 0,
          predictedPerSecond: timings.predictedPerSecond,
        });
        if (this.specAcceptanceTracker.isDisabled() && this.runningBaseKey) {
          this.specAutoDisabledBaseKey = this.runningBaseKey;
        }
      }
      if (input.captureStepMetrics) {
        input.captureStepMetrics.timings = timings;
        input.captureStepMetrics.ttftMs = ttftMs;
        input.captureStepMetrics.specAcceptanceRate = specAcceptanceRate;
        input.captureStepMetrics.specAutoDisabled = this.specAcceptanceTracker.isDisabled();
        input.captureStepMetrics.slot0Flushed = slot0Flushed;
      }
    };

    let logitBias: Record<string, number> | null = null;
    if (!enableThinking) {
      const parsedBias = resolvePromptBiasInput(input.options.tokenBias);
      if (parsedBias.directMap) {
        logitBias = parsedBias.directMap;
      } else if (parsedBias.words && parsedBias.words.length > 0) {
        logitBias = await this.resolveWordLogitBias(conn, parsedBias.words, input.options.signal);
      } else {
        const cfgBias = this.currentConfig().firstPersonBias;
        if (cfgBias === true) {
          logitBias = await this.resolveWordLogitBias(
            conn,
            FIRST_PERSON_WORDS,
            input.options.signal,
          );
        } else if (Array.isArray(cfgBias) && cfgBias.length > 0) {
          logitBias = await this.resolveWordLogitBias(conn, cfgBias, input.options.signal);
        }
      }
    }

    // Preserve slot-0 KV cache prefix when server honors `chat_template_kwargs: { enable_thinking: false }`;
    // fall back to in-prompt `/no_think` instruction only when the server rejected `chat_template_kwargs`.
    const effectiveMessages =
      input.isRecoveryRetry === true && !this.supportsChatTemplateKwargs
        ? prependNoThinkRecoveryInstruction(input.messages)
        : input.messages;

    // Real CUDA `llama-server` rejects `stream: true` combined with `logprobs: true` + `tools`
    // (HTTP 400: "logprobs is not supported with tools + stream"). Switch to non-streaming JSON
    // for that exact combination; all other turns remain SSE-streaming.
    const useStream = !(input.options.logprobs === true && input.tools.length > 0);
    const bodyPayload: Record<string, unknown> = {
      model: input.model,
      messages: effectiveMessages,
      temperature: input.options.temperature ?? 0.7,
      max_tokens: input.options.maxTokens ?? 4096,
      repeat_penalty: DEFAULT_LLAMA_REPEAT_PENALTY,
      repeat_last_n: DEFAULT_LLAMA_REPEAT_LAST_N,
      stream: useStream,
      // A `prompt_progress` chunk per batch read: what the step's limit follows (see
      // `llamaStreamDeadline.ts`). A server without it sends none, and the flat limits apply.
      ...(useStream ? { return_progress: true } : {}),
    };
    if (input.options.topP !== undefined) bodyPayload["top_p"] = input.options.topP;
    if (input.options.topK !== undefined) bodyPayload["top_k"] = input.options.topK;
    if (input.options.seed !== undefined) bodyPayload["seed"] = input.options.seed;
    if (input.options.logprobs === true) {
      bodyPayload["logprobs"] = true;
      const topN = Math.max(1, Math.min(20, Math.trunc(input.options.topLogprobs ?? 10)));
      bodyPayload["top_logprobs"] = topN;
    }
    if (input.tools.length > 0) {
      bodyPayload["tools"] = input.tools;
      if (input.toolChoice === "none") {
        bodyPayload["tool_choice"] = "none";
      } else if (input.options.maxParallelFunctionCalls === 1) {
        bodyPayload["parallel_tool_calls"] = false;
      }
    } else if (
      !enableThinking &&
      typeof input.options.grammar === "string" &&
      input.options.grammar.trim().length > 0
    ) {
      bodyPayload["grammar"] = input.options.grammar;
    }

    const deadline = this.newStreamDeadline();
    const stepAbortController = new AbortController();
    const onParentAbort = (): void => stepAbortController.abort(input.options.signal?.reason);
    if (input.options.signal?.aborted) {
      stepAbortController.abort(input.options.signal.reason);
    } else if (input.options.signal) {
      input.options.signal.addEventListener("abort", onParentAbort, { once: true });
    }
    const cleanupStepSignal = (): void => {
      input.options.signal?.removeEventListener("abort", onParentAbort);
    };
    let actualStream = useStream;
    let res: Response;
    try {
      res = await this.postChatCompletion(
        conn,
        bodyPayload,
        stepAbortController.signal,
        useStream ? "text/event-stream" : "application/json",
        {
          enableThinking,
          slotId: stepSlotId,
          cachePrompt: true,
          logitBias,
          deadline,
        },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const canFallbackWithoutLogprobs =
        input.options.logprobs === true &&
        !input.options.signal?.aborted &&
        !deadline.signal.aborted &&
        /HTTP (?:400|422)\b/i.test(msg) &&
        /\blogprobs?\b|top_logprobs/i.test(msg);
      const canFallbackWithoutGrammar =
        typeof bodyPayload["grammar"] === "string" &&
        !input.options.signal?.aborted &&
        !deadline.signal.aborted &&
        /HTTP (?:400|422)\b/i.test(msg) &&
        /\bgrammar\b|gbnf|parse/i.test(msg);
      if (!canFallbackWithoutLogprobs && !canFallbackWithoutGrammar) {
        deadline.dispose();
        cleanupStepSignal();
        throw err;
      }
      // Graceful fallback if a server build rejects `logprobs` or `grammar`: drop the rejected
      // field(s) and retry cleanly so the turn always completes.
      const fallbackPayload: Record<string, unknown> = {
        ...bodyPayload,
        ...(canFallbackWithoutLogprobs ? { stream: true, return_progress: true } : {}),
      };
      if (canFallbackWithoutLogprobs) {
        delete fallbackPayload["logprobs"];
        delete fallbackPayload["top_logprobs"];
        actualStream = true;
      }
      if (canFallbackWithoutGrammar) {
        delete fallbackPayload["grammar"];
      }
      try {
        res = await this.postChatCompletion(
          conn,
          fallbackPayload,
          stepAbortController.signal,
          actualStream ? "text/event-stream" : "application/json",
          {
            enableThinking,
            slotId: stepSlotId,
            cachePrompt: true,
            logitBias,
            deadline,
          },
        );
      } catch (retryErr) {
        deadline.dispose();
        cleanupStepSignal();
        throw retryErr;
      }
    }
    deadline.responded();
    const contentType = res.headers.get("content-type") ?? "";
    if (!actualStream || !res.body || contentType.includes("application/json")) {
      const data = (await res
        .json()
        .finally(() => {
          deadline.dispose();
          cleanupStepSignal();
        })) as Record<string, unknown> & {
        choices?: {
          message?: {
            content?: string | null;
            reasoning_content?: string | null;
            reasoning?: string | null;
            tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[];
          };
          logprobs?: {
            content?: {
              token?: string;
              logprob?: number;
              top_logprobs?: { token?: string; logprob?: number }[];
            }[];
          };
        }[];
      };
      const parsedTimings = parseServerStepTimings(data);
      const nonStreamTtftMs =
        parsedTimings?.promptMs != null
          ? Math.round(parsedTimings.promptMs)
          : Math.round(performance.now() - stepStartedAt);
      recordStepTimings(parsedTimings, nonStreamTtftMs);
      if (input.captureLogprobs && Array.isArray(data.choices?.[0]?.logprobs?.content)) {
        for (const item of data.choices[0].logprobs.content) {
          if (typeof item.token === "string" && typeof item.logprob === "number") {
            input.captureLogprobs.push({
              token: item.token,
              logprob: item.logprob,
              ...(Array.isArray(item.top_logprobs)
                ? {
                    topLogprobs: item.top_logprobs.filter(
                      (t): t is { token: string; logprob: number } =>
                        typeof t === "object" &&
                        t !== null &&
                        typeof t.token === "string" &&
                        typeof t.logprob === "number",
                    ),
                  }
                : {}),
            });
          }
        }
      }
      const msg = data.choices?.[0]?.message;
      const rawContent = typeof msg?.content === "string" ? msg.content : "";
      const reasoning =
        typeof msg?.reasoning_content === "string"
          ? msg.reasoning_content
          : typeof msg?.reasoning === "string"
            ? msg.reasoning
            : "";
      const unthinkText = stripThinkingBlocks(rawContent);
      const hadFoldedBranchEcho =
        containsFoldedBranchMarkup(unthinkText) || isFoldedBranchEcho(unthinkText);
      const text = hadFoldedBranchEcho ? stripFoldedBranchMarkup(unthinkText) : unthinkText;
      const calls = Array.isArray(msg?.tool_calls)
        ? msg.tool_calls
            .filter((c) => typeof c.function?.name === "string" && c.function.name.length > 0)
            .map((c, idx) => ({
              id: c.id || `call_${idx}`,
              wireName: c.function?.name ?? "",
              argumentsJson: c.function?.arguments ?? "{}",
            }))
        : [];
      if (text) input.options.onTextChunk?.(text);
      return {
        text,
        reasoning,
        hadThinking: reasoning.trim().length > 0 || rawContent.toLowerCase().includes("<think>"),
        ...(hadFoldedBranchEcho ? { hadFoldedBranchEcho: true } : {}),
        toolCalls: calls,
        textAlreadyStreamed: true,
      };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    const thinkStripper = new StreamingThinkStripper();
    const foldStripper = new StreamingFoldBranchStripper();
    const stepParamGuard = new StreamingJsonParamGuard();
    let trippedGuardError: StreamingToolParamGuardError | null = null;
    let buffer = "";
    let fullText = "";
    let reasoningText = "";
    let inReasoningSegment = false;
    const toolAcc = new Map<number, { id: string; name: string; args: string }>();
    const forwardedParamCalls = new Map<number, string>();
    const streamTimings: { current: ParsedServerStepTimings | null } = { current: null };
    let firstVisibleTokenMs: number | null = null;
    /** When this step's reading began, for a server whose progress reports carry no time. */
    let readStartedAt: number | null = null;

    const handleLine = (line: string): void => {
      if (trippedGuardError) return;
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) return;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") return;
      let chunk: Record<string, unknown>;
      try {
        chunk = JSON.parse(payload) as Record<string, unknown>;
      } catch {
        return;
      }
      if (chunk["timings"] || chunk["usage"]) {
        streamTimings.current = parseServerStepTimings(chunk, streamTimings.current);
      }
      const progress = readPromptProgress(chunk["prompt_progress"], readStartedAt, this.now());
      if (progress !== null) {
        readStartedAt ??= this.now() - progress.elapsedMs;
        deadline.promptProgress(progress);
        input.options.onPromptProgress?.(progress);
        return;
      }
      deadline.token();
      const choices = Array.isArray(chunk["choices"]) ? chunk["choices"] : [];
      const first = choices[0] as Record<string, unknown> | undefined;
      if (input.captureLogprobs) {
        const lpObj = first?.["logprobs"] as { content?: unknown } | undefined;
        if (Array.isArray(lpObj?.content)) {
          for (const item of lpObj.content) {
            if (typeof item === "object" && item !== null) {
              const rec = item as {
                token?: unknown;
                logprob?: unknown;
                top_logprobs?: unknown;
              };
              if (typeof rec.token === "string" && typeof rec.logprob === "number") {
                const topRaw = Array.isArray(rec.top_logprobs) ? rec.top_logprobs : [];
                const topLogprobs = topRaw.filter(
                  (t): t is { token: string; logprob: number } =>
                    typeof t === "object" &&
                    t !== null &&
                    typeof (t as { token?: unknown }).token === "string" &&
                    typeof (t as { logprob?: unknown }).logprob === "number",
                );
                input.captureLogprobs.push({
                  token: rec.token,
                  logprob: rec.logprob,
                  ...(topLogprobs.length > 0 ? { topLogprobs } : {}),
                });
              }
            }
          }
        }
      }
      const delta = first?.["delta"] as Record<string, unknown> | undefined;
      if (!delta) return;

      const reasoningDelta =
        typeof delta["reasoning_content"] === "string"
          ? delta["reasoning_content"]
          : typeof delta["reasoning"] === "string"
            ? delta["reasoning"]
            : "";
      if (reasoningDelta.length > 0) {
        reasoningText += reasoningDelta;
        inReasoningSegment = true;
        input.options.onResponseChunk?.({ type: "segment", segmentType: "thought" });
      }

      if (typeof delta["content"] === "string" && delta["content"].length > 0) {
        if (inReasoningSegment) {
          inReasoningSegment = false;
          input.options.onResponseChunk?.({
            type: "segment",
            segmentType: "thought",
            segmentEndTime: Date.now(),
          });
        }
        const unthink = thinkStripper.push(delta["content"]);
        const cleanDelta = unthink ? foldStripper.push(unthink) : "";
        if (cleanDelta) {
          if (firstVisibleTokenMs === null) {
            firstVisibleTokenMs = Math.round(performance.now() - stepStartedAt);
          }
          fullText += cleanDelta;
          input.options.onTextChunk?.(cleanDelta);
        }
      }

      const deltaTools = Array.isArray(delta["tool_calls"]) ? delta["tool_calls"] : [];
      if (deltaTools.length > 0 && firstVisibleTokenMs === null) {
        firstVisibleTokenMs = Math.round(performance.now() - stepStartedAt);
      }
      for (const item of deltaTools) {
        if (trippedGuardError) break;
        const entry = item as {
          index?: number;
          id?: string;
          function?: { name?: string; arguments?: string };
        };
        const idx = typeof entry.index === "number" ? entry.index : 0;
        const acc = toolAcc.get(idx) ?? {
          id: entry.id ?? `call_${idx}`,
          name: "",
          args: "",
        };
        if (entry.id) acc.id = entry.id;
        if (entry.function?.name) acc.name += entry.function.name;
        if (entry.function?.arguments) {
          acc.args += entry.function.arguments;
          toolAcc.set(idx, acc);
          const realName = input.nameMap.wireToReal.get(acc.name) ?? acc.name;
          const guardCheck = stepParamGuard.pushChunk({
            callIndex: idx,
            functionName: realName || "tool",
            paramsChunk: entry.function.arguments,
            done: false,
          });
          if (!guardCheck.ok) {
            trippedGuardError = new StreamingToolParamGuardError(guardCheck.reason, {
              functionName: realName || "tool",
              wireName: acc.name || realName || "tool",
              kind: guardCheck.kind,
              maxBytes: stepParamGuard.maxParamBytes,
            });
            stepAbortController.abort(trippedGuardError);
            break;
          }
          forwardedParamCalls.set(idx, realName);
          input.options.onFunctionCallParamsChunk?.({
            callIndex: idx,
            functionName: realName,
            paramsChunk: entry.function.arguments,
            done: false,
          });
        } else {
          toolAcc.set(idx, acc);
        }
      }
    };

    try {
      while (true) {
        if (trippedGuardError) break;
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl = buffer.indexOf("\n");
        while (nl !== -1 && !trippedGuardError) {
          handleLine(buffer.slice(0, nl));
          buffer = buffer.slice(nl + 1);
          nl = buffer.indexOf("\n");
        }
        if (trippedGuardError) break;
      }
      if (!trippedGuardError && buffer.trim()) handleLine(buffer);
      if (inReasoningSegment) {
        inReasoningSegment = false;
        input.options.onResponseChunk?.({
          type: "segment",
          segmentType: "thought",
          segmentEndTime: Date.now(),
        });
      }
      if (!trippedGuardError) {
        const thinkTail = thinkStripper.flush();
        const trailing =
          (thinkTail ? foldStripper.push(thinkTail) : "") + foldStripper.flush();
        if (trailing) {
          fullText += trailing;
          input.options.onTextChunk?.(trailing);
        }
      }
    } catch (readErr) {
      if (trippedGuardError && !input.options.signal?.aborted) {
        throw trippedGuardError;
      }
      throw readErr;
    } finally {
      if (trippedGuardError) {
        await reader.cancel().catch(() => undefined);
      }
      // Always close every forwarded tool-param stream (`done: true`) — including on guard trip
      // or read error — so outer turn-scoped `StreamingJsonParamGuard`s (e.g. in `Brain`) reset
      // cleanly before the next recovered tool step on `callIndex: 0`.
      for (const [idx, fnName] of forwardedParamCalls.entries()) {
        input.options.onFunctionCallParamsChunk?.({
          callIndex: idx,
          functionName: fnName,
          paramsChunk: "",
          done: true,
        });
      }
      deadline.dispose();
      reader.releaseLock();
      cleanupStepSignal();
    }

    if (trippedGuardError && !input.options.signal?.aborted) {
      throw trippedGuardError;
    }

    const toolCalls = [...toolAcc.entries()]
      .sort(([a], [b]) => a - b)
      .filter(([, entry]) => entry.name.length > 0)
      .map(([, entry]) => ({
        id: entry.id,
        wireName: entry.name,
        argumentsJson: entry.args || "{}",
      }));

    recordStepTimings(
      streamTimings.current,
      firstVisibleTokenMs ??
        (streamTimings.current?.promptMs != null
          ? Math.round(streamTimings.current.promptMs)
          : Math.round(performance.now() - stepStartedAt)),
    );

    return {
      text: fullText.trimStart(),
      reasoning: reasoningText,
      hadThinking: reasoningText.trim().length > 0 || thinkStripper.hadThinkBlocks,
      ...(foldStripper.hadFoldedBranch ? { hadFoldedBranchEcho: true } : {}),
      toolCalls,
      textAlreadyStreamed: true,
    };
  }

  /**
   * Executes a stateless Tier-2 (`deep_verify`) candidate verifier pass strictly on
   * `STATELESS_SLOT_ID` (`id_slot: 1`, `cache_prompt: false`, `enableThinking: false`) so
   * high-stakes verification NEVER pollutes slot-0 KV cache or blocks fast voice turns.
   */
  async runStatelessVerifier(input: {
    userPrompt: string;
    candidateReply: string;
    toolSummaries?: readonly string[];
    modelId?: string;
    signal?: AbortSignal;
  }): Promise<{ pass: boolean; score: number; issue: string; slotId: number; ms: number }> {
    const startedAt = performance.now();
    const conn = await this.ensureStarted(input.signal);
    const slotId = this.slot0FlushGuard.selectSlotForStatelessVerifier(conn.parallelSlots);
    const { system, user } = buildStatelessVerifierPrompt({
      userPrompt: input.userPrompt,
      candidateReply: input.candidateReply,
      toolSummaries: input.toolSummaries,
    });
    const body: Record<string, unknown> = {
      model: input.modelId?.trim() || conn.modelId,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      temperature: 0.1,
      max_tokens: 96,
      stream: false,
    };
    this.beginActiveTurn("stateless");
    try {
      const res = await this.postChatCompletion(conn, body, input.signal, "application/json", {
        enableThinking: false,
        slotId,
        cachePrompt: false,
      });
      const data = (await res.json()) as {
        choices?: { message?: { content?: string | null } }[];
      };
      const raw = stripThinkingBlocks(data.choices?.[0]?.message?.content ?? "");
      const parsed = parseStatelessVerifierResult(raw);
      return {
        ...parsed,
        slotId,
        ms: Math.round(performance.now() - startedAt),
      };
    } catch (err) {
      return {
        pass: true,
        score: 0.75,
        issue: `verifier-skipped:${err instanceof Error ? err.message.slice(0, 80) : "error"}`,
        slotId,
        ms: Math.round(performance.now() - startedAt),
      };
    } finally {
      this.endActiveTurn("stateless");
    }
  }

  /** `ProviderAdapter.complete()` over the managed loopback `llama-server` (pinned to slot 0). */
  async complete(req: ProviderCompletionRequest): Promise<ProviderResponse> {
    assertProviderClassificationAllowed(req.dataClassification, this.locality, this.id);
    const conn = await this.ensureStarted(req.signal);
    const modelId = req.modelId?.trim() || conn.modelId;
    const { system, turns } = normalizeMessagesToSimple(req.messages, req.systemPrompt);
    const messages = [
      ...(system ? [{ role: "system" as const, content: system }] : []),
      ...turns.map((t) => ({
        role: t.role,
        content: t.content,
        ...(t.toolCallId ? { tool_call_id: t.toolCallId } : {}),
      })),
    ];
    const nameMap = req.tools ? buildOpenAiToolNameMap(Object.keys(req.tools)) : undefined;
    const tools = req.tools ? convertFunctionsToOpenAiTools(req.tools, nameMap) : [];

    const baseBody: Record<string, unknown> = {
      model: modelId,
      messages,
      temperature: req.temperature ?? 0.3,
      max_tokens: req.maxTokens ?? 1024,
      ...(req.seed === undefined ? {} : { seed: req.seed }),
      stream: false,
      ...(tools.length > 0 ? { tools } : {}),
      ...(req.responseSchema
        ? {
            response_format: {
              type: "json_schema",
              json_schema: {
                name: "astra_response",
                strict: true,
                schema: req.responseSchema,
              },
            },
          }
        : {}),
    };

    this.beginActiveTurn("chat");
    try {
      const res = await this.postChatCompletion(conn, baseBody, req.signal, "application/json", {
        enableThinking: false,
        slotId: CHAT_SLOT_ID,
        cachePrompt: true,
      });
      const data = (await res.json()) as {
        choices?: {
          message?: {
            content?: string | null;
            tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[];
          };
        }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const msg = data.choices?.[0]?.message;
      const text = stripThinkingBlocks(typeof msg?.content === "string" ? msg.content : "");
      if (text && req.onTextChunk) req.onTextChunk(text);

      const toolCalls = Array.isArray(msg?.tool_calls)
        ? msg.tool_calls.map((c, idx) => {
            const wireName = c.function?.name ?? "";
            const realName = nameMap?.wireToReal.get(wireName) ?? wireName;
            let params: Record<string, unknown> = {};
            try {
              const parsed = JSON.parse(c.function?.arguments ?? "{}") as unknown;
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                params = parsed as Record<string, unknown>;
              }
            } catch {
              params = {};
            }
            return {
              id: c.id || `call_${idx}`,
              name: realName,
              params,
            };
          })
        : undefined;

      return {
        text,
        provider: "local-llama",
        modelId,
        locality: "local-loopback",
        ...(data.usage
          ? {
              usage: {
                inputTokens: data.usage.prompt_tokens ?? 0,
                outputTokens: data.usage.completion_tokens ?? 0,
                estimatedCostUsd: 0,
              },
            }
          : {}),
        ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
      };
    } finally {
      this.endActiveTurn("chat");
    }
  }

  /** `ProviderAdapter.createSession()` backed by the unified loopback `llama-server`. */
  createSession(options: {
    taskId: string;
    modelId: string;
    systemPrompt: string;
    dataClassification?: DataClassification;
  }): ChatSessionLike {
    assertProviderClassificationAllowed(
      options.dataClassification ?? "workspace",
      this.locality,
      this.id,
    );
    return new ManagedLlamaChatSession(this, options.modelId, options.systemPrompt);
  }

  /**
   * Executes a RAM-only `libmtmd` multimodal completion combining optional text, `image_url`,
   * and `input_audio` (`<= 30s`, `wav` only, strictly refused when `handsOff === true` or
   * audio input is unsupported), scrubbing all RAM audio references immediately in `finally`.
   */
  async completeMultimodal(req: ManagedLlamaMultimodalRequest): Promise<ProviderResponse> {
    assertProviderClassificationAllowed(
      req.dataClassification ?? "local-only",
      this.locality,
      this.id,
    );
    const effectiveHandsOff = this.isEffectiveHandsOff(req.handsOff);
    if (req.omniAudio && effectiveHandsOff) {
      throw new Error("Refused libmtmd input_audio transport while Hands-Off / privacy lock is active.");
    }
    const conn = await this.ensureStarted(req.signal);
    const prepared = prepareMultimodalUserContent({
      text: req.text,
      imagePngBase64: req.imagePng ? req.imagePng.toString("base64") : null,
      imageMimeType: req.imageMimeType,
      omniAudio: req.omniAudio ?? null,
      handsOff: effectiveHandsOff,
      supportsAudioInput: conn.supportsAudioInput,
      supportsVision: conn.unifiedVision,
    });
    const { parts, audioPayload, audioTaint } = prepared;
    if (parts.length === 0) {
      audioPayload?.scrub();
      throw new Error("Multimodal request requires at least text, imagePng, or omniAudio.");
    }
    if (audioTaint) {
      req.onAudioTaint?.(audioTaint);
    }

    const messages: WireMessage[] = [
      ...(req.systemPrompt?.trim() ? [{ role: "system" as const, content: req.systemPrompt.trim() }] : []),
      { role: "user" as const, content: parts },
    ];
    const statelessSlot = conn.parallelSlots >= 2 ? STATELESS_SLOT_ID : CHAT_SLOT_ID;
    const executeRequest = async (): Promise<ProviderResponse> => {
      const res = await this.postChatCompletion(
        conn,
        {
          model: conn.modelId,
          messages,
          temperature: req.temperature ?? 0.3,
          max_tokens: req.maxTokens ?? 1024,
          stream: false,
        },
        req.signal,
        "application/json",
        {
          enableThinking: false,
          slotId: statelessSlot,
          cachePrompt: false,
        },
      );
      const data = (await res.json()) as {
        choices?: { message?: { content?: string | null } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const text = stripThinkingBlocks(
        typeof data.choices?.[0]?.message?.content === "string"
          ? data.choices[0].message.content
          : "",
      );
      return {
        text,
        provider: "local-llama",
        modelId: conn.modelId,
        locality: "local-loopback",
        ...(audioTaint ? { audioTaint } : {}),
        ...(data.usage
          ? {
              usage: {
                inputTokens: data.usage.prompt_tokens ?? 0,
                outputTokens: data.usage.completion_tokens ?? 0,
                estimatedCostUsd: 0,
              },
            }
          : {}),
      };
    };

    this.beginActiveTurn("stateless");
    try {
      return audioPayload
        ? await withScrubbedOmniAudioPayload(audioPayload, () => executeRequest())
        : await executeRequest();
    } finally {
      // Strictly clear RAM-only audio payload references immediately after request completes.
      audioPayload?.scrub();
      scrubMultimodalAudioParts(parts);
      messages.length = 0;
      this.endActiveTurn("stateless");
    }
  }

  /**
   * `VisionDescriber.describeImage()` served by the SAME running `llama-server` process when
   * `mmprojPath` is configured, sharing the LLM's CUDA/Vulkan context (`+300–500 MiB` saved)
   * and pinned to slot 1 (`id_slot: 1`, `cache_prompt: false`) so mid-turn `look_at_screen`
   * never evicts slot 0's cached conversation KV/DeltaNet state.
   *
   * Also supports optional RAM-only `omniAudio` (`input_audio` alongside `image_url`) when
   * `libmtmd` audio input is active AND `handsOff === false`.
   */
  async describeImage(
    imagePng: Buffer,
    options: VisionDescribeOptions & {
      omniAudio?: OmniAudioTransportEnvelope | null;
      handsOff?: boolean;
      onAudioTaint?: (taint: AudioTaintContext) => void;
    },
  ): Promise<string | null> {
    const cfg = this.currentConfig();
    if (!cfg.enabled || !cfg.mmprojPath?.trim()) {
      return null;
    }
    const effectiveHandsOff = this.isEffectiveHandsOff(options.handsOff);
    if (options.omniAudio && effectiveHandsOff) {
      throw new Error("Refused libmtmd input_audio transport while Hands-Off / privacy lock is active.");
    }
    const conn = await this.ensureStarted(options.signal);
    if (!conn.unifiedVision) return null;

    const messages = buildVisionMessages(imagePng.toString("base64"), options) as {
      role: string;
      content: string | OpenAiMultimodalContentPart[];
    }[];
    let audioPart: OpenAiInputAudioPart | null = null;
    let audioPayload: OmniAudioInputPayload | null = null;
    if (options.omniAudio) {
      const audioCheck = validateOmniAudioEnvelope(options.omniAudio, {
        handsOff: effectiveHandsOff,
        supportsAudioInput: conn.supportsAudioInput,
      });
      if (!audioCheck.ok) {
        throw new Error(audioCheck.reason);
      }
      audioPayload = audioCheck.payload;
      options.onAudioTaint?.(audioCheck.taint);
      audioPart = {
        type: "input_audio",
        input_audio: {
          data: audioCheck.data,
          format: audioCheck.format,
        },
      };
      const userMsg = [...messages].reverse().find((m) => m.role === "user");
      if (userMsg && Array.isArray(userMsg.content)) {
        userMsg.content.push(audioPart);
      }
    }

    const statelessSlot = conn.parallelSlots >= 2 ? STATELESS_SLOT_ID : CHAT_SLOT_ID;
    const executeDescribe = async (): Promise<string | null> => {
      const res = await this.postChatCompletion(
        conn,
        {
          model: conn.modelId,
          messages,
          max_tokens: 512,
          temperature: 0.2,
          stream: false,
        },
        options.signal,
        "application/json",
        {
          enableThinking: false,
          slotId: statelessSlot,
          cachePrompt: false,
        },
      );
      const data = (await res.json()) as {
        choices?: { message?: { content?: unknown } }[];
      };
      const rawContent = data.choices?.[0]?.message?.content;
      const rawText =
        typeof rawContent === "string"
          ? rawContent
          : Array.isArray(rawContent)
            ? rawContent
                .map((part) =>
                  typeof part === "object" &&
                  part !== null &&
                  typeof (part as { text?: unknown }).text === "string"
                    ? (part as { text: string }).text
                    : "",
                )
                .join(" ")
            : "";
      const cleaned = sanitizeVisionOutput(stripThinkingBlocks(rawText));
      return cleaned.length > 0 ? cleaned : null;
    };

    this.beginActiveTurn("stateless");
    try {
      return audioPayload
        ? await withScrubbedOmniAudioPayload(audioPayload, () => executeDescribe())
        : await executeDescribe();
    } finally {
      audioPayload?.scrub();
      if (audioPart) {
        audioPart.input_audio.data = "";
      }
      this.endActiveTurn("stateless");
    }
  }

  /**
   * Saves the static stock base-prefix KV/checkpoint snapshot (`base_system_<modelSha16>_<promptSha16>.bin`)
   * strictly when opt-in caching is active, zero-PII prompt validation passes, and Hands-Off is inactive.
   */
  async saveStaticBasePrefixSlot(
    staticBasePrompt: string,
    options?: { signal?: AbortSignal; hostName?: string },
  ): Promise<{ ok: true; fileName: string } | { ok: false; reason: string }> {
    if (this.isEffectiveHandsOff()) {
      return { ok: false, reason: "Static base-prefix slot save refused while Hands-Off / privacy lock is active." };
    }
    const cfg = this.currentConfig();
    if (cfg.enableStaticBasePrefixCache !== true) {
      return { ok: false, reason: "Static base-prefix cache is disabled (opt-in only)." };
    }
    const promptCheck = validateStaticBasePrefixPrompt(staticBasePrompt, {
      ...(options?.hostName !== undefined ? { hostName: options.hostName } : {}),
    });
    if (!promptCheck.ok) {
      return { ok: false, reason: promptCheck.reason };
    }
    const conn = await this.ensureStarted(options?.signal);
    if (!conn.staticBasePrefixCacheActive || !conn.staticSlotCacheDir) {
      return {
        ok: false,
        reason:
          "Static base-prefix slot cache is not active on this server (missing --slot-save-path or DeltaNet --ctx-checkpoints support).",
      };
    }
    const fileName = buildStaticBasePrefixSlotFileName(
      cfg.staticBasePrefixModelSha256?.trim() || conn.modelPath,
      staticBasePrompt,
    );
    if (!STATIC_BASE_PREFIX_SLOT_FILE_RE.test(fileName)) {
      return { ok: false, reason: "Generated static slot filename failed strict naming check." };
    }
    const res = await this.fetchImpl(`${conn.baseUrl}/slots/${CHAT_SLOT_ID}?action=save`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${conn.apiKey}`,
      },
      body: JSON.stringify({ filename: fileName }),
      signal: options?.signal ?? AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      return { ok: false, reason: `llama-server slot save returned HTTP ${res.status}.` };
    }
    return { ok: true, fileName };
  }

  /**
   * Restores a verified zero-PII static stock base-prefix snapshot (`base_system_<modelSha16>_<promptSha16>.bin`)
   * into slot 0, strictly gated on zero-PII validation and DeltaNet `--ctx-checkpoints` support.
   */
  async restoreStaticBasePrefixSlot(
    staticBasePrompt: string,
    options?: { signal?: AbortSignal; hostName?: string },
  ): Promise<{ ok: true; fileName: string } | { ok: false; reason: string }> {
    if (this.isEffectiveHandsOff()) {
      return {
        ok: false,
        reason: "Static base-prefix slot restore refused while Hands-Off / privacy lock is active.",
      };
    }
    const cfg = this.currentConfig();
    if (cfg.enableStaticBasePrefixCache !== true) {
      return { ok: false, reason: "Static base-prefix cache is disabled (opt-in only)." };
    }
    const promptCheck = validateStaticBasePrefixPrompt(staticBasePrompt, {
      ...(options?.hostName !== undefined ? { hostName: options.hostName } : {}),
    });
    if (!promptCheck.ok) {
      return { ok: false, reason: promptCheck.reason };
    }
    const conn = await this.ensureStarted(options?.signal);
    if (!conn.staticBasePrefixCacheActive || !conn.staticSlotCacheDir) {
      return {
        ok: false,
        reason:
          "Static base-prefix slot restore blocked (missing --slot-save-path or DeltaNet --ctx-checkpoints PR #24785 support).",
      };
    }
    const fileName = buildStaticBasePrefixSlotFileName(
      cfg.staticBasePrefixModelSha256?.trim() || conn.modelPath,
      staticBasePrompt,
    );
    if (!STATIC_BASE_PREFIX_SLOT_FILE_RE.test(fileName)) {
      return { ok: false, reason: "Generated static slot filename failed strict naming check." };
    }
    const res = await this.fetchImpl(`${conn.baseUrl}/slots/${CHAT_SLOT_ID}?action=restore`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${conn.apiKey}`,
      },
      body: JSON.stringify({ filename: fileName }),
      signal: options?.signal ?? AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      return { ok: false, reason: `llama-server slot restore returned HTTP ${res.status}.` };
    }
    return { ok: true, fileName };
  }

  /**
   * Evicts all `base_system_*.bin` static base-prefix slot cache files on `handsOff`,
   * `screen-lock`, or model change.
   */
  async wipeStaticBasePrefixCache(
    reason: "hands-off" | "screen-lock" | "model-change" | "manual" = "manual",
  ): Promise<number> {
    void reason;
    const cfg = this.currentConfig();
    const targetDir =
      this.conn?.staticSlotCacheDir ??
      this.lastStaticSlotCacheDir ??
      cfg.slotCacheDir ??
      this.opts.slotCacheDir ??
      null;
    if (!targetDir) return 0;
    const dataDir = cfg.dataDir ?? this.opts.dataDir ?? null;
    const removed = await wipeStaticBasePrefixCacheDir(targetDir, { dataDir });
    this.runningStaticBasePrefixCacheActive = false;
    this.runningStaticBasePrefixFileName = null;
    return removed;
  }

  /**
   * Privacy-boundary handler (`hands-off` / `screen-lock` / `revoked`): immediately kills
   * all active `llama-rpc` tunnels (locking/revoking in `< 100 ms`), stops `llama-server`,
   * releases all RAM-only `--cache-ram` prompt-cache pages, clears cached token-bias tables,
   * and wipes any opt-in `userCacheDir/llama-slots` static base-prefix `.bin` files.
   */
  async onPrivacyBoundary(reason: LlamaRpcPrivacyBoundary = "hands-off"): Promise<void> {
    await this.opts.rpcTunnelManager?.onPrivacyBoundary(reason);
    await this.stop();
    await this.wipeStaticBasePrefixCache(reason === "revoked" ? "hands-off" : reason);
  }

  /**
   * Yields GPU VRAM (e.g. when `GameWatch` enters fullscreen gaming):
   * - Always drains active in-flight turns (`activeTurns === 0`) unless `force: true`.
   * - In GameWatch mode (`respectMidChatGrace: true`, `reason: "game-watch"`, or `gpuBusy() === true`),
   *   honors the 3–5 s yield cooldown (`yieldCooldownMs = 4_000`) and 60 s mid-chat grace window
   *   (`midChatYieldGraceMs = 60_000`), deferring teardown cleanly so rapid Alt-Tab or active
   *   conversations never lose VRAM state mid-exchange.
   */
  async yieldGpu(options?: ManagedLlamaYieldOptions): Promise<ManagedLlamaYieldResult> {
    if (options?.force === true) {
      this.clearDeferredYieldTimer();
      const wasRunning = this.child !== null;
      await this.stop();
      if (wasRunning) {
        this.lastYieldAtMs = this.now();
      }
      return {
        yielded: wasRunning,
        deferred: false,
        drainedActiveTurns: false,
        reason: options.reason ?? "forced",
      };
    }

    let drainedActiveTurns = false;
    if (this.activeTurns > 0) {
      const drainTimeout =
        options?.drainTimeoutMs ??
        this.opts.activeTurnDrainTimeoutMs ??
        DEFAULT_ACTIVE_TURN_DRAIN_MS;
      await this.waitForActiveTurnsDrain(drainTimeout);
      drainedActiveTurns = true;
    }

    const isGameWatchMode =
      options?.respectMidChatGrace === true ||
      options?.reason === "game-watch" ||
      (options?.respectMidChatGrace !== false && this.opts.gpuBusy?.() === true);

    if (isGameWatchMode) {
      const nowMs = this.now();
      const cooldownMs = Math.max(
        0,
        Math.trunc(options?.cooldownMs ?? this.opts.yieldCooldownMs ?? DEFAULT_YIELD_COOLDOWN_MS),
      );
      if (cooldownMs > 0 && this.lastYieldAtMs > 0) {
        const elapsed = nowMs - this.lastYieldAtMs;
        if (elapsed < cooldownMs) {
          const retryAfterMs = Math.max(1, cooldownMs - elapsed);
          this.scheduleDeferredYield(retryAfterMs, options);
          return {
            yielded: false,
            deferred: true,
            drainedActiveTurns,
            retryAfterMs,
            reason: "cooldown",
          };
        }
      }

      const graceMs = Math.max(
        0,
        Math.trunc(
          options?.graceMs ?? this.opts.midChatYieldGraceMs ?? DEFAULT_MID_CHAT_YIELD_GRACE_MS,
        ),
      );
      if (graceMs > 0 && this.lastChatTurnEndedAtMs > 0) {
        const elapsedSinceChat = nowMs - this.lastChatTurnEndedAtMs;
        if (elapsedSinceChat < graceMs) {
          const retryAfterMs = Math.max(1, graceMs - elapsedSinceChat);
          this.scheduleDeferredYield(retryAfterMs, options);
          return {
            yielded: false,
            deferred: true,
            drainedActiveTurns,
            retryAfterMs,
            reason: "mid-chat-grace",
          };
        }
      }
    }

    if (!this.child) {
      return {
        yielded: false,
        deferred: false,
        drainedActiveTurns,
        reason: "not-running",
      };
    }

    this.clearDeferredYieldTimer();
    await this.stop();
    this.lastYieldAtMs = this.now();
    return {
      yielded: true,
      deferred: false,
      drainedActiveTurns,
      reason: options?.reason ?? "yielded",
    };
  }

  private scheduleDeferredYield(delayMs: number, options?: ManagedLlamaYieldOptions): void {
    this.clearDeferredYieldTimer();
    const targetChild = this.child;
    if (!targetChild) return;
    this.deferredYieldTimer = setTimeout(() => {
      this.deferredYieldTimer = null;
      if (this.child !== targetChild) return;
      if (this.opts.gpuBusy && this.opts.gpuBusy() !== true) return;
      void this.yieldGpu(options).catch(() => undefined);
    }, Math.max(1, delayMs));
    this.deferredYieldTimer.unref();
  }

  private async stopInternal(): Promise<void> {
    this.clearIdleTimer();
    this.clearDeferredYieldTimer();
    this.tokenBiasCache.clear();
    const child = this.child;
    this.child = null;
    this.conn = null;
    this.runningKey = null;
    this.runningRpcEndpoints = [];
    this.runningAsymmetricKvActive = false;
    if (child) {
      await this.terminateChild(child);
    }
    await this.opts.rpcTunnelManager?.killAll("llama-server-stop", { lock: false });
    this.hostRamKvTierManager.evictAll("llama-server-stop");
    await this.opts.resourceGovernor?.releaseSlot("llm");
  }

  async stop(): Promise<void> {
    this.disposeGeneration += 1;
    this.starting = null;
    await this.stopInternal();
  }

  async dispose(): Promise<void> {
    await this.stop();
  }
}
