import type { ChildProcess } from "node:child_process";
import type { WireContextMessage } from "../contextFit.ts";
import type {
  GpuQuantProfile,
  LlamaServerFp4Support,
  NvidiaGpuInfo,
} from "../gpuQuantSupport.ts";

export type ExecutionEngineProfileId =
  | "speculative-ar-default"
  | "lumine2-streaming"
  | "rwkv7-o1-recurrent"
  | "block-diffusion-optin"
  | "mamba3-mimo-optin"
  | "titans-shadow-optin"
  | "huginn-looped-optin";
import type { HostRamKvTierManager } from "../hostRamKvTiering.ts";
import type { SpeculativeDecodingMode } from "../kvCompression.ts";
import type { LlamaRpcTunnelManager, LlamaRpcTunnelSpec } from "../llamaRpcTunnel.ts";
import type {
  PromptReadProgress,
  StreamDeadline,
  StreamLimits,
} from "../llamaStreamDeadline.ts";
import type { BrainModel, LlamaCliKvPrecision, SpeculativeDraftSpecType } from "../models.ts";
import type { AudioTaintContext, OmniAudioInputPayload } from "../omniAudioInput.ts";
import type { ChatSessionPromptOptions, OpenAiToolNameMap } from "../openaiBackend.ts";
import type { DataClassification } from "../providers/types.ts";
import type { ResourceGovernor } from "../resourceGovernor.ts";
import type { ThinkingSlotPolicy, TtcTier } from "../ttcRouter.ts";
import type { CbEvalResidualTelemetry } from "../whiteBoxProbes.ts";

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
/**
 * Neutral repeat penalty (`1.0`, matching official Qwen3.5/Qwen3.6/Qwen4/Muse-Glimmer model cards):
 * `repeat_penalty > 1.0` distorts target logits relative to lossless DFlash/MTP drafters, and even
 * sending `repeat_last_n: 64` alongside `repeat_penalty: 1.0` keeps llama-server's penalty sampler
 * active and costs 12–33% decode throughput on Qwen4-35B / Muse-Glimmer-1.5 (RTX PRO 4500 probe).
 * Both fields are omitted on the wire when `DEFAULT_LLAMA_REPEAT_PENALTY === 1.0`; Astra's
 * `StreamingJsonParamGuard` + `ToolLoopGuard` already guard against runaway loops.
 */
export const DEFAULT_LLAMA_REPEAT_PENALTY = 1.0;
export const DEFAULT_LLAMA_REPEAT_LAST_N = 64;
/** Default 3–5 s GameWatch yield cooldown preventing rapid Alt-Tab VRAM thrashing. */
export const DEFAULT_YIELD_COOLDOWN_MS = 4_000;
/** Default 60 s mid-chat grace window before GameWatch unloads an active conversation's GPU slot. */
export const DEFAULT_MID_CHAT_YIELD_GRACE_MS = 60_000;
/** Default maximum time `yieldGpu()` waits for an active in-flight turn to drain before terminating. */
export const DEFAULT_ACTIVE_TURN_DRAIN_MS = 15_000;
export const DEFAULT_STARTUP_TIMEOUT_MS = 45_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
export const DEFAULT_IDLE_UNLOAD_MS = 0; // Managed main LLM stays warm unless user/governor/game yields it.
export const DEFAULT_KILL_TIMEOUT_MS = 2_000;
export const MAX_STDERR_TAIL_CHARS = 4_096;
/** Typical CUDA/Vulkan driver context saved when unifying LLM + mmproj Vision in one llama-server process. */
export const ESTIMATED_UNIFIED_CUDA_SAVED_MB = 400;

