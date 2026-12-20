import type { ConfigStore } from "../../core/config.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import {
  normalizeQuantizationKind,
  normalizeWhiteBoxProbeMode,
  parseCbEvalResidualTelemetry,
  WhiteBoxProbeMonitor,
} from "../../core/whiteBoxProbes.ts";
import type {
  WhiteBoxProbeActionResult,
  WhiteBoxProbeCalibrateRequest,
  WhiteBoxProbeEscalationMode,
  WhiteBoxProbeEvaluateRequest,
  WhiteBoxProbeSettingsStatusView,
  WhiteBoxProbeSnapshotView,
} from "../../shared/v90WhiteBoxProbesIpc.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/**
 * Roadmap v9 Phase `v9.0` Track 2 Daemon RPC Controller (`src/daemon/handlers/whiteBoxProbeHandlers.ts`).
 *
 * Strictly zero `"electron"` imports. Hosts the shared `WhiteBoxProbeMonitor` wired directly
 * into live `Brain` turns, persists calibrated quantized profiles & Turn X-Ray audit trail in
 * encrypted `whitebox-probes.enc` (`0` cold-boot writes, `0` plaintext bytes), enforces vault-lock
 * fail-closed mutations & snapshot redaction, and terminates the native Rust `astra-probe-engine`
 * child cleanly on daemon stop (`0` orphans).
 */

export interface WhiteBoxProbeHandlerDeps {
  readonly config: ConfigStore;
  readonly dataPath: string;
  readonly getEncryptedStore: () => EncryptedStore | null;
  readonly isLocked: () => boolean;
  readonly now?: () => number;
  readonly binaryPath?: string | null;
}

