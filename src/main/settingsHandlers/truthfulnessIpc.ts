import { join } from "node:path";
import { ipcMain } from "electron";
import type { ConfigStore } from "../../core/config.ts";
import {
  calibrateSinglePassConformalRiskControl,
  ConformalCalibrationStore,
  DEFAULT_V73_CONFORMAL_ALPHA,
  MAX_ABSTENTION_INFLATION_RATE,
} from "../../core/conformalCalibration.ts";
import { NLI_DEBERTA_V3_XSMALL_PIN } from "../../core/hubModelPins.ts";
import {
  resolveNliSpanVerifierModelDir,
  verifyNliSpanVerifierFilesOnDisk,
  type OnnxSpanVerifierStatus,
} from "../../core/onnxSpanVerifier.ts";
import { dataDir as defaultDataDir } from "../../core/paths.ts";
import {
  TRUTHFULNESS_IPC_CHANNELS,
  type TruthfulnessAntiSycophancyMode,
  type TruthfulnessConfigureRequest,
  type TruthfulnessStatusView,
} from "../../shared/v73TruthfulnessIpc.ts";

/**
 * Main-process IPC handlers for Phase v7.3 Settings *Truthfulness & Calibration*
 * (`src/main/settingsHandlers/truthfulnessIpc.ts`).
 *
 * Security invariants:
 * - Strictly enforces `assertSettingsWindow(event)` on every handler.
 * - Strictly enforces `assertDataUnlocked(...)` on every mutating handler (fail-closed).
 * - Vault-lock redaction on status reads: when `isDataLocked()` is true, strips runtime
 *   latency/RAM/inference counters and disk/calibration details.
 */

export { TRUTHFULNESS_IPC_CHANNELS };

export interface TruthfulnessIpcDeps {
  readonly config: ConfigStore;
  readonly assertSettingsWindow: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => void;
  readonly assertDataUnlocked: (actionLabel: string) => void;
  readonly isDataLocked?: () => boolean;
  readonly onnxSpanVerifierStatus?: () => OnnxSpanVerifierStatus | null;
  readonly dataDir?: () => string;
}

const ALLOWED_ANTISYC_MODES: ReadonlySet<string> = new Set(["off", "balanced", "strict"]);

function asRecord(raw: unknown): Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function parseConfigurePatch(raw: unknown): TruthfulnessConfigureRequest {
  const obj = asRecord(raw);
  const out: TruthfulnessConfigureRequest = {};
  if ("onnxSpanVerifierEnabled" in obj) {
    if (typeof obj["onnxSpanVerifierEnabled"] !== "boolean") {
      throw new Error("onnxSpanVerifierEnabled must be a boolean.");
    }
    out.onnxSpanVerifierEnabled = obj["onnxSpanVerifierEnabled"];
  }
  if ("singlePassAbstentionEnabled" in obj) {
    if (typeof obj["singlePassAbstentionEnabled"] !== "boolean") {
      throw new Error("singlePassAbstentionEnabled must be a boolean.");
    }
    out.singlePassAbstentionEnabled = obj["singlePassAbstentionEnabled"];
  }
  if ("conformalAlpha" in obj) {
    const alpha = obj["conformalAlpha"];
    if (typeof alpha !== "number" || !Number.isFinite(alpha) || alpha < 0.01 || alpha > 0.25) {
      throw new Error("conformalAlpha must be a finite number between 0.01 and 0.25.");
    }
    out.conformalAlpha = Number(alpha.toFixed(3));
  }
  if ("abstentionInflationCeiling" in obj) {
    const ceil = obj["abstentionInflationCeiling"];
    if (typeof ceil !== "number" || !Number.isFinite(ceil) || ceil < 0.01 || ceil > 0.1) {
      throw new Error("abstentionInflationCeiling must be a finite number between 0.01 and 0.10.");
    }
    out.abstentionInflationCeiling = Number(ceil.toFixed(3));
  }
  if ("antiSycophancyMode" in obj) {
    const mode = obj["antiSycophancyMode"];
    if (typeof mode !== "string" || !ALLOWED_ANTISYC_MODES.has(mode)) {
      throw new Error('antiSycophancyMode must be "off", "balanced", or "strict".');
    }
    out.antiSycophancyMode = mode as TruthfulnessAntiSycophancyMode;
  }
  if ("prefixMoodGbnfEnabled" in obj) {
    if (typeof obj["prefixMoodGbnfEnabled"] !== "boolean") {
      throw new Error("prefixMoodGbnfEnabled must be a boolean.");
    }
    out.prefixMoodGbnfEnabled = obj["prefixMoodGbnfEnabled"];
  }
  return out;
}

