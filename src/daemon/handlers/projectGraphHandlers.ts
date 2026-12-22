import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { ConfigStore } from "../../core/config.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import {
  executeCryptographicErasure,
  previewCryptographicErasure,
  type ErasureReceiptStore,
} from "../../core/erasureCascade.ts";
import {
  describeScaffoldingForLevel,
  evaluateAntiCollapseTurn,
  MASTERY_LEVELS,
  type MasteryLevel,
} from "../../core/lessonFading.ts";
import type { LessonsStore } from "../../core/lessons.ts";
import type { MemoryStore } from "../../core/memory.ts";
import type { MemoryOsStore } from "../../core/memoryOs.ts";
import {
  createProjectGraphLocalMcpProvider,
  OWNER_PROJECTS_PARTITION,
  ProjectKnowledgeGraphStore,
  type ProjectFactKind,
  type ProjectFactSource,
  type ProjectGraphLocalMcpProvider,
} from "../../core/projectKnowledgeGraph.ts";
import {
  isPathStrictlyInsideRoot,
  validateContainedNonSymlinkPath,
} from "../../core/repoAstGraph.ts";
import type { ProjectLoraAdapterManager } from "../../core/projectLoraAdapters.ts";
import { withoutSecrets } from "../../core/secrets.ts";
import type { HerStore } from "../../core/store.ts";
import type {
  ProjectGraphAstSummary,
  ProjectGraphErasePreviewResponse,
  ProjectGraphEraseResponse,
  ProjectGraphMasteryView,
  ProjectGraphWorkbenchSnapshot,
} from "../../shared/v64ProjectGraphIpc.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/**
 * Daemon controller & RPC handlers for Phase v6.4 Bi-Temporal Project & Codebase Knowledge Graph,
 * RepoGraph AST MCP provider, Contingent Fading-Scaffolding Mastery (L0–L3), and 7-Surface Project Erasure.
 *
 * Strictly lazy (`CLM-60`): zero disk writes on construction or cold boot.
 */

export interface ProjectGraphHandlersDeps {
  readonly config: ConfigStore;
  readonly dataPath: string;
  readonly getEncryptedStore: () => EncryptedStore | null;
  readonly getWorkspaceDir: () => string;
  readonly isLocked: () => boolean;
  readonly getMemoryStore?: () => MemoryStore | null;
  readonly getHerStore?: () => HerStore | null;
  readonly getMemoryOs?: () => MemoryOsStore | null;
  readonly getErasureReceiptStore?: () => ErasureReceiptStore | null;
  readonly getLessons?: () => LessonsStore | null;
  readonly getProjectLoraAdapters?: () => ProjectLoraAdapterManager | null;
}

