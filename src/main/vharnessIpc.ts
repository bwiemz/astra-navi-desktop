import { ipcMain } from "electron";
import type { AttachedDaemonClient } from "../daemon/attachedClient.ts";
import type { VHarnessController } from "../daemon/handlers/vharnessHandlers.ts";
import {
  IMMUTABLE_TAP_SPEC_REL_PATH,
  IMMUTABLE_TAP_SPEC_SHA256,
  VHARNESS_AUDIT_SEALED_FILE,
} from "../core/tapProofTickets.ts";
import {
  VHARNESS_IPC_CHANNELS,
  type VHarnessActionResult,
  type VHarnessSnapshotView,
} from "../shared/v90VharnessIpc.ts";

/**
 * Main-process IPC controller for Roadmap v9 Phase `v9.0` Track 1 Workbench
 * *Kernel & Proof Ticket Audit* (`src/main/vharnessIpc.ts`).
 *
 * Security invariants:
 * - Every `ipcMain.handle` validates `isAuthorizedSender(event)` (Workbench window only).
 * - Every mutating / probe handler enforces `assertDataUnlocked(...)` fail-closed.
 * - The read-only snapshot is redacted whenever the encrypted vault or screen is locked.
 */

export { VHARNESS_IPC_CHANNELS };

export interface VHarnessIpcDeps {
  readonly vharness?: () => VHarnessController | null;
  readonly attachedClient?: () => AttachedDaemonClient | null;
  readonly isLocked?: () => boolean;
  readonly assertDataUnlocked?: (actionLabel: string) => void;
  readonly isAuthorizedSender: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => boolean;
}

export interface VHarnessIpcController {
  registerIpc(): void;
  getSnapshot(): Promise<VHarnessSnapshotView>;
}

function redact(snap: VHarnessSnapshotView): VHarnessSnapshotView {
  return {
    ...snap,
    vaultLocked: true,
    kernel: {
      ...snap.kernel,
      binaryName: null,
      pid: null,
      epoch: 0,
      activeTurnId: 0,
      cancelledEpoch: 0,
      turnActive: false,
      turnCancelled: true,
      noncesConsumed: 0,
      cancelRejections: 0,
      staleCallbackRejections: 0,
      ticketVerificationsOk: 0,
      ticketRejections: 0,
      lastError: null,
    },
    storage: {
      ...snap.storage,
      auditEntryCount: 0,
      cancelRejectionCount: 0,
    },
    recentTickets: [],
    recentCancelRejections: [],
    lastSelfTestSummary: null,
    lastUpdatedAtMs: Date.now(),
  };
}

function fallbackSnapshot(locked: boolean): VHarnessSnapshotView {
  return {
    vaultLocked: locked,
    kernel: {
      binaryFound: false,
      binaryName: null,
      running: false,
      pid: null,
      version: null,
      signingKeyArmed: false,
      epoch: 0,
      activeTurnId: 0,
      cancelledEpoch: 0,
      turnActive: false,
      turnCancelled: false,
      noncesConsumed: 0,
      cancelRejections: 0,
      staleCallbackRejections: 0,
      ticketVerificationsOk: 0,
      ticketRejections: 0,
      lastError: null,
    },
    formal: {
      verusVersion: null,
      verusVerifiedItems: 0,
      verusErrors: 0,
      zeroAdmitAssume: true,
      kaniHarnessCount: 0,
      kernelCoreSha256Prefix: null,
      attestationCommitmentPrefix: null,
      leanSpecRelPath: IMMUTABLE_TAP_SPEC_REL_PATH,
      pinnedSpecSha256: IMMUTABLE_TAP_SPEC_SHA256,
      onDiskSpecMatched: false,
    },
    latency: {
      hasSamples: false,
      sampleCount: 0,
      p50KernelMs: null,
      p95KernelMs: null,
      p50TotalCheckMs: null,
      p95TotalCheckMs: null,
      lastMeasuredAtMs: null,
    },
    storage: {
      sealedFile: VHARNESS_AUDIT_SEALED_FILE,
      persisted: false,
      sealedBytes: 0,
      auditEntryCount: 0,
      cancelRejectionCount: 0,
    },
    recentTickets: [],
    recentCancelRejections: [],
    lastSelfTestSummary: null,
    lastUpdatedAtMs: Date.now(),
  };
}

function asReason(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().slice(0, 120);
  return trimmed.length > 0 ? trimmed : undefined;
}

export function createVHarnessIpc(deps: VHarnessIpcDeps): VHarnessIpcController {
  let registered = false;
  const locked = (): boolean => deps.isLocked?.() === true;

  const getSnapshot = async (): Promise<VHarnessSnapshotView> => {
    const ctrl = deps.vharness?.();
    if (ctrl) {
      const snap = await ctrl.getSnapshot();
      return locked() ? redact(snap) : snap;
    }
    const attached = deps.attachedClient?.();
    if (attached) {
      const snap = await attached.call<VHarnessSnapshotView>("vharness.snapshot", {});
      return locked() ? redact(snap) : snap;
    }
    return fallbackSnapshot(locked());
  };

  const mutate = async (
    label: string,
    rpc: string,
    params: Record<string, unknown>,
    local: (ctrl: VHarnessController) => Promise<VHarnessActionResult>,
  ): Promise<VHarnessActionResult> => {
    deps.assertDataUnlocked?.(label);
    const ctrl = deps.vharness?.();
    const res = ctrl
      ? await local(ctrl)
      : deps.attachedClient?.()
        ? await (deps.attachedClient() as AttachedDaemonClient).call<VHarnessActionResult>(
            rpc,
            params,
          )
        : {
            ok: false,
            code: "DAEMON_UNAVAILABLE",
            message: "vHarness microkernel controller is unavailable.",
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

    ipcMain.handle(VHARNESS_IPC_CHANNELS.snapshot, (event) => {
      assertAuthorized(event);
      return getSnapshot();
    });
    ipcMain.handle(VHARNESS_IPC_CHANNELS.probeKernel, (event) => {
      assertAuthorized(event);
      return mutate("probing astra-vharness-kernel", "vharness.probeKernel", {}, (c) =>
        c.probeKernel(),
      );
    });
    ipcMain.handle(VHARNESS_IPC_CHANNELS.cancelActiveTurn, (event, rawReason?: unknown) => {
      assertAuthorized(event);
      const reason = asReason(rawReason);
      return mutate(
        "latching the vHarness causal cancel barrier",
        "vharness.cancelActiveTurn",
        reason ? { reason } : {},
        (c) => c.cancelActiveTurn(reason),
      );
    });
    ipcMain.handle(VHARNESS_IPC_CHANNELS.runSelfTest, (event) => {
      assertAuthorized(event);
      return mutate(
        "running the live Verus vHarness & TAP proof self-test",
        "vharness.runSelfTest",
        {},
        (c) => c.runSelfTest(),
      );
    });
  };

  return { registerIpc, getSnapshot };
}
