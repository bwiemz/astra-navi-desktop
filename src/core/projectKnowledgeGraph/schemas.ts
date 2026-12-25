import { z } from "zod";
import { lazySchema } from "../../shared/lazySchema.ts";
import { cleanText } from "./helpers.ts";
import type { ProjectKnowledgeGraphState, ProjectMeta } from "./types.ts";

const OWNER_PROJECTS_KEY = "owner_projects" as const;

export const PROJECT_FACT_KINDS = [
  "architecture_decision",
  "bug_status",
  "refactor",
  "dependency",
  "build_config",
  "custom",
] as const;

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

export const FORBIDDEN_PROJECT_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
]);

export const ProjectFactNodeSchema = lazySchema(() => z.object({
  id: z.string().min(1).max(128),
  partition: z.literal(OWNER_PROJECTS_KEY).default(OWNER_PROJECTS_KEY),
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
}));

export const MarkAnchorRefSchema = lazySchema(() => z.object({
  label: z.enum(["A", "B"]),
  kind: z.enum(["file", "log"]),
  path: z.string().max(320),
  line: z.number().int().min(1),
  branch: z.string().max(160).nullable().default(null),
}));

export const ResolutionEpisodeSchema = lazySchema(() => z.object({
  id: z.string().min(1).max(128),
  partition: z.literal(OWNER_PROJECTS_KEY).default(OWNER_PROJECTS_KEY),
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
}));

export const SkillMasteryRecordSchema = lazySchema(() => z.object({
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
}));

export const RepoAstSymbolSchema = lazySchema(() => z.object({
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
}));

export const RepoAstEdgeSchema = lazySchema(() => z.object({
  fromSymbolId: z.string().min(1).max(400),
  toSymbolId: z.string().min(1).max(400),
  toName: z.string().min(1).max(320),
  kind: z.enum(["imports", "calls", "extends", "implements"]),
  file: z.string().min(1).max(320),
  line: z.number().int().min(1),
  resolved: z.boolean(),
}));

export const RepoAstRejectedPathSchema = lazySchema(() => z.object({
  path: z.string().max(320),
  reason: z.enum([
    "symlink_rejected",
    "outside_workspace",
    "sensitive_path",
    "too_large",
    "unreadable",
  ]),
}));

export const RepoAstGraphSnapshotSchema = lazySchema(() => z.object({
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
}));

export const ProjectMetaSchema = lazySchema(() => z.object({
  projectId: z.string().min(1).max(128),
  name: z.string().min(1).max(160),
  rootDir: z.string().max(512).nullable().default(null),
  defaultBranch: z.string().max(160).nullable().default(null),
  createdAt: z.string().min(1).max(64),
  updatedAt: z.string().min(1).max(64),
}));

export const ProjectKnowledgeGraphStateSchema = lazySchema(() => z.object({
  schemaVersion: z.literal(1),
  partition: z.literal(OWNER_PROJECTS_KEY),
  projects: z.record(z.string(), ProjectMetaSchema).default({}),
  facts: z.array(ProjectFactNodeSchema).max(20_000).default([]),
  resolutionEpisodes: z.array(ResolutionEpisodeSchema).max(5_000).default([]),
  astGraphs: z.record(z.string(), RepoAstGraphSnapshotSchema).default({}),
  masteryRecords: z.array(SkillMasteryRecordSchema).max(2_000).default([]),
  updatedAt: z.string().min(1).max(64),
}));

export function emptyProjectGraphState(nowIso: string): ProjectKnowledgeGraphState {
  return {
    schemaVersion: 1,
    partition: OWNER_PROJECTS_KEY,
    projects: {},
    facts: [],
    resolutionEpisodes: [],
    astGraphs: {},
    masteryRecords: [],
    updatedAt: nowIso,
  };
}

export function assertSafeProjectId(rawProjectId: string): string {
  const clean = cleanText(rawProjectId, 128);
  if (!clean || FORBIDDEN_PROJECT_KEYS.has(clean)) {
    throw new Error(`Invalid or reserved projectId "${rawProjectId.slice(0, 64)}".`);
  }
  return clean;
}

export function ensureProjectMetaEntry(
  state: ProjectKnowledgeGraphState,
  projectId: string,
  nowMs: number,
  extras?: { name?: string; rootDir?: string | null; defaultBranch?: string | null },
): ProjectMeta {
  const safeId = assertSafeProjectId(projectId);
  const nowIso = new Date(nowMs).toISOString();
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
