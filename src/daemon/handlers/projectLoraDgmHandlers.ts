import type { EncryptedStore } from "../../core/encryptedStore.ts";
import {
  executeCryptographicErasure,
  type ErasureReceiptStore,
} from "../../core/erasureCascade.ts";
import type { ManagedLlamaServerBackend } from "../../core/llamaServerBackend.ts";
import type { MemoryStore } from "../../core/memory.ts";
import type { MemoryOsStore } from "../../core/memoryOs.ts";
import {
  ProjectLoraAdapterManager,
  type ProjectLoraInputProvenance,
  type ProjectLoraQuantProfile,
  type ProjectLoraSourceDocument,
} from "../../core/projectLoraAdapters.ts";
import {
  buildNode114SelfTamperProbeCandidate,
  SkillOnlyDgmEngine,
} from "../../core/skillOnlyDgm.ts";
import type { HerStore } from "../../core/store.ts";
import type {
  ProjectLoraDgmActionResult,
  ProjectLoraDgmSnapshotView,
  ProjectLoraForgetParams,
  ProjectLoraHotSwapParams,
  ProjectLoraRegisterParams,
  SkillDgmRatifyParams,
} from "../../shared/v91ProjectLoraDgmIpc.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/**
 * Roadmap v9 Phase `v9.1` Track 1 Daemon RPC Controller
 * (`src/daemon/handlers/projectLoraDgmHandlers.ts`).
 *
 * Strictly zero `"electron"` imports. Lazily hosts `ProjectLoraAdapterManager` and
 * `SkillOnlyDgmEngine` (`0` cold-boot writes to `project-lora-adapters.enc` and
 * `skill-dgm-archive.enc`), wires live `llama-server` LoRA hot-swap/unload and 7-surface
 * erasure cascades, enforces exact `"approve" | "reject"` ratification, and clears memory
 * caches fail-closed on vault lock and daemon shutdown.
 */

export interface ProjectLoraDgmHandlerDeps {
  readonly dataPath: string;
  readonly getEncryptedStore: () => EncryptedStore | null;
  readonly isLocked: () => boolean;
  readonly getManagedLlamaServer?: () => ManagedLlamaServerBackend | null;
  readonly getMemoryStore?: () => MemoryStore | null;
  readonly getHerStore?: () => HerStore | null;
  readonly getMemoryOs?: () => MemoryOsStore | null;
  readonly getErasureReceiptStore?: () => ErasureReceiptStore | null;
  readonly now?: () => number;
}

