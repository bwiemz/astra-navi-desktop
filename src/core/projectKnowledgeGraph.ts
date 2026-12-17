import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { EpisodeRecord } from "./episodic.ts";
import {
  advanceSkillMastery,
  createSkillMasteryRecord,
  describeScaffoldingForLevel,
  MASTERY_LEVELS,
  resetSkillMastery,
  setManualSkillMastery,
  type AdaptiveScaffoldingProfile,
  type MasteryLevel,
  type SkillMasteryRecord,
} from "./lessonFading.ts";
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

export const PROJECT_FACT_KINDS = [
  "architecture_decision",
  "bug_status",
  "refactor",
  "dependency",
  "build_config",
  "custom",
] as const;
export type ProjectFactKind = (typeof PROJECT_FACT_KINDS)[number];

export const PROJECT_FACT_SOURCES = [
  "owner_direct",
  "build_watch",
  "story_offer",
  "these_two",
  "episodic",
  "workflow_recorder",
  "repo_ast",
  "agent_inferred",
] as const;
export type ProjectFactSource = (typeof PROJECT_FACT_SOURCES)[number];

const ProjectFactNodeSchema = z.object({
  id: z.string().min(1).max(128),
  partition: z.literal(OWNER_PROJECTS_PARTITION).default(OWNER_PROJECTS_PARTITION),
  projectId: z.string().min(1).max(128),
  entity: z.string().min(1).max(180),
  attribute: z.string().min(1).max(180),
  value: z.string().max(4000),
  summary: z.string().max(4000),
  kind: z.enum(PROJECT_FACT_KINDS).default("architecture_decision"),
  validFrom: z.string().min(1).max(64),
  validTo: z.string().max(64).nullable().default(null),
  explicitValidTo: z.string().max(64).nullable().default(null),
  ingestedAt: z.string().min(1).max(64),
  source: z.enum(PROJECT_FACT_SOURCES).default("owner_direct"),
  supersededBy: z.string().max(128).nullable().default(null),
  supersededAt: z.string().max(64).nullable().default(null),
  branch: z.string().max(160).nullable().default(null),
  commitSha: z.string().max(64).nullable().default(null),
  relatedFiles: z.array(z.string().max(320)).max(64).default([]),
  relatedSymbols: z.array(z.string().max(180)).max(64).default([]),
  tags: z.array(z.string().max(80)).max(32).default([]),
  provenanceParents: z.array(z.string().max(128)).max(64).default([]),
});
export type ProjectFactNode = z.infer<typeof ProjectFactNodeSchema>;

const MarkAnchorRefSchema = z.object({
  label: z.enum(["A", "B"]),
  kind: z.enum(["file", "log"]),
  path: z.string().max(320),
  line: z.number().int().min(1),
  branch: z.string().max(160).nullable().default(null),
});
export type MarkAnchorRef = z.infer<typeof MarkAnchorRefSchema>;

const ResolutionEpisodeSchema = z.object({
  id: z.string().min(1).max(128),
  partition: z.literal(OWNER_PROJECTS_PARTITION).default(OWNER_PROJECTS_PARTITION),
  projectId: z.string().min(1).max(128),
  projectName: z.string().min(1).max(160),
  branch: z.string().max(160).nullable().default(null),
  targetName: z.string().max(120).nullable().default(null),
  errorCode: z.string().max(64).nullable().default(null),
  errorSignature: z.string().min(1).max(500),
  summary: z.string().min(1).max(1000),
  fixSummary: z.string().min(1).max(1000),
  fixSteps: z.array(z.string().min(1).max(400)).max(20).default([]),
  workflowId: z.string().max(128).nullable().default(null),
  storyId: z.string().max(128).nullable().default(null),
  episodeIds: z.array(z.number().int().min(0)).max(32).default([]),
  markAnchors: z.array(MarkAnchorRefSchema).max(16).default([]),
  occurredAt: z.string().min(1).max(64),
  resolvedAt: z.string().min(1).max(64),
  validFrom: z.string().min(1).max(64),
  validTo: z.string().max(64).nullable().default(null),
  ingestedAt: z.string().min(1).max(64),
  supersededBy: z.string().max(128).nullable().default(null),
  source: z.enum(PROJECT_FACT_SOURCES).default("build_watch"),
  verifiedFix: z.boolean().default(true),
  recurrenceCount: z.number().int().min(0).default(0),
});
export type ResolutionEpisode = z.infer<typeof ResolutionEpisodeSchema>;

const SkillMasteryRecordSchema = z.object({
  skillId: z.string().min(1).max(128),
  skillName: z.string().min(1).max(180),
  projectId: z.string().min(1).max(128).optional(),
  level: z.enum(["L0", "L1", "L2", "L3"]),
  successfulSessions: z.number().int().min(0).default(0),
  consecutiveCleanRuns: z.number().int().min(0).default(0),
  recentErrors: z.number().int().min(0).default(0),
  hintEscalations: z.number().int().min(0).default(0),
  manualOverride: z.enum(["L0", "L1", "L2", "L3"]).nullable().default(null),
  showFullSolutionOptIn: z.boolean().default(false),
  updatedAt: z.number().finite(),
});

const RepoAstSymbolSchema = z.object({
  id: z.string().min(1).max(400),
  name: z.string().min(1).max(180),
  qualifiedName: z.string().min(1).max(260),
  kind: z.enum([
    "function",
    "class",
    "method",
    "interface",
    "type",
    "enum",
    "struct",
    "trait",
    "variable",
    "uclass",
    "ufunction",
  ]),
  file: z.string().min(1).max(320),
  line: z.number().int().min(1),
  endLine: z.number().int().min(1),
  exported: z.boolean(),
  language: z.enum(["typescript", "javascript", "cpp", "rust", "python"]),
  signature: z.string().max(260),
});

const RepoAstEdgeSchema = z.object({
  fromSymbolId: z.string().min(1).max(400),
  toSymbolId: z.string().min(1).max(400),
  toName: z.string().min(1).max(320),
  kind: z.enum(["imports", "calls", "extends", "implements"]),
  file: z.string().min(1).max(320),
  line: z.number().int().min(1),
  resolved: z.boolean(),
});