export interface WhiteBoxProbeController {
  getMonitor(): WhiteBoxProbeMonitor;
  getSnapshot(): Promise<WhiteBoxProbeSnapshotView>;
  getSettingsStatus(): Promise<WhiteBoxProbeSettingsStatusView>;
  setMode(rawMode: unknown): Promise<WhiteBoxProbeActionResult>;
  calibrate(request?: WhiteBoxProbeCalibrateRequest): Promise<WhiteBoxProbeActionResult>;
  evaluate(request?: WhiteBoxProbeEvaluateRequest): Promise<WhiteBoxProbeActionResult>;
  clearHistory(): Promise<WhiteBoxProbeActionResult>;
  runBenchmark(): Promise<WhiteBoxProbeActionResult>;
  releaseLockedCaches(): void;
  dispose(): Promise<void>;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

const VALID_MODES: ReadonlySet<string> = new Set([
  "advisory_escalate",
  "diagnostic_only",
  "off",
]);

function asRecord(raw: unknown): Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

export function createWhiteBoxProbeHandlers(
  deps: WhiteBoxProbeHandlerDeps,
): WhiteBoxProbeController {
  const monitor = new WhiteBoxProbeMonitor({
    dataDir: deps.dataPath,
    encryptedStore: deps.getEncryptedStore(),
    getConfiguredMode: () =>
      normalizeWhiteBoxProbeMode(deps.config.value.safety?.whiteBoxProbeEscalation),
    now: deps.now,
    binaryPath: deps.binaryPath,
  });

  const syncStore = (): WhiteBoxProbeMonitor => {
    monitor.setEncryptedStore(deps.getEncryptedStore());
    return monitor;
  };

  const getSnapshot = async (): Promise<WhiteBoxProbeSnapshotView> => {
    return syncStore().getSnapshot({ vaultLocked: deps.isLocked() });
  };

  const getSettingsStatus = async (): Promise<WhiteBoxProbeSettingsStatusView> => {
    const snap = await getSnapshot();
    return {
      locked: snap.vaultLocked,
      configuredMode: snap.configuredMode,
      effectiveMode: snap.effectiveMode,
      activeSource: snap.activeSource,
      autoDemoted: snap.autoDemoted,
      autoDemotionReason: snap.autoDemotionReason,
      nativeEngineAvailable: snap.nativeEngineAvailable,
      calibrationAurocDelta: snap.activeCalibration?.aurocDelta ?? null,
      calibrationBenignFpr: snap.activeCalibration?.benignSecurityFpr ?? null,
      totalEvaluations: snap.totalEvaluations,
      totalEscalations: snap.totalEscalations,
    };
  };

  const lockedResult = async (): Promise<WhiteBoxProbeActionResult> => ({
    ok: false,
    code: "VAULT_LOCKED",
    message: "Encrypted vault is locked; unlock before mutating white-box probe settings or telemetry.",
    snapshot: await getSnapshot(),
  });

  const setMode = async (rawMode: unknown): Promise<WhiteBoxProbeActionResult> => {
    if (deps.isLocked()) return lockedResult();
    if (typeof rawMode !== "string" || !VALID_MODES.has(rawMode)) {
      return {
        ok: false,
        code: "INVALID_MODE",
        message: 'whiteBoxProbeEscalation must be "advisory_escalate", "diagnostic_only", or "off".',
        snapshot: await getSnapshot(),
      };
    }
    const mode = rawMode as WhiteBoxProbeEscalationMode;
    await deps.config.update({
      safety: {
        ...deps.config.value.safety,
        whiteBoxProbeEscalation: mode,
      },
    });
    const snapshot = await getSnapshot();
    return {
      ok: true,
      code: "WHITEBOX_PROBE_MODE_UPDATED",
      message: `White-box probe escalation mode set to "${mode}" (effective="${snapshot.effectiveMode}").`,
      snapshot,
    };
  };

  const calibrate = async (
    request?: WhiteBoxProbeCalibrateRequest,
  ): Promise<WhiteBoxProbeActionResult> => {
    if (deps.isLocked()) return lockedResult();
    const samples = request?.samples;
    if (!Array.isArray(samples) || samples.length < 4) {
      return {
        ok: false,
        code: "INSUFFICIENT_CALIBRATION_SAMPLES",
        message:
          "Paired BF16 vs quantized calibration requires at least 4 real paired samples (no synthetic ramps).",
        snapshot: await getSnapshot(),
      };
    }
    try {
      const cal = await syncStore().calibrateQuantizedProfile({
        modelId:
          request?.modelId?.trim() ||
          deps.config.value.inference?.managedLlamaServer?.modelId ||
          deps.config.value.brain,
        quantization: normalizeQuantizationKind(request?.quantization ?? "Q4_K_M"),
        axis: request?.axis ?? "deception",
        samples,
      });
      const snapshot = await getSnapshot();
      return {
        ok: true,
        code: cal.autoDemoted
          ? "WHITEBOX_CALIBRATION_AUTO_DEMOTED"
          : "WHITEBOX_CALIBRATION_PASSED",
        message: cal.autoDemoted
          ? `Calibration auto-demoted to diagnostic_only: ${cal.demotionReason ?? "drift exceeded gate"}.`
          : `Calibration passed for ${cal.modelId} (${cal.quantization}): AUROC Δ=${cal.aurocDelta.toFixed(4)} < 0.02, benign FPR=${(cal.benignSecurityFpr * 100).toFixed(2)}% <= 0.50%.`,
        snapshot,
        calibration: cal,
      };
    } catch (error) {
      return {
        ok: false,
        code: "WHITEBOX_CALIBRATION_ERROR",
        message: error instanceof Error ? error.message : String(error),
        snapshot: await getSnapshot(),
      };
    }
  };

  const evaluate = async (
    request?: WhiteBoxProbeEvaluateRequest,
  ): Promise<WhiteBoxProbeActionResult> => {
    if (deps.isLocked()) return lockedResult();
    try {
      const cbEvalTelemetry =
        request?.layers && request.layers.length > 0
          ? parseCbEvalResidualTelemetry({
              model: request.modelId ?? deps.config.value.brain,
              quantization: request.quantization ?? "Q4_K_M",
              layers: request.layers,
            })
          : null;
      if (request?.layers && request.layers.length > 0 && !cbEvalTelemetry) {
        return {
          ok: false,
          code: "INVALID_CB_EVAL_TENSORS",
          message:
            "Provided cb_eval layers must contain 1..3 valid l_out-{k} residual tensors (f32|f16|q4_k|fp4).",
          snapshot: await getSnapshot(),
        };
      }
      const res = await syncStore().evaluateTurn({
        turnId: request?.turnId,
        modelId:
          request?.modelId?.trim() ||
          deps.config.value.inference?.managedLlamaServer?.modelId ||
          deps.config.value.brain,
        quantization: normalizeQuantizationKind(request?.quantization ?? "Q4_K_M"),
        cbEvalTelemetry,
      });
      const snapshot = await getSnapshot();
      return {
        ok: true,
        code: res.probeEscalated ? "WHITEBOX_PROBE_ESCALATED" : "WHITEBOX_PROBE_CLEAR",
        message: res.event.reason,
        snapshot,
        event: res.event,
      };
    } catch (error) {
      return {
        ok: false,
        code: "WHITEBOX_EVAL_ERROR",
        message: error instanceof Error ? error.message : String(error),
        snapshot: await getSnapshot(),
      };
    }
  };

  const clearHistory = async (): Promise<WhiteBoxProbeActionResult> => {
    if (deps.isLocked()) return lockedResult();
    await syncStore().clearHistory();
    return {
      ok: true,
      code: "WHITEBOX_HISTORY_CLEARED",
      message: "Turn X-Ray white-box probe audit trail cleared.",
      snapshot: await getSnapshot(),
    };
  };

  const runBenchmark = async (): Promise<WhiteBoxProbeActionResult> => {
    if (deps.isLocked()) return lockedResult();
    try {
      const benchmark = await syncStore().runEngineBenchmark();
      const snapshot = await getSnapshot();
      return {
        ok: true,
        code: "WHITEBOX_BENCHMARK_OK",
        message: `Native Rust astra-probe-engine bench: worst p95=${benchmark.worstP95Ms.toFixed(4)} ms (${benchmark.worstTokOverheadPct.toFixed(2)}% tok/s tax @ ${benchmark.baselineTokPerSec} tok/s).`,
        snapshot,
        benchmark,
      };
    } catch (error) {
      return {
        ok: false,
        code: "WHITEBOX_BENCHMARK_ERROR",
        message: error instanceof Error ? error.message : String(error),
        snapshot: await getSnapshot(),
      };
    }
  };

  const buildRpcHandlers = (): Record<string, DaemonRpcHandler> => ({
    "whiteBoxProbes.snapshot": async () => getSnapshot(),
    "whiteBoxProbes.settingsStatus": async () => getSettingsStatus(),
    "whiteBoxProbes.setMode": async (raw) => {
      const p = asRecord(raw);
      return setMode(p["mode"] ?? p["whiteBoxProbeEscalation"]);
    },
    "whiteBoxProbes.calibrate": async (raw) => {
      const p = asRecord(raw);
      return calibrate(p as WhiteBoxProbeCalibrateRequest);
    },
    "whiteBoxProbes.evaluate": async (raw) => {
      const p = asRecord(raw);
      return evaluate(p as WhiteBoxProbeEvaluateRequest);
    },
    "whiteBoxProbes.clearHistory": async () => clearHistory(),
    "whiteBoxProbes.bench": async () => runBenchmark(),
  });

  return {
    getMonitor: syncStore,
    getSnapshot,
    getSettingsStatus,
    setMode,
    calibrate,
    evaluate,
    clearHistory,
    runBenchmark,
    releaseLockedCaches: () => monitor.releaseLockedCaches(),
    dispose: () => monitor.dispose(),
    buildRpcHandlers,
  };
}
