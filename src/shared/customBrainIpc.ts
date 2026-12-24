/**
 * Shared RPC & Electron IPC contract for Enterprise BYO HuggingFace / Local GGUF / Endpoint
 * Custom Brain Models and `ResourceGovernor` VRAM Budget Profiles.
 *
 * Designed to be 100% browser/sandboxed-renderer safe (ZERO Node builtins, `process`, or `Buffer`
 * references) while matching `src/core/customBrainModel.ts` and `src/core/resourceGovernor.ts`
 * structurally 1:1 so daemon (`runtime.ts`), main (`settingsIpc.ts`), preload (`settings.ts`),
 * CLI (`src/cli/customModels.ts`), and renderer (`src/renderer/src/settings/customBrainModels.ts`)
 * can import every request/response type directly with zero casts.
 *
 * Security invariants:
 * - `models.custom.importHf` explicitly carries `userConsented: boolean` and MUST be refused
 *   unless `userConsented === true` (never auto-download).
 * - Endpoint bindings carry only an optional environment variable *name* (`apiKeyEnv`), never a
 *   plaintext secret or Bearer token value.
 * - `CustomBrainDebugTelemetry` contains zero secrets, raw filesystem paths, or credentials.
 */

export const CUSTOM_BRAIN_RPC_METHODS = {
  list: "models.custom.list",
  inspectHf: "models.custom.inspectHf",
  importHf: "models.custom.importHf",
  remove: "models.custom.remove",
  bindLocal: "models.custom.bindLocal",
  bindEndpoint: "models.custom.bindEndpoint",
  setActive: "models.custom.setActive",
  recommendProfile: "hardware.recommendProfile",
} as const;

export type CustomBrainRpcMethod =
  (typeof CUSTOM_BRAIN_RPC_METHODS)[keyof typeof CUSTOM_BRAIN_RPC_METHODS];

export const CUSTOM_BRAIN_IPC_CHANNELS = {
  list: "settings:custom-brain-list",
  inspectHf: "settings:custom-brain-inspect-hf",
  importHf: "settings:custom-brain-import-hf",
  remove: "settings:custom-brain-remove",
  bindLocal: "settings:custom-brain-bind-local",
  bindEndpoint: "settings:custom-brain-bind-endpoint",
  setActive: "settings:custom-brain-set-active",
  vramProfile: "settings:vram-profile",
  downloadProgress: "settings:custom-brain-download-progress",
} as const;

export type CustomBrainIpcChannel =
  (typeof CUSTOM_BRAIN_IPC_CHANNELS)[keyof typeof CUSTOM_BRAIN_IPC_CHANNELS];

// --- ResourceGovernor / VRAM Budget Profile Shared Types -----------------

export const VRAM_BUDGET_TIERS = [
  "8gb",
  "12gb",
  "16gb",
  "24gb",
  "32gb",
  "enterprise",
] as const;

/** Supported explicit GPU VRAM budget tiers (1:1 with `VramBudgetTierId`). */
export type VramBudgetTierIdView = (typeof VRAM_BUDGET_TIERS)[number];

export const VRAM_BUDGET_PROFILE_SETTINGS = ["auto", ...VRAM_BUDGET_TIERS] as const;

/** Config setting allowing automatic detection or explicit tier pinning (1:1 with `VramBudgetProfileSetting`). */
export type VramBudgetProfileSettingView = (typeof VRAM_BUDGET_PROFILE_SETTINGS)[number];

export type ResourceSlotKindView =
  | "llm"
  | "vision"
  | "stage"
  | "embedder"
  | "voice"
  | "onnx"
  | "wasm"
  | "reflex"
  | "room_twin";
export type StageYieldModeView = "none" | "0fps-pause" | "2d-fallback";
export type OnnxExecutionProviderView = "cpu" | "cuda" | "dml" | "coreml" | "webgpu";

