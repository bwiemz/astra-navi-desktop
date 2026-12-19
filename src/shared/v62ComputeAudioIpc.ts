import type {
  AudioRuntimeConsentLicense,
  AudioRuntimeTierId,
  AudioRuntimeTierSnapshot,
} from "../core/audioRuntimeTiers.ts";
import type {
  ExecutionEngineProfileId,
  ExecutionEngineStatusView as ExecutionEngineStatusCoreView,
} from "../core/executionEngineProfile.ts";
import type { GpuQuantProfile } from "../core/gpuQuantSupport.ts";
import type {
  NpuSentinelBackendId,
  NpuSentinelHardwareClass,
} from "../core/npuSentinelSidecar.ts";

/**
 * Type-only IPC contract for Phase v6.2 Settings *Compute & Sentinel* panel.
 *
 * ZERO runtime exports: `src/preload/settings.ts` imports this module strictly via `import type`
 * so preload bundles emit zero shared chunks (`out/preload/chunks/` stays empty).
 */

export type ComputeSentinelHardwareClass = NpuSentinelHardwareClass;

export interface ComputeSentinelBackendSummaryView {
  readonly id: NpuSentinelBackendId;
  readonly label: string;
  readonly license: string;
  readonly installerOverheadMb: 0;
  readonly platforms: readonly string[];
  readonly vramBytes: 0;
  readonly transport: "ndjson-stdio" | "llama-cpu-http";
}

export interface ComputeSentinelPlaneView {
  readonly activeHardwareClass: ComputeSentinelHardwareClass;
  readonly activeBackend: string;
  readonly activeSidecarBackend: NpuSentinelBackendId | null;
  readonly vramBytesAllocated: 0;
  readonly vramBadgeText: string;
  readonly killSwitchEngaged: boolean;
  readonly manualKillSwitchEngaged: boolean;
  readonly killSwitchTripped: boolean;
  readonly killSwitchReason: string | null;
  readonly supportedBackends: readonly ComputeSentinelBackendSummaryView[];
}

export interface ComputeBlackwellQuantView {
  readonly preferredQuant: GpuQuantProfile;
  readonly experimentalFp4OptIn: boolean;
  readonly effectiveQuant: GpuQuantProfile;
  readonly fallbackOccurred: boolean;
  readonly blackwellSm120Detected: boolean;
  readonly sm120aBinaryVerified: boolean;
  readonly sm120aSliceCount: number;
  readonly quantizeNvfp4CliSupported: boolean;
  readonly quantizeTensorTypeFp4Supported: boolean;
  readonly runtimeGgufExecutionVerified: boolean;
  readonly capabilityStatus: string;
  readonly gpuName: string | null;
  readonly probed: boolean;
  readonly reason: string;
}

export interface ComputeAudioRuntimeView {
  readonly snapshot: AudioRuntimeTierSnapshot;
  readonly localBlockDiffusionRetired: true;
}

export interface ComputeSentinelStatusView {
  readonly sentinel: ComputeSentinelPlaneView;
  readonly quant: ComputeBlackwellQuantView;
  readonly audio: ComputeAudioRuntimeView;
}

export interface ComputeQuantPreferenceRequest {
  readonly preferredQuant: GpuQuantProfile;
  readonly experimentalFp4OptIn: boolean;
}

export interface ComputeAudioConsentRequest {
  readonly license: AudioRuntimeConsentLicense;
  readonly accepted: boolean;
}

export interface ComputeAudioSelectTierRequest {
  readonly tierId: AudioRuntimeTierId;
  readonly endpointUrl?: string | null;
}

export interface ComputeAudioActionResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly status: ComputeSentinelStatusView;
}

export interface ComputeAudioBridge {
  status(): Promise<ComputeSentinelStatusView>;
  probeHardware(): Promise<ComputeAudioActionResult>;
  setSentinelKillSwitch(engaged: boolean, reason?: string): Promise<ComputeAudioActionResult>;
  setQuantPreference(req: ComputeQuantPreferenceRequest): Promise<ComputeAudioActionResult>;
  setByoLicenseConsent(req: ComputeAudioConsentRequest): Promise<ComputeAudioActionResult>;
  selectAudioTier(req: ComputeAudioSelectTierRequest): Promise<ComputeAudioActionResult>;
  /** Phase v8.2 Track 1: Settings Compute → Execution Engine. */
  executionEngine?: ExecutionEngineBridge;
}

// ─── Phase v8.2 Track 1: Compute → Execution Engine ──────────────────────────

export type ExecutionEngineStatusView = ExecutionEngineStatusCoreView;
export type ExecutionEngineProfileIdView = ExecutionEngineProfileId;

export interface ExecutionEngineSecondThoughtRequest {
  readonly enabled?: boolean;
  readonly selfTest?: boolean;
}

export interface ExecutionEngineSelfTestView {
  readonly hitCommitted: boolean;
  readonly mismatchAborted: boolean;
  readonly blockedSideEffects: number;
  readonly readOnlyToolCalls: number;
  readonly committedSideEffects: 0;
}

export interface ExecutionEngineActionResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly error?: string;
  readonly fallbackOccurred?: boolean;
  readonly removed?: boolean;
  readonly selfTest?: ExecutionEngineSelfTestView | null;
  readonly status: ExecutionEngineStatusView;
}

export interface ExecutionEngineBridge {
  status(): Promise<ExecutionEngineStatusView>;
  probe(): Promise<ExecutionEngineActionResult>;
  select(profile: ExecutionEngineProfileIdView): Promise<ExecutionEngineActionResult>;
  setSecondThought(req: ExecutionEngineSecondThoughtRequest): Promise<ExecutionEngineActionResult>;
  clearRwkvSnapshots(): Promise<ExecutionEngineActionResult>;
}
