import type {
  ExpressiveGpuTtsConfig,
  ExpressiveGpuTtsFallbackReason,
  ExpressiveGpuTtsStatus,
} from "../../../shared/nativeVoiceIpc.ts";
import type { ResourceGovernor } from "../../resourceGovernor.ts";
import type { VoiceBackend } from "../backend.ts";

export interface EndpointValidationResult {
  ok: boolean;
  url?: URL;
  host: string | null;
  scope: "none" | "loopback" | "private-lan" | "rejected";
  pinnedSha256: string;
  reason: ExpressiveGpuTtsFallbackReason;
  error?: string;
}

export interface CachedLocalQwen3TtsDetection {
  found: boolean;
  modelDir: string | null;
  layout: "direct" | "hf-cache" | "none";
}

export interface ExpressiveGpuEligibility {
  eligible: boolean;
  reason: ExpressiveGpuTtsFallbackReason;
  detail: string;
  vramTier: string | null;
  endpoint: EndpointValidationResult;
}

export interface DecodedPcmFrame {
  samples: Float32Array;
  sampleRate: number;
}

export interface StreamingHttpResult {
  status: number;
  contentType: string;
  serverCertSha256: string | null;
  body: AsyncIterable<Buffer>;
}

export interface ExpressiveGpuTtsBackendOptions {
  /** Initial config (or live config getter). Defaults to strictly OFF (`enabled: false`). */
  config?: Partial<ExpressiveGpuTtsConfig> | (() => Partial<ExpressiveGpuTtsConfig> | undefined);
  /** Zero-VRAM-cliff CPU fallback backend (typically `OnnxVoice` Kokoro-82M). */
  fallbackBackend: VoiceBackend;
  /**
   * Optional cached local GPU backend (e.g., `FullVoice` backed by cached
   * `Qwen3-TTS-12Hz-0.6B-Base` weights) used when `mode === "local-gpu"` without an external
   * HTTP endpoint URL. Automatically yields GPU VRAM back to `fallbackBackend` on Game Mode.
   */
  localGpuBackend?: VoiceBackend | null;
  /** Optional `ResourceGovernor` (or lazy getter) consulted for `>= 16 GB` VRAM tiering and free VRAM headroom. */
  resourceGovernor?: ResourceGovernor | (() => ResourceGovernor | null);
  /** Optional live free VRAM probe in bytes (overrides `recommendProfile().freeVramBytes`). */
  getFreeVramBytes?: () => Promise<number | null> | number | null;
  /** Optional Game Mode active predicate (when true, immediately yields to CPU `OnnxVoice`). */
  isGameModeActive?: () => boolean;
  /** Optional offline predicate (when true, LAN expressive TTS makes zero network calls). */
  isOffline?: () => boolean;
  /** Optional Hands-Off predicate (when true, immediately yields to local CPU Kokoro-82M). */
  isHandsOff?: () => boolean;
  /** Optional active co-resident local brain parameter count (in B, e.g. 4, 9, 27) for VRAM co-residency guard. */
  getCoResidentBrainParamsB?: () => number | undefined;
  /** Optional explicit auth token (never surfaced in status/errors; falls back to `process.env[authTokenEnv]`). */
  authToken?: string;
  /** Optional clock override for deterministic status timestamps. */
  now?: () => number;
  /** Optional status transition observer for Settings UI (`R-4b`) or telemetry. */
  onStatusChange?: (status: ExpressiveGpuTtsStatus) => void;
}

export type ChatterboxParalinguisticTag =
  | "[laughs]"
  | "[chuckle]"
  | "[sigh]"
  | "[gasp]"
  | "[cough]";

export type StreamingTtsProfileId = "kokoro-82m" | "qwen3-tts-0.6b" | "chatterbox-turbo";

export interface StreamingTtsProfile {
  readonly id: StreamingTtsProfileId;
  readonly name: string;
  readonly license: "Apache-2.0" | "MIT";
  readonly device: "cpu" | "gpu";
  readonly defaultTier: boolean;
  readonly optInOnly: boolean;
  readonly streamingSentenceIncremental: true;
  readonly minVramGb: number;
  readonly estimatedVramGb: number;
  readonly minFreeVramGb: number;
  readonly firstAudioTargetMs: number;
  readonly supportsParalinguisticTags: boolean;
  readonly paralinguisticTags: readonly ChatterboxParalinguisticTag[];
  readonly notes: string;
}

export interface StreamingTtsTierSelectionOptions {
  /** Requested streaming TTS tier (defaults to `"kokoro-82m"`). */
  requestedProfile?: StreamingTtsProfileId;
  /** Explicit user opt-in required for GPU TTS tiers (`qwen3-tts-0.6b` / `chatterbox-turbo`). */
  userOptIn?: boolean;
  /** Total local GPU VRAM in GiB (e.g. `8`, `12`, `16`, `24`, `32`). */
  totalVramGb?: number;
  /** Live free local GPU VRAM in GiB when available. */
  freeVramGb?: number | null;
  /** Parameter count (in B) of the active co-resident local LLM brain (e.g. `4`, `9`, `27`, `30`). */
  coResidentBrainParamsB?: number;
  /** Transport mode (`"local"` default; `"lan-pinned"` bypasses local VRAM pressure when verified). */
  transport?: "local" | "lan-pinned";
  /** True when pinned-mTLS LAN TTS endpoint has passed `validateExpressiveGpuTtsEndpoint`. */
  lanPinnedVerified?: boolean;
  /** True when fullscreen Game Mode is active (forces 0-VRAM CPU fallback). */
  gameModeActive?: boolean;
  /** True when Hands-Off / privacy lock is active (forces 0-VRAM local fallback). */
  handsOff?: boolean;
  /** True when device is offline (disables LAN GPU TTS). */
  offline?: boolean;
}

export interface StreamingTtsTierSelectionResult {
  selected: StreamingTtsProfile;
  requested: StreamingTtsProfileId;
  fellBackToCpu: boolean;
  fallbackReason:
    | "default-cpu"
    | "opt-in-required"
    | "game-mode"
    | "hands-off"
    | "offline-lan"
    | "lan-pin-unverified"
    | "insufficient-vram"
    | "insufficient-free-vram"
    | "vram-coresidency-kill-criterion"
    | "none";
  reason: string;
}

export type OpenStreamingRequestFn = (options: {
  url: URL;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: Buffer;
  timeoutMs: number;
  pinnedCertSha256?: string;
  caCertPem?: string;
  requirePrivateLanRemote?: boolean;
}) => Promise<StreamingHttpResult>;
