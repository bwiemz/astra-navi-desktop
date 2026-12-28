import type { BrainChoice, BrainMmprojAsset } from "../models.ts";
import type { ResourceGovernor } from "../resourceGovernor.ts";

export type ReflexActionDslKind =
  | "noop"
  | "left"
  | "right"
  | "up"
  | "down"
  | "jump"
  | "act"
  | "click"
  | "hold";

export interface ReflexActionDslCommand {
  readonly kind: ReflexActionDslKind;
  readonly raw: string;
  readonly x?: number;
  readonly y?: number;
  readonly key?: string;
  readonly holdMs?: number;
  readonly valid: boolean;
}

export type NightWatchDecision = "Interrupt" | "Void" | "Wake" | "Continue";

export interface NightWatchRoiFrame {
  readonly frameSeq: number;
  readonly timestampMs: number;
  readonly roiHash: string;
  readonly expectedRoiHash?: string;
  readonly meanLumaDelta: number;
  readonly modalAlertScore: number;
  readonly targetMovedPx: number;
  readonly safetyMarginPx?: number;
  readonly uiSettledMs: number;
  readonly activeBrainReasoning: boolean;
  readonly pendingHidAction: boolean;
  readonly waitingForUiSettle: boolean;
  readonly roiSummary?: string;
}

export interface NightWatchEvaluationResult {
  readonly decision: NightWatchDecision;
  readonly reason: string;
  readonly frameSeq: number;
  readonly latencyMs: number;
  readonly source: "deterministic-fast-path" | "nightwatch-0.8b-vlm";
}

export interface NightWatchTelemetrySnapshot {
  readonly cadenceHz: number;
  readonly evaluations: number;
  readonly interruptCount: number;
  readonly voidCount: number;
  readonly wakeCount: number;
  readonly continueCount: number;
  readonly savedWaitMs: number;
  readonly lastDecision: NightWatchDecision;
}

export interface VisionFrameWindowItem {
  readonly imagePng: Buffer;
  readonly timestampMs: number;
  readonly label?: string;
  readonly windowTitle?: string;
  readonly appName?: string;
}

export interface VisionFrameWindowOptions {
  readonly mode: "ambient" | "explicit";
  readonly maxEdgePx?: number;
  readonly rollingSummaryContext?: readonly string[];
  readonly windowTitle?: string;
  readonly appName?: string;
  readonly question?: string;
  readonly dualSlotJson?: boolean;
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
}

export interface VisionFrameWindowResult {
  readonly text: string;
  readonly frameCount: number;
  readonly edgePx: number;
  readonly latencyMs: number;
  readonly modelLabel: string;
  readonly endpoint: string;
}

export interface NativeDpiCropRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface VisionDescribeOptions {
  mode: "screen" | "som" | "reflex-action";
  question?: string;
  windowTitle?: string;
  /** Compact summary of Set-of-Mark targets drawn on the image so the model can cross-reference `[N]`. */
  marksHint?: string;
  /** Optional dirty-rect ROI crop extracted before System-1 `reflex-action` inference (`<= 384px`). */
  dirtyRect?: NativeDpiCropRect;
  /** Compact ROI telemetry / state hint for System-1 `mode: "reflex-action"`. */
  reflexStateHint?: string;
  /**
   * When true (Phase v7.2 Pass-2 native-DPI crop grounding), preserves 1:1 native monitor DPI
   * without resizing/blurring the crop through `MAX_IMAGE_EDGE_PX`.
   */
  preserveNativeDpi?: boolean;
  /** Optional explicit max edge override when downscaling (defaults to `MAX_IMAGE_EDGE_PX = 1280`). */
  maxEdgePx?: number;
  signal?: AbortSignal;
}

export interface VisionDescriber {
  describeImage(imagePng: Buffer, options: VisionDescribeOptions): Promise<string | null>;
  describeFrameWindow?(
    frames: readonly VisionFrameWindowItem[],
    options: VisionFrameWindowOptions,
  ): Promise<VisionFrameWindowResult | null>;
  unloadForGameMode?(): Promise<void>;
  dispose(): Promise<void>;
}

export interface VisionSidecarStatus {
  enabled: boolean;
  available: boolean;
  mode: "managed-sidecar" | "loopback-endpoint" | "unavailable";
  binaryPath: string | null;
  endpoint: string | null;
  modelSource: "dedicated" | "brain";
  modelLabel: string;
  modelPath: string;
  modelReady: boolean;
  mmprojPath: string | null;
  mmprojReady: boolean;
  mmprojDownload: BrainMmprojAsset | null;
  /** Combined download bytes needed when using the dedicated small vision model + projector. */
  downloadTotalBytes: number | null;
  /** True when currently running on a legacy brain projector and a lighter dedicated vision pair is available. */
  upgradeAvailable: boolean;
  upgradeLabel: string | null;
  upgradeBytes: number | null;
  running: boolean;
  backoffActive: boolean;
  lastError: string | null;
  reason: string;
}

