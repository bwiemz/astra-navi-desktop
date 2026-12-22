import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { EpisodeRecord } from "./episodic.ts";
import { MASTERY_LEVELS, type MasteryLevel, type SkillMasteryRecord } from "./lessonFading.ts";
import {
  applyRecordResolutionEpisode,
  buildEpisodicEpisodeInput,
  buildStoryOfferEpisodeInput,
  buildTheseTwoMarksEpisodeInput,
  buildUnrealBuildWatchEpisodeInput,
  buildWorkflowSpecEpisodeInput,
  filterResolutionEpisodes,
  matchRecurringFailureInState,
} from "./projectKnowledgeGraph/episodes.ts";
import { applyRecordFact, executeQueryFacts } from "./projectKnowledgeGraph/facts.ts";
import { cleanText, formatRelativePastTime } from "./projectKnowledgeGraph/helpers.ts";
import {
  dispatchProjectGraphMcpCall,
  LOCAL_MCP_TOOL_DESCRIPTORS,
  PROJECT_GRAPH_MCP_SERVER_ID,
  PROJECT_GRAPH_MCP_TOOL_NAMES,
} from "./projectKnowledgeGraph/localMcp.ts";
import {
  applyPurgeProject,
  applyRecordSkillSessionOutcome,
  applyResetSkillMasteryState,
  applySetShowFullSolutionOptIn,
  applySetSkillMasteryLevel,
  applyUpsertSkillMastery,
} from "./projectKnowledgeGraph/masteryAndPurge.ts";
import {
  emptyProjectGraphState,
  ensureProjectMetaEntry,
  FORBIDDEN_PROJECT_KEYS,
  PROJECT_FACT_KINDS,
  PROJECT_FACT_SOURCES,
  ProjectKnowledgeGraphStateSchema,
  RepoAstGraphSnapshotSchema,
} from "./projectKnowledgeGraph/schemas.ts";
import type {
  LocalMcpToolDescriptor,
  MarkAnchorRef,
  MatchRecurringFailureInput,
  ProjectFactKind,
  ProjectFactNode,
  ProjectFactQueryInput,
  ProjectFactSource,
  ProjectGraphLocalMcpProvider,
  ProjectGraphMcpToolName,
  ProjectGraphPurgeResult,
  ProjectKnowledgeGraphState,
  ProjectKnowledgeGraphStoreOptions,
  ProjectMeta,
  RecordProjectFactInput,
  RecordResolutionEpisodeInput,
  RecurringFailureResolutionOffer,
  ResolutionEpisode,
} from "./projectKnowledgeGraph/types.ts";
import {
  indexWorkspaceAst,
  queryRepoAstGraph,
  type IndexWorkspaceAstOptions,
  type RepoAstGraphSnapshot,
  type RepoSymbolQueryInput,
  type RepoSymbolQueryResult,
} from "./repoAstGraph.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";
import type { StoryDraft } from "./storiesStore.ts";
import type { Mark } from "./theseTwo/types.ts";
import type { UnrealRedBuildDiagnosis } from "./unrealBuildWatch.ts";
import type { WorkflowSpec } from "./workflowRecorder.ts";
import type { WorkflowExecutionResult, WorkflowRunner } from "./workflowRunner.ts";

export {
  formatRelativePastTime,
  PROJECT_FACT_KINDS,
  PROJECT_FACT_SOURCES,
  PROJECT_GRAPH_MCP_SERVER_ID,
  PROJECT_GRAPH_MCP_TOOL_NAMES,
  type LocalMcpToolDescriptor,
  type MarkAnchorRef,
  type MatchRecurringFailureInput,
  type ProjectFactKind,
  type ProjectFactNode,
  type ProjectFactQueryInput,
  type ProjectFactSource,
  type ProjectGraphLocalMcpProvider,
  type ProjectGraphMcpToolName,
  type ProjectGraphPurgeResult,
  type ProjectKnowledgeGraphStoreOptions,
  type ProjectMeta,
  type RecordProjectFactInput,
  type RecordResolutionEpisodeInput,
  type RecurringFailureResolutionOffer,
  type ResolutionEpisode,
};

