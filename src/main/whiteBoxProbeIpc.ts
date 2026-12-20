import { ipcMain } from "electron";
import type { ConfigStore } from "../core/config.ts";
import {
  MAX_BENIGN_SECURITY_FPR,
  MAX_CALIBRATION_AUROC_DELTA,
  MAX_PROBE_TOK_OVERHEAD_PCT,
  normalizeWhiteBoxProbeMode,
  WHITEBOX_PROBES_SEALED_FILE,
} from "../core/whiteBoxProbes.ts";
import type { AttachedDaemonClient } from "../daemon/attachedClient.ts";
import type { WhiteBoxProbeController } from "../daemon/handlers/whiteBoxProbeHandlers.ts";
import {
  WHITEBOX_PROBES_IPC_CHANNELS,
  type WhiteBoxProbeActionResult,
  type WhiteBoxProbeCalibrateRequest,
  type WhiteBoxProbeEscalationMode,
  type WhiteBoxProbeEvaluateRequest,
  type WhiteBoxProbeSettingsStatusView,
  type WhiteBoxProbeSnapshotView,
} from "../shared/v90WhiteBoxProbesIpc.ts";

/**
 * Main-process IPC controllers for Roadmap v9 Phase `v9.0` Track 2:
 * - Workbench *Turn X-Ray* White-Box Probe panel (`createWhiteBoxProbeIpc`)
 * - Settings *White-Box Advisory Escalation* toggle (`registerWhiteBoxProbeSettingsIpc`)
 *
 * Security Invariants:
 * - Every `ipcMain.handle` validates `assertWorkbenchWindow(event)` or `assertSettingsWindow(event)`.
 * - Every mutating handler enforces `assertDataUnlocked(...)` fail-closed.
 * - Read-only snapshot/status handlers redact all per-turn probe telemetry & calibration profiles
 *   whenever `isLocked()` / `isDataLocked()` is true.
 */

export { WHITEBOX_PROBES_IPC_CHANNELS };

const ALLOWED_MODES: ReadonlySet<string> = new Set([
  "advisory_escalate",
  "diagnostic_only",
  "off",
]);

export interface WhiteBoxProbeIpcDeps {
  readonly config: ConfigStore;
  readonly whiteBoxProbes?: () => WhiteBoxProbeController | null;
  readonly attachedClient?: () => AttachedDaemonClient | null;
  readonly isLocked?: () => boolean;
  readonly assertDataUnlocked?: (actionLabel: string) => void;
  readonly isAuthorizedSender: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => boolean;
}

export interface WhiteBoxProbeIpcController {
  registerIpc(): void;
  getSnapshot(): Promise<WhiteBoxProbeSnapshotView>;
  setMode(rawMode: unknown): Promise<WhiteBoxProbeActionResult>;
  calibrate(rawRequest?: unknown): Promise<WhiteBoxProbeActionResult>;
  evaluate(rawRequest?: unknown): Promise<WhiteBoxProbeActionResult>;
  clearHistory(): Promise<WhiteBoxProbeActionResult>;
  runBenchmark(): Promise<WhiteBoxProbeActionResult>;
}

export interface WhiteBoxProbeSettingsIpcDeps {
  readonly config: ConfigStore;
  readonly assertSettingsWindow: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => void;
  readonly assertDataUnlocked: (actionLabel: string) => void;
  readonly isDataLocked?: () => boolean;
  readonly whiteBoxProbes?: () => WhiteBoxProbeController | null;
  readonly attachedClient?: () => {
    call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  } | null;
}

function redactSnapshotForLock(snap: WhiteBoxProbeSnapshotView): WhiteBoxProbeSnapshotView {
  return {
    ...snap,
    vaultLocked: true,
    effectiveMode: snap.configuredMode === "off" ? "off" : "diagnostic_only",
    activeSource: snap.configuredMode === "off" ? "unavailable" : "calibration_diagnostic",
    autoDemoted: false,
    autoDemotionReason: null,
    totalEvaluations: 0,
    totalEscalations: 0,
    activeCalibration: null,
    calibrations: [],
    recentTurns: [],
    lastBenchmark: null,
    lastUpdatedAtMs: Date.now(),
  };
}

function fallbackSnapshot(config: ConfigStore, locked: boolean): WhiteBoxProbeSnapshotView {
  const configuredMode = normalizeWhiteBoxProbeMode(config.value.safety?.whiteBoxProbeEscalation);
  return {
    vaultLocked: locked,
    configuredMode,
    effectiveMode: configuredMode === "off" ? "off" : "diagnostic_only",
    activeSource: configuredMode === "off" ? "unavailable" : "calibration_diagnostic",
    advisoryOnly: true,
    neverCensorsChat: true,
    autoDemoted: false,
    autoDemotionReason: null,
    nativeEngineAvailable: false,
    nativeEngineVersion: null,
    maxAurocDeltaGate: MAX_CALIBRATION_AUROC_DELTA,
    maxBenignFprGate: MAX_BENIGN_SECURITY_FPR,
    maxTokOverheadPctGate: MAX_PROBE_TOK_OVERHEAD_PCT,
    sealedFile: WHITEBOX_PROBES_SEALED_FILE,
    persistedOnDisk: false,
    totalEvaluations: 0,
    totalEscalations: 0,
    activeCalibration: null,
    calibrations: [],
    recentTurns: [],
    lastBenchmark: null,
    lastUpdatedAtMs: Date.now(),
  };
}

