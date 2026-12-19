import { ipcMain } from "electron";
import type { ConfigStore } from "../core/config.ts";
import type { AttachedDaemonClient } from "../daemon/attachedClient.ts";
import type { HomeClusterController } from "../daemon/handlers/homeClusterHandlers.ts";
import {
  HOME_CLUSTER_IPC_CHANNELS,
  type HomeClusterActionResult,
  type HomeClusterByoEndpointRequest,
  type HomeClusterSnapshotView,
} from "../shared/v82HomeClusterIpc.ts";

/**
 * Main-process IPC controller for Roadmap v8 Phase `v8.2` Track 2 Workbench
 * *Home Cluster Topology & Thermal* (`src/main/homeClusterIpc.ts`).
 *
 * Security invariants:
 * - Every `ipcMain.handle` validates `assertWorkbenchWindow(event)` (`isAuthorizedSender(event)`).
 * - Every mutating / probe handler enforces `assertDataUnlocked(...)` fail-closed.
 * - The read-only snapshot is redacted (no nodes, plan, failover, or ring data) whenever locked.
 */

export { HOME_CLUSTER_IPC_CHANNELS };

export interface HomeClusterIpcDeps {
  readonly config: ConfigStore;
  readonly homeCluster?: () => HomeClusterController | null;
  readonly attachedClient?: () => AttachedDaemonClient | null;
  readonly isLocked?: () => boolean;
  readonly assertDataUnlocked?: (actionLabel: string) => void;
  readonly isAuthorizedSender: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => boolean;
}

export interface HomeClusterIpcController {
  registerIpc(): void;
  getSnapshot(): Promise<HomeClusterSnapshotView>;
}

function redact(snap: HomeClusterSnapshotView): HomeClusterSnapshotView {
  return {
    ...snap,
    vaultLocked: true,
    ringActive: false,
    nodes: [],
    halda: null,
    lastFailover: null,
    lastRing: null,
    checkpoint: { ...snap.checkpoint, turnCount: 0, lastTurnId: null, lastRecoveredTurnId: null },
    lastUpdatedAtMs: Date.now(),
  };
}

function fallbackSnapshot(config: ConfigStore, locked: boolean): HomeClusterSnapshotView {
  return {
    vaultLocked: locked,
    handsOff: config.value.handsOff === true,
    ringActive: false,
    requiredGroup: "X25519MLKEM768",
    runtimePqcSupported: false,
    nodes: [],
    halda: null,
    checkpoint: {
      sealedFile: "cluster-failover.enc",
      persisted: false,
      sealedBytes: 0,
      turnCount: 0,
      lastTurnId: null,
      lastCheckpointAtMs: null,
      lastRecoveredTurnId: null,
      lastFailoverMs: null,
    },
    lastFailover: null,
    lastRing: null,
    lastUpdatedAtMs: Date.now(),
  };
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asId(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, 64) : "";
}

