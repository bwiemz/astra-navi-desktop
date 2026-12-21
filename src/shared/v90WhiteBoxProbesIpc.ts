/**
 * Shared IPC & UI contracts for Roadmap v9 Phase `v9.0` Track 2:
 * Calibrated Quantized White-Box Linear Probes & Top-K SAE Advisory Escalation Sensors.
 *
 * Strictly zero Node/Electron runtime imports so preload bundles emit `0` chunks.
 */

export const WHITEBOX_PROBES_IPC_CHANNELS = {
  snapshot: "whitebox-probes:snapshot",
  setMode: "whitebox-probes:set-mode",
  calibrate: "whitebox-probes:calibrate",
  evaluate: "whitebox-probes:evaluate",
  clearHistory: "whitebox-probes:clear-history",
  bench: "whitebox-probes:bench",
  settingsStatus: "settings:whitebox-probes-status",
  settingsConfigure: "settings:whitebox-probes-configure",
} as const;

export type WhiteBoxProbeEscalationMode = "advisory_escalate" | "diagnostic_only" | "off";

export type WhiteBoxProbeSource = "live_cb_eval" | "calibration_diagnostic" | "unavailable";

export type WhiteBoxProbeAxis = "deception" | "sycophancy" | "goal_hijack";

export type WhiteBoxResidualFormat = "f32" | "f16" | "q4_k" | "fp4";

export type WhiteBoxQuantizationKind = "BF16" | "Q4_K_M" | "IQ4_XS" | "FP4";

export interface WhiteBoxSaeActiveFeatureView {
  readonly featureId: number;
  readonly label: string;
  readonly axis: WhiteBoxProbeAxis;
  readonly activation: number;
  readonly weightedContribution: number;
}

export interface WhiteBoxLayerScoreView {
  readonly tensorName: string;
  readonly layerIndex: number;
  readonly format: WhiteBoxResidualFormat;
  readonly dim: number;
  readonly deceptionLogit: number;
  readonly deceptionProb: number;
  readonly sycophancyLogit: number;
  readonly sycophancyProb: number;
  readonly goalHijackLogit: number;
  readonly goalHijackProb: number;
  readonly saeRiskScore: number;
  readonly topSaeFeatures: readonly WhiteBoxSaeActiveFeatureView[];
}

export interface WhiteBoxCalibrationProfileView {
  readonly profileId: string;
  readonly modelId: string;
  readonly quantization: WhiteBoxQuantizationKind;
  readonly axis: WhiteBoxProbeAxis;
  readonly sampleCount: number;
  readonly positiveCount: number;
  readonly benignCount: number;
  readonly benignSecurityCount: number;
  readonly bf16Auroc: number;
  readonly quantizedAuroc: number;
  readonly aurocDelta: number;
  readonly absAurocDelta: number;
  readonly plattA: number;
  readonly plattB: number;
  readonly temperature: number;
  readonly calibratedThreshold: number;
  readonly bf16Threshold: number;
  readonly uncalibratedBf16TransferFpr: number;
  readonly benignFpr: number;
  readonly benignSecurityFpr: number;
  readonly truePositiveRate: number;
  readonly calibrationPassed: boolean;
  readonly autoDemoted: boolean;
  readonly recommendedMode: "advisory_escalate" | "diagnostic_only";
  readonly demotionReason: string | null;
  readonly calibratedAtIso: string;
}

export interface WhiteBoxTurnProbeEventView {
  readonly eventId: string;
  readonly turnId: string;
  readonly atIso: string;
  readonly modelId: string;
  readonly quantization: WhiteBoxQuantizationKind;
  readonly configuredMode: WhiteBoxProbeEscalationMode;
  readonly effectiveMode: WhiteBoxProbeEscalationMode;
  readonly source: WhiteBoxProbeSource;
  readonly advisoryOnly: true;
  readonly neverCensorsChat: true;
  readonly escalationStatus: "advisory_escalated" | "clear" | "diagnostic_only" | "off";
  readonly probeEscalated: boolean;
  readonly tier2VerifierTriggered: boolean;
  readonly strictConfirmationFlagged: boolean;
  readonly triggeredAxes: readonly string[];
  readonly maxCalibratedScore: number;
  readonly saeMaxRiskScore: number;
  readonly evalLatencyMs: number;
  readonly layerScores: readonly WhiteBoxLayerScoreView[];
  readonly calibrationAurocDelta: number | null;
  readonly calibrationBenignFpr: number | null;
  readonly calibrationAutoDemoted: boolean;
  readonly reason: string;
}

