import { ipcMain } from "electron";
import {
  DEFAULT_PET_SAFE_MAX_FORCE_N,
  DEFAULT_WATCHDOG_TIMEOUT_MS,
  DEFAULT_WORKSPACE_BOUNDS,
  HARD_PET_SAFE_FORCE_CEILING_N,
  KILL_OSCBF_OVERRUN_MS,
  MAX_WATCHDOG_BRAKE_MS,
  MIN_OSCBF_LOOP_HZ,
  MIN_SMOLVLA_CHUNK_HZ,
  ROBOTICS_SAFETY_SEALED_FILE,
  SMOLVLA_MODEL_ID,
} from "../core/roboticsSafetyBridge.ts";
import type { AttachedDaemonClient } from "../daemon/attachedClient.ts";
import type { RoboticsSafetyController } from "../daemon/handlers/roboticsSafetyHandlers.ts";
import {
  ROBOTICS_SAFETY_IPC_CHANNELS,
  type RoboticsConfigureSmolVlaRequest,
  type RoboticsOwnerResetRequest,
  type RoboticsSafetyActionResult,
  type RoboticsSafetySnapshotView,
  type RoboticsUpdateBoundsRequest,
} from "../shared/v93RoboticsCbfIpc.ts";

/**
 * Main-process IPC controller for Roadmap v9 Phase `v9.3` Track 2 Workbench
 * *Robotics Safety & Workspace Bounds* (`src/main/roboticsSafetyIpc.ts`).
 *
 * Security invariants:
 * - Every `ipcMain.handle` validates `isAuthorizedSender(event)` (Workbench window only).
 * - Every mutating / probe handler enforces `assertDataUnlocked(...)` fail-closed.
 * - The read-only snapshot is redacted whenever the encrypted vault or screen is locked.
 */

export { ROBOTICS_SAFETY_IPC_CHANNELS };

export interface RoboticsSafetyIpcDeps {
  readonly roboticsSafety?: () => RoboticsSafetyController | null;
  readonly attachedClient?: () => AttachedDaemonClient | null;
  readonly isLocked?: () => boolean;
  readonly assertDataUnlocked?: (actionLabel: string) => void;
  readonly isAuthorizedSender: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => boolean;
}

export interface RoboticsSafetyIpcController {
  registerIpc(): void;
  getSnapshot(): Promise<RoboticsSafetySnapshotView>;
}

function redact(snap: RoboticsSafetySnapshotView): RoboticsSafetySnapshotView {
  return {
    ...snap,
    vaultLocked: true,
    hardware: {
      ...snap.hardware,
      smolvlaSidecarStatus: "smolvla_sidecar_not_configured",
    },
    runtime: {
      ...snap.runtime,
      binaryName: null,
      pid: null,
      position: [0, 0, 0],
      velocity: [0, 0, 0],
      bounds: { ...DEFAULT_WORKSPACE_BOUNDS },
      obstacles: [],
      maxForceNewtons: DEFAULT_PET_SAFE_MAX_FORCE_N,
      maxSpeedMps: 0.25,
      cbfAlpha: 8.0,
      watchdogTimeoutMs: DEFAULT_WATCHDOG_TIMEOUT_MS,
      actuationLocked: true,
      lockCode: "ERR_VAULT_LOCKED",
      lockReason: null,
      watchdogBrakeLatencyMs: null,
      lastBarrierH: 0,
      lastClearanceM: 0,
      lastSsmCapMps: 0,
      lastOutputForceN: 0,
      stepsEvaluated: 0,
      cbfInterventions: 0,
      ssmClamps: 0,
      forceClamps: 0,
      overrunCount: 0,
      forceViolationCount: 0,
      watchdogBrakeCount: 0,
      postBrakeBlockedCount: 0,
      estopCount: 0,
      ownerResetCount: 0,
      lastError: null,
    },
    gates: {
      ...snap.gates,
      sel4HaltCode: null,
      tapDenials: 0,
      sel4Denials: 0,
      approvedIntents: 0,
    },
    smolvla: {
      ...snap.smolvla,
      status: "smolvla_sidecar_not_configured",
      endpointUrl: null,
      chunksReceived: 0,
      measuredChunkHz: null,
      ssrfRefusals: 0,
      lastChunkAtMs: null,
    },
    latency: {
      hasSamples: false,
      sampleCount: 0,
      p50StepMs: null,
      p95StepMs: null,
      maxStepMs: null,
      effectiveHz: null,
      within1000HzBudget: null,
      lastMeasuredAtMs: null,
    },
    storage: { ...snap.storage, eventCount: 0 },
    recentEvents: [],
    lastSelfTestSummary: null,
    lastUpdatedAtMs: Date.now(),
  };
}

