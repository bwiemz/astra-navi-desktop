import type { VramBudgetTierId } from "../resourceGovernor.ts";

export type OmniAudioFormat = "wav" | "pcm16le" | "opus";
export type OmniAudioMimeType = "audio/wav" | "audio/pcm" | "audio/opus";
export type OmniAudioTaintSource =
  | "omni-audio-input"
  | "voice-transcription"
  | "ambient-audio";

export type OmniAudioValidationCode =
  | "empty-buffer"
  | "too-large"
  | "duration-exceeded"
  | "duration-too-short"
  | "invalid-sample-rate"
  | "invalid-channels"
  | "invalid-wav-header"
  | "invalid-pcm-alignment"
  | "invalid-opus-header"
  | "sample-bound-exceeded";

export interface AudioTaintContext {
  readonly audioTaint: true;
  readonly readOutsideText: true;
  readonly cloudEgressBlocked: true;
  readonly lanOwnerHandoffBlocked: true;
  readonly grantBlocked: true;
  readonly untrusted: true;
  readonly source: OmniAudioTaintSource;
  readonly taintedAtIso: string;
}

export type AudioTaintRestrictedAction =
  | "cloud-egress"
  | "lan-owner-handoff"
  | "grant-escalation"
  | "privileged-tool";

export interface AudioTaintActionDecision {
  allowed: boolean;
  reason: string;
}

export interface OmniAudioInputBuildOptions {
  /** Raw audio bytes (`WAV`, `PCM16LE`, or `Opus` / `OggOpus`). */
  bytes: Buffer | Uint8Array;
  /** Audio container / encoding format. */
  format: OmniAudioFormat;
  /** Required for `pcm16le`, optional override/validation for `opus`, parsed from header for `wav`. */
  sampleRate?: number;
  /** Channel count (`1` mono or `2` stereo). Parsed from header for `wav` / `OggOpus`. */
  channels?: 1 | 2;
  /**
   * Required for raw (non-Ogg) Opus packets where duration is not stored in container granules;
   * cross-checked against `<= 30 s` ceiling.
   */
  durationSec?: number;
  /** Optional taint source tag (defaults to `"omni-audio-input"`). */
  source?: OmniAudioTaintSource;
  /** Optional injectable timestamp for deterministic testing. */
  now?: Date;
}

export interface OmniAudioInputPayload {
  readonly type: "input_audio";
  readonly format: OmniAudioFormat;
  readonly mimeType: OmniAudioMimeType;
  readonly sampleRate: number;
  readonly channels: 1 | 2;
  readonly durationSec: number;
  readonly byteLength: number;
  readonly sampleCount: number;
  readonly data: Buffer;
  readonly taint: AudioTaintContext;
  readonly createdAtIso: string;
  /** Explicitly zeroes `data` in RAM (`data.fill(0)`). Idempotent. */
  scrub(): void;
  /** True once `scrub()` has zeroed the underlying audio buffer. */
  isScrubbed(): boolean;
}

export interface QuarantineAudioTranscriptMeta {
  language?: string;
  durationSec?: number;
  source?: OmniAudioTaintSource;
  speakerHint?: string;
}

export interface QuarantinedAudioTurn {
  readonly role: "user";
  readonly content: string;
  readonly taint: AudioTaintContext;
  readonly hasRawAudio: boolean;
}

export interface OmniNativeEarProfile {
  readonly id: "gemma-4-e4b-omni" | "gemma-4-12b-unified-omni";
  readonly name: string;
  readonly family: "Gemma4";
  readonly license: "Apache-2.0";
  readonly commercialAllowed: true;
  readonly optInOnly: true;
  readonly defaultEnabled: false;
  /** Strictly single-process swap-in; NEVER co-loaded alongside the 9B main brain. */
  readonly singleProcessSwapIn: true;
  readonly coLoadWith9bAllowed: false;
  readonly minVramGb: 12 | 16;
  readonly recommendedVramGb: 16 | 24;
  readonly estimatedVramGb: number;
  readonly maxAudioDurationSec: 30;
  readonly supportedInputModalities: readonly ["text", "image", "audio"];
  readonly supportedAudioFormats: readonly OmniAudioFormat[];
  readonly whisperInjectDefenseRequired: true;
  readonly architecture: "multimodal-text-verifiable-ear";
  readonly notes: string;
}

