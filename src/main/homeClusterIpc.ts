import { ipcMain } from "electron";
import type { ConfigStore } from "../core/config.ts";
import type { AttachedDaemonClient } from "../daemon/attachedClient.ts";
import type { HomeClusterController } from "../daemon/handlers/homeClusterHandlers.ts";
import {
  HOME_CLUSTER_IPC_CHANNELS,
  HOME_CLUSTER_LOCAL_ONLY_NOTICE,
  type HomeClusterActionResult,
  type HomeClusterAddPeerRequest,
  type HomeClusterByoEndpointRequest,
  type HomeClusterSnapshotView,
} from "../shared/v82HomeClusterIpc.ts";

/**
 * Main-process IPC controller for Workbench *Home Cluster Topology & Thermal*
 * (`src/main/homeClusterIpc.ts`).
 *
 * Security invariants:
 * - Every `ipcMain.handle` validates `assertWorkbenchWindow(event)` (`isAuthorizedSender(event)`).
 * - Every mutating / probe handler enforces `assertDataUnlocked(...)` fail-closed.
 * - The read-only snapshot is redacted (no peers, GPU details, or failover data) whenever locked.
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

const REDACTED_GPU = {
  gpuName: null,
  vramFreeMb: 0,
  vramTotalMb: 0,
  gpuTempC: null,
  thermalState: "unknown" as const,
  source: "unknown" as const,
  computeBackend: "unknown",
  probedAtMs: null,
};

const REDACTED_TB5_RDMA = {
  hostStatus: "unavailable_on_host" as const,
  protocol: "mlx-jaccl-tb5-mtls/1",
  zeroPythonEnforced: true,
  platform: process.platform,
  arch: process.arch,
  hasAppleSilicon: process.platform === "darwin" && process.arch === "arm64",
  hasThunderbolt5: false,
  hasRdmaVerbs: false,
  hasNativeMlxCpp: false,
  maxTheoreticalBandwidthGbps: 0,
  hostReason: "Redacted while encrypted vault is locked.",
  topology: "unconfigured" as const,
  collective: "none" as const,
  worldSize: 0,
  configuredTb5Peers: 0,
  healthyTb5Peers: 0,
  tensorParallelDegree: 0,
  hasSamples: false,
  lastAllReduceLatencyMs: null,
  lastConnectLatencyMs: null,
  lastNegotiatedGroup: null,
  totalDispatches: 0,
  totalFailovers: 0,
  totalPinRefusals: 0,
  totalPqcDowngradeRefusals: 0,
  probedAtMs: null,
};

function redact(snap: HomeClusterSnapshotView): HomeClusterSnapshotView {
  return {
    ...snap,
    vaultLocked: true,
    mode: "local_only",
    modeNotice: "Locked — Home Cluster Topology Redacted.",
    localGpu: REDACTED_GPU,
    tb5Rdma: REDACTED_TB5_RDMA,
    nodes: [],
    lastFailover: null,
    checkpoint: { ...snap.checkpoint, turnCount: 0, lastTurnId: null, lastRecoveredTurnId: null },
    lastUpdatedAtMs: Date.now(),
  };
}

function fallbackSnapshot(config: ConfigStore, locked: boolean): HomeClusterSnapshotView {
  return {
    vaultLocked: locked,
    handsOff: config.value.handsOff === true,
    mode: "local_only",
    modeNotice: locked ? "Locked — Home Cluster Topology Redacted." : HOME_CLUSTER_LOCAL_ONLY_NOTICE,
    requiredGroup: "X25519MLKEM768",
    runtimePqcSupported: false,
    localGpu: REDACTED_GPU,
    tb5Rdma: REDACTED_TB5_RDMA,
    nodes: [],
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
    ipcMain.handle(HOME_CLUSTER_IPC_CHANNELS.addPeer, (event, raw: unknown) => {
      assertWorkbenchWindow(event);
      const req = asObject(raw) as HomeClusterAddPeerRequest;
      return mutate("adding a pinned LAN cluster peer", "homeCluster.addPeer", req, (c) => c.addPeer(req));
    });
    ipcMain.handle(HOME_CLUSTER_IPC_CHANNELS.removePeer, (event, rawPeerId: unknown) => {
      assertWorkbenchWindow(event);
      const peerId = asId(rawPeerId);
      return mutate("removing a LAN cluster peer", "homeCluster.removePeer", { peerId }, (c) => c.removePeer(peerId));
    });
    ipcMain.handle(HOME_CLUSTER_IPC_CHANNELS.probePeer, (event, rawPeerId: unknown) => {
      assertWorkbenchWindow(event);
      const peerId = asId(rawPeerId);
      return mutate("probing a configured LAN cluster peer", "homeCluster.probePeer", { peerId }, (c) =>
        c.probePeer(peerId),
      );
    });
    ipcMain.handle(HOME_CLUSTER_IPC_CHANNELS.probeLocalGpu, (event) => {
      assertWorkbenchWindow(event);
      return mutate("probing local host GPU telemetry", "homeCluster.probeLocalGpu", {}, (c) => c.probeLocalGpu());
    });
    ipcMain.handle(HOME_CLUSTER_IPC_CHANNELS.probeTb5Host, (event) => {
      assertWorkbenchWindow(event);
      return mutate("probing local TB5 RDMA / JACCL host capability", "homeCluster.probeTb5Host", {}, (c) =>
        c.probeTb5Host(),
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
      return mutate("running the home-cluster security policy check", "homeCluster.runSelfTest", {}, (c) =>
        c.runSelfTest(),
      );
    });
  };

  return { registerIpc, getSnapshot };
}