const RepoAstRejectedPathSchema = z.object({
  path: z.string().max(320),
  reason: z.enum([
    "symlink_rejected",
    "outside_workspace",
    "sensitive_path",
    "too_large",
    "unreadable",
  ]),
});

const RepoAstGraphSnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  projectId: z.string().min(1).max(128),
  rootDir: z.string().min(1).max(512),
  indexedAt: z.string().min(1).max(64),
  parserBackend: z.enum(["typescript-ast", "structured-fallback"]),
  fileCount: z.number().int().min(0),
  totalSourceBytes: z.number().int().min(0),
  symbols: z.array(RepoAstSymbolSchema).max(20_000),
  edges: z.array(RepoAstEdgeSchema).max(60_000),
  fileDigests: z.record(z.string(), z.string()),
  rejectedPaths: z.array(RepoAstRejectedPathSchema).max(2_000),
});

const ProjectMetaSchema = z.object({
  projectId: z.string().min(1).max(128),
  name: z.string().min(1).max(160),
  rootDir: z.string().max(512).nullable().default(null),
  defaultBranch: z.string().max(160).nullable().default(null),
  createdAt: z.string().min(1).max(64),
  updatedAt: z.string().min(1).max(64),
});
export type ProjectMeta = z.infer<typeof ProjectMetaSchema>;

const ProjectKnowledgeGraphStateSchema = z.object({
  schemaVersion: z.literal(1),
  partition: z.literal(OWNER_PROJECTS_PARTITION),
  projects: z.record(z.string(), ProjectMetaSchema).default({}),
  facts: z.array(ProjectFactNodeSchema).max(20_000).default([]),
  resolutionEpisodes: z.array(ResolutionEpisodeSchema).max(5_000).default([]),
  astGraphs: z.record(z.string(), RepoAstGraphSnapshotSchema).default({}),
  masteryRecords: z.array(SkillMasteryRecordSchema).max(2_000).default([]),
  updatedAt: z.string().min(1).max(64),
});
type ProjectKnowledgeGraphState = z.infer<typeof ProjectKnowledgeGraphStateSchema>;

export interface RecordProjectFactInput {
  readonly id?: string;
  readonly projectId: string;
  readonly projectName?: string;
  readonly entity: string;
  readonly attribute: string;
  readonly value: string;
  readonly summary?: string;
  readonly kind?: ProjectFactKind;
  readonly validFrom?: string;
  readonly validTo?: string | null;
  readonly ingestedAt?: string;
  readonly source?: ProjectFactSource;
  readonly supersedesId?: string;
  readonly branch?: string | null;
  readonly commitSha?: string | null;
  readonly relatedFiles?: readonly string[];
  readonly relatedSymbols?: readonly string[];
  readonly tags?: readonly string[];
  readonly provenanceParents?: readonly string[];
}

export interface ProjectFactQueryInput {
  readonly projectId?: string;
  readonly entity?: string;
  readonly attribute?: string;
  readonly kind?: ProjectFactKind;
  readonly query?: string;
  readonly asOfValid?: string | number;
  readonly asOfIngested?: string | number;
  readonly includeSuperseded?: boolean;
  readonly limit?: number;
}

export interface RecordResolutionEpisodeInput {
  readonly id?: string;
  readonly projectId: string;
  readonly projectName?: string;
  readonly branch?: string | null;
  readonly targetName?: string | null;
  readonly errorCode?: string | null;
  readonly errorSignature: string;
  readonly summary: string;
  readonly fixSummary: string;
  readonly fixSteps?: readonly string[];
  readonly workflowId?: string | null;
  readonly storyId?: string | null;
  readonly episodeIds?: readonly number[];
  readonly markAnchors?: readonly MarkAnchorRef[];
  readonly occurredAt?: string;
  readonly resolvedAt?: string;
  readonly validFrom?: string;
  readonly source?: ProjectFactSource;
  readonly verifiedFix?: boolean;
}

export interface MatchRecurringFailureInput {
  readonly projectId: string;
  readonly errorCode?: string | null;
  readonly errorText?: string;
  readonly branch?: string | null;
  readonly targetName?: string | null;
  readonly nowMs?: number;
  /**
   * When `false`, evaluates recurring-failure provenance strictly read-only (zero
   * `recurrenceCount` mutation and zero disk writes — enforced by the read-only local MCP provider).
   * Defaults to `true` for live build-watch recurrence logging.
   */
  readonly recordRecurrence?: boolean;
}

export interface RecurringFailureResolutionOffer {
  readonly matched: boolean;
  readonly episode: ResolutionEpisode | null;
  readonly provenancePrompt: string | null;
  readonly choices: {
    readonly guidedPractice: {
      readonly kind: "guided_practice";
      readonly stepCount: number;
      readonly steps: readonly string[];
      readonly masteryLevel: MasteryLevel;
      readonly scaffolding: AdaptiveScaffoldingProfile;
    };
    readonly dryRunReplay: {
      readonly kind: "workflow_replay";
      readonly workflowId: string | null;
      readonly zeroLlm: true;
      readonly available: boolean;
    };
  } | null;
}

export interface ProjectGraphPurgeResult {
  readonly projectId: string;
  readonly purgedFactNodes: number;
  readonly purgedAstSymbols: number;
  readonly purgedAstEdges: number;
  readonly purgedResolutionEpisodes: number;
  readonly purgedMasteryRecords: number;
  readonly purgedNodeIds: readonly string[];
  readonly residualRows: number;
}

export interface ProjectKnowledgeGraphStoreOptions {
  readonly encryptedStore?: EncryptedStore | null;
  /** Plain JSON fallback path for isolated unit tests outside `dataDir`. */
  readonly plainFilePath?: string;
  readonly nowMs?: () => number;
}

function normalizeKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

