import { createHash } from "node:crypto";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import {
  executeCryptographicErasure,
  type ErasureReceiptStore,
} from "../../core/erasureCascade.ts";
import {
  DREAMING3_ENABLED_BY_DEFAULT,
  Dreaming3CompartmentManager,
  type Dreaming3CandidateInput,
  type Dreaming3DurableUnAuditReceipt,
} from "../../core/dreaming3Compartments.ts";
import {
  verifyCandidateDiffAndEvomal,
  type CandidateDiffPayload,
  type ImmutableEvaluatorGate,
} from "../../core/immutableEvaluatorIsolation.ts";
import type { MemoryStore } from "../../core/memory.ts";
import type { MemoryOsStore } from "../../core/memoryOs.ts";
import {
  loadBundledFormalVerificationStatus,
  verifyProofCarryingWasiBundle,
  type ProofCarryingWasiBundle,
} from "../../core/proofCarryingWasi.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/**
 * Phase v5.4 Track 1 Daemon RPC Controller (`src/daemon/handlers/dreaming3PccHandlers.ts`).
 *
 * Exposes lazy, zero-cold-boot-side-effect daemon RPCs for:
 * - Opt-In Dreaming 3.0 Compartmentalized Wipeable SMF/LoRA Adapters (`dreaming3.*`),
 * - `verified-proof-carrying` WASI 0.3 bundle verification (`pcc.*`),
 * - Immutable-Evaluator Isolation checks (`evaluator.*`).
 *
 * Strictly zero disk writes, zero timers, and zero network probes on cold boot.
 */

export interface Dreaming3PccHandlerDeps {
  readonly dataPath: string;
  readonly getEncryptedStore: () => EncryptedStore | null;
  readonly isLocked: () => boolean;
  readonly getImmutableEvaluatorGate?: () => ImmutableEvaluatorGate | null;
  readonly getMemoryStore?: () => MemoryStore | null;
  readonly getMemoryOs?: () => MemoryOsStore | null;
  readonly getErasureReceiptStore?: () => ErasureReceiptStore | null;
}

export interface Dreaming3PccWiredDependencies {
  readonly memoryStore: MemoryStore | null;
  readonly memoryOs: MemoryOsStore | null;
  readonly erasureReceiptStore: ErasureReceiptStore | null;
  readonly immutableEvaluatorGate: ImmutableEvaluatorGate | null;
  readonly dreaming3: Dreaming3CompartmentManager;
}

