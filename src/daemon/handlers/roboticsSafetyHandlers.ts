import type { EncryptedStore } from "../../core/encryptedStore.ts";
import {
  RoboticsSafetyBridge,
  RoboticsSafetyError,
  type RoboticsTapMissionGate,
  type RoboticsTrajectoryIntentRequest,
} from "../../core/roboticsSafetyBridge.ts";
import type { Sel4EdgePolicyGate } from "../../core/sel4EdgeSupervisor.ts";
import type {
  RoboticsConfigureSmolVlaRequest,
  RoboticsOwnerResetRequest,
  RoboticsSafetyActionResult,
  RoboticsSafetySnapshotView,
  RoboticsUpdateBoundsRequest,
} from "../../shared/v93RoboticsCbfIpc.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/**
 * Roadmap v9 Phase `v9.3` Track 2 Daemon RPC Controller
 * (`src/daemon/handlers/roboticsSafetyHandlers.ts`).
 *
 * Strictly zero `"electron"` imports. Hosts `RoboticsSafetyBridge`, driving the compiled
 * pure-Rust `>= 1000 Hz` `astra-robotics-cbf` kernel with lazy standby (`0` cold-boot child
 * spawns, `0` cold-boot writes to `robotics-safety.enc`), live Lean 4 `TAP`/`VHarness` +
 * `seL4` fail-closed mission-envelope gating, `cacheGeneration`-guarded vault-lock hygiene,
 * restart-persistent `E_STOP_TAMPER_HALT`, and zero-orphan teardown.
 */

export interface RoboticsSafetyHandlerDeps {
  readonly dataPath: string;
  readonly getEncryptedStore: () => EncryptedStore | null;
  readonly isLocked: () => boolean;
  readonly getVHarnessSupervisor?: () => RoboticsTapMissionGate | null;
  readonly getSel4EdgeGate?: () => Sel4EdgePolicyGate | null;
  readonly repoRoot?: string;
  readonly binaryPath?: string | null;
  readonly now?: () => number;
}

