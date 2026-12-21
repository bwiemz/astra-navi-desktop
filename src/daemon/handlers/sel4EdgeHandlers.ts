import type { EncryptedStore } from "../../core/encryptedStore.ts";
import {
  Sel4EdgeSupervisor,
  type Sel4EdgeFrameInput,
  type Sel4EdgePolicyGate,
} from "../../core/sel4EdgeSupervisor.ts";
import type {
  Sel4EdgeActionResult,
  Sel4EdgeClearHaltRequest,
  Sel4EdgeSnapshotView,
} from "../../shared/v92Sel4EdgeIpc.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/**
 * Roadmap v9 Phase `v9.2` Track 2 Daemon RPC Controller (`src/daemon/handlers/sel4EdgeHandlers.ts`).
 *
 * Strictly zero `"electron"` imports. Hosts `Sel4EdgeSupervisor`, driving the compiled
 * pure-Rust `no_std`-core `astra-sel4-supervisor` binary with lazy standby (`0` cold-boot child
 * spawns, `0` cold-boot writes to `sel4-edge-supervisor.enc`), `cacheGeneration`-guarded
 * vault-lock hygiene, restart-persistent Policy Halt latch, and zero-orphan teardown.
 */

export interface Sel4EdgeHandlerDeps {
  readonly dataPath: string;
  readonly getEncryptedStore: () => EncryptedStore | null;
  readonly isLocked: () => boolean;
  readonly repoRoot?: string;
  readonly binaryPath?: string | null;
  readonly now?: () => number;
}

