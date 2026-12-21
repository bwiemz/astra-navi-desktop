import type { EncryptedStore } from "../../core/encryptedStore.ts";
import type { TapProofTicket } from "../../core/tapProofTickets.ts";
import {
  VHarnessKernelSupervisor,
  type TapProofTicketGate,
  type VHarnessSel4EdgeGateView,
} from "../../core/vharnessKernel.ts";
import type {
  VHarnessActionResult,
  VHarnessSnapshotView,
} from "../../shared/v90VharnessIpc.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/**
 * Roadmap v9 Phase `v9.0` Track 1 Daemon RPC Controller (`src/daemon/handlers/vharnessHandlers.ts`).
 *
 * Strictly zero `"electron"` imports. Hosts `VHarnessKernelSupervisor`, driving the compiled
 * Verus-verified Rust `astra-vharness-kernel` binary with lazy startup (`0` cold-boot child
 * spawns, `0` cold-boot writes to `vharness-audit.enc`), fail-closed vault-lock gating, and
 * zero-orphan teardown on daemon stop.
 */

export interface VHarnessHandlerDeps {
  readonly dataPath: string;
  readonly getEncryptedStore: () => EncryptedStore | null;
  readonly isLocked: () => boolean;
  readonly repoRoot?: string;
  readonly binaryPath?: string | null;
  readonly now?: () => number;
  readonly getSel4EdgeGate?: () => VHarnessSel4EdgeGateView | null;
}

export interface VHarnessController {
  getSupervisor(): VHarnessKernelSupervisor;
  getTapGate(): TapProofTicketGate;
  getSnapshot(): Promise<VHarnessSnapshotView>;
  probeKernel(): Promise<VHarnessActionResult>;
  cancelActiveTurn(reason?: string): Promise<VHarnessActionResult>;
  runSelfTest(): Promise<VHarnessActionResult>;
  releaseLockedCaches(): void;
  dispose(): Promise<void>;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

function asString(val: unknown, maxLen = 160): string {
  return typeof val === "string" ? val.trim().slice(0, maxLen) : "";
}

export function createVHarnessHandlers(deps: VHarnessHandlerDeps): VHarnessController {
  const supervisor = new VHarnessKernelSupervisor({
    dataDir: deps.dataPath,
    encryptedStore: deps.getEncryptedStore(),
    isLocked: deps.isLocked,
    ...(deps.repoRoot !== undefined ? { repoRoot: deps.repoRoot } : {}),
    ...(deps.binaryPath !== undefined ? { binaryPath: deps.binaryPath } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.getSel4EdgeGate ? { getSel4EdgeGate: deps.getSel4EdgeGate } : {}),
  });

  const syncEnc = (): VHarnessKernelSupervisor => {
    supervisor.setEncryptedStore(deps.getEncryptedStore());
    return supervisor;
  };

  const getSnapshot = async (): Promise<VHarnessSnapshotView> => {
    return syncEnc().getSnapshot();
  };

  const lockedResult = async (): Promise<VHarnessActionResult> => ({
    ok: false,
    code: "VAULT_LOCKED",
    message: "Encrypted vault is locked; unlock before controlling astra-vharness-kernel.",
    snapshot: await getSnapshot(),
  });

  const probeKernel = async (): Promise<VHarnessActionResult> => {
    if (deps.isLocked()) return lockedResult();
    const res = await syncEnc().probeKernel();
    return {
      ...res,
      snapshot: await getSnapshot(),
    };
  };

  const cancelActiveTurn = async (reason?: string): Promise<VHarnessActionResult> => {
    if (deps.isLocked()) return lockedResult();
    const cleanReason = asString(reason, 120) || "owner_interrupt";
    const res = await syncEnc().cancelTurn(cleanReason, { spawnIfStopped: true });
    return {
      ok: res.cancelled,
      code: "CANCEL_BARRIER_LATCHED",
      message: `Causal cancel barrier latched through epoch ${res.cancelledEpoch} (${cleanReason}); 0 post-cancel executions permitted.`,
      snapshot: await getSnapshot(),
    };
  };

  const runSelfTest = async (): Promise<VHarnessActionResult> => {
    if (deps.isLocked()) return lockedResult();
    const res = await syncEnc().runSelfTest();
    return {
      ...res,
      snapshot: await getSnapshot(),
    };
  };

  return {
    getSupervisor: () => syncEnc(),
    getTapGate: () => syncEnc(),
    getSnapshot,
    probeKernel,
    cancelActiveTurn,
    runSelfTest,
    releaseLockedCaches: () => {
      supervisor.releaseLockedCaches();
    },
    dispose: async () => {
      await supervisor.dispose();
    },
    buildRpcHandlers: () => ({
      "vharness.snapshot": () => getSnapshot(),
      "vharness.probeKernel": () => probeKernel(),
      "vharness.cancelActiveTurn": (params) => {
        const p = (params ?? {}) as Record<string, unknown>;
        return cancelActiveTurn(asString(p["reason"], 120) || undefined);
      },
      "vharness.runSelfTest": () => runSelfTest(),
      "vharness.verifyTicket": async (params) => {
        if (deps.isLocked()) {
          return {
            allowed: false,
            code: "ERR_VAULT_LOCKED",
            reason: "Encrypted vault is locked; TAP ticket verification refused.",
          };
        }
        const p = (params ?? {}) as Record<string, unknown>;
        if (!p["ticket"] || typeof p["ticket"] !== "object") {
          return {
            allowed: false,
            code: "ERR_INVALID_TICKET",
            reason: "Missing ticket payload for vharness.verifyTicket.",
          };
        }
        return syncEnc().verifyRawTicket(p["ticket"] as TapProofTicket, {
          source: "direct_verify",
        });
      },
    }),
  };
}
