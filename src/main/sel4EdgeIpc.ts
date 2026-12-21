import { ipcMain } from "electron";
import {
  SEL4_EDGE_SEALED_FILE,
  SEL4_MICROKIT_PD_REL_PATH,
  SEL4_MICROKIT_SDF_REL_PATH,
} from "../core/sel4EdgeSupervisor.ts";
import type { AttachedDaemonClient } from "../daemon/attachedClient.ts";
import type { Sel4EdgeController } from "../daemon/handlers/sel4EdgeHandlers.ts";
import {
  SEL4_EDGE_IPC_CHANNELS,
  type Sel4EdgeActionResult,
  type Sel4EdgeClearHaltRequest,
  type Sel4EdgeSnapshotView,
} from "../shared/v92Sel4EdgeIpc.ts";

/**
 * Main-process IPC controller for Roadmap v9 Phase `v9.2` Track 2 Workbench
 * *seL4 Edge Safety Supervisor* (`src/main/sel4EdgeIpc.ts`).
 *
 * Security invariants:
 * - Every `ipcMain.handle` validates `isAuthorizedSender(event)` (Workbench window only).
 * - Every mutating / probe handler enforces `assertDataUnlocked(...)` fail-closed.
 * - The read-only snapshot is redacted whenever the encrypted vault or screen is locked.
 */

export { SEL4_EDGE_IPC_CHANNELS };

export interface Sel4EdgeIpcDeps {
  readonly sel4Edge?: () => Sel4EdgeController | null;
  readonly attachedClient?: () => AttachedDaemonClient | null;
  readonly isLocked?: () => boolean;
  readonly assertDataUnlocked?: (actionLabel: string) => void;
  readonly isAuthorizedSender: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => boolean;
}

export interface Sel4EdgeIpcController {
  registerIpc(): void;
  getSnapshot(): Promise<Sel4EdgeSnapshotView>;
}

function redact(snap: Sel4EdgeSnapshotView): Sel4EdgeSnapshotView {
  return {
    ...snap,
    vaultLocked: true,
    runtime: {
      ...snap.runtime,
      binaryName: null,
      pid: null,
      haltCode: snap.runtime.halted ? "REDACTED_HALTED" : "OK",
      haltReason: null,
      haltEpoch: 0,
      lastSeq: 0,
      lastHeartbeatAtMs: null,
      capabilityMask: 0,
      framesAccepted: 0,
      framesRejected: 0,
      forgedRejections: 0,
      replayRejections: 0,
      staleRejections: 0,
      capabilityRejections: 0,
      manualHalts: 0,
      haltClears: 0,
      lastError: null,
    },
    storage: { ...snap.storage, eventCount: 0 },
    recentEvents: [],
    lastSelfTestSummary: null,
    lastUpdatedAtMs: Date.now(),
  };
}

