import type { MasteryLevel, AdaptiveScaffoldingProfile } from "../lessonFading.ts";
import type { EncryptedStore } from "../encryptedStore.ts";
import type { SkillMasteryRecord } from "../lessonFading.ts";
import type { RepoAstGraphSnapshot } from "../repoAstGraph.ts";

export type ProjectFactKind =
  | "architecture_decision"
  | "bug_status"
  | "refactor"
  | "dependency"
  | "build_config"
  | "custom";

export type ProjectFactSource =
  | "owner_direct"
  | "build_watch"
  | "story_offer"
  | "these_two"
  | "episodic"
  | "workflow_recorder"
  | "repo_ast"
  | "agent_inferred";

export interface ProjectFactNode {
  id: string;
  partition: "owner_projects";
  projectId: string;
  entity: string;
  attribute: string;
  value: string;
  summary: string;
  kind: ProjectFactKind;
  validFrom: string;
  validTo: string | null;
  explicitValidTo: string | null;
  ingestedAt: string;
  source: ProjectFactSource;
  supersededBy: string | null;
  supersededAt: string | null;
  branch: string | null;
  commitSha: string | null;
  relatedFiles: string[];
  relatedSymbols: string[];
  tags: string[];
  provenanceParents: string[];
}

export interface MarkAnchorRef {
  label: "A" | "B";
  kind: "file" | "log";
  path: string;
  line: number;
  branch: string | null;
}

export interface ResolutionEpisode {
  id: string;
  partition: "owner_projects";
  projectId: string;
  projectName: string;
  branch: string | null;
  targetName: string | null;
  errorCode: string | null;
  errorSignature: string;
  summary: string;
  fixSummary: string;
  fixSteps: string[];
  workflowId: string | null;
  storyId: string | null;
  episodeIds: number[];
  markAnchors: MarkAnchorRef[];
  occurredAt: string;
  resolvedAt: string;
  validFrom: string;
  validTo: string | null;
  ingestedAt: string;
  supersededBy: string | null;
  source: ProjectFactSource;
  verifiedFix: boolean;
  recurrenceCount: number;
}

export interface ProjectMeta {
  projectId: string;
  name: string;
  rootDir: string | null;
  defaultBranch: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectKnowledgeGraphState {
  schemaVersion: 1;
  partition: "owner_projects";
  projects: Record<string, ProjectMeta>;
  facts: ProjectFactNode[];
  resolutionEpisodes: ResolutionEpisode[];
  astGraphs: Record<string, RepoAstGraphSnapshot>;
  masteryRecords: SkillMasteryRecord[];
  updatedAt: string;
}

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

export type ProjectGraphMcpToolName =
  | "project_graph_query"
  | "repo_symbol_graph"
  | "project_resolution_episodes";

export interface LocalMcpToolDescriptor {
  readonly name: ProjectGraphMcpToolName;
  readonly prefixedName: `mcp:project_graph.${ProjectGraphMcpToolName}`;
  readonly description: string;
  readonly readOnlyHint: true;
  readonly inputSchema: Record<string, unknown>;
}

export interface ProjectGraphLocalMcpProvider {
  readonly serverId: "project_graph";
  listTools(): readonly LocalMcpToolDescriptor[];
  callTool(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ ok: boolean; tool: string; result?: unknown; error?: string }>;
}

export type StrictIsoTimestampParser = (
  raw: string,
  fieldName: string,
) => { readonly iso: string; readonly ms: number };