/**
 * Phase v6.4 Track 1 — Bi-Temporal Project & Codebase Knowledge Graph (`Graphiti` + `RepoGraph` AST).
 *
 * Lives strictly inside the cryptographically isolated `owner_projects` compartment and
 * persists lazily in `project-knowledge-graph.enc` (CLM-60 zero cold-boot writes).
 *
 * Features:
 * 1. Bi-Temporal Facts (`arXiv:2501.13956`): tracks BOTH valid time (`validFrom`, `validTo`)
 *    AND ingestion/provenance time (`ingestedAt`, `source`, `supersededBy`, `projectId`) so
 *    superseded decisions or fixed bugs invalidate cleanly without stale contradictions
 *    while preserving full temporal history and point-in-time time-travel queries.
 * 2. RepoGraph AST Symbol Cache (`arXiv:2410.14684`): indexes workspace TS/JS (real compiler AST),
 *    C++/UE5, Rust, and Python symbols + call/import/inheritance edges with strict containment.
 * 3. Resolution Episodes: stitches `storyOffers.ts`, `src/core/theseTwo/*`, `unrealBuildWatch.ts`,
 *    `episodic.ts`, and `workflowRecorder.ts` so recurring build/linker/asset failures (e.g.
 *    `LNK2019`) surface verified past fixes with provenance + guided practice OR zero-LLM replay.
 * 4. Per-Skill Mastery State (`L0`–`L3`) + explicit "Show full solution" opt-in toggle.
 * 5. Local MCP-compatible tool provider (`project_graph_query`, `repo_symbol_graph`,
 *    `project_resolution_episodes`).
 * 6. Full 7-surface project erasure (`purgeProject`) guaranteeing `0` residual rows.
 */

/** Sealed filename inside `dataDir` (registered in `zpDataDir.ts` & `profileBackup.ts`). */
export const PROJECT_KNOWLEDGE_GRAPH_SEALED_FILE = "project-knowledge-graph.enc" as const;

export const OWNER_PROJECTS_PARTITION = "owner_projects" as const;

const STRICT_ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2}))?$/i;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

/**
 * Strictly validates an ISO-8601 date (`YYYY-MM-DD`) or UTC/offset datetime
 * (`YYYY-MM-DDTHH:mm:ss(.sss)?(Z|±HH:MM)`), rejecting calendar rollovers (e.g. Feb 30) and `NaN`.
 */
export function parseStrictIsoTimestamp(
  raw: string,
  fieldName: string,
): { readonly iso: string; readonly ms: number } {
  if (typeof raw !== "string") {
    throw new Error(`Invalid ${fieldName}: expected ISO-8601 timestamp string.`);
  }
  const trimmed = raw.trim();
  const m = STRICT_ISO_TIMESTAMP_RE.exec(trimmed);
  if (!m) {
    throw new Error(
      `Invalid ${fieldName} "${trimmed.slice(0, 64)}": expected strict ISO-8601 timestamp.`,
    );
  }
  const year = Number.parseInt(m[1] ?? "", 10);
  const month = Number.parseInt(m[2] ?? "", 10);
  const day = Number.parseInt(m[3] ?? "", 10);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw new Error(`Invalid calendar date in ${fieldName} "${trimmed.slice(0, 64)}".`);
  }
  if (m[4] !== undefined) {
    const hour = Number.parseInt(m[4], 10);
    const minute = Number.parseInt(m[5] ?? "", 10);
    const second = m[6] !== undefined ? Number.parseInt(m[6], 10) : 0;
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
      throw new Error(`Invalid time-of-day in ${fieldName} "${trimmed.slice(0, 64)}".`);
    }
    const tz = m[8] ?? "";
    if (tz !== "Z" && tz !== "z") {
      const tzH = Number.parseInt(tz.slice(1, 3), 10);
      const tzM = Number.parseInt(tz.slice(4, 6), 10);
      if (tzH > 23 || tzM > 59) {
        throw new Error(`Invalid timezone offset in ${fieldName} "${trimmed.slice(0, 64)}".`);
      }
    }
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new Error(`Unparseable ${fieldName} "${trimmed.slice(0, 64)}".`);
  }
  return { iso: trimmed, ms };
}

