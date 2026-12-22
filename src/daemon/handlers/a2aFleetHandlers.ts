import { A2aFleetOrchestrator } from "../../core/a2aFleetOrchestrator.ts";
import type { ConfigStore } from "../../core/config.ts";
import type { FourDeviceLeaseLedger } from "../../core/continuity.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import type { StationContinuityHub } from "../../core/stationContinuityWs.ts";
import type {
  A2aFleetActionResult,
  A2aFleetApproveStepRequest,
  A2aFleetDispatchRequest,
  A2aFleetEnrollRequest,
  A2aFleetSnapshot,
} from "../../shared/v64A2aFleetIpc.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/**
 * Phase v6.4 Track 2 Daemon RPC Controller (`src/daemon/handlers/a2aFleetHandlers.ts`).
 *
 * Hosts the lazy-initialized `A2aFleetOrchestrator` with zero cold-boot network/disk
 * side effects (`CLM-60`), bridges live `StationContinuityHub` / `FourDeviceLeaseLedger`
 * safe non-prose progress & approval cards, and enforces vault-lock & hands-off gates.
 */

export interface A2aFleetHandlerDeps {
  readonly config: ConfigStore;
  readonly dataPath?: string;
  readonly getEncryptedStore?: () => EncryptedStore | null;
  readonly isLocked: () => boolean;
  readonly getStationContinuityHub?: () => StationContinuityHub | null;
  readonly getLeaseLedger?: () => FourDeviceLeaseLedger | null;
}

