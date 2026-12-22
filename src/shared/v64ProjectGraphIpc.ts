import type {
  ErasureCascadePreviewResult,
  ErasureCascadeReceipt,
} from "../core/erasureCascade.ts";
import type {
  AdaptiveScaffoldingProfile,
  AntiCollapseTurnDecision,
  MasteryLevel,
  SkillMasteryRecord,
} from "../core/lessonFading.ts";
import type {
  LocalMcpToolDescriptor,
  ProjectFactKind,
  ProjectFactNode,
  ProjectFactQueryInput,
  ProjectFactSource,
  ProjectMeta,
  RecurringFailureResolutionOffer,
  ResolutionEpisode,
} from "../core/projectKnowledgeGraph.ts";
import type { RepoAstGraphSnapshot, RepoSymbolQueryResult } from "../core/repoAstGraph.ts";

/**
 * Shared IPC contract for the Phase v6.4 Workbench *Project Timeline & Graph* tab.
 *
 * Preload (`src/preload/workbench.ts`) imports ONLY types from this module so Electron's
 * sandboxed preload remains 100% self-contained (`0` `out/preload/chunks/`).
 */

export const PROJECT_GRAPH_IPC_CHANNELS = {
  snapshot: "project-graph:snapshot",
  recordFact: "project-graph:record-fact",
  queryFacts: "project-graph:query-facts",
  indexWorkspace: "project-graph:index-workspace",
  querySymbols: "project-graph:query-symbols",
  recordEpisode: "project-graph:record-episode",
  matchFailure: "project-graph:match-failure",
  setMastery: "project-graph:set-mastery",
  resetMastery: "project-graph:reset-mastery",
  setShowFullSolution: "project-graph:set-show-full-solution",
  evaluatePracticeTurn: "project-graph:evaluate-practice-turn",
  previewEraseProject: "project-graph:preview-erase-project",
  eraseProject: "project-graph:erase-project",
  mcpCall: "project-graph:mcp-call",
} as const;

export interface ProjectGraphAstSummary {
  readonly projectId: string;
  readonly rootDir: string;
  readonly indexedAt: string;
  readonly parserBackend: RepoAstGraphSnapshot["parserBackend"];
  readonly fileCount: number;
  readonly symbolCount: number;
  readonly edgeCount: number;
  readonly rejectedCount: number;
}

export interface ProjectGraphMasteryView extends SkillMasteryRecord {
  readonly scaffolding: AdaptiveScaffoldingProfile;
}

export interface ProjectGraphWorkbenchSnapshot {
  readonly locked: boolean;
  readonly handsOff: boolean;
  readonly workspaceDir: string;
  readonly partition: "owner_projects";
  readonly projects: readonly ProjectMeta[];
  readonly activeFacts: readonly ProjectFactNode[];
  readonly supersededFacts: readonly ProjectFactNode[];
  readonly resolutionEpisodes: readonly ResolutionEpisode[];
  readonly astSummaries: readonly ProjectGraphAstSummary[];
  readonly masteryRecords: readonly ProjectGraphMasteryView[];
  readonly mcpTools: readonly LocalMcpToolDescriptor[];
}

export interface ProjectGraphRecordFactRequest {
  readonly projectId: string;
  readonly projectName?: string;
  readonly entity: string;
  readonly attribute: string;
  readonly value: string;
  readonly summary?: string;
  readonly kind?: ProjectFactKind;
  readonly validFrom?: string;
  readonly validTo?: string | null;
  readonly source?: ProjectFactSource;
  readonly branch?: string | null;
  readonly relatedFiles?: readonly string[];
  readonly relatedSymbols?: readonly string[];
}

export interface ProjectGraphIndexWorkspaceRequest {
  readonly projectId: string;
  readonly projectName?: string;
  readonly rootDir?: string;
  readonly maxFiles?: number;
}

export interface ProjectGraphQuerySymbolsRequest {
  readonly projectId: string;
  readonly symbolName?: string;
  readonly file?: string;
  readonly direction?: "callers" | "callees" | "both";
  readonly depth?: number;
  readonly limit?: number;
}

export interface ProjectGraphRecordEpisodeRequest {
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
  readonly occurredAt?: string;
  readonly resolvedAt?: string;
  readonly source?: ProjectFactSource;
}