/**
 * Bi-Temporal Project & Codebase Knowledge Graph Store (`owner_projects` compartment),
 * persisted lazily in `project-knowledge-graph.enc`.
 */
export class ProjectKnowledgeGraphStore {
  private readonly enc: EncryptedStore | null;
  private readonly doc: SealedDocument | null;
  private readonly plainFilePath: string | null;
  private readonly nowMs: () => number;
  private state: ProjectKnowledgeGraphState | null = null;
  private opQueue: Promise<void> = Promise.resolve();

  constructor(options: ProjectKnowledgeGraphStoreOptions = {}) {
    this.enc = options.encryptedStore ?? null;
    this.nowMs = options.nowMs ?? Date.now;
    if (this.enc) {
      this.plainFilePath = join(this.enc.dataDir, "project-knowledge-graph.json");
      this.doc = new SealedDocument(
        this.plainFilePath,
        this.enc,
        PROJECT_KNOWLEDGE_GRAPH_SEALED_FILE,
      );
    } else {
      this.plainFilePath = options.plainFilePath ?? null;
      this.doc = null;
    }
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opQueue.then(fn);
    this.opQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async loadInternal(): Promise<ProjectKnowledgeGraphState> {
    if (this.state) return this.state;
    const nowIso = new Date(this.nowMs()).toISOString();

    if (this.enc) {
      try {
        const raw = await this.enc.readEncrypted(PROJECT_KNOWLEDGE_GRAPH_SEALED_FILE);
        const parsed = ProjectKnowledgeGraphStateSchema.safeParse(JSON.parse(raw.toString("utf8")));
        if (!parsed.success) {
          throw new Error(
            `Invalid schema in ${PROJECT_KNOWLEDGE_GRAPH_SEALED_FILE}: ${parsed.error.message}`,
          );
        }
        this.state = parsed.data;
        return this.state;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          this.state = emptyProjectGraphState(nowIso);
          return this.state;
        }
        throw new Error(
          `Failed to unseal ${PROJECT_KNOWLEDGE_GRAPH_SEALED_FILE} (fail-closed): ${withoutSecrets(
            err instanceof Error ? err.message : String(err),
          )}`,
          { cause: err },
        );
      }
    }

    if (this.plainFilePath) {
      try {
        const text = await readFile(this.plainFilePath, "utf8");
        const parsed = ProjectKnowledgeGraphStateSchema.safeParse(JSON.parse(text));
        if (!parsed.success) {
          throw new Error(`Invalid schema in project knowledge graph file: ${parsed.error.message}`);
        }
        this.state = parsed.data;
        return this.state;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          this.state = emptyProjectGraphState(nowIso);
          return this.state;
        }
        throw err;
      }
    }