function parseTimestampMs(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function cleanText(raw: string, maxChars: number): string {
  return withoutSecrets(raw).replace(/\s+/g, " ").trim().slice(0, maxChars);
}

/** Human-readable relative elapsed wording for recurring-failure provenance prompts. */
export function formatRelativePastTime(pastIso: string, nowMs: number): string {
  const pastMs = parseTimestampMs(pastIso);
  if (pastMs === null) return "Previously";
  const diffMs = Math.max(0, nowMs - pastMs);
  const days = Math.floor(diffMs / 86_400_000);
  if (days >= 25 && days <= 45) return "Last month";
  if (days > 45) return `${Math.round(days / 30)} months ago`;
  if (days >= 14) return `${Math.floor(days / 7)} weeks ago`;
  if (days >= 7) return "Last week";
  if (days >= 2) return `${days} days ago`;
  if (days === 1) return "Yesterday";
  return "Earlier today";
}

function tokenizeSearch(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_./:-]+/g, " ")
    .split(/\s+/)
    .filter((tok) => tok.length >= 2);
}

function emptyState(nowIso: string): ProjectKnowledgeGraphState {
  return {
    schemaVersion: 1,
    partition: OWNER_PROJECTS_PARTITION,
    projects: {},
    facts: [],
    resolutionEpisodes: [],
    astGraphs: {},
    masteryRecords: [],
    updatedAt: nowIso,
  };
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
          this.state = emptyState(nowIso);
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
          this.state = emptyState(nowIso);
          return this.state;
        }
        throw err;
      }
    }

    this.state = emptyState(nowIso);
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

  private static readonly FORBIDDEN_PROJECT_KEYS: ReadonlySet<string> = new Set([
    "__proto__",
    "constructor",
    "prototype",
    "toString",
    "valueOf",
  ]);

  private static assertSafeProjectId(rawProjectId: string): string {
    const clean = cleanText(rawProjectId, 128);
    if (!clean || ProjectKnowledgeGraphStore.FORBIDDEN_PROJECT_KEYS.has(clean)) {
      throw new Error(`Invalid or reserved projectId "${rawProjectId.slice(0, 64)}".`);
    }
    return clean;
  }

  private ensureProjectMeta(
    state: ProjectKnowledgeGraphState,
    projectId: string,
    extras?: { name?: string; rootDir?: string | null; defaultBranch?: string | null },
  ): ProjectMeta {
    const safeId = ProjectKnowledgeGraphStore.assertSafeProjectId(projectId);
    const nowIso = new Date(this.nowMs()).toISOString();
    const existing = Object.hasOwn(state.projects, safeId) ? state.projects[safeId] : undefined;
    if (existing) {
      const updated: ProjectMeta = {
        ...existing,
        ...(extras?.name ? { name: cleanText(extras.name, 160) } : {}),
        ...(extras?.rootDir !== undefined ? { rootDir: extras.rootDir } : {}),
        ...(extras?.defaultBranch !== undefined ? { defaultBranch: extras.defaultBranch } : {}),
        updatedAt: nowIso,
      };
      state.projects[safeId] = updated;
      return updated;
    }
    const created: ProjectMeta = {
      projectId: safeId,
      name: cleanText(extras?.name ?? safeId, 160) || safeId,
      rootDir: extras?.rootDir ?? null,
      defaultBranch: extras?.defaultBranch ?? null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    state.projects[safeId] = created;
    return created;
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
   * Records a bi-temporal project fact (`validFrom`/`validTo` + `ingestedAt`/`source`/`supersededBy`).
   * Automatically invalidates any previously active fact sharing `(projectId, entity, attribute)`
   * when its value changes or `supersedesId` is provided, preserving full temporal history.
   */
  async recordFact(input: RecordProjectFactInput): Promise<{
    fact: ProjectFactNode;
    supersededIds: string[];
  }> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const projectId = cleanText(input.projectId, 128);
      const entity = cleanText(input.entity, 180);
      const attribute = cleanText(input.attribute, 180);
      const value = cleanText(input.value, 4000);
      if (!projectId || !entity || !attribute || !value) {
        throw new Error("Project fact requires non-empty projectId, entity, attribute, and value.");
      }

      const nowIso = new Date(this.nowMs()).toISOString();
      const validFrom = input.validFrom ?? nowIso;
      const explicitValidTo = input.validTo ?? null;
      const ingestedAt = input.ingestedAt ?? nowIso;
      const id = input.id?.trim() || `pfact-${randomUUID().slice(0, 12)}`;

      this.ensureProjectMeta(state, projectId, {
        ...(input.projectName ? { name: input.projectName } : {}),
        ...(input.branch ? { defaultBranch: input.branch } : {}),
      });

      const normEntity = normalizeKey(entity);
      const normAttr = normalizeKey(attribute);
      const supersededIds: string[] = [];

      for (const existing of state.facts) {
        if (existing.projectId !== projectId) continue;
        if (existing.supersededBy !== null) continue;

        const matchesExplicit = Boolean(input.supersedesId && existing.id === input.supersedesId);
        const matchesSameSlot =
          normalizeKey(existing.entity) === normEntity &&
          normalizeKey(existing.attribute) === normAttr &&
          normalizeKey(existing.value) !== normalizeKey(value);

        if (matchesExplicit || matchesSameSlot) {
          existing.validTo = validFrom;
          existing.supersededBy = id;
          existing.supersededAt = ingestedAt;
          supersededIds.push(existing.id);
        }
      }

      const fact = ProjectFactNodeSchema.parse({
        id,
        partition: OWNER_PROJECTS_PARTITION,
        projectId,
        entity,
        attribute,
        value,
        summary: cleanText(input.summary ?? `${entity} · ${attribute}: ${value}`, 4000),
        kind: input.kind ?? "architecture_decision",
        validFrom,
        validTo: explicitValidTo,
        explicitValidTo,
        ingestedAt,
        source: input.source ?? "owner_direct",
        supersededBy: null,
        supersededAt: null,
        branch: input.branch ? cleanText(input.branch, 160) : null,
        commitSha: input.commitSha ? cleanText(input.commitSha, 64) : null,
        relatedFiles: (input.relatedFiles ?? []).map((f) => cleanText(f, 320)).filter(Boolean),
        relatedSymbols: (input.relatedSymbols ?? []).map((s) => cleanText(s, 180)).filter(Boolean),
        tags: (input.tags ?? []).map((t) => cleanText(t, 80)).filter(Boolean),
        provenanceParents: [
          ...new Set([...(input.provenanceParents ?? []), ...supersededIds]),
        ].slice(0, 64),
      });

      state.facts.push(fact);
      await this.persistInternal(state);
      return { fact: structuredClone(fact), supersededIds };
    });
  }

  /**
   * Queries bi-temporal facts with exact point-in-time `(asOfValid, asOfIngested)` time-travel
   * or active-only filtering (zero stale superseded contradictions).
   */
  async queryFacts(query: ProjectFactQueryInput = {}): Promise<ProjectFactNode[]> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const limit = Math.max(1, Math.min(500, Math.trunc(query.limit ?? 100)));
      const asOfValidMs = parseTimestampMs(query.asOfValid);
      const asOfIngestedMs = parseTimestampMs(query.asOfIngested);
      const includeSuperseded = query.includeSuperseded === true;
      const entityNeedle = query.entity ? normalizeKey(query.entity) : "";
      const attrNeedle = query.attribute ? normalizeKey(query.attribute) : "";
      const tokens = query.query ? tokenizeSearch(query.query) : [];

      const matches: Array<{ fact: ProjectFactNode; score: number }> = [];

      for (const fact of state.facts) {
        if (query.projectId && fact.projectId !== query.projectId) continue;
        if (query.kind && fact.kind !== query.kind) continue;
        if (entityNeedle && !normalizeKey(fact.entity).includes(entityNeedle)) continue;
        if (attrNeedle && !normalizeKey(fact.attribute).includes(attrNeedle)) continue;

        const ingestedMs = parseTimestampMs(fact.ingestedAt) ?? 0;
        const validFromMs = parseTimestampMs(fact.validFrom) ?? 0;
        const supersededAtMs = parseTimestampMs(fact.supersededAt);

        if (asOfIngestedMs !== null && ingestedMs > asOfIngestedMs) {
          continue;
        }

        // Determine whether supersession was known as of `asOfIngestedMs`.
        const supersededKnown =
          fact.supersededBy !== null &&
          (asOfIngestedMs === null ||
            (supersededAtMs !== null && supersededAtMs <= asOfIngestedMs));

        const effectiveValidToIso = supersededKnown ? fact.validTo : fact.explicitValidTo;
        const effectiveValidToMs = parseTimestampMs(effectiveValidToIso);

        if (asOfValidMs !== null) {
          if (validFromMs > asOfValidMs) continue;
          if (effectiveValidToMs !== null && effectiveValidToMs <= asOfValidMs) continue;
          if (!includeSuperseded && supersededKnown && effectiveValidToMs === null) continue;
        } else if (!includeSuperseded) {
          if (supersededKnown) continue;
          if (effectiveValidToMs !== null && effectiveValidToMs <= this.nowMs()) continue;
        }

        let score = supersededKnown ? 1 : 10;
        if (tokens.length > 0) {
          const hay = [
            fact.entity,
            fact.attribute,
            fact.value,
            fact.summary,
            fact.branch ?? "",
            ...fact.relatedFiles,
            ...fact.relatedSymbols,
            ...fact.tags,
          ]
            .join(" ")
            .toLowerCase();
          let hit = 0;
          for (const tok of tokens) {
            if (hay.includes(tok)) hit += 1;
          }
          if (hit === 0) continue;
          score += hit * 5;
        }

        matches.push({ fact, score });
      }

      matches.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return b.fact.validFrom.localeCompare(a.fact.validFrom);
      });

      return matches.slice(0, limit).map((m) => structuredClone(m.fact));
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
      this.ensureProjectMeta(state, safeProjectId, {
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
    if (!safeId || ProjectKnowledgeGraphStore.FORBIDDEN_PROJECT_KEYS.has(safeId)) {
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

  async recordResolutionEpisode(
    input: RecordResolutionEpisodeInput,
  ): Promise<ResolutionEpisode> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const projectId = cleanText(input.projectId, 128);
      const errorSignature = cleanText(input.errorSignature, 500);
      const summary = cleanText(input.summary, 1000);
      const fixSummary = cleanText(input.fixSummary, 1000);
      if (!projectId || !errorSignature || !fixSummary) {
        throw new Error("Resolution episode requires projectId, errorSignature, and fixSummary.");
      }

      const nowIso = new Date(this.nowMs()).toISOString();
      const id = input.id?.trim() || `resep-${randomUUID().slice(0, 12)}`;
      const projectName = cleanText(input.projectName ?? projectId, 160) || projectId;
      this.ensureProjectMeta(state, projectId, {
        name: projectName,
        ...(input.branch ? { defaultBranch: input.branch } : {}),
      });

      const normSig = normalizeKey(errorSignature);
      const normCode = input.errorCode ? normalizeKey(input.errorCode) : null;
      const normBranch = input.branch ? normalizeKey(input.branch) : null;

      // Bi-temporal supersession of outdated fix for the exact same (project, branch, errorCode/sig)
      for (const existing of state.resolutionEpisodes) {
        if (existing.projectId !== projectId || existing.supersededBy !== null) continue;
        const sameCode = normCode !== null && existing.errorCode !== null && normalizeKey(existing.errorCode) === normCode;
        const sameSig = normalizeKey(existing.errorSignature) === normSig;
        const sameBranch = (existing.branch ? normalizeKey(existing.branch) : null) === normBranch;
        if ((sameCode || sameSig) && sameBranch && normalizeKey(existing.fixSummary) !== normalizeKey(fixSummary)) {
          existing.validTo = input.validFrom ?? nowIso;
          existing.supersededBy = id;
        }
      }

      const episode = ResolutionEpisodeSchema.parse({
        id,
        partition: OWNER_PROJECTS_PARTITION,
        projectId,
        projectName,
        branch: input.branch ? cleanText(input.branch, 160) : null,
        targetName: input.targetName ? cleanText(input.targetName, 120) : null,
        errorCode: input.errorCode ? cleanText(input.errorCode, 64) : null,
        errorSignature,
        summary: summary || errorSignature,
        fixSummary,
        fixSteps: (input.fixSteps ?? []).map((s) => cleanText(s, 400)).filter(Boolean),
        workflowId: input.workflowId ? cleanText(input.workflowId, 128) : null,
        storyId: input.storyId ? cleanText(input.storyId, 128) : null,
        episodeIds: [...(input.episodeIds ?? [])].slice(0, 32),
        markAnchors: (input.markAnchors ?? []).slice(0, 16),
        occurredAt: input.occurredAt ?? nowIso,
        resolvedAt: input.resolvedAt ?? nowIso,
        validFrom: input.validFrom ?? nowIso,
        validTo: null,
        ingestedAt: nowIso,
        supersededBy: null,
        source: input.source ?? "build_watch",
        verifiedFix: input.verifiedFix ?? true,
        recurrenceCount: 0,
      });

      state.resolutionEpisodes.push(episode);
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
    const firstItem = draft.items[0];
    return this.recordResolutionEpisode({
      projectId,
      projectName: draft.evidence.project || projectId,
      branch: draft.evidence.branch || null,
      targetName: draft.evidence.target || null,
      errorCode: firstItem?.code ?? null,
      errorSignature: draft.match.signatures[0] ?? firstItem?.text ?? draft.goal,
      summary: draft.goal || firstItem?.text || "Resolved build failure",
      fixSummary: resolution.fixSummary,
      fixSteps: resolution.fixSteps ?? [resolution.fixSummary],
      workflowId: resolution.workflowId ?? null,
      storyId: resolution.storyId ?? null,
      occurredAt: draft.steps[0]?.at ?? draft.evidence.passedAt,
      resolvedAt: draft.evidence.passedAt,
      validFrom: draft.evidence.passedAt,
      source: "story_offer",
      verifiedFix: true,
    });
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
    const firstErr = diagnosis.firstError;
    return this.recordResolutionEpisode({
      projectId,
      projectName: diagnosis.project?.projectName ?? projectId,
      branch: diagnosis.branch ?? diagnosis.currentHeadBranch ?? null,
      targetName: diagnosis.targetName ?? null,
      errorCode: firstErr?.code ?? null,
      errorSignature: firstErr?.rawLine ?? firstErr?.message ?? diagnosis.summary,
      summary: diagnosis.summary,
      fixSummary: resolution.fixSummary,
      fixSteps: resolution.fixSteps ?? [resolution.fixSummary],
      workflowId: resolution.workflowId ?? null,
      occurredAt: resolution.occurredAt,
      resolvedAt: resolution.resolvedAt,
      validFrom: resolution.resolvedAt,
      source: "build_watch",
      verifiedFix: true,
    });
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
    const anchors: MarkAnchorRef[] = [];
    let detectedBranch = resolution.branch ?? null;
    for (const mark of marks) {
      if (!mark.anchor) continue;
      if (mark.anchor.kind === "file") {
        if (!detectedBranch && mark.anchor.branch) detectedBranch = mark.anchor.branch;
        anchors.push({
          label: mark.label,
          kind: "file",
          path: cleanText(mark.anchor.shownPath || mark.anchor.path, 320),
          line: Math.max(1, mark.anchor.startLine),
          branch: mark.anchor.branch,
        });
      } else {
        anchors.push({
          label: mark.label,
          kind: "log",
          path: cleanText(mark.anchor.shownName || mark.anchor.path, 320),
          line: Math.max(1, mark.anchor.line),
          branch: detectedBranch,
        });
      }
    }
    const sigSource = marks.map((m) => m.text.trim()).filter(Boolean).join(" | ") || resolution.summary;
    return this.recordResolutionEpisode({
      projectId,
      projectName: resolution.projectName ?? projectId,
      branch: detectedBranch,
      errorCode: resolution.errorCode ?? null,
      errorSignature: sigSource.slice(0, 500),
      summary: resolution.summary,
      fixSummary: resolution.fixSummary,
      fixSteps: resolution.fixSteps ?? [resolution.fixSummary],
      workflowId: resolution.workflowId ?? null,
      markAnchors: anchors,
      source: "these_two",
      verifiedFix: true,
    });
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
    return this.recordResolutionEpisode({
      projectId,
      projectName: resolution.projectName ?? projectId,
      branch: resolution.branch ?? null,
      errorCode: resolution.errorCode ?? null,
      errorSignature: episode.summary,
      summary: episode.summary,
      fixSummary: resolution.fixSummary,
      fixSteps: resolution.fixSteps ?? [resolution.fixSummary],
      workflowId: resolution.workflowId ?? null,
      episodeIds: [episode.id],
      occurredAt: episode.at,
      source: "episodic",
      verifiedFix: true,
    });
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
    const fixSteps = spec.steps.map(
      (s, idx) => `${idx + 1}. ${s.command ?? s.tool ?? s.action ?? s.id}`,
    );
    return this.recordResolutionEpisode({
      projectId,
      projectName: context.projectName ?? projectId,
      branch: context.branch ?? null,
      errorCode: context.errorCode ?? null,
      errorSignature: context.errorSignature,
      summary: spec.description || spec.name,
      fixSummary: context.fixSummary ?? spec.name,
      fixSteps,
      workflowId: spec.id,
      occurredAt: spec.createdAt,
      resolvedAt: spec.updatedAt,
      source: "workflow_recorder",
      verifiedFix: spec.status === "active",
    });
  }

  async listResolutionEpisodes(options?: {
    projectId?: string;
    includeSuperseded?: boolean;
    limit?: number;
  }): Promise<ResolutionEpisode[]> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const limit = Math.max(1, Math.min(500, Math.trunc(options?.limit ?? 100)));
      return state.resolutionEpisodes
        .filter((e) => {
          if (options?.projectId && e.projectId !== options.projectId) return false;
          if (!options?.includeSuperseded && e.supersededBy !== null) return false;
          return true;
        })
        .sort((a, b) => b.resolvedAt.localeCompare(a.resolvedAt))
        .slice(0, limit)
        .map((e) => structuredClone(e));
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
      const nowMs = input.nowMs ?? this.nowMs();
      const codeNeedle = input.errorCode?.trim().toUpperCase() ?? "";
      const textTokens = tokenizeSearch(input.errorText ?? "");
      const branchNeedle = input.branch?.trim().toLowerCase() ?? "";

      let best: { episode: ResolutionEpisode; score: number } | null = null;
      for (const ep of state.resolutionEpisodes) {
        if (ep.projectId !== input.projectId) continue;
        if (ep.supersededBy !== null || !ep.verifiedFix) continue;

        let score = 0;
        if (codeNeedle && ep.errorCode && ep.errorCode.toUpperCase() === codeNeedle) {
          score += 50;
        }
        if (codeNeedle && ep.errorSignature.toUpperCase().includes(codeNeedle)) {
          score += 20;
        }
        if (branchNeedle && ep.branch && ep.branch.toLowerCase() === branchNeedle) {
          score += 25;
        }
        if (input.targetName && ep.targetName && ep.targetName.toLowerCase() === input.targetName.toLowerCase()) {
          score += 10;
        }
        if (textTokens.length > 0) {
          const hay = `${ep.errorCode ?? ""} ${ep.errorSignature} ${ep.summary}`.toLowerCase();
          for (const tok of textTokens) {
            if (hay.includes(tok)) score += 6;
          }
        }
        if (score >= 20 && (!best || score > best.score)) {
          best = { episode: ep, score };
        }
      }

      if (!best) {
        return { matched: false, episode: null, provenancePrompt: null, choices: null };
      }

      if (input.recordRecurrence !== false) {
        best.episode.recurrenceCount += 1;
        await this.persistInternal(state);
      }

      const ep = structuredClone(best.episode);
      const when = formatRelativePastTime(ep.resolvedAt, nowMs);
      const errLabel = ep.errorCode || ep.errorSignature.slice(0, 48);
      const branchPhrase = ep.branch ? ` on branch ${ep.branch}` : " on this branch";
      const steps = ep.fixSteps.length > 0 ? ep.fixSteps : [ep.fixSummary];
      const stepCount = steps.length;
      const skillKey = `fix:${ep.projectId}:${(ep.errorCode ?? "build").toLowerCase()}`;
      const existingMastery = state.masteryRecords.find(
        (m) => m.skillId === skillKey && (!m.projectId || m.projectId === ep.projectId),
      );
      const masteryLevel: MasteryLevel = existingMastery?.level ?? "L0";
      const scaffolding = describeScaffoldingForLevel(masteryLevel);

      const provenancePrompt =
        `${when} we hit ${errLabel}${branchPhrase} and fixed it by ${ep.fixSummary} — ` +
        `want the ${stepCount}-step hint or a dry-run replay?`;

      return {
        matched: true,
        episode: ep,
        provenancePrompt,
        choices: {
          guidedPractice: {
            kind: "guided_practice",
            stepCount,
            steps,
            masteryLevel,
            scaffolding,
          },
          dryRunReplay: {
            kind: "workflow_replay",
            workflowId: ep.workflowId,
            zeroLlm: true,
            available: ep.workflowId !== null,
          },
        },
      };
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
      throw new Error(`Resolution episode "${episode.id}" has no attached workflowId for deterministic replay.`);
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
      const skillId = cleanText(input.skillId, 128);
      const skillName = cleanText(input.skillName, 180) || skillId;
      const projectId = input.projectId ? cleanText(input.projectId, 128) : undefined;
      if (!skillId) throw new Error("skillId is required.");
      if (projectId) this.ensureProjectMeta(state, projectId);

      const idx = state.masteryRecords.findIndex(
        (m) => m.skillId === skillId && (m.projectId ?? "") === (projectId ?? ""),
      );
      const nowMs = this.nowMs();
      const existing = idx >= 0 ? state.masteryRecords[idx] : undefined;
      let record: SkillMasteryRecord;
      if (existing) {
        record = {
          ...existing,
          skillName,
          ...(input.level ? { level: input.level, manualOverride: input.level } : {}),
          ...(input.showFullSolutionOptIn !== undefined
            ? { showFullSolutionOptIn: input.showFullSolutionOptIn }
            : {}),
          updatedAt: nowMs,
        };
        state.masteryRecords[idx] = SkillMasteryRecordSchema.parse(record);
      } else {
        record = createSkillMasteryRecord({
          skillId,
          skillName,
          projectId,
          level: input.level ?? "L0",
          showFullSolutionOptIn: input.showFullSolutionOptIn ?? false,
          nowMs,
        });
        state.masteryRecords.push(SkillMasteryRecordSchema.parse(record));
      }
      await this.persistInternal(state);
      return { ...record };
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
      const skillId = cleanText(input.skillId, 128);
      const projectId = input.projectId ? cleanText(input.projectId, 128) : undefined;
      const nowMs = this.nowMs();
      if (projectId) this.ensureProjectMeta(state, projectId);

      const idx = state.masteryRecords.findIndex(
        (m) => m.skillId === skillId && (m.projectId ?? "") === (projectId ?? ""),
      );
      const existing = idx >= 0 ? state.masteryRecords[idx] : undefined;
      const base =
        existing ??
        createSkillMasteryRecord({
          skillId,
          skillName: input.skillName ?? skillId,
          projectId,
          nowMs,
        });
      const updated = advanceSkillMastery(base, {
        succeeded: input.succeeded,
        helpEscalated: input.helpEscalated,
        shownFullSolution: input.shownFullSolution,
        errorCount: input.errorCount,
        nowMs,
      });
      if (idx >= 0) state.masteryRecords[idx] = SkillMasteryRecordSchema.parse(updated);
      else state.masteryRecords.push(SkillMasteryRecordSchema.parse(updated));
      await this.persistInternal(state);
      return { ...updated };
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
      const idx = state.masteryRecords.findIndex(
        (m) => m.skillId === skillId && (!projectId || m.projectId === projectId),
      );
      const existing = idx >= 0 ? state.masteryRecords[idx] : undefined;
      if (!existing) return null;
      const updated = setManualSkillMastery(existing, level, this.nowMs());
      state.masteryRecords[idx] = SkillMasteryRecordSchema.parse(updated);
      await this.persistInternal(state);
      return { ...updated };
    });
  }

  async resetSkillMasteryState(
    skillId: string,
    projectId?: string,
  ): Promise<SkillMasteryRecord | null> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const idx = state.masteryRecords.findIndex(
        (m) => m.skillId === skillId && (!projectId || m.projectId === projectId),
      );
      const existing = idx >= 0 ? state.masteryRecords[idx] : undefined;
      if (!existing) return null;
      const updated = resetSkillMastery(existing, this.nowMs());
      state.masteryRecords[idx] = SkillMasteryRecordSchema.parse(updated);
      await this.persistInternal(state);
      return { ...updated };
    });
  }

  async setShowFullSolutionOptIn(
    skillId: string,
    enabled: boolean,
    projectId?: string,
  ): Promise<SkillMasteryRecord | null> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const idx = state.masteryRecords.findIndex(
        (m) => m.skillId === skillId && (!projectId || m.projectId === projectId),
      );
      const existing = idx >= 0 ? state.masteryRecords[idx] : undefined;
      if (!existing) return null;
      const updated: SkillMasteryRecord = {
        ...existing,
        showFullSolutionOptIn: enabled === true,
        updatedAt: this.nowMs(),
      };
      state.masteryRecords[idx] = SkillMasteryRecordSchema.parse(updated);
      await this.persistInternal(state);
      return { ...updated };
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
    const cleanPid = rawTrimmed
      ? ProjectKnowledgeGraphStore.assertSafeProjectId(rawTrimmed)
      : "";
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const needles = (options?.matchTokens ?? [])
        .map((t) => t.trim().toLowerCase())
        .filter((t) => t.length >= 3);
      const matchesTokens = (text: string): boolean => {
        if (needles.length === 0) return false;
        const lower = text.toLowerCase();
        return needles.some((n) => lower.includes(n));
      };

      const purgedNodeIds: string[] = [];

      const keptFacts: ProjectFactNode[] = [];
      let purgedFactNodes = 0;
      for (const f of state.facts) {
        if ((cleanPid && f.projectId === cleanPid) || matchesTokens(JSON.stringify(f))) {
          purgedFactNodes += 1;
          purgedNodeIds.push(f.id);
        } else {
          keptFacts.push(f);
        }
      }
      state.facts = keptFacts;

      let purgedAstSymbols = 0;
      let purgedAstEdges = 0;
      const nextAstGraphs: ProjectKnowledgeGraphState["astGraphs"] = {};
      for (const [pid, ast] of Object.entries(state.astGraphs)) {
        if ((cleanPid && pid === cleanPid) || matchesTokens(JSON.stringify(ast))) {
          purgedAstSymbols += ast.symbols.length;
          purgedAstEdges += ast.edges.length;
          purgedNodeIds.push(`ast:${pid}`);
        } else {
          nextAstGraphs[pid] = ast;
        }
      }
      state.astGraphs = nextAstGraphs;

      const keptEpisodes: ResolutionEpisode[] = [];
      let purgedResolutionEpisodes = 0;
      for (const ep of state.resolutionEpisodes) {
        if ((cleanPid && ep.projectId === cleanPid) || matchesTokens(JSON.stringify(ep))) {
          purgedResolutionEpisodes += 1;
          purgedNodeIds.push(ep.id);
        } else {
          keptEpisodes.push(ep);
        }
      }
      state.resolutionEpisodes = keptEpisodes;

      const keptMastery: SkillMasteryRecord[] = [];
      let purgedMasteryRecords = 0;
      for (const m of state.masteryRecords) {
        if ((cleanPid && m.projectId === cleanPid) || matchesTokens(JSON.stringify(m))) {
          purgedMasteryRecords += 1;
          purgedNodeIds.push(`mastery:${m.skillId}`);
        } else {
          keptMastery.push(m);
        }
      }
      state.masteryRecords = keptMastery;

      const nextProjects: Record<string, ProjectMeta> = {};
      for (const [pid, meta] of Object.entries(state.projects)) {
        if ((cleanPid && pid === cleanPid) || matchesTokens(JSON.stringify(meta))) {
          purgedNodeIds.push(`project:${pid}`);
        } else {
          nextProjects[pid] = meta;
        }
      }
      state.projects = nextProjects;

      const remainingAst =
        cleanPid && Object.hasOwn(state.astGraphs, cleanPid)
          ? state.astGraphs[cleanPid]
          : undefined;
      const pidResiduals = cleanPid
        ? state.facts.filter((f) => f.projectId === cleanPid).length +
          (remainingAst ? remainingAst.symbols.length + remainingAst.edges.length : 0) +
          state.resolutionEpisodes.filter((ep) => ep.projectId === cleanPid).length +
          state.masteryRecords.filter((m) => m.projectId === cleanPid).length +
          (Object.hasOwn(state.projects, cleanPid) ? 1 : 0)
        : 0;
      const tokenResiduals =
        needles.length > 0
          ? state.facts.filter((f) => matchesTokens(JSON.stringify(f))).length +
            Object.values(state.astGraphs).filter((a) => matchesTokens(JSON.stringify(a))).length +
            state.resolutionEpisodes.filter((ep) => matchesTokens(JSON.stringify(ep))).length +
            state.masteryRecords.filter((m) => matchesTokens(JSON.stringify(m))).length +
            Object.values(state.projects).filter((p) => matchesTokens(JSON.stringify(p))).length
          : 0;
      const residualRows = pidResiduals + tokenResiduals;

      if (purgedNodeIds.length > 0) {
        await this.persistInternal(state);
      }

      return {
        projectId: cleanPid,
        purgedFactNodes,
        purgedAstSymbols,
        purgedAstEdges,
        purgedResolutionEpisodes,
        purgedMasteryRecords,
        purgedNodeIds,
        residualRows,
      };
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