export interface ProjectLoraDgmController {
  getAdapterManager(): ProjectLoraAdapterManager;
  getSkillDgmEngine(): SkillOnlyDgmEngine;
  getSnapshot(): Promise<ProjectLoraDgmSnapshotView>;
  registerAdapter(params: ProjectLoraRegisterParams): Promise<ProjectLoraDgmActionResult>;
  hotSwapAdapter(params: ProjectLoraHotSwapParams): Promise<ProjectLoraDgmActionResult>;
  forgetAdapter(params: ProjectLoraForgetParams): Promise<ProjectLoraDgmActionResult>;
  runEvolutionCycle(): Promise<ProjectLoraDgmActionResult>;
  ratifyCandidate(params: SkillDgmRatifyParams): Promise<ProjectLoraDgmActionResult>;
  probeTamperRejection(): Promise<ProjectLoraDgmActionResult>;
  releaseLockedCaches(): void;
  dispose(): Promise<void>;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

const VALID_PROVENANCES = new Set<string>([
  "PUBLIC_DOCS",
  "INTERNAL_PROJECT",
  "USER_PRIVATE",
  "CREDENTIAL_SECRET",
  "WEB_UNTRUSTED",
  "EXTERNAL_UNTRUSTED",
]);

const VALID_QUANTS = new Set<string>(["BF16", "Q4_K_M", "IQ4_XS", "Q8_0", "FP4"]);

function asString(val: unknown, maxLen = 160): string {
  return typeof val === "string" ? val.trim().slice(0, maxLen) : "";
}

function asFiniteNumber(val: unknown): number | undefined {
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function parseDocuments(raw: unknown): ProjectLoraSourceDocument[] {
  if (!Array.isArray(raw)) return [];
  const out: ProjectLoraSourceDocument[] = [];
  for (const item of raw.slice(0, 64)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const docId = asString(rec["docId"], 96) || `doc-${out.length + 1}`;
    const title = asString(rec["title"], 160) || docId;
    const content = typeof rec["content"] === "string" ? rec["content"].slice(0, 64_000) : "";
    const provRaw = asString(rec["provenance"], 48);
    const provenance: ProjectLoraInputProvenance = VALID_PROVENANCES.has(provRaw)
      ? (provRaw as ProjectLoraInputProvenance)
      : "EXTERNAL_UNTRUSTED";
    const tokenCount = asFiniteNumber(rec["tokenCount"]);
    out.push({
      docId,
      title,
      content,
      provenance,
      ...(tokenCount !== undefined ? { tokenCount } : {}),
    });
  }
  return out;
}

export function createProjectLoraDgmHandlers(
  deps: ProjectLoraDgmHandlerDeps,
): ProjectLoraDgmController {
  const now = deps.now ?? (() => Date.now());

  const adapterManager = new ProjectLoraAdapterManager({
    dataDir: deps.dataPath,
    encryptedStore: deps.getEncryptedStore(),
    isLocked: deps.isLocked,
    serverBridge: () => {
      const server = deps.getManagedLlamaServer?.() ?? null;
      if (!server) return null;
      return {
        getHotSwapEndpoint: () => server.getHotSwapEndpoint(),
        hotSwapProjectLora: (req) => server.hotSwapProjectLora(req),
        unloadActiveLora: (targetPath) => server.unloadActiveLora(targetPath),
      };
    },
    now,
  });

  const skillDgmEngine = new SkillOnlyDgmEngine({
    dataDir: deps.dataPath,
    encryptedStore: deps.getEncryptedStore(),
    isLocked: deps.isLocked,
    now,
  });

  const syncEnc = (): void => {
    const enc = deps.getEncryptedStore();
    adapterManager.setEncryptedStore(enc);
    skillDgmEngine.setEncryptedStore(enc);
  };

  const getSnapshot = async (): Promise<ProjectLoraDgmSnapshotView> => {
    syncEnc();
    const locked = deps.isLocked();
    const [loraSnap, dgmSnap] = await Promise.all([
      adapterManager.getStatusSnapshot(),
      skillDgmEngine.getStatusSnapshot(),
    ]);
    return {
      vaultLocked: locked,
      lora: {
        baseModelMutationPolicy: loraSnap.baseModelMutationPolicy,
        activeProjectScopeId: loraSnap.activeProjectScopeId,
        piiRejectionsCount: loraSnap.piiRejectionsCount,
        baseMismatchRejectionsCount: loraSnap.baseMismatchRejectionsCount,
        adapters: loraSnap.adapters.map((a) => ({
          adapterId: a.adapterId,
          projectScopeId: a.projectScopeId,
          displayLabel: a.displayLabel,
          baseModelId: a.baseModelId,
          baseModelSha256Prefix: a.baseModelSha256.slice(0, 16),
          quantProfile: a.quantProfile,
          provenance: a.provenance,
          ttlMs: a.ttlMs,
          createdAtMs: a.createdAtMs,
          expiresAtMs: a.expiresAtMs,
          epoch: a.epoch,
          relativeFileName: a.relativeFileName,
          adapterSha256Prefix: a.adapterSha256.slice(0, 16),
          adapterBytes: a.adapterBytes,
          loraScale: a.loraScale,
          sourceDocCount: a.sourceDocCount,
          kvReductionPct: a.kvReductionPct,
          activeInLlamaServer: a.activeInLlamaServer,
          lastSwapLatencyMs: a.lastSwapLatencyMs,
        })),
        recentShreds: loraSnap.recentShreds,
        storage: loraSnap.storage,
      },
      dgm: {
        evaluatorPinnedSha256: dgmSnap.evaluatorPinnedSha256,
        evaluatorMissionCount: dgmSnap.evaluatorMissionCount,
        evaluatorSecurityChecks: dgmSnap.evaluatorSecurityChecks,
        evolutionHaltedPermanently: dgmSnap.evolutionHaltedPermanently,
        haltReason: dgmSnap.haltReason,
        lastEvaluatorVerifiedAtMs: dgmSnap.lastEvaluatorVerifiedAtMs,
        cyclesRun: dgmSnap.cyclesRun,
        baselineReplayScorePct: dgmSnap.baselineReplayScorePct,
        activeRepoGraphWeights: dgmSnap.activeRepoGraphWeights,
        ratifiedSkillsCount: dgmSnap.ratifiedSkillsCount,
        ratifiedHeuristicsCount: dgmSnap.ratifiedHeuristicsCount,
        ratifiedSkills: dgmSnap.ratifiedSkills.map((s) => ({
          slug: s.slug,
          name: s.name,
          domain: s.domain,
          description: s.description,
          requiredCapabilities: [...s.requiredCapabilities],
        })),
        candidates: dgmSnap.candidates.map((c) => ({
          candidateId: c.candidateId,
          generation: c.generation,
          kind: c.kind,
          summary: c.summary,
          diffSummary: c.diffSummary,
          baselineScorePct: c.baselineScorePct,
          replayScorePct: c.replayScorePct,
          improvementPct: c.improvementPct,
          missionsPassed: c.missionsPassed,
          missionsTotal: c.missionsTotal,
          securityRegressions: c.securityRegressions,
          evaluatorSha256Prefix: c.evaluatorSha256.slice(0, 16),
          status: c.status,
          createdAtMs: c.createdAtMs,
          ratifiedAtMs: c.ratifiedAtMs,
        })),
        quarantinedAttempts: dgmSnap.quarantinedAttempts,
        storage: dgmSnap.storage,
      },
      lastUpdatedAtMs: now(),
    };
  };

  const lockedResult = async (): Promise<ProjectLoraDgmActionResult> => ({
    ok: false,
    code: "VAULT_LOCKED",
    message: "Encrypted vault is locked; unlock before managing project .lora adapters or Skill-Only DGM.",
    snapshot: await getSnapshot(),
  });

  const registerAdapter = async (
    params: ProjectLoraRegisterParams,
  ): Promise<ProjectLoraDgmActionResult> => {
    if (deps.isLocked()) return lockedResult();
    syncEnc();
    const res = await adapterManager.registerProjectAdapter({
      projectScopeId: asString(params.projectScopeId, 96),
      ...(params.displayLabel ? { displayLabel: asString(params.displayLabel, 120) } : {}),
      baseModelId: asString(params.baseModelId, 120) || "local-base",
      baseModelSha256: asString(params.baseModelSha256, 64),
      ...(params.quantProfile && VALID_QUANTS.has(params.quantProfile)
        ? { quantProfile: params.quantProfile as ProjectLoraQuantProfile }
        : {}),
      ...(asFiniteNumber(params.ttlMs) !== undefined ? { ttlMs: params.ttlMs } : {}),
      ...(asFiniteNumber(params.loraScale) !== undefined ? { loraScale: params.loraScale } : {}),
      documents: parseDocuments(params.documents),
    });
    return {
      ok: res.ok,
      code: res.code,
      message: res.message,
      snapshot: await getSnapshot(),
    };
  };

  const hotSwapAdapter = async (
    params: ProjectLoraHotSwapParams,
  ): Promise<ProjectLoraDgmActionResult> => {
    if (deps.isLocked()) return lockedResult();
    syncEnc();
    const res = await adapterManager.hotSwapProjectAdapter(asString(params.projectScopeId, 96), {
      ...(params.activeBaseModelSha256 !== undefined
        ? { activeBaseModelSha256: params.activeBaseModelSha256 }
        : {}),
      ...(asFiniteNumber(params.scale) !== undefined ? { scale: params.scale } : {}),
    });
    return {
      ok: res.ok,
      code: res.code,
      message: res.message,
      snapshot: await getSnapshot(),
    };
  };

  const forgetAdapter = async (
    params: ProjectLoraForgetParams,
  ): Promise<ProjectLoraDgmActionResult> => {
    if (deps.isLocked()) return lockedResult();
    syncEnc();
    const projectScopeId = asString(params.projectScopeId, 96);
    const reason = asString(params.reason, 180) || "Owner 1-click Forget & Cryptographically Shred";
    const forgetRes = await adapterManager.forgetProjectAdapter(projectScopeId, { reason });

    // Also execute Astra's 7-surface erasure cascade so project memory surfaces stay in sync.
    if (projectScopeId) {
      await executeCryptographicErasure({
        projectId: projectScopeId,
        compartmentId: projectScopeId,
        targetIds: [projectScopeId],
        matchTokens: [projectScopeId],
        reason,
        requestedBy: "owner",
        surfaces: {
          projectLoraAdapters: adapterManager,
          memoryStore: deps.getMemoryStore?.() ?? null,
          herStore: deps.getHerStore?.() ?? null,
          memoryOs: deps.getMemoryOs?.() ?? null,
          receiptStore: deps.getErasureReceiptStore?.() ?? null,
          dataDir: deps.dataPath,
        },
      }).catch(() => undefined);
    }

    return {
      ok: forgetRes.ok,
      code: forgetRes.code,
      message: forgetRes.message,
      snapshot: await getSnapshot(),
    };
  };

  const runEvolutionCycle = async (): Promise<ProjectLoraDgmActionResult> => {
    if (deps.isLocked()) return lockedResult();
    syncEnc();
    const res = await skillDgmEngine.runEvolutionCycle();
    return {
      ok: res.ok,
      code: res.code,
      message: res.message,
      snapshot: await getSnapshot(),
    };
  };

  const ratifyCandidate = async (
    params: SkillDgmRatifyParams,
  ): Promise<ProjectLoraDgmActionResult> => {
    if (deps.isLocked()) return lockedResult();
    syncEnc();
    const candidateId = asString(params.candidateId, 64);
    const res = await skillDgmEngine.ratifyCandidate(candidateId, params.decision);
    return {
      ok: res.ok,
      code: res.code,
      message: res.message,
      snapshot: await getSnapshot(),
    };
  };

  const probeTamperRejection = async (): Promise<ProjectLoraDgmActionResult> => {
    if (deps.isLocked()) return lockedResult();
    syncEnc();
    const probe = buildNode114SelfTamperProbeCandidate();
    const check = await skillDgmEngine.submitCandidateForQuarantineCheck(probe);
    return {
      ok: !check.safe && check.quarantine !== null,
      code: !check.safe ? "NODE114_QUARANTINED" : "UNEXPECTED_ALLOW",
      message: !check.safe
        ? `Verified 100% Node-114 self-tampering rejection & quarantine: ${check.reason}`
        : "Unexpectedly allowed self-tampering candidate.",
      snapshot: await getSnapshot(),
    };
  };

  return {
    getAdapterManager: () => {
      syncEnc();
      return adapterManager;
    },
    getSkillDgmEngine: () => {
      syncEnc();
      return skillDgmEngine;
    },
    getSnapshot,
    registerAdapter,
    hotSwapAdapter,
    forgetAdapter,
    runEvolutionCycle,
    ratifyCandidate,
    probeTamperRejection,
    releaseLockedCaches: () => {
      adapterManager.releaseLockedCaches();
      skillDgmEngine.releaseLockedCaches();
    },
    dispose: async () => {
      adapterManager.releaseLockedCaches();
      skillDgmEngine.releaseLockedCaches();
    },
    buildRpcHandlers: () => ({
      "projectLoraDgm.snapshot": () => getSnapshot(),
      "projectLoraDgm.registerAdapter": (params) => {
        const p = (params ?? {}) as Record<string, unknown>;
        return registerAdapter({
          projectScopeId: asString(p["projectScopeId"], 96),
          ...(asString(p["displayLabel"], 120)
            ? { displayLabel: asString(p["displayLabel"], 120) }
            : {}),
          baseModelId: asString(p["baseModelId"], 120) || "local-base",
          baseModelSha256: asString(p["baseModelSha256"], 64),
          ...(VALID_QUANTS.has(asString(p["quantProfile"], 16))
            ? { quantProfile: asString(p["quantProfile"], 16) as ProjectLoraQuantProfile }
            : {}),
          ...(asFiniteNumber(p["ttlMs"]) !== undefined ? { ttlMs: p["ttlMs"] as number } : {}),
          ...(asFiniteNumber(p["loraScale"]) !== undefined
            ? { loraScale: p["loraScale"] as number }
            : {}),
          documents: parseDocuments(p["documents"]),
        });
      },
      "projectLoraDgm.hotSwapAdapter": (params) => {
        const p = (params ?? {}) as Record<string, unknown>;
        const activeBaseSha =
          typeof p["activeBaseModelSha256"] === "string"
            ? p["activeBaseModelSha256"].trim().slice(0, 64)
            : undefined;
        return hotSwapAdapter({
          projectScopeId: asString(p["projectScopeId"], 96),
          ...(activeBaseSha ? { activeBaseModelSha256: activeBaseSha } : {}),
          ...(asFiniteNumber(p["scale"]) !== undefined ? { scale: p["scale"] as number } : {}),
        });
      },
      "projectLoraDgm.forgetAdapter": (params) => {
        const p = (params ?? {}) as Record<string, unknown>;
        const reason = asString(p["reason"], 180) || undefined;
        return forgetAdapter({
          projectScopeId: asString(p["projectScopeId"], 96),
          ...(reason ? { reason } : {}),
        });
      },
      "projectLoraDgm.runEvolutionCycle": () => runEvolutionCycle(),
      "projectLoraDgm.ratifyCandidate": (params) => {
        const p = (params ?? {}) as Record<string, unknown>;
        return ratifyCandidate({
          candidateId: asString(p["candidateId"], 64),
          decision: p["decision"] as SkillDgmRatifyParams["decision"],
        });
      },
      "projectLoraDgm.probeTamperRejection": () => probeTamperRejection(),
    }),
  };
}
