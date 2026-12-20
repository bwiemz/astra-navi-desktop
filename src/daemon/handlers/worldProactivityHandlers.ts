import { randomBytes } from "node:crypto";
import type { AttentionArbiter } from "../../core/attention.ts";
import {
  AsyncAcseCalibrator,
  type AcseSampleInput,
  type AcseTurnMode,
} from "../../core/asyncAcseCalibration.ts";
import type { Brain } from "../../core/brain.ts";
import type { ConfigStore } from "../../core/config.ts";
import {
  TwoTierCounterfactualSimulator,
  type Tier2PredictionRequest,
} from "../../core/counterfactualWorldModel.ts";
import type { CausalDryRunner } from "../../core/dryRun.ts";
import {
  DEFAULT_EXTERNAL_CONCIERGE_ENABLED,
  ExternalConcierge,
} from "../../core/externalConcierge.ts";
import type { InterruptionTelemetryStore } from "../../core/interruptionTelemetry.ts";
import { ProactiveInterruptionController } from "../../core/proactiveInterruptionController.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/**
 * Phase v5.3 Track 1 Daemon RPC Controller (`src/daemon/handlers/worldProactivityHandlers.ts`).
 *
 * Keeps `src/daemon/runtime.ts` slim and cycle-free while wiring live runtime access for:
 * - 2-Tier Counterfactual World Model (`TwoTierCounterfactualSimulator` + authoritative Tier-1 CoW)
 * - Real-Data Proactive Interruption Controller (`ProactiveInterruptionController` consuming `interruption-log.enc`)
 * - Offline / Async-Only Multi-Sample `ACSE` (`AsyncAcseCalibrator`, hard-blocked on live voice)
 * - Opt-In External A2A / WebMCP Concierge (`ExternalConcierge`: `AirGapAgent` + `SD-JWT`, disabled by default)
 *
 * Strictly zero cold-boot side effects: all controllers instantiate lazily with zero disk writes,
 * zero timers, and zero external sockets on startup.
 */

export interface WorldProactivityHandlerDeps {
  readonly config: ConfigStore;
  readonly getBrain: () => Brain | null;
  readonly getDryRunner: () => CausalDryRunner | null;
  readonly getAttentionArbiter: () => AttentionArbiter | null;
  readonly getInterruptionTelemetry: () => InterruptionTelemetryStore | null;
  readonly getWorkspaceDir: () => string;
  readonly isLocked: () => boolean;
}