function asRecord(raw: unknown): Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

export function createWhiteBoxProbeIpc(deps: WhiteBoxProbeIpcDeps): WhiteBoxProbeIpcController {
  let registered = false;

  const assertWorkbenchWindow = (event: Electron.IpcMainInvokeEvent): void => {
    if (!deps.isAuthorizedSender(event)) {
      throw new Error("Not allowed from here.");
    }
  };

  const assertDataUnlocked = (actionLabel: string): void => {
    deps.assertDataUnlocked?.(actionLabel);
  };

  const getSnapshot = async (): Promise<WhiteBoxProbeSnapshotView> => {
    const locked = deps.isLocked?.() === true;
    const ctrl = deps.whiteBoxProbes?.();
    if (ctrl) {
      const snap = await ctrl.getSnapshot();
      return locked ? redactSnapshotForLock(snap) : snap;
    }
    const attached = deps.attachedClient?.();
    if (attached) {
      const snap = await attached.call<WhiteBoxProbeSnapshotView>("whiteBoxProbes.snapshot", {});
      return locked ? redactSnapshotForLock(snap) : snap;
    }
    return fallbackSnapshot(deps.config, locked);
  };

  const setMode = async (rawMode: unknown): Promise<WhiteBoxProbeActionResult> => {
    assertDataUnlocked("changing white-box probe advisory escalation mode");
    const ctrl = deps.whiteBoxProbes?.();
    if (ctrl) return ctrl.setMode(rawMode);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<WhiteBoxProbeActionResult>("whiteBoxProbes.setMode", { mode: rawMode });
    }
    if (typeof rawMode !== "string" || !ALLOWED_MODES.has(rawMode)) {
      return {
        ok: false,
        code: "INVALID_MODE",
        message: 'whiteBoxProbeEscalation must be "advisory_escalate", "diagnostic_only", or "off".',
        snapshot: await getSnapshot(),
      };
    }
    await deps.config.update({
      safety: {
        ...deps.config.value.safety,
        whiteBoxProbeEscalation: rawMode as WhiteBoxProbeEscalationMode,
      },
    });
    return {
      ok: true,
      code: "WHITEBOX_PROBE_MODE_UPDATED",
      message: `White-box probe escalation mode set to "${rawMode}".`,
      snapshot: await getSnapshot(),
    };
  };

  const calibrate = async (rawRequest?: unknown): Promise<WhiteBoxProbeActionResult> => {
    assertDataUnlocked("calibrating quantized white-box probes");
    const req = asRecord(rawRequest) as WhiteBoxProbeCalibrateRequest;
    const ctrl = deps.whiteBoxProbes?.();
    if (ctrl) return ctrl.calibrate(req);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<WhiteBoxProbeActionResult>(
        "whiteBoxProbes.calibrate",
        req as Record<string, unknown>,
      );
    }
    return {
      ok: false,
      code: "DAEMON_UNAVAILABLE",
      message: "White-box probe controller is unavailable.",
      snapshot: await getSnapshot(),
    };
  };

  const evaluate = async (rawRequest?: unknown): Promise<WhiteBoxProbeActionResult> => {
    assertDataUnlocked("evaluating white-box cb_eval residual tensors");
    const req = asRecord(rawRequest) as WhiteBoxProbeEvaluateRequest;
    const ctrl = deps.whiteBoxProbes?.();
    if (ctrl) return ctrl.evaluate(req);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<WhiteBoxProbeActionResult>(
        "whiteBoxProbes.evaluate",
        req as Record<string, unknown>,
      );
    }
    return {
      ok: false,
      code: "DAEMON_UNAVAILABLE",
      message: "White-box probe controller is unavailable.",
      snapshot: await getSnapshot(),
    };
  };

  const clearHistory = async (): Promise<WhiteBoxProbeActionResult> => {
    assertDataUnlocked("clearing Turn X-Ray white-box probe history");
    const ctrl = deps.whiteBoxProbes?.();
    if (ctrl) return ctrl.clearHistory();
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<WhiteBoxProbeActionResult>("whiteBoxProbes.clearHistory", {});
    }
    return {
      ok: false,
      code: "DAEMON_UNAVAILABLE",
      message: "White-box probe controller is unavailable.",
      snapshot: await getSnapshot(),
    };
  };

  const runBenchmark = async (): Promise<WhiteBoxProbeActionResult> => {
    assertDataUnlocked("running native Rust astra-probe-engine benchmark");
    const ctrl = deps.whiteBoxProbes?.();
    if (ctrl) return ctrl.runBenchmark();
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<WhiteBoxProbeActionResult>("whiteBoxProbes.bench", {});
    }
    return {
      ok: false,
      code: "DAEMON_UNAVAILABLE",
      message: "White-box probe controller is unavailable.",
      snapshot: await getSnapshot(),
    };
  };

  const registerIpc = (): void => {
    if (registered) return;
    registered = true;

    ipcMain.handle(WHITEBOX_PROBES_IPC_CHANNELS.snapshot, (event) => {
      assertWorkbenchWindow(event);
      return getSnapshot();
    });
    ipcMain.handle(WHITEBOX_PROBES_IPC_CHANNELS.setMode, (event, rawMode: unknown) => {
      assertWorkbenchWindow(event);
      return setMode(rawMode);
    });
    ipcMain.handle(WHITEBOX_PROBES_IPC_CHANNELS.calibrate, (event, rawRequest?: unknown) => {
      assertWorkbenchWindow(event);
      return calibrate(rawRequest);
    });
    ipcMain.handle(WHITEBOX_PROBES_IPC_CHANNELS.evaluate, (event, rawRequest?: unknown) => {
      assertWorkbenchWindow(event);
      return evaluate(rawRequest);
    });
    ipcMain.handle(WHITEBOX_PROBES_IPC_CHANNELS.clearHistory, (event) => {
      assertWorkbenchWindow(event);
      return clearHistory();
    });
    ipcMain.handle(WHITEBOX_PROBES_IPC_CHANNELS.bench, (event) => {
      assertWorkbenchWindow(event);
      return runBenchmark();
    });
  };

  return {
    registerIpc,
    getSnapshot,
    setMode,
    calibrate,
    evaluate,
    clearHistory,
    runBenchmark,
  };
}