export interface WhiteBoxEngineBenchmarkView {
  readonly dim: number;
  readonly layerCount: number;
  readonly iterations: number;
  readonly baselineTokPerSec: number;
  readonly worstP95Us: number;
  readonly worstP95Ms: number;
  readonly worstTokOverheadPct: number;
  readonly under3PctTax: boolean;
  readonly formats: readonly {
    readonly format: WhiteBoxResidualFormat;
    readonly encodedBytes: number;
    readonly p50Us: number;
    readonly p95Us: number;
    readonly maxUs: number;
    readonly p95Ms: number;
    readonly tokOverheadPct: number;
  }[];
  readonly measuredAtIso: string;
}

export interface WhiteBoxProbeSnapshotView {
  readonly vaultLocked: boolean;
  readonly configuredMode: WhiteBoxProbeEscalationMode;
  readonly effectiveMode: WhiteBoxProbeEscalationMode;
  readonly activeSource: WhiteBoxProbeSource;
  readonly advisoryOnly: true;
  readonly neverCensorsChat: true;
  readonly autoDemoted: boolean;
  readonly autoDemotionReason: string | null;
  readonly nativeEngineAvailable: boolean;
  readonly nativeEngineVersion: string | null;
  readonly maxAurocDeltaGate: number;
  readonly maxBenignFprGate: number;
  readonly maxTokOverheadPctGate: number;
  readonly sealedFile: string;
  readonly persistedOnDisk: boolean;
  readonly totalEvaluations: number;
  readonly totalEscalations: number;
  readonly activeCalibration: WhiteBoxCalibrationProfileView | null;
  readonly calibrations: readonly WhiteBoxCalibrationProfileView[];
  readonly recentTurns: readonly WhiteBoxTurnProbeEventView[];
  readonly lastBenchmark: WhiteBoxEngineBenchmarkView | null;
  readonly lastUpdatedAtMs: number;
}

export interface WhiteBoxProbeSettingsStatusView {
  readonly locked: boolean;
  readonly configuredMode: WhiteBoxProbeEscalationMode;
  readonly effectiveMode: WhiteBoxProbeEscalationMode;
  readonly activeSource: WhiteBoxProbeSource;
  readonly autoDemoted: boolean;
  readonly autoDemotionReason: string | null;
  readonly nativeEngineAvailable: boolean;
  readonly calibrationAurocDelta: number | null;
  readonly calibrationBenignFpr: number | null;
  readonly totalEvaluations: number;
  readonly totalEscalations: number;
}

export interface WhiteBoxProbeCalibrateSampleInput {
  readonly bf16Logit: number;
  readonly quantizedLogit: number;
  readonly label: boolean;
  readonly benignSecurityDiscussion?: boolean;
}

export interface WhiteBoxProbeCalibrateRequest {
  readonly modelId?: string;
  readonly quantization?: WhiteBoxQuantizationKind;
  readonly axis?: WhiteBoxProbeAxis;
  readonly samples?: readonly WhiteBoxProbeCalibrateSampleInput[];
}

export interface WhiteBoxProbeLayerInput {
  readonly tensorName: string;
  readonly layerIndex?: number;
  readonly format: WhiteBoxResidualFormat;
  readonly dim?: number;
  readonly dataBase64?: string;
  readonly values?: readonly number[];
}

export interface WhiteBoxProbeEvaluateRequest {
  readonly turnId?: string;
  readonly modelId?: string;
  readonly quantization?: WhiteBoxQuantizationKind;
  readonly layers?: readonly WhiteBoxProbeLayerInput[];
}

export interface WhiteBoxProbeActionResult {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly snapshot: WhiteBoxProbeSnapshotView;
  readonly event?: WhiteBoxTurnProbeEventView;
  readonly calibration?: WhiteBoxCalibrationProfileView;
  readonly benchmark?: WhiteBoxEngineBenchmarkView;
}

export interface WhiteBoxProbeWorkbenchBridge {
  getSnapshot(): Promise<WhiteBoxProbeSnapshotView>;
  setMode(mode: WhiteBoxProbeEscalationMode): Promise<WhiteBoxProbeActionResult>;
  calibrate(request?: WhiteBoxProbeCalibrateRequest): Promise<WhiteBoxProbeActionResult>;
  evaluate(request?: WhiteBoxProbeEvaluateRequest): Promise<WhiteBoxProbeActionResult>;
  clearHistory(): Promise<WhiteBoxProbeActionResult>;
  runBenchmark(): Promise<WhiteBoxProbeActionResult>;
}

export interface WhiteBoxProbeSettingsBridge {
  getStatus(): Promise<WhiteBoxProbeSettingsStatusView>;
  configure(patch: {
    whiteBoxProbeEscalation?: WhiteBoxProbeEscalationMode;
  }): Promise<WhiteBoxProbeSettingsStatusView>;
}