export function createHomeClusterIpc(deps: HomeClusterIpcDeps): HomeClusterIpcController {
  let registered = false;
  const locked = (): boolean => deps.isLocked?.() === true;

  const getSnapshot = async (): Promise<HomeClusterSnapshotView> => {
    const ctrl = deps.homeCluster?.();
    if (ctrl) {
      const snap = await ctrl.getSnapshot();
      return locked() ? redact(snap) : snap;
    }
    const attached = deps.attachedClient?.();
    if (attached) {
      const snap = await attached.call<HomeClusterSnapshotView>("homeCluster.snapshot", {});
      return locked() ? redact(snap) : snap;
    }
    return fallbackSnapshot(deps.config, locked());
  };

  /** Runs a mutating / probe action through the in-process controller or the attached daemon. */
  const mutate = async (
    label: string,
    rpc: string,
    params: Record<string, unknown>,
    local: (ctrl: HomeClusterController) => Promise<HomeClusterActionResult>,
  ): Promise<HomeClusterActionResult> => {
    deps.assertDataUnlocked?.(label);
    const ctrl = deps.homeCluster?.();
    const res = ctrl
      ? await local(ctrl)
      : deps.attachedClient?.()
        ? await (deps.attachedClient() as AttachedDaemonClient).call<HomeClusterActionResult>(rpc, params)
        : { ok: false, code: "DAEMON_UNAVAILABLE", message: "Home-cluster controller is unavailable.", snapshot: await getSnapshot() };
    return locked() ? { ...res, snapshot: redact(res.snapshot) } : res;
  };

  const registerIpc = (): void => {
    if (registered) return;
    registered = true;
    const assertWorkbenchWindow = (event: Electron.IpcMainInvokeEvent): void => {
      if (!deps.isAuthorizedSender(event)) throw new Error("Not allowed from here.");
    };
    ipcMain.handle(HOME_CLUSTER_IPC_CHANNELS.snapshot, (event) => {
      assertWorkbenchWindow(event);
      return getSnapshot();
    });
    ipcMain.handle(HOME_CLUSTER_IPC_CHANNELS.startLoopbackRing, (event) => {
      assertWorkbenchWindow(event);
      return mutate("starting the loopback home-cluster ring", "homeCluster.startLoopbackRing", {}, (c) => c.startLoopbackRing());
    });
    ipcMain.handle(HOME_CLUSTER_IPC_CHANNELS.runRingInference, (event, rawPrompt: unknown) => {
      assertWorkbenchWindow(event);
      const prompt = typeof rawPrompt === "string" ? rawPrompt.slice(0, 2_000) : "";
      return mutate("running home-cluster ring inference", "homeCluster.runRingInference", { prompt }, (c) =>
        c.runRingInference(prompt || undefined),
      );
    });
    ipcMain.handle(HOME_CLUSTER_IPC_CHANNELS.simulateDropFailover, (event, rawNodeId: unknown) => {
      assertWorkbenchWindow(event);
      const nodeId = asId(rawNodeId);
      return mutate("running the cable-pull failover drill", "homeCluster.simulateDropFailover", { nodeId }, (c) =>
        c.simulateDropFailover(nodeId || undefined),
      );
    });
    ipcMain.handle(HOME_CLUSTER_IPC_CHANNELS.recordThermalEvent, (event, rawNodeId: unknown) => {
      assertWorkbenchWindow(event);
      const nodeId = asId(rawNodeId);
      return mutate("recording a cluster thermal event", "homeCluster.recordThermalEvent", { nodeId }, (c) =>
        c.recordThermalEvent(nodeId),
      );
    });
    ipcMain.handle(HOME_CLUSTER_IPC_CHANNELS.resetCircuit, (event, rawNodeId: unknown) => {
      assertWorkbenchWindow(event);
      const nodeId = asId(rawNodeId);
      return mutate("resetting a cluster node circuit breaker", "homeCluster.resetCircuit", { nodeId }, (c) =>
        c.resetCircuit(nodeId),
      );
    });
    ipcMain.handle(HOME_CLUSTER_IPC_CHANNELS.registerByoEndpoint, (event, raw: unknown) => {
      assertWorkbenchWindow(event);
      const req = asObject(raw) as HomeClusterByoEndpointRequest;
      return mutate("registering an external BYO cluster endpoint", "homeCluster.registerByoEndpoint", req, (c) =>
        c.registerByoEndpoint(req),
      );
    });
    ipcMain.handle(HOME_CLUSTER_IPC_CHANNELS.runSelfTest, (event) => {
      assertWorkbenchWindow(event);
      return mutate("running the home-cluster self-test", "homeCluster.runSelfTest", {}, (c) => c.runSelfTest());
    });
    ipcMain.handle(HOME_CLUSTER_IPC_CHANNELS.teardownRing, (event) => {
      assertWorkbenchWindow(event);
      return mutate("tearing down the loopback ring", "homeCluster.teardownRing", {}, (c) => c.teardownRing());
    });
  };

  return { registerIpc, getSnapshot };
}