export interface Sel4EdgeController {
  getSupervisor(): Sel4EdgeSupervisor;
  getPolicyGate(): Sel4EdgePolicyGate;
  getSnapshot(): Promise<Sel4EdgeSnapshotView>;
  probeSupervisor(): Promise<Sel4EdgeActionResult>;
  sendHeartbeat(): Promise<Sel4EdgeActionResult>;
  triggerPolicyHalt(reason?: string): Promise<Sel4EdgeActionResult>;
  clearPolicyHalt(request: Sel4EdgeClearHaltRequest): Promise<Sel4EdgeActionResult>;
  runSelfTest(): Promise<Sel4EdgeActionResult>;
  releaseLockedCaches(): void;
  dispose(): Promise<void>;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

function asString(val: unknown, maxLen = 140): string {
  return typeof val === "string" ? val.trim().slice(0, maxLen) : "";
}

export function createSel4EdgeHandlers(deps: Sel4EdgeHandlerDeps): Sel4EdgeController {
  const supervisor = new Sel4EdgeSupervisor({
    dataDir: deps.dataPath,
    encryptedStore: deps.getEncryptedStore(),
    isLocked: deps.isLocked,
    ...(deps.repoRoot !== undefined ? { repoRoot: deps.repoRoot } : {}),
    ...(deps.binaryPath !== undefined ? { binaryPath: deps.binaryPath } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  });

  const syncEnc = (): Sel4EdgeSupervisor => {
    supervisor.setEncryptedStore(deps.getEncryptedStore());
    return supervisor;
  };

  const getSnapshot = async (): Promise<Sel4EdgeSnapshotView> => syncEnc().getSnapshot();

  const lockedResult = async (): Promise<Sel4EdgeActionResult> => ({
    ok: false,
    code: "VAULT_LOCKED",
    message: "Encrypted vault is locked; unlock before controlling astra-sel4-supervisor.",
    snapshot: await getSnapshot(),
  });

  const probeSupervisor = async (): Promise<Sel4EdgeActionResult> => {
    if (deps.isLocked()) return lockedResult();
    const res = await syncEnc().probeSupervisor();
    return { ...res, snapshot: await getSnapshot() };
  };

  const sendHeartbeat = async (): Promise<Sel4EdgeActionResult> => {
    if (deps.isLocked()) return lockedResult();
    const dec = await syncEnc().sendHeartbeat();
    return {
      ok: dec.allowed,
      code: dec.code,
      message: dec.allowed
        ? `Signed monotonic heartbeat verified (${dec.kernelLatencyMs ?? dec.totalCheckMs} ms).`
        : dec.reason,
      snapshot: await getSnapshot(),
    };
  };

  const triggerPolicyHalt = async (reason?: string): Promise<Sel4EdgeActionResult> => {
    if (deps.isLocked()) return lockedResult();
    const cleanReason = asString(reason, 120) || "owner_manual_policy_halt";
    const dec = await syncEnc().triggerPolicyHalt(cleanReason);
    return {
      ok: dec.halted,
      code: dec.code,
      message: `Policy Halt latched (${dec.code}, ${dec.kernelLatencyMs ?? dec.totalCheckMs} ms): all Tier-3 / edge actions now fail closed until Owner clear.`,
      snapshot: await getSnapshot(),
    };
  };

  const clearPolicyHalt = async (
    request: Sel4EdgeClearHaltRequest,
  ): Promise<Sel4EdgeActionResult> => {
    if (deps.isLocked()) return lockedResult();
    const dec = await syncEnc().clearPolicyHalt({
      ownerConfirmed: request?.ownerConfirmed === true,
      reason: asString(request?.reason, 120) || "owner_workbench_clear",
    });
    return {
      ok: dec.allowed,
      code: dec.code,
      message: dec.reason,
      snapshot: await getSnapshot(),
    };
  };

  const runSelfTest = async (): Promise<Sel4EdgeActionResult> => {
    if (deps.isLocked()) return lockedResult();
    const res = await syncEnc().runSelfTest();
    return { ...res, snapshot: await getSnapshot() };
  };

  return {
    getSupervisor: () => syncEnc(),
    getPolicyGate: () => syncEnc(),
    getSnapshot,
    probeSupervisor,
    sendHeartbeat,
    triggerPolicyHalt,
    clearPolicyHalt,
    runSelfTest,
    releaseLockedCaches: () => {
      supervisor.releaseLockedCaches();
    },
    dispose: async () => {
      await supervisor.dispose();
    },
    buildRpcHandlers: () => ({
      "sel4Edge.snapshot": () => getSnapshot(),
      "sel4Edge.probeSupervisor": () => probeSupervisor(),
      "sel4Edge.sendHeartbeat": () => sendHeartbeat(),
      "sel4Edge.triggerPolicyHalt": (params) => {
        const p = (params ?? {}) as Record<string, unknown>;
        return triggerPolicyHalt(asString(p["reason"], 120) || undefined);
      },
      "sel4Edge.clearPolicyHalt": (params) => {
        const p = (params ?? {}) as Record<string, unknown>;
        return clearPolicyHalt({
          ownerConfirmed: p["ownerConfirmed"] === true,
          reason: asString(p["reason"], 120) || undefined,
        });
      },
      "sel4Edge.runSelfTest": () => runSelfTest(),
      "sel4Edge.verifyFrame": async (params) => {
        if (deps.isLocked()) {
          return {
            allowed: false,
            halted: supervisor.isPolicyHalted(),
            haltTriggered: false,
            code: "ERR_VAULT_LOCKED",
            reason: "Encrypted vault is locked; sel4Edge.verifyFrame refused.",
          };
        }
        const p = (params ?? {}) as Record<string, unknown>;
        const frame = p["frame"] as Sel4EdgeFrameInput | undefined;
        if (!frame || typeof frame !== "object") {
          return {
            allowed: false,
            halted: supervisor.isPolicyHalted(),
            haltTriggered: false,
            code: "ERR_INVALID_FRAME",
            reason: "Missing frame payload for sel4Edge.verifyFrame.",
          };
        }
        return syncEnc().submitRawFrame(frame, {
          nowMs: typeof p["nowMs"] === "number" ? (p["nowMs"] as number) : undefined,
        });
      },
    }),
  };
}