function fallbackSnapshot(locked: boolean): Sel4EdgeSnapshotView {
  return {
    vaultLocked: locked,
    hardware: {
      hostBridgeStatus: "binary_missing",
      hardwareBoardStatus: "hardware_board_not_attached",
      microkitSdfRelPath: SEL4_MICROKIT_SDF_REL_PATH,
      microkitSdfPresent: false,
      microkitPdRelPath: SEL4_MICROKIT_PD_REL_PATH,
      microkitPdPresent: false,
      noStdCore: true,
      zeroUnsafe: true,
      gplFreeLicense: "Apache-2.0",
      targetArchitectures: ["aarch64", "riscv64"],
      honestyNote:
        "seL4 edge supervisor controller unavailable; physical ARM64/RISC-V board not attached.",
    },
    runtime: {
      binaryFound: false,
      binaryName: null,
      running: false,
      pid: null,
      version: null,
      keyArmed: false,
      halted: false,
      haltCode: "OK",
      haltReason: null,
      haltEpoch: 0,
      lastSeq: 0,
      lastHeartbeatAtMs: null,
      maxFrameAgeMs: 500,
      heartbeatTimeoutMs: 2_000,
      capabilityMask: 0,
      maxForceMilliN: 10_000,
      framesAccepted: 0,
      framesRejected: 0,
      forgedRejections: 0,
      replayRejections: 0,
      staleRejections: 0,
      capabilityRejections: 0,
      manualHalts: 0,
      haltClears: 0,
      lastError: null,
    },
    latency: {
      hasSamples: false,
      sampleCount: 0,
      p50HaltMs: null,
      p95HaltMs: null,
      maxHaltMs: null,
      within5msBudget: null,
      lastMeasuredAtMs: null,
    },
    storage: {
      sealedFile: SEL4_EDGE_SEALED_FILE,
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

export function createSel4EdgeIpc(deps: Sel4EdgeIpcDeps): Sel4EdgeIpcController {
  let registered = false;
  const locked = (): boolean => deps.isLocked?.() === true;

  const getSnapshot = async (): Promise<Sel4EdgeSnapshotView> => {
    const ctrl = deps.sel4Edge?.();
    if (ctrl) {
      const snap = await ctrl.getSnapshot();
      return locked() ? redact(snap) : snap;
    }
    const attached = deps.attachedClient?.();
    if (attached) {
      const snap = await attached.call<Sel4EdgeSnapshotView>("sel4Edge.snapshot", {});
      return locked() ? redact(snap) : snap;
    }
    return fallbackSnapshot(locked());
  };

  const mutate = async (
    label: string,
    rpc: string,
    params: Record<string, unknown>,
    local: (ctrl: Sel4EdgeController) => Promise<Sel4EdgeActionResult>,
  ): Promise<Sel4EdgeActionResult> => {
    deps.assertDataUnlocked?.(label);
    const ctrl = deps.sel4Edge?.();
    const res = ctrl
      ? await local(ctrl)
      : deps.attachedClient?.()
        ? await (deps.attachedClient() as AttachedDaemonClient).call<Sel4EdgeActionResult>(
            rpc,
            params,
          )
        : {
            ok: false,
            code: "DAEMON_UNAVAILABLE",
            message: "seL4 edge safety supervisor controller is unavailable.",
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

    ipcMain.handle(SEL4_EDGE_IPC_CHANNELS.snapshot, (event) => {
      assertAuthorized(event);
      return getSnapshot();
    });
    ipcMain.handle(SEL4_EDGE_IPC_CHANNELS.probeSupervisor, (event) => {
      assertAuthorized(event);
      return mutate("probing astra-sel4-supervisor", "sel4Edge.probeSupervisor", {}, (c) =>
        c.probeSupervisor(),
      );
    });
    ipcMain.handle(SEL4_EDGE_IPC_CHANNELS.sendHeartbeat, (event) => {
      assertAuthorized(event);
      return mutate("sending signed seL4 supervisor heartbeat", "sel4Edge.sendHeartbeat", {}, (c) =>
        c.sendHeartbeat(),
      );
    });
    ipcMain.handle(SEL4_EDGE_IPC_CHANNELS.triggerPolicyHalt, (event, rawReason?: unknown) => {
      assertAuthorized(event);
      const reason = asReason(rawReason);
      return mutate(
        "triggering seL4 Edge Policy Halt",
        "sel4Edge.triggerPolicyHalt",
        reason ? { reason } : {},
        (c) => c.triggerPolicyHalt(reason),
      );
    });
    ipcMain.handle(SEL4_EDGE_IPC_CHANNELS.clearPolicyHalt, (event, rawReq?: unknown) => {
      assertAuthorized(event);
      const obj =
        rawReq && typeof rawReq === "object" && !Array.isArray(rawReq)
          ? (rawReq as Record<string, unknown>)
          : {};
      const req: Sel4EdgeClearHaltRequest = {
        ownerConfirmed: obj["ownerConfirmed"] === true,
        reason: asReason(obj["reason"]),
      };
      return mutate(
        "clearing seL4 Edge Policy Halt as Owner",
        "sel4Edge.clearPolicyHalt",
        { ownerConfirmed: req.ownerConfirmed, ...(req.reason ? { reason: req.reason } : {}) },
        (c) => c.clearPolicyHalt(req),
      );
    });
    ipcMain.handle(SEL4_EDGE_IPC_CHANNELS.runSelfTest, (event) => {
      assertAuthorized(event);
      return mutate(
        "running live astra-sel4-supervisor <5 ms halt self-test",
        "sel4Edge.runSelfTest",
        {},
        (c) => c.runSelfTest(),
      );
    });
  };

  return { registerIpc, getSnapshot };
}