export type OmniAudioSource = "mic-ptt" | "mic-wake" | "ambient" | "remote-opus";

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
  /** Optional minimum speculative draft tokens (`--spec-draft-n-min N`, probed-only). */
  specDraftNMin?: number | null;
  /** Optional greedy speculative draft probability floor (`--spec-draft-p-min P`, probed-only). */
  specDraftPMin?: number | null;
  /** Optional external speculative draft GGUF (`-md`) when MTP is off (or standalone MTP/DFlash head). */
  draftModelPath?: string | null;
  /** Optional expected 64-hex SHA-256 of `draftModelPath`, verified fail-closed before passing `-md`. */
  draftModelSha256?: string | null;
  /** GPU offload layer count for external draft model (`-ngld`, defaults to `99` on GPU when VRAM fits). */
  draftGpuLayers?: number | "all" | "auto" | "0" | null;
  /** Logical prefill batch size (`-b`, probed-only; scaled down gracefully on `<= 8 GB` cards). */
  batchSize?: number | null;
  /** Physical prefill micro-batch size (`-ub`, probed-only; scaled down gracefully on `<= 8 GB` cards). */
  ubatchSize?: number | null;
  /** Suffix KV reuse minimum chunk (`--cache-reuse N`, probed-only; `0` or `null` disables). */
  cacheReuseTokens?: number | null;
  /** Optional local models directory used to auto-discover pinned lossless draft/DFlash GGUFs. */
  modelsDir?: string | null;
  /** Optional total GPU VRAM in bytes (used for `<= 8 GB` batch/draft VRAM budget gating). */
  totalVramBytes?: number | null;
  /** Optional free GPU VRAM in bytes (used for draft/MTP VRAM budget gating). */
  freeVramBytes?: number | null;
  /** Granular MoE expert CPU offload count (`--n-cpu-moe N`, clamped 1..256). */
  cpuMoeLayers?: number | null;
  /** Explicit MoE tensor override (`-ot`, e.g. `".ffn_.*_exps.=CPU"`). */
  moeTensorOverride?: string | null;
  moeCacheSizeMb?: number;
  moeCacheCpuShare?: number;
  /**
   * Explicit prompt-cache RAM ceiling in MiB (`--cache-ram <MiB>`).
   * When omitted, it is `0` where a one-off call always fits beside the conversation
   * (`resolveSharedCells`), else what the cache is needed for (`fitCacheRam`), at most
   * `1024` for `<= 16 GiB` of host RAM, `2048` for `<= 32 GiB` and `4096` above, so
   * `llama-server` never silently defaults to `8192 MiB`.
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
  /** Optional speculative decoding mode (`"auto" | "none" | "mtp" | "eagle3" | "external_draft" | "ngram-mod" | "ngram-map-k4v" | "draft-simple" | "draft-dflash" | "draft-dflash2" | "draft-mtp,ngram-mod"`). */
  speculativeMode?: SpeculativeDecodingMode;
  /** Optional `--ctx-checkpoints <N>` override (DeltaNet/hybrid-linear models default to 12, less on machines with little RAM; pass `null` to omit). */
  ctxCheckpoints?: number | null;
  /** Optional `--checkpoint-min-step <N>` spacing in tokens when probed supported (the default goes by the context; pass `null` to omit). */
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
  /** Phase v8.2 / v9.2 execution engine profile (`speculative-ar-default | lumine2-streaming | rwkv7-o1-recurrent | block-diffusion-optin | mamba3-mimo-optin | titans-shadow-optin | huginn-looped-optin`). */
  executionEngineProfile?: ExecutionEngineProfileId;
}

export interface ResolvedManagedLoraSpec {
  adapterPath: string;
  adapterSha256?: string | null;
  baseModelSha256?: string | null;
  baseModelId?: string | null;
  epochId?: string | null;
  scale?: number | null;
}

/** Slots of the managed server when nothing else is configured, saved or not. */
export const DEFAULT_PARALLEL_SLOTS = 2;

export const DEFAULT_MANAGED_LLAMA_SERVER_CONFIG: Readonly<ManagedLlamaServerConfig> = {
  enabled: false,
  modelPath: "",
  contextSize: 16_384,
  gpuLayers: "99",
  flashAttention: true,
  kvCachePrecision: "q8_0",
  enableMtp: false,
  speculativeMode: "auto",
  cpuMoeLayers: null,
  parallelSlots: DEFAULT_PARALLEL_SLOTS,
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
  activeLoraProjectScopeId?: string | null;
  lastLoraHotSwapMs?: number | null;
  loraIncompatibleReason?: string | null;
  turboQuantActive?: boolean;
  expectedAttentionActive?: boolean;
  eagle3Enabled?: boolean;
  activeSpecType?: string;
  activeDraftModelPath?: string | null;
  /** The draft that lay ready and is not in use since the last start, with the reason. */
  unusedDraft?: UnusedDraft | null;
  batchSize?: number | null;
  ubatchSize?: number | null;
  cacheReuseTokens?: number | null;
  hiddenStateProbeEnabled?: boolean;
  rpcEndpoints?: readonly string[];
  activeTurns?: number;
  requestedExecutionEngineProfile?: ExecutionEngineProfileId;
  activeExecutionEngineProfile?: ExecutionEngineProfileId;
  executionEngineFallbackOccurred?: boolean;
  executionEngineFallbackCode?: string | null;
  executionEngineFallbackReason?: string | null;
  executionEngineLaunchArgOverrides?: readonly string[];
  aotWarmupExecuted?: boolean;
  aotWarmupMs?: number | null;
  aotWarmupError?: string | null;
  lastError: string | null;
}