export function registerTruthfulnessIpc(deps: TruthfulnessIpcDeps): void {
  const buildStatus = async (): Promise<TruthfulnessStatusView> => {
    const cfg = deps.config.value.truthfulness;
    const locked = deps.isDataLocked?.() === true;
    const defaultProfile = calibrateSinglePassConformalRiskControl([], {
      alpha: cfg.conformalAlpha ?? DEFAULT_V73_CONFORMAL_ALPHA,
      maxAbstentionInflationRate: cfg.abstentionInflationCeiling ?? MAX_ABSTENTION_INFLATION_RATE,
    });

    if (locked) {
      return {
        locked: true,
        onnxSpanVerifierEnabled: cfg.onnxSpanVerifierEnabled,
        onnxModelId: NLI_DEBERTA_V3_XSMALL_PIN.hfRepo,
        onnxRevision: NLI_DEBERTA_V3_XSMALL_PIN.hfRevision,
        onnxSpdxLicense: NLI_DEBERTA_V3_XSMALL_PIN.spdxLicense,
        onnxOnDisk: false,
        onnxPinSha256Verified: false,
        onnxSessionLoaded: false,
        onnxP95CpuMs: null,
        onnxEstimatedRamMb: null,
        onnxInferenceCount: 0,
        singlePassAbstentionEnabled: cfg.singlePassAbstentionEnabled,
        conformalAlpha: cfg.conformalAlpha,
        abstentionInflationCeiling: cfg.abstentionInflationCeiling,
        conformalThreshold: defaultProfile.threshold,
        antiSycophancyMode: cfg.antiSycophancyMode,
        prefixMoodGbnfEnabled: cfg.prefixMoodGbnfEnabled,
      };
    }

    const liveOnnx = deps.onnxSpanVerifierStatus?.() ?? null;
    let onnxOnDisk = liveOnnx?.modelOnDisk ?? false;
    let onnxPinSha256Verified = liveOnnx?.pinSha256Verified ?? false;
    if (!liveOnnx) {
      const disk = await verifyNliSpanVerifierFilesOnDisk(resolveNliSpanVerifierModelDir()).catch(
        () => null,
      );
      onnxOnDisk = disk?.ok === true;
      onnxPinSha256Verified = disk?.ok === true;
    }

    let conformalThreshold = defaultProfile.threshold;
    try {
      const calPath =
        deps.config.value.strictVerifiedMode.calibrationPath ||
        join(deps.dataDir?.() ?? defaultDataDir(), "conformal-calibration.json");
      const store = new ConformalCalibrationStore({ filePath: calPath });
      await store.load();
      const loaded = store.listProfiles();
      if (loaded.length > 0 && loaded[0]) {
        conformalThreshold = loaded[0].threshold;
      }
    } catch {
      // Keep conservative single-pass risk-controlled fallback threshold
    }

    return {
      locked: false,
      onnxSpanVerifierEnabled: cfg.onnxSpanVerifierEnabled,
      onnxModelId: liveOnnx?.modelId ?? NLI_DEBERTA_V3_XSMALL_PIN.hfRepo,
      onnxRevision: liveOnnx?.revision ?? NLI_DEBERTA_V3_XSMALL_PIN.hfRevision,
      onnxSpdxLicense: liveOnnx?.spdxLicense ?? NLI_DEBERTA_V3_XSMALL_PIN.spdxLicense,
      onnxOnDisk,
      onnxPinSha256Verified,
      onnxSessionLoaded: liveOnnx?.sessionLoaded ?? false,
      onnxP95CpuMs: liveOnnx?.p95CpuMs ?? null,
      onnxEstimatedRamMb: liveOnnx?.estimatedRamMb ?? null,
      onnxInferenceCount: liveOnnx?.inferenceCount ?? 0,
      singlePassAbstentionEnabled: cfg.singlePassAbstentionEnabled,
      conformalAlpha: cfg.conformalAlpha,
      abstentionInflationCeiling: cfg.abstentionInflationCeiling,
      conformalThreshold,
      antiSycophancyMode: cfg.antiSycophancyMode,
      prefixMoodGbnfEnabled: cfg.prefixMoodGbnfEnabled,
    };
  };

  ipcMain.handle(TRUTHFULNESS_IPC_CHANNELS.getStatus, async (event) => {
    deps.assertSettingsWindow(event);
    return buildStatus();
  });

  let writeQueue: Promise<unknown> = Promise.resolve();
  ipcMain.handle(TRUTHFULNESS_IPC_CHANNELS.configure, async (event, rawPatch: unknown) => {
    deps.assertSettingsWindow(event);
    deps.assertDataUnlocked("changing truthfulness and calibration settings");
    const patch = parseConfigurePatch(rawPatch);
    const run = async (): Promise<TruthfulnessStatusView> => {
      await deps.config.update({
        truthfulness: {
          ...deps.config.value.truthfulness,
          ...patch,
        },
      });
      return buildStatus();
    };
    const next = writeQueue.then(run, run);
    writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  });
}
