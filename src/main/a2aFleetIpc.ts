import { ipcMain } from "electron";
import type { ConfigStore } from "../core/config.ts";
import type { AttachedDaemonClient } from "../daemon/attachedClient.ts";
import type { A2aFleetController } from "../daemon/handlers/a2aFleetHandlers.ts";
import {
  A2A_FLEET_IPC_CHANNELS,
  type A2aFleetActionResult,
  type A2aFleetApproveStepRequest,
  type A2aFleetDispatchRequest,
  type A2aFleetEnrollRequest,
  type A2aFleetSnapshot,
} from "../shared/v64A2aFleetIpc.ts";

/**
 * Main-process IPC controller for the Workbench *Personal Fleet DAG* tab (`src/main/a2aFleetIpc.ts`).
 *
 * Security Invariants:
 * - Every `ipcMain.handle` validates `assertWorkbenchWindow` (`isAuthorizedSender(event)`).
 * - Every mutating handler (`enrollNode`, `revokeNode`, `dispatchMission`, `approveStep`)
 *   enforces `assertDataUnlocked(...)` fail-closed before executing.
 * - Read-only `status` and fail-safe `abortMission` remain usable even while locked.
 * - Routes seamlessly through embedded daemon (`deps.a2aFleet()`) or attached daemon IPC RPC.
 */

export { A2A_FLEET_IPC_CHANNELS };

export interface A2aFleetIpcDeps {
  readonly config: ConfigStore;
  readonly a2aFleet?: () => A2aFleetController | null;
  readonly attachedClient?: () => AttachedDaemonClient | null;
  readonly assertDataUnlocked?: (actionLabel: string) => void;
  readonly isAuthorizedSender: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => boolean;
}

export interface A2aFleetIpcController {
  registerIpc(): void;
  getStatus(): Promise<A2aFleetSnapshot>;
  enrollNode(rawInput: unknown): Promise<A2aFleetActionResult>;
  revokeNode(rawNodeId: unknown): Promise<A2aFleetActionResult>;
  dispatchMission(rawInput: unknown): Promise<A2aFleetActionResult>;
  approveStep(rawInput: unknown): Promise<A2aFleetActionResult>;
  abortMission(rawMissionId: unknown, rawReason?: unknown): Promise<A2aFleetActionResult>;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function unavailableSnapshot(config: ConfigStore): A2aFleetSnapshot {
  return {
    available: false,
    unavailableReason: "A2A Fleet orchestrator is unavailable (daemon is not running).",
    localNodeId: "",
    localDisplayName: "Unavailable",
    localCertSha256: "",
    localEndpoint: null,
    mtlsPinningRequired: true,
    handsOff: config.value.handsOff === true,
    vaultLocked: true,
    stationConnectedClients: 0,
    nodes: [],
    missions: [],
    lastUpdatedAtMs: Date.now(),
  };
}

export function createA2aFleetIpc(deps: A2aFleetIpcDeps): A2aFleetIpcController {
  let registered = false;

  const assertWorkbenchWindow = (event: Electron.IpcMainInvokeEvent): void => {
    if (!deps.isAuthorizedSender(event)) {
      throw new Error("Not allowed from here.");
    }
  };

  const assertDataUnlocked = (actionLabel: string): void => {
    deps.assertDataUnlocked?.(actionLabel);
  };

  const getStatus = async (): Promise<A2aFleetSnapshot> => {
    const ctrl = deps.a2aFleet?.();
    if (ctrl) return ctrl.getSnapshot();
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<A2aFleetSnapshot>("a2aFleet.status", {});
    }
    return unavailableSnapshot(deps.config);
  };