/** 1:1 with `VramTierBudgetProfile` in `src/core/resourceGovernor.ts`. */
export interface VramTierBudgetProfileView {
  tier: VramBudgetTierIdView;
  label: string;
  primaryTarget: boolean;
  nominalVramGb: number;
  recommendedBrainTier: "small" | "standard" | "large" | "xl";
  recommendedBrainPresetId: string;
  llmBudgetGb: number;
  osAndStageNominalGb: number;
  osAndStageYieldedGb: number;
  visionModelId: "qwen3.5-0.8b-vl" | "qwen3.5-2b-vl";
  visionBudgetGb: number;
  visionMinFreeGpuVramGb: number;
  allowGpuTts: boolean;
  gpuTtsHeadroomGb: number;
  estimatedPeakVramGb: number;
  recommendedContextSize: number;
  recommendedLeanKv: boolean;
  allowSpeculativeDraft: boolean;
  summary: string;
}

/** 1:1 with `ResourceSlotSnapshot` in `src/core/resourceGovernor.ts`. */
export interface ResourceSlotSnapshotView {
  id: string;
  kind: ResourceSlotKindView;
  label: string;
  vramBytes: number;
  ramBytes: number;
  priority: number;
  evictable: boolean;
  idleEvictMs: number;
  lastUsedAt: number;
}

/** 1:1 with `OnnxPoolSessionSnapshot` in `src/core/resourceGovernor.ts`. */
export interface OnnxPoolSessionSnapshotView {
  id: string;
  label: string;
  executionProvider: OnnxExecutionProviderView;
  estimatedRamBytes: number;
  estimatedVramBytes: number;
  idleEvictMs: number;
  priority: number;
  activeUsers: number;
  registeredAt: number;
  lastUsedAt: number;
}

/** 1:1 with `ResourceGovernorProfileRecommendation` in `src/core/resourceGovernor.ts`. */
export interface ResourceGovernorProfileRecommendationView {
  tier: VramBudgetTierIdView;
  source: "override" | "detected";
  profile: VramTierBudgetProfileView;
  totalVramBytes: number;
  freeVramBytes: number;
  systemRamBytes: number;
  cpuRamCapBytes: number;
  recommendedBrainTier: "small" | "standard" | "large" | "xl";
  recommendedBrainPresetId: string;
  recommendedVisionModelId: "qwen3.5-0.8b-vl" | "qwen3.5-2b-vl";
  allowGpuTts: boolean;
  visionMinFreeGpuVramBytes: number;
  stageYieldRecommended: boolean;
  warnings: string[];
}

/** 1:1 with `ResourceGovernorTelemetryTruth` in `src/core/resourceGovernor.ts`. */
export interface ResourceGovernorTelemetryTruthView {
  readonly configuredTargets: {
    readonly vramTier: VramBudgetTierIdView;
    readonly nominalVramBytes: number;
    readonly estimatedPeakVramBytes: number;
    readonly cpuRamCapBytes: number;
    readonly onnxPoolMaxRamBytes: number;
    readonly reflexMaxExtraVramBytes: number;
  };
  readonly measuredPerformance: {
    readonly totalVramBytes: number | null;
    readonly vramMeasuredFromGpu: boolean;
    readonly processRssBytes: number;
    readonly liveGpuTempC: number | null;
    readonly liveGpuVramUsedBytes: number | null;
    readonly liveThermalSampledAtMs: number | null;
    readonly trackedSlotVramEstimateBytes: number;
    readonly trackedSlotRamEstimateBytes: number;
    readonly trackedSlotBytesAreEstimates: true;
  };
}

/** 1:1 with `ResourceGovernorSnapshot` in `src/core/resourceGovernor.ts`. */
export interface ResourceGovernorSnapshotView {
  tier: VramBudgetTierIdView;
  profile: VramTierBudgetProfileView;
  totalVramBytes: number;
  usedVramBytes?: number;
  freeVramBytes?: number;
  allocatedVramBytes: number;
  systemRamBytes: number;
  cpuRamCapBytes: number;
  currentRssBytes: number;
  allocatedRamBytes: number;
  stageYieldMode: StageYieldModeView;
  slots: ResourceSlotSnapshotView[];
  onnxSessions: OnnxPoolSessionSnapshotView[];
  telemetryTruth: ResourceGovernorTelemetryTruthView;
}