export interface WorldProactivityController {
  getCounterfactualSimulator(): TwoTierCounterfactualSimulator;
  getInterruptionController(): ProactiveInterruptionController;
  getAsyncAcseCalibrator(): AsyncAcseCalibrator;
  getExternalConcierge(): ExternalConcierge;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

export function createWorldProactivityHandlers(
  deps: WorldProactivityHandlerDeps,
): WorldProactivityController {
  let simulator: TwoTierCounterfactualSimulator | null = null;
  let interruptionController: ProactiveInterruptionController | null = null;
  let acseCalibrator: AsyncAcseCalibrator | null = null;
  let externalConcierge: ExternalConcierge | null = null;

  const getCounterfactualSimulator = (): TwoTierCounterfactualSimulator => {
    const brainSim = deps.getBrain()?.getCounterfactualSimulator();
    if (brainSim) return brainSim;
    if (!simulator) {
      simulator = new TwoTierCounterfactualSimulator();
    }
    return simulator;
  };

  const getInterruptionController = (): ProactiveInterruptionController => {
    if (!interruptionController) {
      interruptionController = new ProactiveInterruptionController({
        explorationRng: () => randomBytes(4).readUInt32BE(0) / 4294967296,
      });
    }
    const arbiter = deps.getAttentionArbiter();
    if (arbiter && arbiter.getInterruptionController() !== interruptionController) {
      arbiter.setInterruptionController(interruptionController);
    }
    return interruptionController;
  };

  const getAsyncAcseCalibrator = (): AsyncAcseCalibrator => {
    const brainAcse = deps.getBrain()?.getAsyncAcseCalibrator();
    if (brainAcse) return brainAcse;
    if (!acseCalibrator) {
      acseCalibrator = new AsyncAcseCalibrator();
    }
    return acseCalibrator;
  };

  const getExternalConcierge = (): ExternalConcierge => {
    if (!externalConcierge) {
      externalConcierge = new ExternalConcierge({
        externalConciergeEnabled: DEFAULT_EXTERNAL_CONCIERGE_ENABLED,
        policyContext: () => ({
          workspace: deps.getWorkspaceDir(),
          handsOff: deps.config.value.handsOff === true,
          locked: deps.isLocked(),
        }),
      });
    }
    return externalConcierge;
  };

  const buildRpcHandlers = (): Record<string, DaemonRpcHandler> => ({
    "worldModel.evaluate": async (params) => {
      const request = params["request"] as Tier2PredictionRequest;
      const dryRunner = deps.getDryRunner();
      if (dryRunner && params["localShellRun"] && typeof params["localShellRun"] === "object") {
        return dryRunner.evaluateTwoTierCounterfactual({
          request,
          localShellRun: params["localShellRun"] as Parameters<
            CausalDryRunner["evaluateTwoTierCounterfactual"]
          >[0]["localShellRun"],
          simulator: getCounterfactualSimulator(),
        });
      }
      return {
        verdict: await getCounterfactualSimulator().evaluate(request),
        tier1DryRunResult: null,
      };
    },

    "proactivity.status": () => {
      const ctrl = getInterruptionController();
      return {
        activePolicy: ctrl.activePolicy,
        rollbackReason: ctrl.getRollbackReason(),
        lastReport: ctrl.getLastReport(),
      };
    },
    "proactivity.trainFromTelemetry": async (params) => {
      const ctrl = getInterruptionController();
      const store = deps.getInterruptionTelemetry();
      if (!store) {
        return {
          ok: false,
          activePolicy: ctrl.activePolicy,
          reason: "InterruptionTelemetryStore is not active.",
        };
      }
      const report = await ctrl.trainAndEvaluateFromStore(store, {
        ...(typeof params["minTotalSamples"] === "number"
          ? { minTotalSamples: params["minTotalSamples"] }
          : {}),
        ...(typeof params["minValidationSamples"] === "number"
          ? { minValidationSamples: params["minValidationSamples"] }
          : {}),
      });
      return { ok: true, activePolicy: ctrl.activePolicy, report };
    },
    "proactivity.rollback": (params) => {
      const ctrl = getInterruptionController();
      const reason =
        typeof params["reason"] === "string" && params["reason"].trim()
          ? params["reason"].trim()
          : "manual_rpc_rollback";
      ctrl.rollbackToV4Heuristic(reason);
      return { activePolicy: ctrl.activePolicy, rollbackReason: ctrl.getRollbackReason() };
    },

    "acse.verify": async (params) => {
      const turnMode = (typeof params["turnMode"] === "string" ? params["turnMode"] : "") as AcseTurnMode;
      const samples = Array.isArray(params["samples"])
        ? (params["samples"] as (string | AcseSampleInput)[])
        : [];
      const alpha = typeof params["alpha"] === "number" ? params["alpha"] : undefined;
      return getAsyncAcseCalibrator().verify({
        turnMode,
        prebuiltSamples: samples,
        ...(alpha !== undefined ? { alpha } : {}),
      });
    },

    "concierge.status": () => {
      const concierge = getExternalConcierge();
      return {
        externalConciergeEnabled: concierge.externalConciergeEnabled,
        hasIssuerKey: concierge.getIssuerPublicKeyPem() !== null,
      };
    },
    "concierge.setEnabled": (params) => {
      const enabled = params["enabled"] === true;
      const captainOptIn = params["captainOptIn"] === true;
      const state = getExternalConcierge().setEnabled(enabled, { captainOptIn });
      return { externalConciergeEnabled: state };
    },
    "concierge.preparePresentation": (params) => {
      const concierge = getExternalConcierge();
      return concierge.prepareExternalPresentation({
        audience: typeof params["audience"] === "string" ? params["audience"] : "",
        purpose: typeof params["purpose"] === "string" ? params["purpose"] : "",
        taskDescription:
          typeof params["taskDescription"] === "string" ? params["taskDescription"] : "",
        userProfile:
          params["userProfile"] &&
          typeof params["userProfile"] === "object" &&
          !Array.isArray(params["userProfile"])
            ? (params["userProfile"] as Record<string, unknown>)
            : {},
        ...(Array.isArray(params["requestedFields"])
          ? { requestedFields: params["requestedFields"] as string[] }
          : {}),
        ...(Array.isArray(params["revealFields"])
          ? { revealFields: params["revealFields"] as string[] }
          : {}),
        ...(typeof params["nonce"] === "string" ? { nonce: params["nonce"] } : {}),
      });
    },
    "concierge.verifyPresentation": (params) =>
      getExternalConcierge().verifyPresentation({
        presentation: typeof params["presentation"] === "string" ? params["presentation"] : "",
        ...(typeof params["issuerPublicKeyPem"] === "string"
          ? { issuerPublicKeyPem: params["issuerPublicKeyPem"] }
          : {}),
        expectedAudience:
          typeof params["expectedAudience"] === "string" ? params["expectedAudience"] : "",
        expectedNonce: typeof params["expectedNonce"] === "string" ? params["expectedNonce"] : "",
        ...(typeof params["expectedPurpose"] === "string"
          ? { expectedPurpose: params["expectedPurpose"] }
          : {}),
      }),
  });

  return {
    getCounterfactualSimulator,
    getInterruptionController,
    getAsyncAcseCalibrator,
    getExternalConcierge,
    buildRpcHandlers,
  };
}