export interface A2aFleetController {
  getOrchestrator(): A2aFleetOrchestrator;
  getSnapshot(): A2aFleetSnapshot;
  enrollNode(request: A2aFleetEnrollRequest): A2aFleetActionResult;
  revokeNode(nodeId: string): A2aFleetActionResult;
  dispatchMission(request: A2aFleetDispatchRequest): A2aFleetActionResult;
  approveStep(
    request: A2aFleetApproveStepRequest,
    context?: { readonly trustedLocalOwner?: boolean },
  ): A2aFleetActionResult;
  abortMission(missionId: string, reason?: string): Promise<A2aFleetActionResult>;
  hydrateIfPersisted(): Promise<boolean>;
  flushPersistence(): Promise<void>;
  releaseLockedCaches(): void;
  dispose(): Promise<void>;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

export function createA2aFleetHandlers(deps: A2aFleetHandlerDeps): A2aFleetController {
  let orchestrator: A2aFleetOrchestrator | null = null;

  const getOrchestrator = (): A2aFleetOrchestrator => {
    if (!orchestrator) {
      orchestrator = new A2aFleetOrchestrator({
        ...(deps.dataPath ? { dataDir: deps.dataPath } : {}),
        ...(deps.getEncryptedStore ? { getEncryptedStore: deps.getEncryptedStore } : {}),
        isHandsOff: () => deps.config.value.handsOff === true,
        isVaultLocked: () => deps.isLocked(),
        getStationContinuityHub: () => deps.getStationContinuityHub?.() ?? null,
        getLeaseLedger: () => deps.getLeaseLedger?.() ?? null,
      });
    }
    return orchestrator;
  };

  const hydrateIfPersisted = async (): Promise<boolean> => {
    if (deps.isLocked()) return false;
    return getOrchestrator().hydrateIfPersisted();
  };

  const flushPersistence = async (): Promise<void> => {
    if (!orchestrator) return;
    await orchestrator.flushPersistence();
  };

  const releaseLockedCaches = (): void => {
    orchestrator?.releaseLockedCaches();
  };

  const getSnapshot = (): A2aFleetSnapshot => {
    if (!orchestrator) {
      const hub = deps.getStationContinuityHub?.() ?? null;
      return {
        localNodeId: "",
        localDisplayName: "Orchestrator (not initialized)",
        localCertSha256: "",
        localEndpoint: null,
        mtlsPinningRequired: true,
        handsOff: deps.config.value.handsOff === true,
        vaultLocked: deps.isLocked(),
        stationConnectedClients: hub ? hub.snapshot().connectedWsClients : 0,
        nodes: [],
        missions: [],
        lastUpdatedAtMs: Date.now(),
      };
    }
    return orchestrator.snapshot();
  };

  const assertUnlocked = (actionLabel: string): A2aFleetActionResult | null => {
    if (deps.isLocked()) {
      return {
        ok: false,
        code: "VAULT_LOCKED",
        message: `Encrypted data is locked; unlock before ${actionLabel}.`,
      };
    }
    return null;
  };

  const enrollNode = (request: A2aFleetEnrollRequest): A2aFleetActionResult => {
    const locked = assertUnlocked("enrolling a fleet peer");
    if (locked) return locked;
    return getOrchestrator().enrollNode(request);
  };

  const revokeNode = (nodeId: string): A2aFleetActionResult => {
    const locked = assertUnlocked("revoking a fleet peer");
    if (locked) return locked;
    return getOrchestrator().revokeNode(nodeId);
  };

  const dispatchMission = (request: A2aFleetDispatchRequest): A2aFleetActionResult => {
    const locked = assertUnlocked("dispatching a fleet mission DAG");
    if (locked) return locked;
    return getOrchestrator().dispatchMission(request);
  };

  const approveStep = (
    request: A2aFleetApproveStepRequest,
    context: { readonly trustedLocalOwner?: boolean } = {},
  ): A2aFleetActionResult => {
    const locked = assertUnlocked("approving a remote fleet write edge");
    if (locked) return locked;
    return getOrchestrator().approveStep(request, {
      trustedLocalOwner: context.trustedLocalOwner === true,
    });
  };

  const abortMission = async (
    missionId: string,
    reason?: string,
  ): Promise<A2aFleetActionResult> => {
    if (!orchestrator) {
      return {
        ok: false,
        code: "MISSION_NOT_FOUND",
        message: `Unknown fleet mission "${missionId}".`,
      };
    }
    return orchestrator.abortMission(missionId, reason);
  };

  const dispose = async (): Promise<void> => {
    if (!orchestrator) return;
    await orchestrator.dispose();
    orchestrator = null;
  };

  const buildRpcHandlers = (): Record<string, DaemonRpcHandler> => ({
    "a2aFleet.status": async () => {
      if (!deps.isLocked()) await hydrateIfPersisted().catch(() => false);
      return getSnapshot();
    },
    "a2aFleet.localIdentity": async () => {
      if (!deps.isLocked()) await hydrateIfPersisted().catch(() => false);
      const id = getOrchestrator().getLocalIdentity();
      return {
        nodeId: id.nodeId,
        displayName: id.displayName,
        certSha256: id.certSha256,
        signingPublicKeyPem: id.signingPublicKeyPem,
      };
    },
    "a2aFleet.enrollNode": async (params) => {
      if (!deps.isLocked()) await hydrateIfPersisted().catch(() => false);
      if (!isPlainRecord(params) || !isPlainRecord(params["card"])) {
        return { ok: false, code: "INVALID_REQUEST", message: "Missing signed Agent Card." };
      }
      return enrollNode({
        card: params["card"] as unknown as A2aFleetEnrollRequest["card"],
        ...(typeof params["expectedCertSha256"] === "string"
          ? { expectedCertSha256: params["expectedCertSha256"] }
          : {}),
      });
    },
    "a2aFleet.revokeNode": async (params) => {
      if (!deps.isLocked()) await hydrateIfPersisted().catch(() => false);
      return revokeNode(typeof params["nodeId"] === "string" ? params["nodeId"] : "");
    },
    "a2aFleet.dispatchMission": async (params) => {
      if (!deps.isLocked()) await hydrateIfPersisted().catch(() => false);
      if (!isPlainRecord(params)) {
        return { ok: false, code: "INVALID_REQUEST", message: "Invalid mission dispatch payload." };
      }
      return dispatchMission({
        ...(typeof params["missionId"] === "string" ? { missionId: params["missionId"] } : {}),
        title: typeof params["title"] === "string" ? params["title"] : "",
        nodes: Array.isArray(params["nodes"])
          ? (params["nodes"] as A2aFleetDispatchRequest["nodes"])
          : [],
      });
    },
    "a2aFleet.approveStep": async (params) => {
      if (!deps.isLocked()) await hydrateIfPersisted().catch(() => false);
      if (!isPlainRecord(params)) {
        return { ok: false, code: "INVALID_REQUEST", message: "Invalid step approval payload." };
      }
      return approveStep(
        {
          missionId: typeof params["missionId"] === "string" ? params["missionId"] : "",
          stepId: typeof params["stepId"] === "string" ? params["stepId"] : "",
          allow: params["allow"] === true,
          ownerConfirmed: params["ownerConfirmed"] === true,
          ...(params["approvalToken"] !== undefined
            ? { approvalToken: params["approvalToken"] as A2aFleetApproveStepRequest["approvalToken"] }
            : {}),
          ...(typeof params["deviceId"] === "string" ? { deviceId: params["deviceId"] } : {}),
          ...(params["byEndpoint"] === "desktop" ||
          params["byEndpoint"] === "phone" ||
          params["byEndpoint"] === "watch"
            ? { byEndpoint: params["byEndpoint"] }
            : {}),
        },
        { trustedLocalOwner: params["ownerConfirmed"] === true && params["approvalToken"] === undefined },
      );
    },
    "a2aFleet.abortMission": async (params) => {
      if (!deps.isLocked()) await hydrateIfPersisted().catch(() => false);
      return abortMission(
        typeof params["missionId"] === "string" ? params["missionId"] : "",
        typeof params["reason"] === "string" ? params["reason"] : undefined,
      );
    },
  });

  return {
    getOrchestrator,
    getSnapshot,
    enrollNode,
    revokeNode,
    dispatchMission,
    approveStep,
    abortMission,
    hydrateIfPersisted,
    flushPersistence,
    releaseLockedCaches,
    dispose,
    buildRpcHandlers,
  };
}