/** Persisted hardware VRAM/RAM tuning slice (`config.hardware`). */
export interface HardwareBudgetSettingsView {
  vramBudgetProfile: VramBudgetProfileSettingView;
  cpuRamCapMb: number;
}

export type HardwareBudgetSettingsPatch = Partial<HardwareBudgetSettingsView>;

// --- CustomBrainModelManager Shared Types --------------------------------

export type CustomBrainModelKind = "huggingface-gguf" | "local-gguf" | "enterprise-openai";

/** 1:1 with `CustomBrainModelEntry` in `src/core/customBrainModel.ts`. */
export interface CustomBrainModelEntryView {
  id: string;
  label: string;
  kind: CustomBrainModelKind;
  localPath?: string;
  sourceUrl?: string;
  repoId?: string;
  revision?: string;
  fileName?: string;
  shardCount: number;
  sizeBytes: number;
  sha256?: string;
  shardSha256s?: string[];
  userVerifiedSha256: boolean;
  baseUrl?: string;
  modelId?: string;
  recommendedMinVramGb?: number;
  addedAt: string;
  notes?: string;
}

/** 1:1 with `ParsedSplitGgufInfo` in `src/core/customBrainModel.ts`. */
export interface ParsedSplitGgufInfoView {
  isSplit: boolean;
  stem: string;
  shardIndex: number;
  shardCount: number;
  padWidth: number;
  shardFileNames: string[];
  primaryFileName: string;
}

/** 1:1 with `ParsedHuggingFaceGgufSource` in `src/core/customBrainModel.ts`. */
export interface ParsedHuggingFaceGgufSourceView {
  repoId: string;
  org: string;
  repo: string;
  revision: string;
  primaryRepoPath: string;
  primaryFileName: string;
  primaryUrl: string;
  split: ParsedSplitGgufInfoView;
  shards: {
    shardIndex: number;
    shardCount: number;
    repoPath: string;
    fileName: string;
    url: string;
  }[];
}

/** 1:1 with `CustomModelFitStatus` in `src/core/customBrainModel.ts`. */
export type CustomModelFitStatusView =
  | "fits-vram"
  | "tight-vram"
  | "requires-cpu-offload"
  | "exceeds-hardware";

/** 1:1 with `CustomModelShardPreflight` in `src/core/customBrainModel.ts`. */
export interface CustomModelShardPreflightView {
  shardIndex: number;
  shardCount: number;
  fileName: string;
  url: string;
  sizeBytes: number;
  lfsSha256: string | null;
}

/** 1:1 with `CustomModelPreflightReport` in `src/core/customBrainModel.ts`. */
export interface CustomModelPreflightReportView {
  source: ParsedHuggingFaceGgufSourceView;
  suggestedId: string;
  suggestedLabel: string;
  totalSizeBytes: number;
  shardCount: number;
  shards: CustomModelShardPreflightView[];
  disk: {
    availableBytes: number;
    requiredBytes: number;
    enough: boolean;
  };
  hardwareFit: {
    status: CustomModelFitStatusView;
    detectedTier: VramBudgetTierIdView;
    estimatedVramGb: number;
    availableVramGb: number;
    systemRamGb: number;
    requiresEnterpriseHardware: boolean;
    requiresCpuOffload: boolean;
    recommendedMinVramGb: number;
  };
  hasExpectedDigests: boolean;
  requiresUserConsent: true;
  consentSummary: string;
  warnings: string[];
}

/** 1:1 with `CustomBrainDownloadProgress` in `src/core/customBrainModel.ts`. */
export interface CustomBrainDownloadProgressView {
  shardIndex: number;
  shardCount: number;
  fileName: string;
  receivedBytes: number;
  totalBytes: number;
  overallReceivedBytes: number;
  overallTotalBytes: number;
}