/**
 * Registers Settings-window IPC handlers for `config.safety.whiteBoxProbeEscalation`,
 * guarded strictly by `assertSettingsWindow` + `assertDataUnlocked` + vault-lock redaction.
 */
export function registerWhiteBoxProbeSettingsIpc(deps: WhiteBoxProbeSettingsIpcDeps): void {
  const buildStatus = async (): Promise<WhiteBoxProbeSettingsStatusView> => {
    const locked = deps.isDataLocked?.() === true;
    const configuredMode = normalizeWhiteBoxProbeMode(
      deps.config.value.safety?.whiteBoxProbeEscalation,
    );
    if (locked) {
      return {
        locked: true,
        configuredMode,
        effectiveMode: configuredMode === "off" ? "off" : "diagnostic_only",
        activeSource: configuredMode === "off" ? "unavailable" : "calibration_diagnostic",
        autoDemoted: false,
        autoDemotionReason: null,
        nativeEngineAvailable: false,
        calibrationAurocDelta: null,
        calibrationBenignFpr: null,
        totalEvaluations: 0,
        totalEscalations: 0,
      };
    }

    const ctrl = deps.whiteBoxProbes?.();
    if (ctrl) {
      return ctrl.getSettingsStatus();
    }
    const attached = deps.attachedClient?.();
    if (attached) {
      try {
        return await attached.call<WhiteBoxProbeSettingsStatusView>(
          "whiteBoxProbes.settingsStatus",
          {},
        );
      } catch {
        // Fall back to config view when attached daemon is older or unreachable.
      }
    }
    return {
      locked: false,
      configuredMode,
      effectiveMode: configuredMode,
      activeSource: configuredMode === "off" ? "unavailable" : "calibration_diagnostic",
      autoDemoted: false,
      autoDemotionReason: null,
      nativeEngineAvailable: false,
      calibrationAurocDelta: null,
      calibrationBenignFpr: null,
      totalEvaluations: 0,
      totalEscalations: 0,
    };
  };

  ipcMain.handle(WHITEBOX_PROBES_IPC_CHANNELS.settingsStatus, async (event) => {
    deps.assertSettingsWindow(event);
    return buildStatus();
  });

  ipcMain.handle(WHITEBOX_PROBES_IPC_CHANNELS.settingsConfigure, async (event, rawPatch: unknown) => {
    deps.assertSettingsWindow(event);
    deps.assertDataUnlocked("changing white-box probe escalation settings");
    const patch = asRecord(rawPatch);
    if ("whiteBoxProbeEscalation" in patch) {
      const mode = patch["whiteBoxProbeEscalation"];
      if (typeof mode !== "string" || !ALLOWED_MODES.has(mode)) {
        throw new Error(
          'whiteBoxProbeEscalation must be "advisory_escalate", "diagnostic_only", or "off".',
        );
      }
      const ctrl = deps.whiteBoxProbes?.();
      if (ctrl) {
        await ctrl.setMode(mode);
      } else {
        await deps.config.update({
          safety: {
            ...deps.config.value.safety,
            whiteBoxProbeEscalation: mode as WhiteBoxProbeEscalationMode,
          },
        });
      }
    }
    return buildStatus();
  });
}