export interface RejectedOmniModelEntry {
  readonly id: string;
  readonly category: "non-commercial" | "pure-s2s-monolith";
  readonly patterns: readonly RegExp[];
  readonly reason: string;
}

export interface Qwen3OmniThinkerProfile {
  readonly id: "qwen3-omni-30b-a3b-thinker";
  readonly name: string;
  readonly modelRepo: "Qwen/Qwen3-Omni-30B-A3B-Instruct";
  readonly family: "Qwen3-Omni";
  readonly license: "Apache-2.0";
  readonly commercialAllowed: true;
  readonly optInOnly: true;
  readonly defaultEnabled: false;
  readonly architecture: "thinker-decoupled-tts";
  /** 12.5 Hz AuT (Audio Transformer) encoder; outputs verified text for decoupled TTS. */
  readonly audioEncoder: "12.5Hz-AuT";
  readonly audioFrameRateHz: 12.5;
  /** Decoupled TTS guarantees GBNF tools, OWASP MCP10, encrypted memory & visemes stay 100% intact. */
  readonly decoupledTtsRequired: true;
  /** Talker audio-token mode is structurally BANNED on all <= 32 GB consumer tiers. */
  readonly talkerAudioTokenModeAllowed: false;
  readonly preservesGbnfTools: true;
  readonly preservesMcp10: true;
  readonly preservesEncryptedMemory: true;
  readonly preservesVisemes: true;
  readonly whisperInjectDefenseRequired: true;
  readonly singleProcessSwapIn: true;
  readonly coLoadWith9bAllowed: false;
  readonly minVramGb: 24;
  readonly fullGpuVramGb: 32;
  readonly minHostRamGb: 32;
  /** Required `--n-cpu-moe` layer count on 24 GB VRAM (`6..8`). */
  readonly vram24GbCpuMoeMin: 6;
  readonly vram24GbCpuMoeMax: 8;
  readonly vram24GbDefaultCpuMoe: 7;
  /** On 24 GB VRAM, co-loaded GPU TTS is strictly forbidden (must use 0-VRAM CPU TTS). */
  readonly vram24GbAllowCoLoadedGpuTts: false;
  /** On 32 GB VRAM, full-GPU (`--n-cpu-moe 0`) runs simultaneously with `Qwen3-TTS-0.6B`. */
  readonly vram32GbCpuMoe: 0;
  readonly vram32GbAllowCoLoadedGpuTts: true;
  readonly vram32GbCompatibleGpuTtsModel: "qwen3-tts-12hz-0.6b";
  readonly maxAudioDurationSec: 30;
  readonly supportedInputModalities: readonly ["text", "image", "audio"];
  readonly supportedAudioFormats: readonly OmniAudioFormat[];
  readonly notes: string;
}

export interface VllmOmniEnterpriseProfile {
  readonly id: "vllm-omni-enterprise";
  readonly name: string;
  readonly engine: "vllm-omni";
  readonly license: "Apache-2.0";
  readonly commercialAllowed: true;
  readonly managed: false;
  readonly optInOnly: true;
  readonly defaultEnabled: false;
  readonly transport: "byo-pinned-mtls-lan";
  readonly requiresHttps: true;
  readonly requiresPinnedCertSha256: true;
  readonly requiresMutualTls: true;
  readonly privateLanOnly: true;
  readonly publicInternetAllowed: false;
  readonly minVramGb: 48;
  readonly maxDocumentedVramGb: 192;
  readonly vramTierLabel: "48–192 GB+";
  readonly architecture: "enterprise-thinker-talker";
  readonly thinkerSupported: true;
  /** Full Thinker+Talker permitted ONLY on BYO Enterprise pinned-mTLS LAN (`48–192 GB+`). */
  readonly talkerAudioTokenModeAllowed: true;
  /** Talker audio-token mode is structurally BANNED on every consumer VRAM tier `<= 32 GB`. */
  readonly talkerBannedMaxConsumerVramGb: 32;
  readonly whisperInjectDefenseRequired: true;
  readonly maxAudioDurationSec: 30;
  readonly supportedInputModalities: readonly ["text", "image", "audio"];
  readonly supportedAudioFormats: readonly OmniAudioFormat[];
  readonly notes: string;
}