/** 1:1 with `CustomBrainListItem` in `src/core/customBrainModel.ts`. */
export interface CustomBrainListItemView {
  entry: CustomBrainModelEntryView;
  active: boolean;
  onDisk: boolean;
  missingShards: string[];
}

/** 1:1 with `CustomBrainListResult` in `src/core/customBrainModel.ts`. */
export interface CustomBrainListResponse {
  activeCustomBrainId: string | null;
  models: CustomBrainListItemView[];
}

// --- 8 Daemon RPC Request & Response Contracts ---------------------------

export type CustomBrainListRequest = Record<string, never>;

export interface CustomBrainInspectHfRequest {
  /**
   * Canonical `hf://org/repo[@rev]/file.gguf` or `https://huggingface.co/.../file.gguf` source.
   * When callers specify `repoId` + `file` or `quant`, `source` may be built via
   * `buildHuggingFaceSourceInput()` or resolved from the repo tree by the handler.
   */
  source: string;
  /** Optional Hugging Face `<org>/<repo>` identifier. */
  repoId?: string;
  /** Optional branch, tag, or immutable commit SHA (default `"main"`). */
  revision?: string;
  /** Optional repo-relative `.gguf` file path. */
  file?: string;
  /** Optional quantization selector (e.g. `"Q4_K_M"`, `"Q6_K"`, `"IQ4_XS"`). */
  quant?: string;
  /** Optional 64-char hex SHA-256 digest for single-file GGUF or shard 1. */
  expectedSha256?: string;
}

export type CustomBrainInspectHfResponse = CustomModelPreflightReportView;

export interface CustomBrainImportHfRequest {
  /** Canonical `hf://...` or `https://huggingface.co/...` GGUF source from preflight. */
  source: string;
  /** Explicit user consent flag — MUST be `true` or the daemon/manager refuses immediately. */
  userConsented: boolean;
  repoId?: string;
  revision?: string;
  file?: string;
  quant?: string;
  id?: string;
  label?: string;
  expectedSha256?: string;
  expectedShardSha256s?: Record<string, string>;
  verifyLfsEtag?: boolean;
  activate?: boolean;
  cleanupPartialOnAbort?: boolean;
  notes?: string;
}

export interface CustomBrainImportHfResponse {
  entry: CustomBrainModelEntryView;
}

export interface CustomBrainRemoveRequest {
  id: string;
  /** When `true`, deletes downloaded files strictly inside `<modelsDir>/custom/<id>/`. */
  deleteFiles?: boolean;
}

export interface CustomBrainRemoveResponse {
  removed: boolean;
  deletedFiles: boolean;
}

export interface CustomBrainBindLocalRequest {
  /** Absolute path to an existing `.gguf` file (or shard 1 of a split GGUF). */
  filePath: string;
  id?: string;
  label?: string;
  expectedSha256?: string;
  activate?: boolean;
  notes?: string;
}

export interface CustomBrainBindLocalResponse {
  entry: CustomBrainModelEntryView;
}

export type EndpointLocalityScope =
  | "local-loopback"
  | "private-lan"
  | "remote-internet"
  | "invalid";

export interface EndpointLocalityInfo {
  scope: EndpointLocalityScope;
  host: string | null;
  leavesMachine: boolean;
  label: string;
  notice: string;
}

export interface CustomBrainBindEndpointRequest {
  /** Base URL of an enterprise LAN (`http://` loopback/LAN) or `https://` OpenAI-compatible server. */
  baseUrl: string;
  /** Remote model identifier served by the endpoint. */
  modelId: string;
  id?: string;
  label?: string;
  /**
   * Optional environment variable NAME (e.g. `"VLLM_API_KEY"`) holding an API key.
   * NEVER pass or store a plaintext secret value here.
   */
  apiKeyEnv?: string;
  recommendedMinVramGb?: number;
  activate?: boolean;
  notes?: string;
}