export interface LlamaVisionSidecarOptions {
  modelsDir: string;
  /** Returns the current brain choice (`"auto"`, tier ID, preset ID, or custom GGUF path). */
  brainChoice(): BrainChoice;
  /** Optional known total VRAM bytes for resolving `"auto"` and dedicated vision tier. */
  totalVramBytes?(): number | null;
  /** Whether native vision is enabled in settings (default true). */
  enabled?(): boolean;
  /** Optional explicit path to `llama-server` executable. */
  binaryPath?(): string;
  /** Optional user-run loopback OpenAI-compatible multimodal endpoint (e.g. `http://127.0.0.1:8081`). */
  endpoint?(): string;
  /** Optional extra directories to scan for `llama-server` (e.g. `<dataDir>/bin`). */
  extraBinDirs?: readonly string[];
  /** True while a fullscreen game holds the GPU; forces CPU `-ngl 0` offload. */
  gpuBusy?(): boolean;
  /** True while the main local `node-llama-cpp` model currently occupies GPU VRAM. */
  localModelLoaded?(): boolean;
  /** Optional probe for currently free GPU VRAM bytes to prevent GPU OOM alongside the brain. */
  freeVramBytes?(): Promise<number | null>;
  /**
   * Optional unified `ResourceGovernor` for mid-turn VRAM/RAM arbitration (e.g. yielding the
   * 3D WebGL stage or forcing CPU `-ngl 0` when 8 GB free VRAM < 1.8 GiB).
   */
  resourceGovernor?: ResourceGovernor;
  /** Called right before spawning the sidecar so the main engine can optionally yield VRAM. */
  beforeSpawn?(): Promise<void>;
  idleUnloadMs?: number;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** Base exponential cooldown after a sidecar failure before retrying (default 15s). */
  failureBackoffBaseMs?: number;
  /** Max cooldown cap after consecutive sidecar failures (default 5 min). */
  failureBackoffMaxMs?: number;
  /** Grace period after SIGTERM before escalating to SIGKILL on shutdown (default 2000ms). */
  killTimeoutMs?: number;
  /** Max time an internal restart waits for in-flight requests to drain before stopping the old child (default min(requestTimeoutMs, 15s)). */
  drainTimeoutMs?: number;
  /** Optional native llama.cpp Multi-Token Prediction (`--spec-type draft-mtp`) toggle. */
  enableMtp?(): boolean;
  /** Optional granular MoE expert CPU offload count (`--n-cpu-moe N`, integer 1..256). */
  cpuMoeLayers?(): number | null;
  /** What the server binary's `--help` lists; without it none of the memory flags is passed. */
  probeServerFlags?: ProbeVisionServerFlags;
  fetchImpl?: typeof fetch;
}

/** The memory flags a `llama-server` binary's own `--help` lists. */
export interface VisionServerFlags {
  /** `-np N` / `--parallel N`. */
  readonly parallel: boolean;
  /** `--cache-ram N`. */
  readonly cacheRam: boolean;
  /** `--ctx-checkpoints N`. */
  readonly ctxCheckpoints: boolean;
}

/** Null when the binary could not be asked: then no flag may be assumed. */
export type ProbeVisionServerFlags = (binaryPath: string) => Promise<VisionServerFlags | null>;

export interface LlamaVisionServerArgsInput {
  modelPath: string;
  mmprojPath: string;
  port: number;
  apiKey: string;
  gpuLayers: "0" | "99";
  ctxSize?: number;
  enableMtp?: boolean;
  cpuMoeLayers?: number | null;
  /** What the server's `--help` lists; without it none of the memory flags is passed. */
  serverFlags?: VisionServerFlags | null;
}

export interface FindLlamaServerBinaryOptions {
  /** Optional home directory override for deterministic tests (defaults to `homedir()`). */
  readonly homeDir?: string;
  /** Optional managed cache root override (defaults to Astra `userCacheDir()`). */
  readonly cacheDir?: string;
  /** Set `false` to disable scanning managed/benchmark cache directories. */
  readonly includeManagedCaches?: boolean;
  /** Optional extra benchmark cache roots (e.g. for deterministic unit tests). */
  readonly managedCacheRoots?: readonly string[];
}

export interface ReflexActionSidecarOptions {
  /** Path to cached `Qwen3.5-0.8B-Q4_K_M.gguf` (Apache-2.0). */
  readonly modelPath: string;
  /** Optional matching `mmproj` path when multimodal image crops are attached directly. */
  readonly mmprojPath?: string | null;
  /** Optional explicit `llama-server` binary path. */
  readonly binaryPath?: string;
  readonly extraBinDirs?: readonly string[];
  /** Context window size (defaults to `512` for `< 1.1 GiB` VRAM & fast KV prefix hits). */
  readonly ctxSize?: number;
  /** GPU layers (`"99"` GPU CUDA/Vulkan or `"0"` CPU fallback). */
  readonly gpuLayers?: "0" | "99";
  readonly resourceGovernor?: ResourceGovernor;
  readonly startupTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  /** What the server binary's `--help` lists; without it no memory flag is passed. */
  readonly probeServerFlags?: ProbeVisionServerFlags;
  readonly fetchImpl?: typeof fetch;
}

export interface ReflexActionTickResult {
  readonly command: ReflexActionDslCommand;
  readonly latencyMs: number;
  readonly promptTokens: number | null;
  readonly predictedTokens: number | null;
  readonly cacheHitTokens: number | null;
}