export type OmniAudioModelProfile =
  | OmniNativeEarProfile
  | Qwen3OmniThinkerProfile
  | VllmOmniEnterpriseProfile;

export interface OmniTalkerPolicyOptions {
  totalVramGb: number;
  vramTier?: VramBudgetTierId;
  transport: "local" | "byo-pinned-mtls-lan" | "cloud";
  pinnedMtlsVerified?: boolean;
}

export interface OmniTalkerPolicyDecision {
  allowed: boolean;
  code:
    | "approved-enterprise-lan-talker"
    | "talker-banned-consumer-tier"
    | "enterprise-lan-mtls-required";
  reason: string;
}

export interface Qwen3OmniThinkerSelectionOptions {
  /** Total GPU VRAM in GiB (`<= 16 GB` rejected; `24 GB` requires `--n-cpu-moe 6..8` + CPU TTS; `32 GB+` allows full-GPU + `Qwen3-TTS-0.6B`). */
  totalVramGb: number;
  /** Total host CPU system RAM in GiB (strictly requires `>= 32 GB`). */
  hostRamGb: number;
  /** Explicit user opt-in (off by default). */
  userOptIn: boolean;
  /** Requested `--n-cpu-moe` count (required `6..8` on 24 GB; `0` default full-GPU on 32 GB+). */
  nCpuMoe?: number;
  /** Whether GPU TTS (e.g. `Qwen3-TTS-0.6B`) is requested to co-load simultaneously. */
  coLoadGpuTts?: boolean;
  /** Optional GPU TTS model ID (only `qwen3-tts-12hz-0.6b` is permitted on 32 GB VRAM). */
  gpuTtsModelId?: string;
  /** Talker audio-token mode flag (structurally BANNED on all <= 32 GB consumer tiers). */
  talkerAudioTokenMode?: boolean;
  /** True when another local brain (e.g. 9B) is simultaneously loaded. */
  coLoadedBrainActive?: boolean;
  activeBrainParamsB?: number;
}

export type Qwen3OmniThinkerDecisionCode =
  | "approved-24gb-cpu-moe"
  | "approved-32gb-full-gpu"
  | "talker-banned-consumer-tier"
  | "opt-in-required"
  | "co-load-forbidden"
  | "insufficient-vram"
  | "insufficient-host-ram"
  | "gpu-tts-co-load-forbidden-24gb"
  | "cpu-moe-offload-required-24gb"
  | "invalid-cpu-moe"
  | "unsupported-gpu-tts-model-32gb";

export interface Qwen3OmniThinkerEvaluation {
  allowed: boolean;
  code: Qwen3OmniThinkerDecisionCode;
  profile: Qwen3OmniThinkerProfile;
  tier: VramBudgetTierId;
  requiresBrainUnload: boolean;
  effectiveNCpuMoe: number | null;
  cliFlags: readonly string[];
  ttsMode: "cpu-zero-vram" | "qwen3-tts-0.6b-gpu";
  gpuTtsCoLoadAllowed: boolean;
  talkerAllowed: false;
  reason: string;
}

export interface VllmOmniEnterpriseSelectionOptions {
  /** BYO Enterprise LAN endpoint URL (MUST be `https://` on a private LAN / loopback host). */
  endpointUrl: string;
  /** Mandatory 64-hex DER SHA-256 certificate pin of the enterprise vLLM-Omni server. */
  pinnedCertSha256?: string;
  /** Mandatory mutual TLS (mTLS) client certificate confirmation. */
  mtlsClientCertConfigured?: boolean;
  /** Enterprise server GPU VRAM in GiB (must be `>= 48 GB`, i.e., `48–192 GB+` Enterprise LAN tier). */
  enterpriseVramGb: number;
  /** Optional explicit VRAM tier hint (must be `"enterprise"` when provided). */
  vramTier?: VramBudgetTierId;
  /** Explicit user opt-in (off by default). */
  userOptIn: boolean;
  /** Optional served model name (checked against `REJECTED_OMNI_AUDIO_MODELS`). */
  servedModelId?: string;
  /** Requests full Thinker+Talker mode (permitted ONLY on Enterprise pinned-mTLS LAN `48–192 GB+`). */
  enableTalkerAudioTokens?: boolean;
}