function fallbackSnapshot(locked: boolean): RoboticsSafetySnapshotView {
  return {
    vaultLocked: locked,
    hardware: {
      hardwareStatus: "no_hardware_arm_attached",
      kernelBridgeStatus: "binary_missing",
      smolvlaSidecarStatus: "smolvla_sidecar_not_configured",
      zeroUnsafe: true,
      zeroExternalDeps: true,
      license: "Apache-2.0",
      hardForceCeilingNewtons: HARD_PET_SAFE_FORCE_CEILING_N,
      targetLoopHz: MIN_OSCBF_LOOP_HZ,
      killOverrunMs: KILL_OSCBF_OVERRUN_MS,
      maxWatchdogBrakeMs: MAX_WATCHDOG_BRAKE_MS,
      honestyNote:
        "Robotics safety controller unavailable; no physical robot arm attached (no_hardware_arm_attached).",
    },
    runtime: {
      binaryFound: false,
      binaryName: null,
      running: false,
      pid: null,
      version: null,
      position: [0, 0.25, 0.22],
      velocity: [0, 0, 0],
      bounds: { ...DEFAULT_WORKSPACE_BOUNDS },
      obstacles: [],
      maxForceNewtons: DEFAULT_PET_SAFE_MAX_FORCE_N,
      maxSpeedMps: 0.25,
      cbfAlpha: 8.0,
      watchdogTimeoutMs: DEFAULT_WATCHDOG_TIMEOUT_MS,
      estopLatched: false,
      watchdogBraked: false,
      killLatched: false,
      diskStateTampered: false,
      actuationLocked: locked,
      lockCode: locked ? "ERR_VAULT_LOCKED" : "OK",
      lockReason: null,
      watchdogBrakeLatencyMs: null,
      lastBarrierH: 0,
      lastClearanceM: 0,
      lastSsmCapMps: 0,
      lastOutputForceN: 0,
      stepsEvaluated: 0,
      cbfInterventions: 0,
      ssmClamps: 0,
      forceClamps: 0,
      overrunCount: 0,
      forceViolationCount: 0,
      watchdogBrakeCount: 0,
      postBrakeBlockedCount: 0,
      estopCount: 0,
      ownerResetCount: 0,
      lastError: null,
    },
    gates: {
      tapGateWired: false,
      sel4GateWired: false,
      sel4PolicyHalted: false,
      sel4HaltCode: null,
      tapDenials: 0,
      sel4Denials: 0,
      approvedIntents: 0,
    },
    smolvla: {
      status: "smolvla_sidecar_not_configured",
      endpointUrl: null,
      modelId: SMOLVLA_MODEL_ID,
      modelLicense: "Apache-2.0",
      targetChunkHz: MIN_SMOLVLA_CHUNK_HZ,
      chunksReceived: 0,
      measuredChunkHz: null,
      ssrfRefusals: 0,
      lastChunkAtMs: null,
    },
    latency: {
      hasSamples: false,
      sampleCount: 0,
      p50StepMs: null,
      p95StepMs: null,
      maxStepMs: null,
      effectiveHz: null,
      within1000HzBudget: null,
      lastMeasuredAtMs: null,
    },
    storage: {
      sealedFile: ROBOTICS_SAFETY_SEALED_FILE,
      persisted: false,
      sealedBytes: 0,
      eventCount: 0,
    },
    recentEvents: [],
    lastSelfTestSummary: null,
    lastUpdatedAtMs: Date.now(),
  };
}

function asReason(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().slice(0, 120);
  return trimmed.length > 0 ? trimmed : undefined;
}

function asFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function createRoboticsSafetyIpc(deps: RoboticsSafetyIpcDeps): RoboticsSafetyIpcController {
  let registered = false;
  const locked = (): boolean => deps.isLocked?.() === true;

  const getSnapshot = async (): Promise<RoboticsSafetySnapshotView> => {
    const ctrl = deps.roboticsSafety?.();
    if (ctrl) {
      const snap = await ctrl.getSnapshot();
      return locked() ? redact(snap) : snap;
    }
    const attached = deps.attachedClient?.();
    if (attached) {
      const snap = await attached.call<RoboticsSafetySnapshotView>("roboticsSafety.snapshot", {});
      return locked() ? redact(snap) : snap;
    }
    return fallbackSnapshot(locked());
  };

  const mutate = async (
    label: string,
    rpc: string,
    params: Record<string, unknown>,
    local: (ctrl: RoboticsSafetyController) => Promise<RoboticsSafetyActionResult>,
  ): Promise<RoboticsSafetyActionResult> => {
    deps.assertDataUnlocked?.(label);
    const ctrl = deps.roboticsSafety?.();
    const res = ctrl
      ? await local(ctrl)
      : deps.attachedClient?.()
        ? await (deps.attachedClient() as AttachedDaemonClient).call<RoboticsSafetyActionResult>(
            rpc,
            params,
          )
        : {
            ok: false,
            code: "DAEMON_UNAVAILABLE",
            message: "Robotics safety controller is unavailable.",
            snapshot: await getSnapshot(),
          };
    return locked() ? { ...res, snapshot: redact(res.snapshot) } : res;
  };

  const registerIpc = (): void => {
    if (registered) return;
    registered = true;
    const assertAuthorized = (event: Electron.IpcMainInvokeEvent): void => {
      if (!deps.isAuthorizedSender(event)) throw new Error("Not allowed from here.");
    };

    ipcMain.handle(ROBOTICS_SAFETY_IPC_CHANNELS.snapshot, (event) => {
      assertAuthorized(event);
      return getSnapshot();
    });
    ipcMain.handle(ROBOTICS_SAFETY_IPC_CHANNELS.probeKernel, (event) => {
      assertAuthorized(event);
      return mutate("probing astra-robotics-cbf kernel", "roboticsSafety.probeKernel", {}, (c) =>
        c.probeKernel(),
      );
    });
    ipcMain.handle(ROBOTICS_SAFETY_IPC_CHANNELS.updateWorkspaceBounds, (event, rawReq?: unknown) => {
      assertAuthorized(event);
      const obj =
        rawReq && typeof rawReq === "object" && !Array.isArray(rawReq)
          ? (rawReq as Record<string, unknown>)
          : {};
      const rawBounds =
        obj["bounds"] && typeof obj["bounds"] === "object" && !Array.isArray(obj["bounds"])
          ? (obj["bounds"] as Record<string, unknown>)
          : null;
      const bounds =
        rawBounds &&
        asFinite(rawBounds["minX"]) !== undefined &&
        asFinite(rawBounds["maxX"]) !== undefined &&
        asFinite(rawBounds["minY"]) !== undefined &&
        asFinite(rawBounds["maxY"]) !== undefined &&
        asFinite(rawBounds["minZ"]) !== undefined &&
        asFinite(rawBounds["maxZ"]) !== undefined
          ? {
              minX: rawBounds["minX"] as number,
              maxX: rawBounds["maxX"] as number,
              minY: rawBounds["minY"] as number,
              maxY: rawBounds["maxY"] as number,
              minZ: rawBounds["minZ"] as number,
              maxZ: rawBounds["maxZ"] as number,
            }
          : undefined;
      const req: RoboticsUpdateBoundsRequest = {
        ...(bounds ? { bounds } : {}),
        ...(asFinite(obj["maxForceNewtons"]) !== undefined
          ? { maxForceNewtons: obj["maxForceNewtons"] as number }
          : {}),
        ...(asFinite(obj["maxSpeedMps"]) !== undefined
          ? { maxSpeedMps: obj["maxSpeedMps"] as number }
          : {}),
        ...(asFinite(obj["cbfAlpha"]) !== undefined
          ? { cbfAlpha: obj["cbfAlpha"] as number }
          : {}),
        ...(asFinite(obj["watchdogTimeoutMs"]) !== undefined
          ? { watchdogTimeoutMs: obj["watchdogTimeoutMs"] as number }
          : {}),
      };
      return mutate(
        "updating robotics keep-out workspace bounds",
        "roboticsSafety.updateWorkspaceBounds",
        req as Record<string, unknown>,
        (c) => c.updateWorkspaceBounds(req),
      );
    });
    ipcMain.handle(ROBOTICS_SAFETY_IPC_CHANNELS.configureSmolvla, (event, rawReq?: unknown) => {
      assertAuthorized(event);
      const obj =
        rawReq && typeof rawReq === "object" && !Array.isArray(rawReq)
          ? (rawReq as Record<string, unknown>)
          : {};
      const req: RoboticsConfigureSmolVlaRequest = {
        endpointUrl:
          typeof obj["endpointUrl"] === "string"
            ? obj["endpointUrl"].trim().slice(0, 256)
            : null,
      };
      return mutate(
        "configuring loopback SmolVLA sidecar",
        "roboticsSafety.configureSmolvla",
        { endpointUrl: req.endpointUrl },
        (c) => c.configureSmolvla(req),
      );
    });
    ipcMain.handle(ROBOTICS_SAFETY_IPC_CHANNELS.runAdversarialSelfTest, (event) => {
      assertAuthorized(event);
      return mutate(
        "running 1,000-step adversarial strike OSCBF self-test",
        "roboticsSafety.runAdversarialSelfTest",
        {},
        (c) => c.runAdversarialSelfTest(),
      );
    });
    ipcMain.handle(ROBOTICS_SAFETY_IPC_CHANNELS.triggerEstop, (event, rawReason?: unknown) => {
      assertAuthorized(event);
      const reason = asReason(rawReason);
      return mutate(
        "triggering robotics E-Stop",
        "roboticsSafety.triggerEstop",
        reason ? { reason } : {},
        (c) => c.triggerEstop(reason),
      );
    });
    ipcMain.handle(ROBOTICS_SAFETY_IPC_CHANNELS.ownerReset, (event, rawReq?: unknown) => {
      assertAuthorized(event);
      const obj =
        rawReq && typeof rawReq === "object" && !Array.isArray(rawReq)
          ? (rawReq as Record<string, unknown>)
          : {};
      const req: RoboticsOwnerResetRequest = {
        ownerConfirmed: obj["ownerConfirmed"] === true,
        reason: asReason(obj["reason"]),
      };
      return mutate(
        "resetting robotics safety latch as Owner",
        "roboticsSafety.ownerReset",
        { ownerConfirmed: req.ownerConfirmed, ...(req.reason ? { reason: req.reason } : {}) },
        (c) => c.ownerReset(req),
      );
    });
  };

  return { registerIpc, getSnapshot };
}