export interface UnusedDraft {
  readonly draftPath: string;
  /**
   * - `no-help`: too few of its words were right. It stays off while the settings are the same.
   * - `damaged`: it does not have the SHA-256 it should have.
   * - `no-room`: too little of the card's memory was free.
   * - `processor`: the model runs without the card.
   */
  readonly why: "no-help" | "damaged" | "no-room" | "processor";
  /** When the file was last written, to tell it from one fetched since; null when it is gone. */
  readonly writtenAtMs: number | null;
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
  /** Asked before each start, with the model's file: the server is not started when it throws. */
  checkModelFile?: (modelPath: string) => Promise<void>;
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
  /** Whether any adapter is active at all; false spares hashing the model file for one. */
  hasActiveLora?: () => Promise<boolean>;
  /** Optional async/sync resolver supplying the active Ed25519-verified SDFT LoRA GGUF adapter path. */
  resolveActiveLora?: (context?: {
    modelPath: string;
    modelId?: string;
    baseModelSha256: string | null;
  }) => Promise<ResolvedManagedLoraSpec | null> | ResolvedManagedLoraSpec | null;
  /** Optional async/sync resolver supplying the immutable static system prompt + canonical core tool schemas for automatic boot/idle slot-0 KV prewarm. */
  slot0PrewarmProvider?: Slot0PrewarmProvider;
  fetchImpl?: typeof fetch;
  spawnImpl?: ManagedLlamaSpawnFn;
  allocatePort?: () => Promise<number>;
}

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
  /** Probed `/v1/audio/speech` streaming TTS endpoint capability (`llama-server` mainline / Hibiki-Mimi). */
  supportsAudioSpeech?: boolean;
  /** Probed `/v1/audio/transcriptions` speech-to-text endpoint capability. */
  supportsAudioTranscriptions?: boolean;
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
  /** Probed `--spec-type draft-dflash` block-diffusion drafter support. */
  supportsDflash?: boolean;
  /** Probed `--spec-type draft-dflash2` block-diffusion drafter support. */
  supportsDflash2?: boolean;
  /** Probed `--spec-type ngram-mod` prompt-lookup speculative decoding support. */
  supportsNgramMod?: boolean;
  /** Probed `--spec-type ngram-map-k4v` n-gram speculative decoding support. */
  supportsNgramMapK4v?: boolean;
  /** Probed `--spec-draft-model` / `-md` draft model path flag support. */
  supportsSpecDraftModel?: boolean;
  /** Probed `--checkpoint-min-step` support for recurrent checkpoint spacing. */
  supportsCheckpointMinStep?: boolean;
  /** Probed `--kv-unified-per-slot` support: more cells to share than one slot may use. */
  supportsKvUnifiedPerSlot?: boolean;
  /** Probed `--cache-type-k-draft` and `--cache-type-v-draft` support (a draft's own KV types). */
  supportsDraftCacheTypes?: boolean;
  /** Probed `--spec-draft-n-max` support (current upstream flag replacing removed `--draft-max`). */
  supportsSpecDraftNMax?: boolean;
  /** Probed `--spec-draft-n-min` support (current upstream flag replacing removed `--draft-min`). */
  supportsSpecDraftNMin?: boolean;
  /** Probed `--spec-draft-p-min` / `--draft-p-min` greedy draft probability threshold support. */
  supportsSpecDraftPMin?: boolean;
  /** Probed `--spec-draft-n-ubatch` support (a micro-batch of the draft's own). */
  supportsSpecDraftNUbatch?: boolean;
  /** Probed `--spec-draft-ngl` / `-ngld` draft GPU layer offload support. */
  supportsSpecDraftNgl?: boolean;
  /** Probed `--spec-draft-sampling {greedy,probabilistic}` lossless rejection sampling support. */
  supportsSpecDraftSampling?: boolean;
  /** Probed `-b` / `--batch-size` logical prefill batch support. */
  supportsBatchSize?: boolean;
  /** Probed `-ub` / `--ubatch-size` physical prefill micro-batch support. */
  supportsUbatchSize?: boolean;
  /** Probed `--cache-reuse` suffix KV reuse support. */
  supportsCacheReuse?: boolean;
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
  /** Probed Phase v8.2 execution-engine flags (from single `llama-server --help` probe). */
  supportsAotWarmup?: boolean;
  supportsGbnf?: boolean;
  supportsFp8Kv?: boolean;
  supportsMtp?: boolean;
  supportsBlockDiffusion?: boolean;
  supportsRwkv7?: boolean;
  /** Probed Phase v9.2 next-gen execution engine flags (`Mamba-3 MIMO`, `Titans/TTT-E2E`, `Huginn`). */
  supportsMamba3Mimo?: boolean;
  supportsTitansFastWeight?: boolean;
  supportsHuginnLooped?: boolean;
  specTypes?: readonly string[];
  kvCacheTypes?: readonly string[];
}