// ─── Local MCP-Compatible Tool Provider ───────────────────────────────────────

export const PROJECT_GRAPH_MCP_SERVER_ID = "project_graph" as const;

export const PROJECT_GRAPH_MCP_TOOL_NAMES = [
  "project_graph_query",
  "repo_symbol_graph",
  "project_resolution_episodes",
] as const;
export type ProjectGraphMcpToolName = (typeof PROJECT_GRAPH_MCP_TOOL_NAMES)[number];

export interface LocalMcpToolDescriptor {
  readonly name: ProjectGraphMcpToolName;
  readonly prefixedName: `mcp:${typeof PROJECT_GRAPH_MCP_SERVER_ID}.${ProjectGraphMcpToolName}`;
  readonly description: string;
  readonly readOnlyHint: true;
  readonly inputSchema: Record<string, unknown>;
}

export interface ProjectGraphLocalMcpProvider {
  readonly serverId: typeof PROJECT_GRAPH_MCP_SERVER_ID;
  listTools(): readonly LocalMcpToolDescriptor[];
  callTool(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ ok: boolean; tool: string; result?: unknown; error?: string }>;
}

const LOCAL_MCP_TOOL_DESCRIPTORS: readonly LocalMcpToolDescriptor[] = [
  {
    name: "project_graph_query",
    prefixedName: "mcp:project_graph.project_graph_query",
    description:
      "Query bi-temporal project facts in owner_projects (active-only or point-in-time asOfValid/asOfIngested time-travel).",
    readOnlyHint: true,
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        entity: { type: "string" },
        attribute: { type: "string" },
        query: { type: "string" },
        asOfValid: { type: "string" },
        asOfIngested: { type: "string" },
        includeSuperseded: { type: "boolean" },
        limit: { type: "number" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "repo_symbol_graph",
    prefixedName: "mcp:project_graph.repo_symbol_graph",
    description:
      "Query RepoGraph AST symbol definitions, callers, callees, and imports for a workspace project.",
    readOnlyHint: true,
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        symbolName: { type: "string" },
        file: { type: "string" },
        direction: { type: "string", enum: ["callers", "callees", "both"] },
        depth: { type: "number" },
        limit: { type: "number" },
      },
      required: ["projectId"],
      additionalProperties: false,
    },
  },
  {
    name: "project_resolution_episodes",
    prefixedName: "mcp:project_graph.project_resolution_episodes",
    description:
      "Query persistent Resolution Episodes or match a recurring build/linker/asset failure (e.g. LNK2019) to verified past fixes.",
    readOnlyHint: true,
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        errorCode: { type: "string" },
        errorText: { type: "string" },
        branch: { type: "string" },
        targetName: { type: "string" },
        includeSuperseded: { type: "boolean" },
        limit: { type: "number" },
      },
      additionalProperties: false,
    },
  },
];