export interface Dreaming3PccController {
  getDreaming3Manager(): Dreaming3CompartmentManager;
  getImmutableEvaluatorGate(): ImmutableEvaluatorGate | null;
  setImmutableEvaluatorGate(gate: ImmutableEvaluatorGate | null): void;
  getWiredDependencies(): Dreaming3PccWiredDependencies;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

export function createDreaming3PccHandlers(
  deps: Dreaming3PccHandlerDeps,
): Dreaming3PccController {
  let dreaming3Manager: Dreaming3CompartmentManager | null = null;
  let boundEncryptedStore: EncryptedStore | null = null;
  let evaluatorGate: ImmutableEvaluatorGate | null = null;

  const getDreaming3Manager = (): Dreaming3CompartmentManager => {
    const currentEnc = deps.getEncryptedStore();
    if (!dreaming3Manager || boundEncryptedStore !== currentEnc) {
      dreaming3Manager?.zeroizeInMemory();
      boundEncryptedStore = currentEnc;
      dreaming3Manager = new Dreaming3CompartmentManager({
        dataDir: deps.dataPath,
        encryptedStore: currentEnc,
        enabled: DREAMING3_ENABLED_BY_DEFAULT,
      });
    }
    return dreaming3Manager;
  };

  const activeGate = (): ImmutableEvaluatorGate | null =>
    evaluatorGate ?? deps.getImmutableEvaluatorGate?.() ?? null;

  return {
    getDreaming3Manager,
    getImmutableEvaluatorGate: activeGate,
    setImmutableEvaluatorGate(gate: ImmutableEvaluatorGate | null): void {
      evaluatorGate = gate;
    },
    getWiredDependencies(): Dreaming3PccWiredDependencies {
      return {
        memoryStore: deps.getMemoryStore?.() ?? null,
        memoryOs: deps.getMemoryOs?.() ?? null,
        erasureReceiptStore: deps.getErasureReceiptStore?.() ?? null,
        immutableEvaluatorGate: activeGate(),
        dreaming3: getDreaming3Manager(),
      };
    },
    buildRpcHandlers(): Record<string, DaemonRpcHandler> {
      return {
        "dreaming3.status": async () => {
          const mgr = getDreaming3Manager();
          await mgr.load();
          return mgr.status();
        },
        "dreaming3.probeEnv": async () => getDreaming3Manager().probeLocalTrainerEnvironment(),
        "dreaming3.setEnabled": async (params) => {
          if (deps.isLocked()) {
            throw new Error("Vault is locked: refusing Dreaming 3.0 state mutation.");
          }
          const enabled = params["enabled"] === true;
          const captainOptIn = params["captainOptIn"] === true;
          const clearKillSwitch = params["clearKillSwitch"] === true;
          const next = await getDreaming3Manager().setEnabled(enabled, {
            captainOptIn,
            clearKillSwitch,
          });
          return { enabled: next, status: getDreaming3Manager().status() };
        },
        "dreaming3.admitRecord": async (params) => {
          if (deps.isLocked()) {
            throw new Error("Vault is locked: refusing Dreaming 3.0 record admission.");
          }
          if (!params["candidate"] || typeof params["candidate"] !== "object" || Array.isArray(params["candidate"])) {
            throw new Error("dreaming3.admitRecord requires a candidate object.");
          }
          const candidate = params["candidate"] as Dreaming3CandidateInput;
          return getDreaming3Manager().admitRecord(candidate);
        },
        "dreaming3.retrainCompartment": async (params) => {
          if (deps.isLocked()) {
            throw new Error("Vault is locked: refusing Dreaming 3.0 compartment retrain.");
          }
          const compartmentId =
            typeof params["compartmentId"] === "string" ? params["compartmentId"].trim() : "";
          if (!compartmentId) {
            throw new Error("dreaming3.retrainCompartment requires a non-empty compartmentId.");
          }
          const rawSha =
            typeof params["baseModelSha256"] === "string" &&
            /^[0-9a-f]{64}$/i.test(params["baseModelSha256"].trim())
              ? params["baseModelSha256"].trim().toLowerCase()
              : createHash("sha256").update("astra-frozen-base-qwen3.5-4b", "utf8").digest("hex");
          const useLocalGguf = params["useLocalGguf"] === true;
          const mgr = getDreaming3Manager();
          if (useLocalGguf) {
            const trained = await mgr.trainCompartmentWithLocalRunner({
              compartmentId,
              baseModelSha256: rawSha,
              ...(typeof params["rank"] === "number" ? { rank: params["rank"] } : {}),
              ...(typeof params["steps"] === "number" ? { steps: params["steps"] } : {}),
              mountedAdapters: [],
            });
            return {
              manifest: trained.manifest,
              trainerOutput: trained.trainerOutput,
              status: mgr.status(),
            };
          }
          const trained = await mgr.trainCompartment({
            compartmentId,
            baseModelSha256: rawSha,
            mountedAdapters: [],
          });
          return {
            manifest: trained.manifest,
            cbpMetrics: trained.cbpMetrics,
            status: mgr.status(),
          };
        },
        "dreaming3.recordAuditReceipt": async (params) => {
          if (deps.isLocked()) {
            throw new Error("Vault is locked: refusing Dreaming 3.0 audit receipt write.");
          }
          const receipt = params["receipt"] as Dreaming3DurableUnAuditReceipt;
          const saved = await getDreaming3Manager().recordDurableUnAuditReceipt(receipt);
          return { receipt: saved, status: getDreaming3Manager().status() };
        },
        "dreaming3.wipeCompartment": async (params) => {
          if (deps.isLocked()) {
            throw new Error("Vault is locked: refusing Dreaming 3.0 compartment wipe.");
          }
          const compartmentId =
            typeof params["compartmentId"] === "string" ? params["compartmentId"].trim() : "";
          if (!compartmentId) {
            throw new Error("dreaming3.wipeCompartment requires a non-empty compartmentId.");
          }
          const withErasureCascade = params["withErasureCascade"] === true;
          const mgr = getDreaming3Manager();
          const wipe = await mgr.wipeCompartment(compartmentId);
          let erasureReceiptId: string | null = null;
          let erasureReceiptHash: string | null = null;
          if (withErasureCascade) {
            const receiptStore = deps.getErasureReceiptStore?.() ?? null;
            const cascade = await executeCryptographicErasure({
              compartmentId,
              reason:
                typeof params["reason"] === "string" && params["reason"].trim()
                  ? params["reason"].trim()
                  : `Dreaming 3.0 exact-deletion compartment wipe (${compartmentId})`,
              requestedBy: "owner",
              surfaces: {
                dataDir: deps.dataPath,
                memoryOs: deps.getMemoryOs?.() ?? null,
                memoryStore: deps.getMemoryStore?.() ?? null,
                receiptStore,
                dreaming3Compartments: mgr,
              },
            });
            erasureReceiptId = cascade.receipt.receiptId;
            erasureReceiptHash = cascade.receipt.receiptHash;
          }
          return {
            ...wipe,
            erasureReceiptId,
            erasureReceiptHash,
            status: mgr.status(),
          };
        },
        "pcc.formalStatus": () => loadBundledFormalVerificationStatus(),
        "pcc.verifyBundle": (params) => {
          const bundle = params["bundle"] as ProofCarryingWasiBundle;
          const wasmBase64 =
            typeof params["wasmBase64"] === "string" ? params["wasmBase64"] : "";
          const manifestSha256 =
            typeof params["manifestSha256"] === "string" ? params["manifestSha256"] : "";
          const authorities = Array.isArray(params["trustedAuthorityPublicKeysPem"])
            ? params["trustedAuthorityPublicKeysPem"].filter(
                (k): k is string => typeof k === "string",
              )
            : [];
          return verifyProofCarryingWasiBundle({
            bundle,
            wasmBytes: Buffer.from(wasmBase64, "base64"),
            manifestSha256,
            trustedAuthorityPublicKeysPem: authorities,
          });
        },
        "evaluator.status": () => {
          const gate = activeGate();
          return gate
            ? { configured: true, ...gate.status() }
            : { configured: false, pinnedFileCount: 0 };
        },
        "evaluator.checkDiff": async (params) => {
          if (!params["diff"] || typeof params["diff"] !== "object" || Array.isArray(params["diff"])) {
            return verifyCandidateDiffAndEvomal(
              { candidateId: "rpc-malformed", diff: null as unknown as CandidateDiffPayload },
              activeGate()?.getManifest() ?? null,
              "before_scoring",
            );
          }
          const diff = params["diff"] as CandidateDiffPayload;
          const gate = activeGate();
          const candidate = {
            candidateId: typeof diff.candidateId === "string" && diff.candidateId ? diff.candidateId : "rpc-candidate",
            diff,
          };
          return gate
            ? gate.verifyBeforeScoring(candidate)
            : verifyCandidateDiffAndEvomal(candidate, null, "before_scoring");
        },
      };
    },
  };
}