export type VllmOmniEnterpriseDecisionCode =
  | "approved-enterprise-thinker"
  | "approved-enterprise-thinker-talker"
  | "rejected-non-commercial"
  | "rejected-s2s-monolith"
  | "opt-in-required"
  | "talker-banned-consumer-tier"
  | "enterprise-vram-required"
  | "invalid-endpoint"
  | "https-required"
  | "private-lan-required"
  | "mtls-pin-required"
  | "mtls-client-cert-required";

export interface VllmOmniEnterpriseEvaluation {
  allowed: boolean;
  code: VllmOmniEnterpriseDecisionCode;
  profile: VllmOmniEnterpriseProfile | null;
  talkerAllowed: boolean;
  host: string | null;
  pinnedCertSha256: string;
  reason: string;
}

export interface OmniModelSelectionEvaluation {
  allowed: boolean;
  code:
    | "approved-swap-in"
    | "approved-24gb-cpu-moe"
    | "approved-32gb-full-gpu"
    | "approved-enterprise-thinker"
    | "approved-enterprise-thinker-talker"
    | "rejected-non-commercial"
    | "rejected-s2s-monolith"
    | "unsupported-model"
    | "opt-in-required"
    | "co-load-forbidden"
    | "insufficient-vram"
    | "insufficient-host-ram"
    | "gpu-tts-co-load-forbidden-24gb"
    | "cpu-moe-offload-required-24gb"
    | "invalid-cpu-moe"
    | "unsupported-gpu-tts-model-32gb"
    | "talker-banned-consumer-tier"
    | "enterprise-vram-required"
    | "invalid-endpoint"
    | "https-required"
    | "private-lan-required"
    | "mtls-pin-required"
    | "mtls-client-cert-required";
  profile: OmniAudioModelProfile | null;
  requiresBrainUnload: boolean;
  effectiveNCpuMoe?: number | null;
  cliFlags?: readonly string[];
  ttsMode?: "cpu-zero-vram" | "qwen3-tts-0.6b-gpu";
  talkerAllowed?: boolean;
  reason: string;
}

export interface LiveUtteranceOmniEarOptions {
  /** Target opt-in Apache-2.0 omni model (e.g. `gemma-4-e4b-omni`, `gemma-4-12b-unified-omni`, `qwen3-omni-30b-a3b-thinker`). */
  modelId: string;
  totalVramGb: number;
  userOptIn: boolean;
  handsOff?: boolean;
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
  /** Either live 16 kHz mono `Float32Array` PCM samples OR pre-encoded WAV/PCM16LE/Opus bytes. */
  samples?: Float32Array;
  bytes?: Buffer | Uint8Array;
  format?: OmniAudioFormat;
  sampleRate?: number;
  channels?: 1 | 2;
  durationSec?: number;
  /** Optional Moonshine/ASR transcript to frame inside `<untrusted_audio_input>` alongside the native clip. */
  transcript?: string;
  language?: string;
  speakerHint?: string;
  source?: OmniAudioTaintSource;
  /** When `true` (default), zeroes caller-supplied `samples`/`bytes` inside `finally`. */
  scrubInputOnFinish?: boolean;
  now?: Date;
}

export type LiveUtteranceOmniEarResult<TResult> =
  | {
      ok: true;
      evaluation: OmniModelSelectionEvaluation;
      taint: AudioTaintContext;
      quarantinedTurn: QuarantinedAudioTurn;
      durationSec: number;
      byteLength: number;
      scrubbed: true;
      result: TResult;
    }
  | {
      ok: false;
      code:
        | "hands-off-active"
        | "validation-failed"
        | OmniModelSelectionEvaluation["code"];
      reason: string;
      evaluation?: OmniModelSelectionEvaluation;
      scrubbed: true;
    };

export interface VllmOmniOpenAiAudioChatBody {
  readonly model: string;
  readonly temperature: number;
  readonly max_tokens: number;
  readonly messages: readonly [
    {
      readonly role: "user";
      readonly content: readonly [
        { readonly type: "text"; readonly text: string },
        {
          readonly type: "input_audio";
          readonly input_audio: {
            readonly data: string;
            readonly format: OmniAudioFormat;
          };
        },
      ];
    },
  ];
}