export interface CustomBrainBindEndpointResponse {
  entry: CustomBrainModelEntryView;
  locality?: EndpointLocalityInfo;
}

export interface CustomBrainSetActiveRequest {
  /** Custom brain ID to activate, or `null` to deactivate custom brain selection. */
  id: string | null;
}

export interface CustomBrainSetActiveResponse {
  activeCustomBrainId: string | null;
  entry: CustomBrainModelEntryView | null;
}

export interface HardwareRecommendProfileRequest {
  /** Optional explicit VRAM tier to preview or apply. */
  vramBudgetProfile?: VramBudgetProfileSettingView;
  /** Optional host CPU RAM cap in MiB (`0` = automatic <= 8 GiB on 16 GB hosts). */
  cpuRamCapMb?: number;
  /** When `true`, persists `vramBudgetProfile` / `cpuRamCapMb` to `config.hardware`. */
  apply?: boolean;
}

export interface HardwareRecommendProfileResponse {
  configuredProfile: VramBudgetProfileSettingView;
  configuredCpuRamCapMb: number;
  recommendation: ResourceGovernorProfileRecommendationView;
  snapshot: ResourceGovernorSnapshotView;
}

/** Exact map of all 8 daemon RPC method names to their typed request/response payloads. */
export interface CustomBrainRpcMap {
  "models.custom.list": {
    request: CustomBrainListRequest;
    response: CustomBrainListResponse;
  };
  "models.custom.inspectHf": {
    request: CustomBrainInspectHfRequest;
    response: CustomBrainInspectHfResponse;
  };
  "models.custom.importHf": {
    request: CustomBrainImportHfRequest;
    response: CustomBrainImportHfResponse;
  };
  "models.custom.remove": {
    request: CustomBrainRemoveRequest;
    response: CustomBrainRemoveResponse;
  };
  "models.custom.bindLocal": {
    request: CustomBrainBindLocalRequest;
    response: CustomBrainBindLocalResponse;
  };
  "models.custom.bindEndpoint": {
    request: CustomBrainBindEndpointRequest;
    response: CustomBrainBindEndpointResponse;
  };
  "models.custom.setActive": {
    request: CustomBrainSetActiveRequest;
    response: CustomBrainSetActiveResponse;
  };
  "hardware.recommendProfile": {
    request: HardwareRecommendProfileRequest;
    response: HardwareRecommendProfileResponse;
  };
}

/** Envelope returned by Electron `settings:custom-brain-*` and `settings:vram-profile` IPC handlers. */
export type CustomBrainIpcEnvelope<T, TView = unknown> =
  | { ok: true; data: T; view?: TView }
  | { ok: false; error: string };

/** Non-secret telemetry snapshot safe for `window.aichanDebug()`. */
export interface CustomBrainDebugTelemetry {
  configuredVramProfile: VramBudgetProfileSettingView;
  resolvedVramTier: VramBudgetTierIdView;
  cpuRamCapMb: number;
  activeCustomBrainId: string | null;
  customModelCount: number;
  kinds: Record<CustomBrainModelKind, number>;
}

// --- Renderer- & CLI-Safe Pure Formatting & Validation Helpers -----------

const GIB_BYTES = 1024 ** 3;
const MIB_BYTES = 1024 ** 2;
const KIB_BYTES = 1024;
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const REPO_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

/** Concise renderer-safe descriptions for each VRAM tier option (no Node dependency). */
export const VRAM_TIER_OPTION_LABELS: Readonly<Record<VramBudgetProfileSettingView, string>> = {
  auto: "Auto (Recommended)",
  "8gb": "8 GB — Compact (4B Q4_K_M + CPU TTS)",
  "12gb": "12 GB — Balanced (9B Q4_K_M + 2B Vision)",
  "16gb": "16 GB (Primary) — 9B Q4_K_M + 2B Vision + GPU TTS",
  "24gb": "24 GB — High (27B Q4_K_M + 2B Vision)",
  "32gb": "32 GB — Workstation (35B-A3B MoE + GPU TTS)",
  enterprise: "Enterprise — 48–192 GB+ (122B MoE / BYO GGUF)",
};