  const enrollNode = async (rawInput: unknown): Promise<A2aFleetActionResult> => {
    if (!isPlainRecord(rawInput) || !isPlainRecord(rawInput["card"])) {
      return { ok: false, code: "INVALID_REQUEST", message: "Signed AAIF Agent Card is required." };
    }
    const request: A2aFleetEnrollRequest = {
      card: rawInput["card"] as unknown as A2aFleetEnrollRequest["card"],
      ...(typeof rawInput["expectedCertSha256"] === "string"
        ? { expectedCertSha256: rawInput["expectedCertSha256"] }
        : {}),
    };
    const ctrl = deps.a2aFleet?.();
    if (ctrl) return ctrl.enrollNode(request);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<A2aFleetActionResult>("a2aFleet.enrollNode", { ...request });
    }
    return { ok: false, code: "DAEMON_UNAVAILABLE", message: "A2A Fleet orchestrator is unavailable." };
  };

  const revokeNode = async (rawNodeId: unknown): Promise<A2aFleetActionResult> => {
    const nodeId = typeof rawNodeId === "string" ? rawNodeId.trim() : "";
    if (!nodeId) {
      return { ok: false, code: "INVALID_REQUEST", message: "Missing nodeId to revoke." };
    }
    const ctrl = deps.a2aFleet?.();
    if (ctrl) return ctrl.revokeNode(nodeId);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<A2aFleetActionResult>("a2aFleet.revokeNode", { nodeId });
    }
    return { ok: false, code: "DAEMON_UNAVAILABLE", message: "A2A Fleet orchestrator is unavailable." };
  };

  const dispatchMission = async (rawInput: unknown): Promise<A2aFleetActionResult> => {
    if (!isPlainRecord(rawInput)) {
      return { ok: false, code: "INVALID_REQUEST", message: "Invalid fleet mission payload." };
    }
    const request: A2aFleetDispatchRequest = {
      ...(typeof rawInput["missionId"] === "string" ? { missionId: rawInput["missionId"] } : {}),
      title: typeof rawInput["title"] === "string" ? rawInput["title"] : "",
      nodes: Array.isArray(rawInput["nodes"])
        ? (rawInput["nodes"] as A2aFleetDispatchRequest["nodes"])
        : [],
    };
    const ctrl = deps.a2aFleet?.();
    if (ctrl) return ctrl.dispatchMission(request);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<A2aFleetActionResult>("a2aFleet.dispatchMission", { ...request });
    }
    return { ok: false, code: "DAEMON_UNAVAILABLE", message: "A2A Fleet orchestrator is unavailable." };
  };

  const approveStep = async (rawInput: unknown): Promise<A2aFleetActionResult> => {
    if (!isPlainRecord(rawInput)) {
      return { ok: false, code: "INVALID_REQUEST", message: "Invalid step approval payload." };
    }
    const request: A2aFleetApproveStepRequest = {
      missionId: typeof rawInput["missionId"] === "string" ? rawInput["missionId"] : "",
      stepId: typeof rawInput["stepId"] === "string" ? rawInput["stepId"] : "",
      allow: rawInput["allow"] === true,
      ownerConfirmed: rawInput["ownerConfirmed"] === true,
      ...(rawInput["approvalToken"] !== undefined
        ? { approvalToken: rawInput["approvalToken"] as A2aFleetApproveStepRequest["approvalToken"] }
        : {}),
      ...(typeof rawInput["deviceId"] === "string" ? { deviceId: rawInput["deviceId"] } : {}),
      ...(rawInput["byEndpoint"] === "desktop" ||
      rawInput["byEndpoint"] === "phone" ||
      rawInput["byEndpoint"] === "watch"
        ? { byEndpoint: rawInput["byEndpoint"] }
        : {}),
    };
    const ctrl = deps.a2aFleet?.();
    if (ctrl) {
      return ctrl.approveStep(request, {
        trustedLocalOwner: request.ownerConfirmed === true && request.approvalToken === undefined,
      });
    }
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<A2aFleetActionResult>("a2aFleet.approveStep", { ...request });
    }
    return { ok: false, code: "DAEMON_UNAVAILABLE", message: "A2A Fleet orchestrator is unavailable." };
  };

  const abortMission = async (
    rawMissionId: unknown,
    rawReason?: unknown,
  ): Promise<A2aFleetActionResult> => {
    const missionId = typeof rawMissionId === "string" ? rawMissionId.trim() : "";
    const reason =
      typeof rawReason === "string" && rawReason.trim()
        ? rawReason.trim().slice(0, 200)
        : "Aborted from Workbench Personal Fleet DAG.";
    if (!missionId) {
      return { ok: false, code: "INVALID_REQUEST", message: "Missing missionId to abort." };
    }
    const ctrl = deps.a2aFleet?.();
    if (ctrl) return ctrl.abortMission(missionId, reason);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<A2aFleetActionResult>("a2aFleet.abortMission", { missionId, reason });
    }
    return { ok: false, code: "DAEMON_UNAVAILABLE", message: "A2A Fleet orchestrator is unavailable." };
  };

  const registerIpc = (): void => {
    if (registered) return;
    registered = true;

    ipcMain.handle(A2A_FLEET_IPC_CHANNELS.status, (event) => {
      assertWorkbenchWindow(event);
      return getStatus();
    });
    ipcMain.handle(A2A_FLEET_IPC_CHANNELS.enrollNode, (event, rawInput: unknown) => {
      assertWorkbenchWindow(event);
      assertDataUnlocked("enrolling a fleet peer");
      return enrollNode(rawInput);
    });
    ipcMain.handle(A2A_FLEET_IPC_CHANNELS.revokeNode, (event, rawNodeId: unknown) => {
      assertWorkbenchWindow(event);
      assertDataUnlocked("revoking a fleet peer");
      return revokeNode(rawNodeId);
    });
    ipcMain.handle(A2A_FLEET_IPC_CHANNELS.dispatchMission, (event, rawInput: unknown) => {
      assertWorkbenchWindow(event);
      assertDataUnlocked("dispatching a fleet mission DAG");
      return dispatchMission(rawInput);
    });
    ipcMain.handle(A2A_FLEET_IPC_CHANNELS.approveStep, (event, rawInput: unknown) => {
      assertWorkbenchWindow(event);
      assertDataUnlocked("approving a remote fleet write edge");
      return approveStep(rawInput);
    });
    ipcMain.handle(
      A2A_FLEET_IPC_CHANNELS.abortMission,
      (event, rawMissionId: unknown, rawReason?: unknown) => {
        assertWorkbenchWindow(event);
        return abortMission(rawMissionId, rawReason);
      },
    );
  };

  return {
    registerIpc,
    getStatus,
    enrollNode,
    revokeNode,
    dispatchMission,
    approveStep,
    abortMission,
  };
}
