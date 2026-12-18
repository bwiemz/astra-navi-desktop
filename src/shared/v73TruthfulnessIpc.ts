/**
 * Shared IPC contracts for Phase v7.3 Settings *Truthfulness & Calibration*
 * (`src/shared/v73TruthfulnessIpc.ts`).
 *
 * Strictly pure TypeScript types + channel constants (zero `"electron"` or Node runtime imports).
 */

export const TRUTHFULNESS_IPC_CHANNELS = {
  getStatus: "truthfulness:status",
  configure: "truthfulness:configure",
} as const;

export type TruthfulnessAntiSycophancyMode = "off" | "balanced" | "strict";

export interface TruthfulnessStatusView {
  /** True when the encrypted data vault is locked (telemetry & paths are redacted). */
  locked: boolean;
  /** Whether the local CPU ONNX span verifier is enabled in Settings. */
  onnxSpanVerifierEnabled: boolean;
  onnxModelId: string;
  onnxRevision: string;
  onnxSpdxLicense: string;
  onnxOnDisk: boolean;
  onnxPinSha256Verified: boolean;
  onnxSessionLoaded: boolean;
  onnxP95CpuMs: number | null;
  onnxEstimatedRamMb: number | null;
  onnxInferenceCount: number;
  /** Whether single-pass split-conformal abstention (0 multi-sample voice latency) is active. */
  singlePassAbstentionEnabled: boolean;
  /** Calibrated split-conformal error risk target (`alpha`, default `0.05`). */
  conformalAlpha: number;
  /** Hard Abstention Inflation Ceiling (`<= 0.03` false-abstention increase on known facts). */
  abstentionInflationCeiling: number;
  /** Current active conformal nonconformity threshold `tau_hat` in `[0, 1]`. */
  conformalThreshold: number;
  /** Non-receipt anti-sycophancy stance mode (`off | balanced | strict`). */
  antiSycophancyMode: TruthfulnessAntiSycophancyMode;
  /** Whether prefix GBNF mood-tag grammar & deterministic voice formatter is enabled. */
  prefixMoodGbnfEnabled: boolean;
}

export interface TruthfulnessConfigureRequest {
  onnxSpanVerifierEnabled?: boolean;
  singlePassAbstentionEnabled?: boolean;
  conformalAlpha?: number;
  abstentionInflationCeiling?: number;
  antiSycophancyMode?: TruthfulnessAntiSycophancyMode;
  prefixMoodGbnfEnabled?: boolean;
}

export interface TruthfulnessBridge {
  getStatus(): Promise<TruthfulnessStatusView>;
  configure(patch: TruthfulnessConfigureRequest): Promise<TruthfulnessStatusView>;
}
