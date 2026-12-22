import type { RepoSymbolQueryInput, RepoSymbolQueryResult } from "../repoAstGraph.ts";
import { withoutSecrets } from "../secrets.ts";
import type {
  LocalMcpToolDescriptor,
  MatchRecurringFailureInput,
  ProjectFactNode,
  ProjectFactQueryInput,
  RecurringFailureResolutionOffer,
  ResolutionEpisode,
} from "./types.ts";

export const PROJECT_GRAPH_MCP_SERVER_ID = "project_graph" as const;

export const PROJECT_GRAPH_MCP_TOOL_NAMES = [
  "project_graph_query",
  "repo_symbol_graph",
  "project_resolution_episodes",
] as const;

export const LOCAL_MCP_TOOL_DESCRIPTORS: readonly LocalMcpToolDescriptor[] = [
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

export interface ProjectGraphMcpStoreLike {
  queryFacts(query?: ProjectFactQueryInput): Promise<ProjectFactNode[]>;
  queryProjectSymbols(
    projectId: string,
    query?: RepoSymbolQueryInput,
  ): Promise<RepoSymbolQueryResult | null>;
  matchRecurringFailure(
    input: MatchRecurringFailureInput,
  ): Promise<RecurringFailureResolutionOffer>;
  listResolutionEpisodes(options?: {
    projectId?: string;
    includeSuperseded?: boolean;
    limit?: number;
  }): Promise<ResolutionEpisode[]>;
}

function stripMcpPrefix(name: string): string {
  const prefix = `mcp:${PROJECT_GRAPH_MCP_SERVER_ID}.`;
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

export async function dispatchProjectGraphMcpCall(
  getStore: () => ProjectGraphMcpStoreLike | null,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ ok: boolean; tool: string; result?: unknown; error?: string }> {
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
}
