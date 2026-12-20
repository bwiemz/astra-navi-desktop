import { buildExecutionEngineRuntimeTelemetry } from "../../core/brain/brainExecutionEngine.ts";
import type { ConfigStore } from "../../core/config.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import type { LocalEngine } from "../../core/engine.ts";
import {
  DEFAULT_EXECUTION_ENGINE_PROFILE,
  ExecutionEngineController,
  isExecutionEngineProfileId,
  type ExecutionEngineProfileId,
  type ExecutionEngineRuntimeTelemetry,
} from "../../core/executionEngineProfile.ts";
import type { GameWatch } from "../../core/gameWatch.ts";
import type { ManagedLlamaServerBackend } from "../../core/llamaServerBackend.ts";
import { findLlamaServerBinary } from "../../core/visionSidecar.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/**
 * Phase v8.2 Track 1 daemon RPC controller (`src/daemon/handlers/executionEngineHandlers.ts`).
 *
 * Pure Node daemon layer — strictly ZERO `"electron"` imports. Hosts the Execution Engine
 * controller (capability probe, gated profile selection, Lumine 2 / Second Thought telemetry,
 * RWKV-7 encrypted state-snapshot status/clear). Every mutation fails closed with
 * `VAULT_LOCKED` while the vault is locked, and status redacts the binary path when locked.
 * `executionEngine.status` performs zero subprocess spawns, zero network, and zero disk writes.
 */

export interface ExecutionEngineHandlersDeps {
  readonly config: ConfigStore;
  readonly dataPath: string;
  readonly getEncryptedStore: () => EncryptedStore | null;
  readonly isLocked: () => boolean;
  readonly getGameWatch: () => GameWatch | null;
  readonly getEngine?: () => LocalEngine | null;
  readonly getManagedLlamaServer?: () => ManagedLlamaServerBackend | null;
}

export interface ExecutionEngineRpcController {
  getController(): ExecutionEngineController;
  releaseLockedCaches(): void;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

export function createExecutionEngineHandlers(deps: ExecutionEngineHandlersDeps): ExecutionEngineRpcController {
  const requested = (): ExecutionEngineProfileId => {
    const v = deps.config.value.inference.executionEngineProfile;
    return isExecutionEngineProfileId(v) ? v : DEFAULT_EXECUTION_ENGINE_PROFILE;
  };
  const controller: ExecutionEngineController = new ExecutionEngineController({
    dataDir: deps.dataPath,
    getEncryptedStore: deps.getEncryptedStore,
    isLocked: deps.isLocked,
    isGameModeActive: () => deps.getGameWatch()?.isGamingActive() === true,
    resolveBinaryPath: () => findLlamaServerBinary(deps.config.value.inference.managedLlamaServer?.binaryPath),
    getRwkvModelPath: () => deps.config.value.inference.rwkvModelPath?.trim() || null,
    getRequestedProfile: requested,
    persistRequestedProfile: async (profile) => {
      await deps.config.update({
        inference: { ...deps.config.value.inference, executionEngineProfile: profile },
      });
    },
    onProfileSelected: (profile) => {
      deps.getEngine?.()?.setExecutionEngineProfile(profile);
      deps.getManagedLlamaServer?.()?.setExecutionEngineProfile(profile);
    },
    getRuntimeTelemetry: (): ExecutionEngineRuntimeTelemetry =>
      buildExecutionEngineRuntimeTelemetry({
        controller,
        managedServerStatus: deps.getManagedLlamaServer?.()?.status() ?? null,
      }),
  });

  const locked = async (error: string): Promise<Record<string, unknown>> => ({
    ok: false,
    code: "VAULT_LOCKED",
    error,
    status: await controller.status(),
  });

  const buildRpcHandlers = (): Record<string, DaemonRpcHandler> => ({
    "executionEngine.status": async () => controller.status(),

    "executionEngine.probe": async () => {
      if (deps.isLocked()) return locked("Vault is locked; unlock before probing llama-server.");
      try {
        await controller.probe();
        return { ok: true, status: await controller.status() };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err), status: await controller.status() };
      }
    },

    "executionEngine.select": async (rawParams) => {
      if (deps.isLocked()) return locked("Vault is locked; unlock before changing the execution engine.");
      const profile = asRecord(rawParams)["profile"];
      if (!isExecutionEngineProfileId(profile)) {
        return { ok: false, code: "INVALID_PROFILE", error: `Unknown execution engine profile "${String(profile)}".`, status: await controller.status() };
      }
      const res = await controller.select(profile);
      return { ok: true, fallbackOccurred: res.fallbackOccurred, status: await controller.status() };
    },

    "executionEngine.secondThought": async (rawParams) => {
      if (deps.isLocked()) return locked("Vault is locked; unlock before changing Second Thought.");
      const params = asRecord(rawParams);
      if (typeof params["enabled"] === "boolean") controller.setSecondThoughtEnabled(params["enabled"]);
      const selfTest = params["selfTest"] === true ? await controller.runSecondThoughtSelfTest() : null;
      return { ok: true, selfTest, status: await controller.status() };
    },

    "executionEngine.rwkvClearSnapshots": async () => {
      if (deps.isLocked()) return locked("Vault is locked; unlock before clearing RWKV-7 snapshots.");
      const res = await controller.getSnapshotStore().clear();
      return { ok: true, removed: res.removed, status: await controller.status() };
    },
  });

  return {
    getController: () => controller,
    releaseLockedCaches: () => controller.releaseLockedCaches(),
    buildRpcHandlers,
  };
}