    this.state = emptyProjectGraphState(nowIso);
    return this.state;
  }

  private async persistInternal(state: ProjectKnowledgeGraphState): Promise<void> {
    state.updatedAt = new Date(this.nowMs()).toISOString();
    const serialized = `${JSON.stringify(state, null, 2)}\n`;
    if (this.doc) {
      await this.doc.write(serialized);
    } else if (this.plainFilePath) {
      await writeFileDurably(this.plainFilePath, serialized);
    }
  }

  private static assertSafeProjectId(rawProjectId: string): string {
    const clean = cleanText(rawProjectId, 128);
    if (!clean || FORBIDDEN_PROJECT_KEYS.has(clean)) {
      throw new Error(`Invalid or reserved projectId "${rawProjectId.slice(0, 64)}".`);
    }
    return clean;
  }

  /** Drops decrypted in-memory state immediately (called on vault lock transitions). */
  clearCache(): void {
    this.state = null;
  }

  /** Explicitly loads existing sealed graph state from disk (never creates files on cold boot). */
  async load(): Promise<void> {
    await this.runSerialized(async () => {
      await this.loadInternal();
    });
  }

  /** Lists all tracked projects inside `owner_projects`. */
  async listProjects(): Promise<ProjectMeta[]> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      return Object.values(state.projects)
        .map((p) => ({ ...p }))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    });
  }

  /**
   * Records a bi-temporal project fact (`validFrom`/`validTo` + `ingestedAt`/`source`/`supersededBy`)
   * transactionally:
   * - Validates all fields, strict ISO-8601 timestamps (`validTo > validFrom`), `supersedesId`,
   *   and `ProjectFactNodeSchema` BEFORE staging any mutations.
   * - Maintains non-overlapping chronological half-open intervals `[validFrom, validTo)` per
   *   `(projectId, entity, attribute)` slot so future-dated facts never prematurely supersede
   *   currently active facts and historical backfills never displace newer current facts.
   * - Applies all interval mutations onto a staged clone and commits `this.state` ONLY AFTER
   *   `persistInternal(stagedState)` succeeds (zero in-memory or on-disk corruption on error).
   */
  async recordFact(input: RecordProjectFactInput): Promise<{
    fact: ProjectFactNode;
    supersededIds: string[];
  }> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const { stagedState, fact, supersededIds } = applyRecordFact(state, input, {
        nowMs: this.nowMs(),
        parseStrictIso: parseStrictIsoTimestamp,
      });
      await this.persistInternal(stagedState);
      this.state = stagedState;
      return { fact: structuredClone(fact), supersededIds };
    });
  }

  /**
   * Queries bi-temporal facts with exact point-in-time `(asOfValid, asOfIngested)` half-open
   * `[validFrom, validTo)` chronology (defaulting `asOfValid` to `nowMs()` so future-dated facts
   * never appear active prematurely and superseded/backfilled history never contradicts current facts).
   */
  async queryFacts(query: ProjectFactQueryInput = {}): Promise<ProjectFactNode[]> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      return executeQueryFacts(state, query, {
        nowMs: this.nowMs(),
        parseStrictIso: parseStrictIsoTimestamp,
      });
    });
  }

  /**
   * Indexes a workspace directory via `indexWorkspaceAst` (RepoGraph AST) and caches it
   * inside `project-knowledge-graph.enc` under `projectId`.
   */
  async indexProjectWorkspace(
    options: Omit<IndexWorkspaceAstOptions, "nowIso"> & { projectName?: string },
  ): Promise<RepoAstGraphSnapshot> {
    const safeProjectId = ProjectKnowledgeGraphStore.assertSafeProjectId(options.projectId);
    const snapshot = await indexWorkspaceAst({
      ...options,
      projectId: safeProjectId,
      nowIso: new Date(this.nowMs()).toISOString(),
    });
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      ensureProjectMetaEntry(state, safeProjectId, this.nowMs(), {
        name: options.projectName ?? basename(snapshot.rootDir),
        rootDir: snapshot.rootDir,
      });
      state.astGraphs[safeProjectId] = RepoAstGraphSnapshotSchema.parse(snapshot);
      await this.persistInternal(state);
      return structuredClone(snapshot);
    });
  }

  /** Returns the cached RepoGraph AST snapshot for a project, or `null` if not indexed yet. */
  async getProjectAstGraph(projectId: string): Promise<RepoAstGraphSnapshot | null> {
    const safeId = cleanText(projectId, 128);
    if (!safeId || FORBIDDEN_PROJECT_KEYS.has(safeId)) {
      return null;
    }
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const snap = Object.hasOwn(state.astGraphs, safeId) ? state.astGraphs[safeId] : undefined;
      return snap ? structuredClone(snap) : null;
    });
  }

  /** Queries the cached RepoGraph AST symbol graph (callers/callees/definitions/imports). */
  async queryProjectSymbols(
    projectId: string,
    query: RepoSymbolQueryInput = {},
  ): Promise<RepoSymbolQueryResult | null> {
    const snap = await this.getProjectAstGraph(projectId);
    if (!snap) return null;
    return queryRepoAstGraph(snap, query);
  }

  // ─── Resolution Episodes (Build Watch + Stories + These Two + Episodic + Workflows) ──

  async recordResolutionEpisode(input: RecordResolutionEpisodeInput): Promise<ResolutionEpisode> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const episode = applyRecordResolutionEpisode(state, input, this.nowMs());
      await this.persistInternal(state);
      return structuredClone(episode);
    });
  }

  /** Stitches a `StoryDraft` (from `storyOffers.ts`) into a persistent Resolution Episode. */
  async ingestFromStoryOffer(
    projectId: string,
    draft: StoryDraft,
    resolution: { fixSummary: string; fixSteps?: readonly string[]; workflowId?: string; storyId?: string },
  ): Promise<ResolutionEpisode> {
    return this.recordResolutionEpisode(buildStoryOfferEpisodeInput(projectId, draft, resolution));
  }

  /** Stitches an `UnrealRedBuildDiagnosis` (from `unrealBuildWatch.ts`) + verified fix into a Resolution Episode. */
  async ingestFromUnrealBuildWatch(
    projectId: string,
    diagnosis: UnrealRedBuildDiagnosis,
    resolution: {
      fixSummary: string;
      fixSteps?: readonly string[];
      workflowId?: string;
      occurredAt?: string;
      resolvedAt?: string;
    },
  ): Promise<ResolutionEpisode> {
    return this.recordResolutionEpisode(
      buildUnrealBuildWatchEpisodeInput(projectId, diagnosis, resolution),
    );
  }

  /** Stitches `src/core/theseTwo/*` Marks (`FileAnchor` / `LogAnchor`) into a Resolution Episode. */
  async ingestFromTheseTwoMarks(
    projectId: string,
    marks: readonly Mark[],
    resolution: {
      projectName?: string;
      errorCode?: string | null;
      summary: string;
      fixSummary: string;
      fixSteps?: readonly string[];
      workflowId?: string | null;
      branch?: string | null;
    },
  ): Promise<ResolutionEpisode> {
    return this.recordResolutionEpisode(
      buildTheseTwoMarksEpisodeInput(projectId, marks, resolution),
    );
  }

  /** Stitches an `EpisodeRecord` (from `episodic.ts`) into a Resolution Episode. */
  async ingestFromEpisodic(
    projectId: string,
    episode: Pick<EpisodeRecord, "id" | "at" | "summary" | "activeApp" | "context">,
    resolution: {
      projectName?: string;
      errorCode?: string | null;
      fixSummary: string;
      fixSteps?: readonly string[];
      branch?: string | null;
      workflowId?: string | null;
    },
  ): Promise<ResolutionEpisode> {
    return this.recordResolutionEpisode(buildEpisodicEpisodeInput(projectId, episode, resolution));
  }

  /** Stitches a verified `WorkflowSpec` (from `workflowRecorder.ts`) into a Resolution Episode for zero-LLM replay. */
  async ingestFromWorkflowSpec(
    projectId: string,
    spec: WorkflowSpec,
    context: {
      projectName?: string;
      errorCode?: string | null;
      errorSignature: string;
      branch?: string | null;
      fixSummary?: string;
    },
  ): Promise<ResolutionEpisode> {
    return this.recordResolutionEpisode(buildWorkflowSpecEpisodeInput(projectId, spec, context));
  }

  async listResolutionEpisodes(options?: {
    projectId?: string;
    includeSuperseded?: boolean;
    limit?: number;
  }): Promise<ResolutionEpisode[]> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      return filterResolutionEpisodes(state, options);
    });
  }

  /**
   * Matches a recurring build/linker/asset failure (e.g. `LNK2019` on a project branch)
   * against verified past Resolution Episodes and builds a provenance-grounded offer
   * letting the user pick guided practice OR deterministic zero-LLM replay.
   */
  async matchRecurringFailure(
    input: MatchRecurringFailureInput,
  ): Promise<RecurringFailureResolutionOffer> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const { offer, mutated } = matchRecurringFailureInState(state, input, this.nowMs());
      if (mutated) {
        await this.persistInternal(state);
      }
      return offer;
    });
  }

  /**
   * Executes a deterministic zero-LLM dry-run replay of a Resolution Episode's linked workflow
   * via `WorkflowRunner` (`dryRun: true, noRepair: true`, guaranteed `llmCalls === 0`).
   */
  async replayResolutionEpisodeDryRun(
    episode: ResolutionEpisode,
    runner: Pick<WorkflowRunner, "execute">,
    params: Record<string, unknown> = {},
  ): Promise<WorkflowExecutionResult> {
    if (!episode.workflowId) {
      throw new Error(
        `Resolution episode "${episode.id}" has no attached workflowId for deterministic replay.`,
      );
    }
    return runner.execute(episode.workflowId, params, {
      dryRun: true,
      noRepair: true,
    });
  }

  // ─── Per-Skill Mastery State (L0–L3) & Explicit "Show full solution" Toggle ──

  async listSkillMastery(projectId?: string): Promise<SkillMasteryRecord[]> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      return state.masteryRecords
        .filter((m) => !projectId || m.projectId === projectId)
        .map((m) => ({ ...m }))
        .sort((a, b) => a.skillName.localeCompare(b.skillName));
    });
  }

  async upsertSkillMastery(input: {
    skillId: string;
    skillName: string;
    projectId?: string;
    level?: MasteryLevel;
    showFullSolutionOptIn?: boolean;
  }): Promise<SkillMasteryRecord> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const record = applyUpsertSkillMastery(state, input, this.nowMs());
      await this.persistInternal(state);
      return record;
    });
  }

  async recordSkillSessionOutcome(input: {
    skillId: string;
    skillName?: string;
    projectId?: string;
    succeeded: boolean;
    helpEscalated?: boolean;
    shownFullSolution?: boolean;
    errorCount?: number;
  }): Promise<SkillMasteryRecord> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const updated = applyRecordSkillSessionOutcome(state, input, this.nowMs());
      await this.persistInternal(state);
      return updated;
    });
  }

  async setSkillMasteryLevel(
    skillId: string,
    level: MasteryLevel,
    projectId?: string,
  ): Promise<SkillMasteryRecord | null> {
    if (!MASTERY_LEVELS.includes(level)) {
      throw new Error(`Invalid MasteryLevel "${level}". Expected L0, L1, L2, or L3.`);
    }
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const updated = applySetSkillMasteryLevel(state, skillId, level, this.nowMs(), projectId);
      if (!updated) return null;
      await this.persistInternal(state);
      return updated;
    });
  }

  async resetSkillMasteryState(
    skillId: string,
    projectId?: string,
  ): Promise<SkillMasteryRecord | null> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const updated = applyResetSkillMasteryState(state, skillId, this.nowMs(), projectId);
      if (!updated) return null;
      await this.persistInternal(state);
      return updated;
    });
  }

  async setShowFullSolutionOptIn(
    skillId: string,
    enabled: boolean,
    projectId?: string,
  ): Promise<SkillMasteryRecord | null> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const updated = applySetShowFullSolutionOptIn(
        state,
        skillId,
        enabled,
        this.nowMs(),
        projectId,
      );
      if (!updated) return null;
      await this.persistInternal(state);
      return updated;
    });
  }

  // ─── Full Project Erasure (Wired into 7-Surface Erasure Cascade) ─────────────

  /**
   * Purges 100% of a project's bi-temporal facts, AST symbol cache, Resolution Episodes,
   * Mastery records, and project metadata, returning verified `0` residual rows.
   */
  async purgeProject(
    projectId: string,
    options?: { matchTokens?: readonly string[] },
  ): Promise<ProjectGraphPurgeResult> {
    const rawTrimmed = projectId.trim();
    if (rawTrimmed) {
      ProjectKnowledgeGraphStore.assertSafeProjectId(rawTrimmed);
    }
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const result = applyPurgeProject(state, projectId, options);
      if (result.purgedNodeIds.length > 0) {
        await this.persistInternal(state);
      }
      return result;
    });
  }

  /** Logical JSON dump used strictly by `auditErasureCanaryResiduals`. */
  async inspectProjectTextForAudit(): Promise<string> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      return JSON.stringify(state);
    });
  }
}

/**
 * Exposes `project_graph_query`, `repo_symbol_graph`, and `project_resolution_episodes`
 * locally over a strictly read-only MCP-compatible local tool provider.
 */
export function createProjectGraphLocalMcpProvider(
  getStore: () => ProjectKnowledgeGraphStore | null,
): ProjectGraphLocalMcpProvider {
  return {
    serverId: PROJECT_GRAPH_MCP_SERVER_ID,
    listTools: () => LOCAL_MCP_TOOL_DESCRIPTORS,
    callTool: (toolName, args) => dispatchProjectGraphMcpCall(getStore, toolName, args),
  };
}
