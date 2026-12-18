/**
 * Browser-safe shared IPC contract for the Phase v7.0 Workbench *Tool Catalog & Search* inspector
 * (`src/main/toolCatalogIpc.ts` -> `src/preload/workbench.ts` -> `src/renderer/src/workbench/toolCatalogPanel.ts`).
 *
 * Strictly zero Node builtins so both `tsconfig.node.json` and `tsconfig.web.json` import cleanly.
 */

export const TOOL_CATALOG_IPC_CHANNELS = {
  snapshot: "tool-catalog:snapshot",
  search: "tool-catalog:search",
  sync: "tool-catalog:sync",
} as const;

export type ToolCatalogIpcChannel =
  (typeof TOOL_CATALOG_IPC_CHANNELS)[keyof typeof TOOL_CATALOG_IPC_CHANNELS];

export type ToolCatalogCategory =
  | "builtin"
  | "mcp"
  | "webmcp"
  | "matter"
  | "a2a"
  | "plugin"
  | "workflow";

export interface ToolCatalogPolicyBadgeView {
  trustLevel:
    | "trusted_local"
    | "mcp10_dual_gate"
    | "webmcp_untrusted"
    | "matter_local_gated"
    | "a2a_mtls_signed"
    | "plugin_sandboxed";
  label: string;
  taintsOnOutput: boolean;
  requiresApproval: boolean;
  readOnly: boolean;
  mcp10DualGate: boolean;
}

export interface ToolCatalogEntryView {
  name: string;
  category: ToolCatalogCategory;
  tier: 0 | 1;
  description: string;
  requiredParams: string[];
  paramNames: string[];
  paramSummary: string;
  policyBadge: ToolCatalogPolicyBadgeView;
  schemaSha256: string;
}

export interface ToolCatalogSearchHitView extends ToolCatalogEntryView {
  bm25Score: number;
  tdwaScore: number;
  combinedScore: number;
}

export interface ToolCatalogSnapshotView {
  revision: number;
  tier0Count: number;
  deferredCount: number;
  totalIndexedCount: number;
  tier0PrefixTokensEstimate: number;
  tier0PrefixTokenBudget: number;
  withinPrefixBudget: boolean;
  tier0PrefixSha256: string;
  messages0Mutations: 0;
  mcpSyncFingerprint: string;
  categoryCounts: Record<ToolCatalogCategory, number>;
  tier0Tools: string[];
  tools: ToolCatalogEntryView[];
  lastUpdatedAtMs: number;
}

export interface ToolCatalogSearchRequest {
  query: string;
  category?: ToolCatalogCategory | "all";
  topK?: number;
  includeTier0?: boolean;
}

export interface ToolCatalogSearchResponse {
  query: string;
  category: ToolCatalogCategory | "all";
  totalIndexedCount: number;
  latencyMs: number;
  hits: ToolCatalogSearchHitView[];
}

export interface ToolCatalogWorkbenchBridge {
  getSnapshot(): Promise<ToolCatalogSnapshotView>;
  search(request: ToolCatalogSearchRequest): Promise<ToolCatalogSearchResponse>;
  sync(): Promise<ToolCatalogSnapshotView>;
}