export function isVramBudgetProfileSetting(value: unknown): value is VramBudgetProfileSettingView {
  return (
    typeof value === "string" &&
    (VRAM_BUDGET_PROFILE_SETTINGS as readonly string[]).includes(value)
  );
}

/** Validates an environment variable identifier (rejects secrets, whitespace, `=`, etc.). */
export function isSafeEnvVarName(raw: string): boolean {
  return ENV_VAR_NAME_RE.test(raw.trim());
}

/** Validates a 64-character hexadecimal SHA-256 digest string. */
export function isValidSha256Hex(raw: string): boolean {
  return SHA256_HEX_RE.test(raw.trim());
}

/** Formats a byte count in human-readable GiB / MiB / KiB / B form. */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= GIB_BYTES) return `${(bytes / GIB_BYTES).toFixed(2)} GiB`;
  if (bytes >= MIB_BYTES) return `${(bytes / MIB_BYTES).toFixed(1)} MiB`;
  if (bytes >= KIB_BYTES) return `${(bytes / KIB_BYTES).toFixed(1)} KiB`;
  return `${Math.trunc(bytes)} B`;
}

/** Extracts a GGUF quantization label (e.g. `Q4_K_M`, `IQ4_XS`, `Q8_0`, `BF16`) from a filename. */
export function extractQuantizationTag(fileName: string): string | null {
  const match =
    /(?:^|[-_.])((?:I?Q[1-8](?:_[01KMLXS]+)*)|(?:B?F(?:16|32))|(?:FP(?:8|16))|(?:MXFP4))(?:[-_.]|\.gguf$)/i.exec(
      fileName,
    );
  return match?.[1] ? match[1].toUpperCase() : null;
}

/** Classifies an enterprise OpenAI-compatible endpoint URL's data-locality scope cleanly. */
export function classifyEndpointLocality(rawUrl: string): EndpointLocalityInfo {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return {
      scope: "invalid",
      host: null,
      leavesMachine: false,
      label: "No endpoint URL",
      notice: "Enter a local loopback, LAN (http://), or remote HTTPS (https://) OpenAI-compatible base URL.",
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      scope: "invalid",
      host: null,
      leavesMachine: false,
      label: "Invalid URL",
      notice: "Endpoint URL must be a valid http:// (loopback/LAN) or https:// URL.",
    };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      scope: "invalid",
      host: null,
      leavesMachine: false,
      label: "Unsupported protocol",
      notice: `Unsupported protocol "${parsed.protocol}" (expected https:// or http://).`,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      scope: "invalid",
      host: null,
      leavesMachine: false,
      label: "Embedded credentials blocked",
      notice: "Never embed credentials in the URL; use an env var name instead.",
    };
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !host ||
    host === "0.0.0.0" ||
    host === "::" ||
    /^0\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^fe[89ab][0-9a-f]:/i.test(host) ||
    /^fec[0-9a-f]:/i.test(host) ||
    /^ff[0-9a-f]{2}:/i.test(host) ||
    /^64:ff9b:/i.test(host) ||
    host.includes("::ffff:") ||
    /^0+:0+:0+:0+:0+:ffff:/i.test(host)
  ) {
    return {
      scope: "invalid",
      host: host || null,
      leavesMachine: false,
      label: "Blocked host",
      notice: `Host "${host || "(empty)"}" is not permitted (wildcard / link-local / metadata / IPv4-mapped IPv6 blocked).`,
    };
  }
  const isLoopback =
    host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  if (isLoopback) {
    return {
      scope: "local-loopback",
      host,
      leavesMachine: false,
      label: `Local Loopback · ${host}`,
      notice: "Stays on this computer (loopback server). Prompts do not leave this machine.",
    };
  }
  const isPrivateLan =
    /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
    /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) ||
    /^172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host) ||
    /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(host) ||
    host.endsWith(".local") ||
    host.endsWith(".lan") ||
    host.endsWith(".ts.net");
  if (isPrivateLan) {
    return {
      scope: "private-lan",
      host,
      leavesMachine: true,
      label: `Leaves this PC · LAN (${host})`,
      notice: `Prompts and tool context will leave this PC over your private LAN to ${host}.`,
    };
  }
  if (parsed.protocol === "http:") {
    return {
      scope: "invalid",
      host,
      leavesMachine: true,
      label: `Plain HTTP blocked (${host})`,
      notice: `Refused plain http:// to non-LAN host "${host}"; use https:// for remote enterprise servers.`,
    };
  }
  return {
    scope: "remote-internet",
    host,
    leavesMachine: true,
    label: `Leaves this PC · Remote HTTPS (${host})`,
    notice: `Prompts and tool context will leave your local network over HTTPS to ${host}.`,
  };
}