export interface ProjectGraphMatchFailureRequest {
  readonly projectId: string;
  readonly errorCode?: string | null;
  readonly errorText?: string;
  readonly branch?: string | null;
  readonly targetName?: string | null;
}

export interface ProjectGraphSetMasteryRequest {
  readonly skillId: string;
  readonly skillName?: string;
  readonly projectId?: string;
  readonly level: MasteryLevel;
}

export interface ProjectGraphResetMasteryRequest {
  readonly skillId: string;
  readonly projectId?: string;
}

export interface ProjectGraphShowFullSolutionRequest {
  readonly skillId: string;
  readonly projectId?: string;
  readonly enabled: boolean;
}

export interface ProjectGraphPracticeTurnRequest {
  readonly skillId: string;
  readonly projectId?: string;
  readonly userUtterance: string;
  readonly currentHintRung: number;
  readonly stepTitle: string;
  readonly stepDiagnosticQuestion?: string;
  readonly stepTargetedClue?: string;
  readonly stepHighlightLabel?: string;
  readonly stepFullSolution: string;
}

export interface ProjectGraphErasePreviewResponse {
  readonly ok: boolean;
  readonly projectId: string;
  readonly preview?: ErasureCascadePreviewResult;
  readonly error?: string;
}

export interface ProjectGraphEraseRequest {
  readonly projectId: string;
  readonly reason?: string;
}

export interface ProjectGraphEraseResponse {
  readonly ok: boolean;
  readonly projectId: string;
  readonly residualRows: number;
  readonly receipt?: ErasureCascadeReceipt;
  readonly error?: string;
}

export interface ProjectGraphMcpCallRequest {
  readonly toolName: string;
  readonly args?: Record<string, unknown>;
}

export interface ProjectGraphWorkbenchBridge {
  getSnapshot(projectId?: string): Promise<ProjectGraphWorkbenchSnapshot>;
  recordFact(input: ProjectGraphRecordFactRequest): Promise<{
    ok: boolean;
    fact?: ProjectFactNode;
    supersededIds?: string[];
    error?: string;
  }>;
  queryFacts(input: ProjectFactQueryInput): Promise<{
    ok: boolean;
    facts: ProjectFactNode[];
    error?: string;
  }>;
  indexWorkspace(input: ProjectGraphIndexWorkspaceRequest): Promise<{
    ok: boolean;
    summary?: ProjectGraphAstSummary;
    rejectedCount?: number;
    error?: string;
  }>;
  querySymbols(input: ProjectGraphQuerySymbolsRequest): Promise<{
    ok: boolean;
    result?: RepoSymbolQueryResult;
    error?: string;
  }>;
  recordEpisode(input: ProjectGraphRecordEpisodeRequest): Promise<{
    ok: boolean;
    episode?: ResolutionEpisode;
    error?: string;
  }>;
  matchFailure(input: ProjectGraphMatchFailureRequest): Promise<{
    ok: boolean;
    offer?: RecurringFailureResolutionOffer;
    error?: string;
  }>;
  setMastery(input: ProjectGraphSetMasteryRequest): Promise<{
    ok: boolean;
    record?: ProjectGraphMasteryView;
    error?: string;
  }>;
  resetMastery(input: ProjectGraphResetMasteryRequest): Promise<{
    ok: boolean;
    record?: ProjectGraphMasteryView;
    error?: string;
  }>;
  setShowFullSolution(input: ProjectGraphShowFullSolutionRequest): Promise<{
    ok: boolean;
    record?: ProjectGraphMasteryView;
    error?: string;
  }>;
  evaluatePracticeTurn(input: ProjectGraphPracticeTurnRequest): Promise<{
    ok: boolean;
    decision?: AntiCollapseTurnDecision;
    error?: string;
  }>;
  previewEraseProject?(input: { projectId: string }): Promise<ProjectGraphErasePreviewResponse>;
  eraseProject(input: ProjectGraphEraseRequest): Promise<ProjectGraphEraseResponse>;
  mcpCall(input: ProjectGraphMcpCallRequest): Promise<{
    ok: boolean;
    tool: string;
    result?: unknown;
    error?: string;
  }>;
}