export interface RoboticsSafetyController {
  getBridge(): RoboticsSafetyBridge;
  getSnapshot(): Promise<RoboticsSafetySnapshotView>;
  probeKernel(): Promise<RoboticsSafetyActionResult>;
  updateWorkspaceBounds(request: RoboticsUpdateBoundsRequest): Promise<RoboticsSafetyActionResult>;
  configureSmolvla(request: RoboticsConfigureSmolVlaRequest): Promise<RoboticsSafetyActionResult>;
  runAdversarialSelfTest(): Promise<RoboticsSafetyActionResult>;
  triggerEstop(reason?: string): Promise<RoboticsSafetyActionResult>;
  ownerReset(request: RoboticsOwnerResetRequest): Promise<RoboticsSafetyActionResult>;
  releaseLockedCaches(): void;
  dispose(): Promise<void>;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

function asString(val: unknown, maxLen = 140): string {
  return typeof val === "string" ? val.trim().slice(0, maxLen) : "";
}

function asFiniteNum(val: unknown): number | undefined {
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

export function createRoboticsSafetyHandlers(
  deps: RoboticsSafetyHandlerDeps,
): RoboticsSafetyController {
  const bridge = new RoboticsSafetyBridge({
    dataDir: deps.dataPath,
    encryptedStore: deps.getEncryptedStore(),
    isLocked: deps.isLocked,
    ...(deps.getVHarnessSupervisor ? { getVHarnessSupervisor: deps.getVHarnessSupervisor } : {}),
    ...(deps.getSel4EdgeGate ? { getSel4EdgeGate: deps.getSel4EdgeGate } : {}),
    ...(deps.repoRoot !== undefined ? { repoRoot: deps.repoRoot } : {}),
    ...(deps.binaryPath !== undefined ? { binaryPath: deps.binaryPath } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  });

  const syncEnc = (): RoboticsSafetyBridge => {
    bridge.setEncryptedStore(deps.getEncryptedStore());
    return bridge;
  };

  const getSnapshot = async (): Promise<RoboticsSafetySnapshotView> => syncEnc().getSnapshot();

  const lockedResult = async (detail?: string): Promise<RoboticsSafetyActionResult> => ({
    ok: false,
    code: "VAULT_LOCKED",
    message:
      detail ??
      "Encrypted vault is locked; unlock before controlling astra-robotics-cbf safety kernel.",
    snapshot: await getSnapshot(),
  });

  const runGuarded = async (
    fn: (b: RoboticsSafetyBridge) => Promise<{ ok: boolean; code: string; message: string }>,
  ): Promise<RoboticsSafetyActionResult> => {
    if (deps.isLocked()) return lockedResult();
    try {
      const res = await fn(syncEnc());
      return { ...res, snapshot: await getSnapshot() };
    } catch (err) {
      if (err instanceof RoboticsSafetyError && err.code === "ERR_VAULT_LOCKED") {
        return lockedResult(err.message);
      }
      return {
        ok: false,
        code: err instanceof RoboticsSafetyError ? err.code : "ROBOTICS_SAFETY_ERROR",
        message: err instanceof Error ? err.message : String(err),
        snapshot: await getSnapshot(),
      };
    }
  };

  const probeKernel = (): Promise<RoboticsSafetyActionResult> =>
    runGuarded((b) => b.probeKernel());

  const updateWorkspaceBounds = (
    request: RoboticsUpdateBoundsRequest,
  ): Promise<RoboticsSafetyActionResult> => runGuarded((b) => b.updateWorkspaceBounds(request));

  const configureSmolvla = (
    request: RoboticsConfigureSmolVlaRequest,
  ): Promise<RoboticsSafetyActionResult> =>
    runGuarded((b) => b.configureSmolvla(request?.endpointUrl ?? null));

  const runAdversarialSelfTest = (): Promise<RoboticsSafetyActionResult> =>
    runGuarded((b) => b.runAdversarialSelfTest(1_000));

  const triggerEstop = (reason?: string): Promise<RoboticsSafetyActionResult> =>
    runGuarded((b) => b.triggerEstop(asString(reason, 120) || "owner_workbench_estop"));

  const ownerReset = (request: RoboticsOwnerResetRequest): Promise<RoboticsSafetyActionResult> =>
    runGuarded((b) =>
      b.ownerReset({
        ownerConfirmed: request?.ownerConfirmed === true,
        reason: asString(request?.reason, 120) || "owner_workbench_reset",
      }),
    );

  return {
    getBridge: () => syncEnc(),
    getSnapshot,
    probeKernel,
    updateWorkspaceBounds,
    configureSmolvla,
    runAdversarialSelfTest,
    triggerEstop,
    ownerReset,
    releaseLockedCaches: () => {
      bridge.releaseLockedCaches();
    },
    dispose: async () => {
      await bridge.dispose();
    },
    buildRpcHandlers: () => ({
      "roboticsSafety.snapshot": () => getSnapshot(),
      "roboticsSafety.probeKernel": () => probeKernel(),
      "roboticsSafety.updateWorkspaceBounds": (params) => {
        const p = (params ?? {}) as Record<string, unknown>;
        const rawBounds =
          p["bounds"] && typeof p["bounds"] === "object" && !Array.isArray(p["bounds"])
            ? (p["bounds"] as Record<string, unknown>)
            : null;
        const bounds =
          rawBounds &&
          asFiniteNum(rawBounds["minX"]) !== undefined &&
          asFiniteNum(rawBounds["maxX"]) !== undefined &&
          asFiniteNum(rawBounds["minY"]) !== undefined &&
          asFiniteNum(rawBounds["maxY"]) !== undefined &&
          asFiniteNum(rawBounds["minZ"]) !== undefined &&
          asFiniteNum(rawBounds["maxZ"]) !== undefined
            ? {
                minX: rawBounds["minX"] as number,
                maxX: rawBounds["maxX"] as number,
                minY: rawBounds["minY"] as number,
                maxY: rawBounds["maxY"] as number,
                minZ: rawBounds["minZ"] as number,
                maxZ: rawBounds["maxZ"] as number,
              }
            : undefined;
        return updateWorkspaceBounds({
          ...(bounds ? { bounds } : {}),
          ...("maxForceNewtons" in p && p["maxForceNewtons"] !== undefined
            ? {
                maxForceNewtons:
                  asFiniteNum(p["maxForceNewtons"]) !== undefined
                    ? (p["maxForceNewtons"] as number)
                    : Number.NaN,
              }
            : {}),
          ...(asFiniteNum(p["maxSpeedMps"]) !== undefined
            ? { maxSpeedMps: p["maxSpeedMps"] as number }
            : {}),
          ...(asFiniteNum(p["cbfAlpha"]) !== undefined ? { cbfAlpha: p["cbfAlpha"] as number } : {}),
          ...("watchdogTimeoutMs" in p && p["watchdogTimeoutMs"] !== undefined
            ? {
                watchdogTimeoutMs:
                  asFiniteNum(p["watchdogTimeoutMs"]) !== undefined
                    ? (p["watchdogTimeoutMs"] as number)
                    : Number.NaN,
              }
            : {}),
        });
      },
      "roboticsSafety.configureSmolvla": (params) => {
        const p = (params ?? {}) as Record<string, unknown>;
        const endpointUrl =
          typeof p["endpointUrl"] === "string" ? p["endpointUrl"].trim().slice(0, 256) : null;
        return configureSmolvla({ endpointUrl });
      },
      "roboticsSafety.runAdversarialSelfTest": () => runAdversarialSelfTest(),
      "roboticsSafety.triggerEstop": (params) => {
        const p = (params ?? {}) as Record<string, unknown>;
        return triggerEstop(asString(p["reason"], 120) || undefined);
      },
      "roboticsSafety.ownerReset": (params) => {
        const p = (params ?? {}) as Record<string, unknown>;
        return ownerReset({
          ownerConfirmed: p["ownerConfirmed"] === true,
          reason: asString(p["reason"], 120) || undefined,
        });
      },
      "roboticsSafety.executeTrajectoryIntent": async (params) => {
        if (deps.isLocked()) {
          return {
            allowed: false,
            actuationLocked: true,
            code: "ERR_VAULT_LOCKED",
            reason: "Encrypted vault is locked; robotics trajectory intent refused.",
          };
        }
        const p = (params ?? {}) as Record<string, unknown>;
        const rawVel = p["cmdVelocity"];
        if (
          !Array.isArray(rawVel) ||
          rawVel.length !== 3 ||
          !rawVel.every((v) => typeof v === "number" && Number.isFinite(v))
        ) {
          return {
            allowed: false,
            actuationLocked: true,
            code: "ERR_INVALID_COMMAND",
            reason: "Missing finite 3-element cmdVelocity for roboticsSafety.executeTrajectoryIntent.",
          };
        }
        let cmdForceN: [number, number, number] | undefined;
        if ("cmdForceN" in p && p["cmdForceN"] !== undefined) {
          const rawForce = p["cmdForceN"];
          if (
            !Array.isArray(rawForce) ||
            rawForce.length !== 3 ||
            !rawForce.every((v) => typeof v === "number" && Number.isFinite(v))
          ) {
            return {
              allowed: false,
              actuationLocked: true,
              code: "ERR_INVALID_COMMAND",
              reason: "Invalid non-finite cmdForceN for roboticsSafety.executeTrajectoryIntent.",
            };
          }
          cmdForceN = [rawForce[0] as number, rawForce[1] as number, rawForce[2] as number];
        }
        let dtS: number | undefined;
        if ("dtS" in p && p["dtS"] !== undefined) {
          const parsedDt = asFiniteNum(p["dtS"]);
          if (parsedDt === undefined || parsedDt <= 0) {
            return {
              allowed: false,
              actuationLocked: true,
              code: "ERR_INVALID_COMMAND",
              reason: "Invalid non-finite or non-positive dtS for roboticsSafety.executeTrajectoryIntent.",
            };
          }
          dtS = parsedDt;
        }
        const req: RoboticsTrajectoryIntentRequest = {
          cmdVelocity: [rawVel[0] as number, rawVel[1] as number, rawVel[2] as number],
          ...(cmdForceN ? { cmdForceN } : {}),
          ...(dtS !== undefined ? { dtS } : {}),
          ...("measuredForceN" in p && p["measuredForceN"] !== undefined
            ? {
                measuredForceN:
                  typeof p["measuredForceN"] === "number" ? p["measuredForceN"] : Number.NaN,
              }
            : {}),
          ...("reportedStepMs" in p && p["reportedStepMs"] !== undefined
            ? {
                reportedStepMs:
                  typeof p["reportedStepMs"] === "number" ? p["reportedStepMs"] : Number.NaN,
              }
            : {}),
          actionLabel: asString(p["actionLabel"], 64) || "rpc_trajectory_intent",
          ownerApproved: p["ownerApproved"] === true,
          disarmAfter: p["disarmAfter"] !== false,
        };
        return syncEnc().executeTrajectoryIntent(req);
      },
    }),
  };
}