export interface ProjectGraphController {
  getStoreIfUnlocked(): ProjectKnowledgeGraphStore | null;
  getMcpProvider(): ProjectGraphLocalMcpProvider;
  getSnapshot(projectId?: string): Promise<ProjectGraphWorkbenchSnapshot>;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function strParam(rec: Record<string, unknown>, key: string): string {
  const val = rec[key];
  return typeof val === "string" ? val.trim() : "";
}

function optStrArray(rec: Record<string, unknown>, key: string): string[] | undefined {
  const val = rec[key];
  if (!Array.isArray(val)) return undefined;
  return val.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
}

export function createProjectGraphHandlers(deps: ProjectGraphHandlersDeps): ProjectGraphController {
  let store: ProjectKnowledgeGraphStore | null = null;
  let boundEnc: EncryptedStore | null = null;

  const releaseLockedStoreCache = (): void => {
    if (store) {
      store.clearCache();
      store = null;
    }
    boundEnc = null;
  };

  const getStoreIfUnlocked = (): ProjectKnowledgeGraphStore | null => {
    if (deps.isLocked()) {
      releaseLockedStoreCache();
      return null;
    }
    const enc = deps.getEncryptedStore();
    if (!enc) {
      releaseLockedStoreCache();
      return null;
    }
    if (!store || boundEnc !== enc) {
      releaseLockedStoreCache();
      store = new ProjectKnowledgeGraphStore({ encryptedStore: enc });
      boundEnc = enc;
    }
    return store;
  };

  const requireUnlockedStore = (actionLabel: string): ProjectKnowledgeGraphStore => {
    if (deps.isLocked()) {
      releaseLockedStoreCache();
      throw new Error(
        `Encrypted storage is locked; unlock before ${actionLabel}.`,
      );
    }
    const unlocked = getStoreIfUnlocked();
    if (!unlocked) {
      throw new Error(
        `EncryptedStore is unavailable; unlock before ${actionLabel}.`,
      );
    }
    return unlocked;
  };

  const mcpProvider = createProjectGraphLocalMcpProvider(() => getStoreIfUnlocked());

  const getSnapshot = async (projectId?: string): Promise<ProjectGraphWorkbenchSnapshot> => {
    const locked = deps.isLocked() || deps.getEncryptedStore() === null;
    const handsOff = deps.config.value.handsOff === true;
    const workspaceDir = deps.getWorkspaceDir();
    if (locked) {
      releaseLockedStoreCache();
      return {
        locked: true,
        handsOff,
        workspaceDir,
        partition: OWNER_PROJECTS_PARTITION,
        projects: [],
        activeFacts: [],
        supersededFacts: [],
        resolutionEpisodes: [],
        astSummaries: [],
        masteryRecords: [],
        mcpTools: mcpProvider.listTools(),
      };
    }

    const pg = requireUnlockedStore("reading project knowledge graph");
    const projects = await pg.listProjects();
    const pid = projectId?.trim() || undefined;
    const [activeFacts, allFacts] = await Promise.all([
      pg.queryFacts({
        ...(pid ? { projectId: pid } : {}),
        includeSuperseded: false,
        limit: 300,
      }),
      pg.queryFacts({
        ...(pid ? { projectId: pid } : {}),
        includeSuperseded: true,
        limit: 300,
      }),
    ]);
    const supersededFacts = allFacts.filter((f) => f.supersededBy !== null);
    const resolutionEpisodes = await pg.listResolutionEpisodes({
      ...(pid ? { projectId: pid } : {}),
      includeSuperseded: true,
      limit: 100,
    });

    const astSummaries: ProjectGraphAstSummary[] = [];
    const targetPids = pid ? [pid] : projects.map((p) => p.projectId);
    for (const targetPid of targetPids) {
      const ast = await pg.getProjectAstGraph(targetPid);
      if (!ast) continue;
      astSummaries.push({
        projectId: ast.projectId,
        rootDir: ast.rootDir,
        indexedAt: ast.indexedAt,
        parserBackend: ast.parserBackend,
        fileCount: ast.fileCount,
        symbolCount: ast.symbols.length,
        edgeCount: ast.edges.length,
        rejectedCount: ast.rejectedPaths.length,
      });
    }

    const rawMastery = await pg.listSkillMastery(pid);
    const masteryRecords: ProjectGraphMasteryView[] = rawMastery.map((m) => ({
      ...m,
      scaffolding: describeScaffoldingForLevel(m.level, { repeatedErrors: m.recentErrors }),
    }));

    return {
      locked: false,
      handsOff,
      workspaceDir,
      partition: OWNER_PROJECTS_PARTITION,
      projects,
      activeFacts,
      supersededFacts,
      resolutionEpisodes,
      astSummaries,
      masteryRecords,
      mcpTools: mcpProvider.listTools(),
    };
  };

  const buildRpcHandlers = (): Record<string, DaemonRpcHandler> => ({
    "projectGraph.snapshot": (params) => {
      const pid = strParam(params, "projectId") || undefined;
      return getSnapshot(pid);
    },

    "projectGraph.recordFact": async (params) => {
      try {
        const pg = requireUnlockedStore("recording a project fact");
        const projectId = strParam(params, "projectId");
        const entity = strParam(params, "entity");
        const attribute = strParam(params, "attribute");
        const value = strParam(params, "value");
        const res = await pg.recordFact({
          projectId,
          ...(strParam(params, "projectName") ? { projectName: strParam(params, "projectName") } : {}),
          entity,
          attribute,
          value,
          ...(strParam(params, "summary") ? { summary: strParam(params, "summary") } : {}),
          ...(typeof params["kind"] === "string" ? { kind: params["kind"] as ProjectFactKind } : {}),
          ...(strParam(params, "validFrom") ? { validFrom: strParam(params, "validFrom") } : {}),
          ...(params["validTo"] === null
            ? { validTo: null }
            : strParam(params, "validTo")
              ? { validTo: strParam(params, "validTo") }
              : {}),
          ...(strParam(params, "ingestedAt") ? { ingestedAt: strParam(params, "ingestedAt") } : {}),
          ...(strParam(params, "supersedesId")
            ? { supersedesId: strParam(params, "supersedesId") }
            : {}),
          ...(typeof params["source"] === "string"
            ? { source: params["source"] as ProjectFactSource }
            : {}),
          ...(strParam(params, "branch") ? { branch: strParam(params, "branch") } : {}),
          ...(optStrArray(params, "relatedFiles")
            ? { relatedFiles: optStrArray(params, "relatedFiles") }
            : {}),
          ...(optStrArray(params, "relatedSymbols")
            ? { relatedSymbols: optStrArray(params, "relatedSymbols") }
            : {}),
          ...(optStrArray(params, "tags") ? { tags: optStrArray(params, "tags") } : {}),
        });
        return { ok: true, fact: res.fact, supersededIds: res.supersededIds };
      } catch (err) {
        return { ok: false, error: withoutSecrets(err instanceof Error ? err.message : String(err)) };
      }
    },

    "projectGraph.queryFacts": async (params) => {
      try {
        const pg = requireUnlockedStore("querying project facts");
        const facts = await pg.queryFacts({
          ...(strParam(params, "projectId") ? { projectId: strParam(params, "projectId") } : {}),
          ...(strParam(params, "entity") ? { entity: strParam(params, "entity") } : {}),
          ...(strParam(params, "attribute") ? { attribute: strParam(params, "attribute") } : {}),
          ...(strParam(params, "query") ? { query: strParam(params, "query") } : {}),
          ...(typeof params["asOfValid"] === "string" || typeof params["asOfValid"] === "number"
            ? { asOfValid: params["asOfValid"] }
            : {}),
          ...(typeof params["asOfIngested"] === "string" ||
          typeof params["asOfIngested"] === "number"
            ? { asOfIngested: params["asOfIngested"] }
            : {}),
          ...(params["includeSuperseded"] === true ? { includeSuperseded: true } : {}),
          ...(typeof params["limit"] === "number" ? { limit: params["limit"] } : {}),
        });
        return { ok: true, facts };
      } catch (err) {
        return {
          ok: false,
          facts: [],
          error: withoutSecrets(err instanceof Error ? err.message : String(err)),
        };
      }
    },

    "projectGraph.indexWorkspace": async (params) => {
      try {
        const pg = requireUnlockedStore("indexing workspace AST");
        const projectId = strParam(params, "projectId");
        if (!projectId) return { ok: false, error: 'Missing required "projectId".' };
        const workspaceRoot = resolve(deps.getWorkspaceDir());
        const canonicalWorkspace = await realpath(workspaceRoot);
        const requestedSub = strParam(params, "rootDir");
        let targetRoot = canonicalWorkspace;
        if (requestedSub) {
          const requestedLexical = resolve(canonicalWorkspace, requestedSub);
          if (!isPathStrictlyInsideRoot(requestedLexical, canonicalWorkspace)) {
            return {
              ok: false,
              error: "Refused indexing directory outside the active workspace root.",
            };
          }
          const validated = await validateContainedNonSymlinkPath(
            canonicalWorkspace,
            requestedLexical,
          );
          if (!validated.ok) {
            return {
              ok: false,
              error: `Refused indexing directory (${validated.reason}).`,
            };
          }
          targetRoot = validated.absPath;
        }
        const snap = await pg.indexProjectWorkspace({
          projectId,
          ...(strParam(params, "projectName") ? { projectName: strParam(params, "projectName") } : {}),
          rootDir: targetRoot,
          ...(typeof params["maxFiles"] === "number" ? { maxFiles: params["maxFiles"] } : {}),
        });
        const summary: ProjectGraphAstSummary = {
          projectId: snap.projectId,
          rootDir: snap.rootDir,
          indexedAt: snap.indexedAt,
          parserBackend: snap.parserBackend,
          fileCount: snap.fileCount,
          symbolCount: snap.symbols.length,
          edgeCount: snap.edges.length,
          rejectedCount: snap.rejectedPaths.length,
        };
        return { ok: true, summary, rejectedCount: snap.rejectedPaths.length };
      } catch (err) {
        return { ok: false, error: withoutSecrets(err instanceof Error ? err.message : String(err)) };
      }
    },

    "projectGraph.querySymbols": async (params) => {
      try {
        const pg = requireUnlockedStore("querying AST symbol graph");
        const projectId = strParam(params, "projectId");
        if (!projectId) return { ok: false, error: 'Missing required "projectId".' };
        const direction =
          params["direction"] === "callers" ||
          params["direction"] === "callees" ||
          params["direction"] === "both"
            ? params["direction"]
            : "both";
        const result = await pg.queryProjectSymbols(projectId, {
          ...(strParam(params, "symbolName") ? { symbolName: strParam(params, "symbolName") } : {}),
          ...(strParam(params, "file") ? { file: strParam(params, "file") } : {}),
          direction,
          ...(typeof params["depth"] === "number" ? { depth: params["depth"] } : {}),
          ...(typeof params["limit"] === "number" ? { limit: params["limit"] } : {}),
        });
        if (!result) {
          return { ok: false, error: `No indexed AST graph found for project "${projectId}".` };
        }
        return { ok: true, result };
      } catch (err) {
        return { ok: false, error: withoutSecrets(err instanceof Error ? err.message : String(err)) };
      }
    },

    "projectGraph.recordEpisode": async (params) => {
      try {
        const pg = requireUnlockedStore("recording a resolution episode");
        const episode = await pg.recordResolutionEpisode({
          projectId: strParam(params, "projectId"),
          ...(strParam(params, "projectName") ? { projectName: strParam(params, "projectName") } : {}),
          ...(strParam(params, "branch") ? { branch: strParam(params, "branch") } : {}),
          ...(strParam(params, "targetName") ? { targetName: strParam(params, "targetName") } : {}),
          ...(strParam(params, "errorCode") ? { errorCode: strParam(params, "errorCode") } : {}),
          errorSignature: strParam(params, "errorSignature"),
          summary: strParam(params, "summary") || strParam(params, "errorSignature"),
          fixSummary: strParam(params, "fixSummary"),
          ...(optStrArray(params, "fixSteps") ? { fixSteps: optStrArray(params, "fixSteps") } : {}),
          ...(strParam(params, "workflowId") ? { workflowId: strParam(params, "workflowId") } : {}),
          ...(strParam(params, "occurredAt") ? { occurredAt: strParam(params, "occurredAt") } : {}),
          ...(strParam(params, "resolvedAt") ? { resolvedAt: strParam(params, "resolvedAt") } : {}),
          ...(typeof params["source"] === "string"
            ? { source: params["source"] as ProjectFactSource }
            : {}),
        });
        return { ok: true, episode };
      } catch (err) {
        return { ok: false, error: withoutSecrets(err instanceof Error ? err.message : String(err)) };
      }
    },

    "projectGraph.matchFailure": async (params) => {
      try {
        const pg = requireUnlockedStore("matching recurring failures");
        const offer = await pg.matchRecurringFailure({
          projectId: strParam(params, "projectId"),
          ...(strParam(params, "errorCode") ? { errorCode: strParam(params, "errorCode") } : {}),
          ...(strParam(params, "errorText") ? { errorText: strParam(params, "errorText") } : {}),
          ...(strParam(params, "branch") ? { branch: strParam(params, "branch") } : {}),
          ...(strParam(params, "targetName") ? { targetName: strParam(params, "targetName") } : {}),
          recordRecurrence: params["recordRecurrence"] === true,
        });
        return { ok: true, offer };
      } catch (err) {
        return { ok: false, error: withoutSecrets(err instanceof Error ? err.message : String(err)) };
      }
    },

    "projectGraph.setMastery": async (params) => {
      try {
        const pg = requireUnlockedStore("updating mastery state");
        const skillId = strParam(params, "skillId");
        const projectId = strParam(params, "projectId") || undefined;
        const level = strParam(params, "level") as MasteryLevel;
        if (!skillId || !MASTERY_LEVELS.includes(level)) {
          return { ok: false, error: "Requires valid skillId and level (L0 | L1 | L2 | L3)." };
        }
        const existing = (await pg.listSkillMastery(projectId)).find((m) => m.skillId === skillId);
        const rec = existing
          ? await pg.setSkillMasteryLevel(skillId, level, projectId)
          : await pg.upsertSkillMastery({
              skillId,
              skillName: strParam(params, "skillName") || skillId,
              projectId,
              level,
            });
        const lessons = deps.getLessons?.();
        if (lessons) {
          await lessons.upsertMastery({
            skillId,
            skillName: rec?.skillName ?? strParam(params, "skillName") ?? skillId,
            projectId,
            level,
          });
        }
        if (!rec) return { ok: false, error: `Mastery skill "${skillId}" not found.` };
        return {
          ok: true,
          record: {
            ...rec,
            scaffolding: describeScaffoldingForLevel(rec.level, { repeatedErrors: rec.recentErrors }),
          },
        };
      } catch (err) {
        return { ok: false, error: withoutSecrets(err instanceof Error ? err.message : String(err)) };
      }
    },

    "projectGraph.resetMastery": async (params) => {
      try {
        const pg = requireUnlockedStore("resetting mastery state");
        const skillId = strParam(params, "skillId");
        const projectId = strParam(params, "projectId") || undefined;
        if (!skillId) return { ok: false, error: 'Missing required "skillId".' };
        const rec = await pg.resetSkillMasteryState(skillId, projectId);
        const lessons = deps.getLessons?.();
        if (lessons) {
          await lessons.resetMastery(skillId, projectId);
        }
        if (!rec) return { ok: false, error: `Mastery skill "${skillId}" not found.` };
        return {
          ok: true,
          record: {
            ...rec,
            scaffolding: describeScaffoldingForLevel(rec.level, { repeatedErrors: rec.recentErrors }),
          },
        };
      } catch (err) {
        return { ok: false, error: withoutSecrets(err instanceof Error ? err.message : String(err)) };
      }
    },

    "projectGraph.setShowFullSolution": async (params) => {
      try {
        const pg = requireUnlockedStore("toggling Show full solution opt-in");
        const skillId = strParam(params, "skillId");
        const projectId = strParam(params, "projectId") || undefined;
        const enabled = params["enabled"] === true;
        if (!skillId) return { ok: false, error: 'Missing required "skillId".' };
        const existing = (await pg.listSkillMastery(projectId)).find((m) => m.skillId === skillId);
        const rec = existing
          ? await pg.setShowFullSolutionOptIn(skillId, enabled, projectId)
          : await pg.upsertSkillMastery({
              skillId,
              skillName: skillId,
              projectId,
              level: "L0",
              showFullSolutionOptIn: enabled,
            });
        const lessons = deps.getLessons?.();
        if (lessons) {
          const cur = lessons.getMastery(skillId, projectId);
          if (cur) await lessons.setShowFullSolutionOptIn(skillId, enabled, projectId);
          else {
            await lessons.upsertMastery({
              skillId,
              skillName: rec?.skillName ?? skillId,
              projectId,
              level: rec?.level ?? "L0",
              showFullSolutionOptIn: enabled,
            });
          }
        }
        if (!rec) return { ok: false, error: `Mastery skill "${skillId}" not found.` };
        return {
          ok: true,
          record: {
            ...rec,
            scaffolding: describeScaffoldingForLevel(rec.level, { repeatedErrors: rec.recentErrors }),
          },
        };
      } catch (err) {
        return { ok: false, error: withoutSecrets(err instanceof Error ? err.message : String(err)) };
      }
    },

    "projectGraph.evaluatePracticeTurn": async (params) => {
      try {
        const pg = requireUnlockedStore("evaluating Practice Mode scaffolding turn");
        const skillId = strParam(params, "skillId");
        const projectId = strParam(params, "projectId") || undefined;
        const rec = (await pg.listSkillMastery(projectId)).find((m) => m.skillId === skillId);
        const decision = evaluateAntiCollapseTurn({
          practiceModeActive: true,
          userUtterance: strParam(params, "userUtterance"),
          masteryLevel: rec?.level ?? "L1",
          currentHintRung:
            typeof params["currentHintRung"] === "number" ? params["currentHintRung"] : 0,
          showFullSolutionEnabled: rec?.showFullSolutionOptIn === true,
          stepTitle: strParam(params, "stepTitle") || skillId || "Practice Step",
          stepDiagnosticQuestion: strParam(params, "stepDiagnosticQuestion") || undefined,
          stepTargetedClue: strParam(params, "stepTargetedClue") || undefined,
          stepHighlightLabel: strParam(params, "stepHighlightLabel") || undefined,
          stepFullSolution: strParam(params, "stepFullSolution") || "Run the verified fix steps.",
        });
        return { ok: true, decision };
      } catch (err) {
        return { ok: false, error: withoutSecrets(err instanceof Error ? err.message : String(err)) };
      }
    },

    "projectGraph.previewEraseProject": async (params): Promise<ProjectGraphErasePreviewResponse> => {
      const projectId = strParam(params, "projectId");
      if (!projectId) {
        return { ok: false, projectId: "", error: 'Missing required "projectId".' };
      }
      try {
        const pg = requireUnlockedStore("previewing project erasure");
        const preview = await previewCryptographicErasure({
          projectId,
          compartmentId: projectId,
          targetIds: [],
          matchTokens: [],
          surfaces: {
            projectKnowledgeGraph: pg,
            memoryStore: deps.getMemoryStore?.() ?? null,
            herStore: deps.getHerStore?.() ?? null,
            memoryOs: deps.getMemoryOs?.() ?? null,
            dataDir: deps.dataPath,
          },
        });
        return { ok: true, projectId, preview };
      } catch (err) {
        return {
          ok: false,
          projectId,
          error: withoutSecrets(err instanceof Error ? err.message : String(err)),
        };
      }
    },

    "projectGraph.eraseProject": async (params): Promise<ProjectGraphEraseResponse> => {
      const projectId = strParam(params, "projectId");
      if (!projectId) {
        return { ok: false, projectId: "", residualRows: 0, error: 'Missing required "projectId".' };
      }
      try {
        const pg = requireUnlockedStore("erasing project across all 7 surfaces");
        const reason =
          strParam(params, "reason") || `Owner 7-surface erasure of project ${projectId}`;
        const cascadeRes = await executeCryptographicErasure({
          projectId,
          compartmentId: projectId,
          targetIds: [],
          matchTokens: [],
          reason,
          requestedBy: "owner",
          surfaces: {
            projectKnowledgeGraph: pg,
            lessonsStore: deps.getLessons?.() ?? null,
            projectLoraAdapters: deps.getProjectLoraAdapters?.() ?? null,
            memoryStore: deps.getMemoryStore?.() ?? null,
            herStore: deps.getHerStore?.() ?? null,
            memoryOs: deps.getMemoryOs?.() ?? null,
            receiptStore: deps.getErasureReceiptStore?.() ?? null,
            dataDir: deps.dataPath,
          },
        });
        const residualRows = cascadeRes.receipt.surfaces.projectKnowledgeGraph?.residualRows ?? 0;
        return {
          ok: residualRows === 0,
          projectId,
          residualRows,
          receipt: cascadeRes.receipt,
        };
      } catch (err) {
        return {
          ok: false,
          projectId,
          residualRows: -1,
          error: withoutSecrets(err instanceof Error ? err.message : String(err)),
        };
      }
    },

    "projectGraph.mcpCall": async (params) => {
      const toolName = strParam(params, "toolName");
      const args = isPlainRecord(params["args"]) ? params["args"] : {};
      return mcpProvider.callTool(toolName, args);
    },
  });

  return {
    getStoreIfUnlocked,
    getMcpProvider: () => mcpProvider,
    getSnapshot,
    buildRpcHandlers,
  };
}