export interface HfSourceSpecResolution {
  /** Concrete `hf://.../*.gguf` or `https://huggingface.co/.../*.gguf` when already known; `null` if repo tree discovery is needed. */
  source: string | null;
  repoId?: string;
  revision?: string;
  file?: string;
  quant?: string;
}

/**
 * Normalizes user input from CLI (`astra models import-hf <repoId> [--file ...] [--quant ...]`)
 * or Settings UI into a concrete Hugging Face GGUF source whenever a `.gguf` path is present,
 * or returns `{ source: null, repoId, revision, quant }` when the caller should resolve a file
 * from the Hugging Face repo tree first.
 */
export function buildHuggingFaceSourceInput(input: {
  sourceOrRepo: string;
  file?: string;
  quant?: string;
  revision?: string;
}): HfSourceSpecResolution {
  const raw = input.sourceOrRepo.trim();
  const file = input.file?.trim().replace(/^\/+/, "") || undefined;
  const quant = input.quant?.trim() || undefined;
  const revOverride = input.revision?.trim() || undefined;

  if (!raw) {
    throw new Error("Hugging Face repository ID or URL is required.");
  }

  // Full https://huggingface.co/... or https://hf.co/... URL
  if (/^https?:\/\//i.test(raw)) {
    return { source: raw, file, quant, revision: revOverride };
  }

  // hf://org/repo[@rev][/path/to/file.gguf]
  if (/^hf:\/\//i.test(raw)) {
    const rest = raw.slice(5).replace(/^\/+/, "");
    const parts = rest.split("/").filter(Boolean);
    if (parts.length >= 3) {
      return { source: raw, file, quant, revision: revOverride };
    }
    if (parts.length === 2) {
      const org = parts[0] ?? "";
      const repoPart = parts[1] ?? "";
      const atIdx = repoPart.indexOf("@");
      const repo = atIdx >= 0 ? repoPart.slice(0, atIdx) : repoPart;
      const rev = revOverride ?? (atIdx >= 0 ? repoPart.slice(atIdx + 1) : "main");
      const repoId = `${org}/${repo}`;
      if (!REPO_ID_RE.test(repoId)) {
        throw new Error(`Invalid Hugging Face repository "${repoId}" (expected <org>/<repo>).`);
      }
      if (file) {
        return {
          source: `hf://${org}/${repo}@${rev}/${file}`,
          repoId,
          revision: rev,
          file,
          quant,
        };
      }
      return { source: null, repoId, revision: rev, quant };
    }
    throw new Error("Invalid hf:// specifier (expected hf://org/repo/model.gguf or hf://org/repo).");
  }

  // Bare `<org>/<repo>` or `<org>/<repo>@<rev>` or `<org>/<repo>/<path/file.gguf>`
  const parts = raw.split("/").filter(Boolean);
  if (parts.length >= 3 && raw.toLowerCase().endsWith(".gguf")) {
    const org = parts[0] ?? "";
    const repoPart = parts[1] ?? "";
    const atIdx = repoPart.indexOf("@");
    const repo = atIdx >= 0 ? repoPart.slice(0, atIdx) : repoPart;
    const rev = revOverride ?? (atIdx >= 0 ? repoPart.slice(atIdx + 1) : "main");
    const repoId = `${org}/${repo}`;
    if (!REPO_ID_RE.test(repoId)) {
      throw new Error(`Invalid Hugging Face repository "${repoId}" (expected <org>/<repo>).`);
    }
    const restPath = parts.slice(2).join("/");
    return {
      source: `hf://${org}/${repo}@${rev}/${restPath}`,
      repoId,
      revision: rev,
      file: restPath,
      quant,
    };
  }

  if (parts.length === 2) {
    const org = parts[0] ?? "";
    const repoPart = parts[1] ?? "";
    const atIdx = repoPart.indexOf("@");
    const repo = atIdx >= 0 ? repoPart.slice(0, atIdx) : repoPart;
    const rev = revOverride ?? (atIdx >= 0 ? repoPart.slice(atIdx + 1) : "main");
    const repoId = `${org}/${repo}`;
    if (!REPO_ID_RE.test(repoId)) {
      throw new Error(`Invalid Hugging Face repository "${repoId}" (expected <org>/<repo>).`);
    }
    if (file) {
      return {
        source: `hf://${org}/${repo}@${rev}/${file}`,
        repoId,
        revision: rev,
        file,
        quant,
      };
    }
    return { source: null, repoId, revision: rev, quant };
  }

  throw new Error(
    `Invalid Hugging Face specifier "${raw}" (expected <org>/<repo> with --file/--quant, hf://org/repo/file.gguf, or https://huggingface.co/.../file.gguf).`,
  );
}