export type ExecFileHelpFn = (
  binaryPath: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: true; env: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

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
  /** Optional external draft/DFlash GGUF path loaded on GPU alongside the main model. */
  draftModelPath?: string | null;
  /** Optional draft GGUF byte size override for deterministic tests. */
  draftModelBytesOverride?: number;
  /** Draft model GPU layers (`"0"` keeps draft off GPU VRAM). */
  draftGpuLayers?: number | "all" | "auto" | "0" | null;
  /** `--spec-draft-n-ubatch` of the launch; null or absent when the draft inherits the main `-ub`. */
  draftUbatchSize?: number | null;
  /** What the draft's own store is kept in; full size when absent. */
  draftKvPrecision?: "f16" | "q8_0";
  /** `--ctx-checkpoints` of the launch: recurrent states kept in host RAM, per slot. */
  ctxCheckpoints?: number | null;
  /** Active speculative type (e.g. `"draft-mtp"`, `"draft-dflash"`, `"draft-simple"`, `"ngram-mod"`). */
  specType?: string | null;
}

export interface ManagedLlamaResourceFootprint {
  vramBytes: number;
  ramBytes: number;
  breakdown: {
    modelWeightsVramBytes: number;
    modelWeightsRamBytes: number;
    moeCpuSpillBytes: number;
    kvCacheBytes: number;
    draftModelVramBytes: number;
    mmprojWeightsBytes: number;
    vitScratchBytes: number;
    /** Working VRAM scratch for audio encoders (e.g. `640 MiB` 12.5 Hz AuT encoder on Qwen3-Omni Thinker). */
    audioEncoderScratchBytes: number;
    cacheRamBytes: number;
    /** Ceiling of the recurrent-state checkpoints: slots * checkpoints * state size. */
    ctxCheckpointRamBytes: number;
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
  /** Optional total GPU VRAM in bytes (for `<= 8 GB` batch/draft VRAM budget gating). */
  totalVramBytes?: number | null;
  /** Optional free GPU VRAM in bytes (for draft/MTP VRAM budget gating). */
  freeVramBytes?: number | null;
  /** Optional local models directory for pinned lossless draft discovery. */
  modelsDir?: string | null;
  /** Pre-verified (SHA-256 + symlink checked) draft GGUF path supplied by `ManagedLlamaServerBackend`. */
  verifiedDraftModelPath?: string | null;
  /** True when pre-spawn SHA-256 draft verification already ran (blocks unverified `modelsDir` fallback scan). */
  draftVerificationCompleted?: boolean;
  /** Speculative type associated with `verifiedDraftModelPath`. */
  verifiedDraftSpecType?: SpeculativeDraftSpecType | null;
  /** Recommended `--spec-draft-n-max` for `verifiedDraftModelPath`. */
  verifiedDraftRecommendedMax?: number | null;
  /** Recommended `--spec-draft-p-min` for `verifiedDraftModelPath`. */
  verifiedDraftRecommendedPMin?: number | null;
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
  /** Live `cb_eval` mid-to-late residual tensor telemetry when emitted by patched `llama-server` (`v9.0` Track 2). */
  cbEvalProbe?: CbEvalResidualTelemetry | null;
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

export interface WireMessage extends WireContextMessage {
  content: string | OpenAiMultimodalContentPart[] | null;
}

export interface RunningConnection {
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
  /** The cells all slots share, when they are more than the `contextSize` one may use. */
  sharedCells?: number | null;
  /** The size of the server's prompt cache in RAM; 0 or absent when it was started without one. */
  cacheRamMb?: number;
  jinjaEnabled: boolean;
  reasoningBudget: number | null;
  modelSupportsThinking: boolean;
  supportsReasoningBudget: boolean;
  supportsSlotSavePath: boolean;
  supportsCtxCheckpoints: boolean;
  ctxCheckpoints: number | null;
  activeSpecType: string;
  activeDraftModelPath?: string | null;
  batchSize?: number | null;
  ubatchSize?: number | null;
  cacheReuseTokens?: number | null;
  staticBasePrefixCacheActive: boolean;
  staticBasePrefixFileName: string | null;
  staticSlotCacheDir: string | null;
  requestedExecutionEngineProfile?: ExecutionEngineProfileId;
  activeExecutionEngineProfile?: ExecutionEngineProfileId;
  executionEngineFallbackOccurred?: boolean;
  executionEngineFallbackCode?: string | null;
  executionEngineFallbackReason?: string | null;
  executionEngineLaunchArgOverrides?: readonly string[];
  aotWarmupExecuted?: boolean;
  aotWarmupMs?: number | null;
  aotWarmupError?: string | null;
}

export interface ParsedServerStepTimings {
  cacheN: number | null;
  promptN: number | null;
  promptMs: number | null;
  predictedN: number | null;
  predictedMs: number | null;
  predictedPerSecond: number | null;
  draftN: number | null;
  draftNAccepted: number | null;
}

export interface ManagedLlamaSessionPromptOptions extends ChatSessionPromptOptions {
  /** Adaptive TTC tier assigned for this turn (`no_think | short_think | deep_verify`). */
  ttcTier?: TtcTier;
  /**
   * Optional per-step adaptive TTC thinking resolver invoked before each tool-loop step.
   * Allows clean post-tool summary steps (`step >= 1`) to skip redundant `<think>` tokens
   * while dynamically escalating to `short_think` if a tool errored or returned suspicious
   * untrusted prompt-injection text.
   */
  resolveStepThinking?: (step: {
    readonly step: number;
    readonly isPostToolStep: boolean;
    readonly isWrapUp: boolean;
    readonly lastToolStepHadError: boolean;
    readonly lastToolNames: readonly string[];
    readonly lastToolResultTexts: readonly string[];
  }) => {
    readonly enableThinking: boolean;
    readonly thoughtTokens?: number;
    readonly ttcTier?: TtcTier;
  } | null;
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

/** What decides the slot of a step and the first lines of its prompt. */
export type StepThinking = Pick<
  ManagedLlamaSessionPromptOptions,
  "budgets" | "ttcTier" | "preferredSlotId"
>;

/** What his next message goes on from; the server can read it before he has sent one. */
export interface Slot0PrewarmSpec {
  readonly systemPrompt: string;
  readonly tools?: readonly unknown[];
  readonly modelId?: string;
  /** The conversation so far; none when his message will be the first. */
  readonly history?: readonly WireMessage[];
  /** As a message of his is sent. */
  readonly options?: StepThinking &
    Pick<ManagedLlamaSessionPromptOptions, "maxTokens" | "preRotCeilingTokens">;
  /** The size of the context, where the server has said it is another than it was started with. */
  readonly contextTokens?: number;
}

export type Slot0PrewarmProvider = () =>
  | Promise<Slot0PrewarmSpec | null>
  | Slot0PrewarmSpec
  | null;

export interface Slot0PrewarmResult {
  readonly warmed: boolean;
  readonly skippedReason?:
    | "disabled"
    | "hands-off"
    | "gpu-busy"
    | "active-turn"
    | "empty-prompt"
    | "already-warm"
    | "holds-conversation"
    | "aborted"
    | "error";
  readonly prefixFingerprint?: string;
  readonly tokenizeWarmed?: boolean;
  readonly elapsedMs: number;
}

export interface PostChatCompletionOptions {
  enableThinking?: boolean;
  thoughtTokens?: number | null;
  ttcTier?: TtcTier;
  slotId?: number;
  cachePrompt?: boolean;
  logitBias?: Record<string, number> | null;
  /** A streamed step's progress-driven limit, in place of the flat request limit. */
  deadline?: StreamDeadline;
}

export interface StepMetricsCapture {
  slotId: number;
  enableThinking: boolean;
  ttftMs: number | null;
  timings: ParsedServerStepTimings | null;
  specType: string;
  specAcceptanceRate: number | null;
  specAutoDisabled: boolean;
  slot0Flushed: boolean;
  cbEvalProbe?: CbEvalResidualTelemetry | null;
}

export interface ManagedLlamaChatStepInput {
  model: string;
  messages: readonly WireMessage[];
  tools: readonly unknown[];
  toolChoice?: "none";
  options: ManagedLlamaSessionPromptOptions;
  nameMap: OpenAiToolNameMap;
  forceDisableThinking?: boolean;
  isRecoveryRetry?: boolean;
  /** Optional static `[tools + system]` prefix fingerprint passed to `Slot0ThinkingFlushGuard`. */
  prefixFingerprint?: string;
  captureLogprobs?: TokenLogprobEntry[];
  captureStepMetrics?: StepMetricsCapture;
  /** Read ahead of his first message: the slot then holds nothing he said. */
  beforeFirstMessage?: boolean;
}