function stripMcpPrefix(name: string): string {
  const prefix = `mcp:${PROJECT_GRAPH_MCP_SERVER_ID}.`;
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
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
    async callTool(toolName, args) {
      const store = getStore();
      const shortName = stripMcpPrefix(toolName.trim());
      if (!store) {
        return {
          ok: false,
          tool: shortName,
          error: "ProjectKnowledgeGraphStore is unavailable (vault locked or not initialized).",
        };
      }
      try {
        if (shortName === "project_graph_query") {
          const facts = await store.queryFacts({
            ...(typeof args["projectId"] === "string" ? { projectId: args["projectId"] } : {}),
            ...(typeof args["entity"] === "string" ? { entity: args["entity"] } : {}),
            ...(typeof args["attribute"] === "string" ? { attribute: args["attribute"] } : {}),
            ...(typeof args["query"] === "string" ? { query: args["query"] } : {}),
            ...(typeof args["asOfValid"] === "string" ? { asOfValid: args["asOfValid"] } : {}),
            ...(typeof args["asOfIngested"] === "string" ? { asOfIngested: args["asOfIngested"] } : {}),
            ...(args["includeSuperseded"] === true ? { includeSuperseded: true } : {}),
            ...(typeof args["limit"] === "number" ? { limit: args["limit"] } : {}),
          });
          return { ok: true, tool: shortName, result: { count: facts.length, facts } };
        }
        if (shortName === "repo_symbol_graph") {
          const projectId = typeof args["projectId"] === "string" ? args["projectId"].trim() : "";
          if (!projectId) {
            return { ok: false, tool: shortName, error: 'repo_symbol_graph requires "projectId".' };
          }
          const direction =
            args["direction"] === "callers" ||
            args["direction"] === "callees" ||
            args["direction"] === "both"
              ? args["direction"]
              : "both";
          const res = await store.queryProjectSymbols(projectId, {
            ...(typeof args["symbolName"] === "string" ? { symbolName: args["symbolName"] } : {}),
            ...(typeof args["file"] === "string" ? { file: args["file"] } : {}),
            direction,
            ...(typeof args["depth"] === "number" ? { depth: args["depth"] } : {}),
            ...(typeof args["limit"] === "number" ? { limit: args["limit"] } : {}),
          });
          if (!res) {
            return {
              ok: false,
              tool: shortName,
              error: `No indexed AST symbol graph for project "${projectId}".`,
            };
          }
          return { ok: true, tool: shortName, result: res };
        }
        if (shortName === "project_resolution_episodes") {
          const projectId = typeof args["projectId"] === "string" ? args["projectId"].trim() : "";
          const errorCode = typeof args["errorCode"] === "string" ? args["errorCode"].trim() : "";
          const errorText = typeof args["errorText"] === "string" ? args["errorText"].trim() : "";
          if (projectId && (errorCode || errorText)) {
            const match = await store.matchRecurringFailure({
              projectId,
              ...(errorCode ? { errorCode } : {}),
              ...(errorText ? { errorText } : {}),
              ...(typeof args["branch"] === "string" ? { branch: args["branch"] } : {}),
              ...(typeof args["targetName"] === "string" ? { targetName: args["targetName"] } : {}),
              // Enforce strictly read-only MCP contract (`readOnlyHint: true`): zero state mutation or disk writes.
              recordRecurrence: false,
            });
            return { ok: true, tool: shortName, result: match };
          }
          const episodes = await store.listResolutionEpisodes({
            ...(projectId ? { projectId } : {}),
            ...(args["includeSuperseded"] === true ? { includeSuperseded: true } : {}),
            ...(typeof args["limit"] === "number" ? { limit: args["limit"] } : {}),
          });
          return { ok: true, tool: shortName, result: { count: episodes.length, episodes } };
        }
        return {
          ok: false,
          tool: shortName,
          error: `Unknown project_graph MCP tool "${toolName}".`,
        };
      } catch (err) {
        return {
          ok: false,
          tool: shortName,
          error: withoutSecrets(err instanceof Error ? err.message : String(err)),
        };
      }
    },
  };
}