/**
 * Selects the best `.gguf` candidate from a Hugging Face repo tree listing (excluding `mmproj`
 * projectors), preferring the requested quantization (or `Q4_K_M`) and shard 1 (`-00001-of-`)
 * for split GGUFs.
 */
export function selectGgufFromHfTree(
  paths: readonly string[],
  quant?: string,
): string | null {
  const ggufs = paths
    .map((p) => p.trim())
    .filter((p) => p.toLowerCase().endsWith(".gguf") && !/(?:^|\/)mmproj/i.test(p) && !/mmproj\.gguf$/i.test(p));
  if (ggufs.length === 0) return null;

  // Prefer shard 1 when split shards exist (ignore shards 00002+ if shard 1 is present).
  const preferredShards = ggufs.filter((p) => {
    const m = /-(\d{2,5})-of-(\d{2,5})\.gguf$/i.exec(p);
    if (!m) return true;
    return Number.parseInt(m[1] ?? "1", 10) === 1;
  });
  const pool = preferredShards.length > 0 ? preferredShards : ggufs;

  if (quant && quant.trim()) {
    const needle = quant.trim().toLowerCase();
    const exactTag = pool.find((p) => extractQuantizationTag(p)?.toLowerCase() === needle);
    if (exactTag) return exactTag;
    const substringHit = pool.find((p) => p.toLowerCase().includes(needle));
    if (substringHit) return substringHit;
    return null;
  }

  const defaultPref = ["Q4_K_M", "Q4_K_S", "IQ4_XS", "Q5_K_M", "Q6_K", "Q8_0"];
  for (const tag of defaultPref) {
    const hit = pool.find((p) => extractQuantizationTag(p) === tag);
    if (hit) return hit;
  }
  return pool[0] ?? null;
}

/** Human-readable label for a `CustomModelFitStatusView`. */
export function formatHardwareFitLabel(status: CustomModelFitStatusView): string {
  switch (status) {
    case "fits-vram":
      return "Fits in GPU VRAM";
    case "tight-vram":
      return "Tight VRAM fit (Q8_0 KV / stage yield recommended)";
    case "requires-cpu-offload":
      return "Requires CPU RAM offload (exceeds GPU VRAM)";
    case "exceeds-hardware":
      return "Exceeds machine VRAM & RAM (enterprise hardware required)";
  }
}
