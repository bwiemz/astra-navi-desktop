import type { AgentSpecMonitor } from "../agentSpecMonitor.ts";
import type { McpElicitationCaptainPrompt, McpElicitationController } from "../mcpElicitation.ts";
import type {
  McpLockfileStore,
  McpLockfileVerificationResult,
  McpSchemaFieldChange,
  McpToolSchemaDiff,
} from "../mcpLockfile.ts";
import type { PolicyContext } from "../permissions.ts";
import type { ToolSequenceGuard } from "../riskRules.ts";

export type McpLauncherViolationCode =
  | "MCP_SHELL_WRAPPER"
  | "MCP_UNPINNED_PACKAGE"
  | "MCP_PRIVILEGE_WRAPPER";

export interface McpLauncherFinding {
  code: McpLauncherViolationCode;
  severity: "critical";
  message: string;
  remediation: string;
}

export interface McpLauncherValidationResult {
  ok: boolean;
  blocked: boolean;
  violations: McpLauncherFinding[];
  warnings: string[];
}

export type McpToolPermissionMode = "auto-read-only" | "ask" | "deny";

export interface McpToolScopeOptions {
  allowedTools?: readonly string[];
  deniedTools?: readonly string[];
  toolPermissions?: Readonly<Record<string, McpToolPermissionMode>>;
}

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export interface McpResourceDescriptor {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
}

export interface McpCallResult {
  content: { type: string; text?: string; [key: string]: unknown }[];
  textSummary: string;
  isError: boolean;
  /** Always true: remote/external MCP outputs are untrusted text per security policy. */
  outsideText: true;
}

export interface McpInitializeResult {
  protocolVersion: string;
  capabilities: Record<string, unknown>;
  serverInfo?: { name?: string; version?: string };
}

export interface RejectedServerRequest {
  method: string;
  id: string | number;
  reason: string;
}

/** How one request may be given up: when `signal` aborts, the request is abandoned. */
export interface McpRequestOptions {
  signal?: AbortSignal;
}


export interface McpServerNotification {
  method: string;
  params?: Record<string, unknown>;
}

export interface McpServerRequest {
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

export interface McpTransport {
  connect(): Promise<void>;
  /**
   * Sends one request. When `options.signal` aborts first, the request rejects at once and the
   * server is told to stop working on it (`notifications/cancelled`), where the transport can.
   */
  request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: McpRequestOptions,
  ): Promise<T>;
  notify(method: string, params?: Record<string, unknown>): Promise<void>;
  close(): Promise<void>;
  /** Optional live-liveness check (e.g. active child process for stdio). */
  isConnected?(): boolean;
  /** Optional callback fired when an active transport drops unexpectedly (e.g. crashed process). */
  onDisconnect?(listener: (reason: string) => void): void;
  /** Optional callback fired when a disallowed server-initiated request (e.g. MCP Sampling) is rejected. */
  onRejectedServerRequest?(listener: (event: RejectedServerRequest) => void): void;
  /** Optional callback fired when the server pushes a JSON-RPC notification (e.g. `notifications/tools/list_changed`). */
  onNotification?(listener: (notification: McpServerNotification) => void): void;
  /** Optional handler for explicitly allowed server-initiated requests (MCP 2026-07-28 `elicitation/create`). */
  onServerRequest?(handler: ((request: McpServerRequest) => Promise<unknown>) | null): void;
}

export interface PendingRpc {
  resolve(value: unknown): void;
  reject(err: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export interface McpCallGuard {
  policyContext?: PolicyContext;
  onOutsideText?: () => void;
  confirm?: (reason: string, sensitive: boolean) => Promise<boolean>;
  /** True only when the outer `guarded()` policy gate already evaluated `verdictForTool` and obtained human approval. */
  callerApproved?: boolean;
  /**
   * Optional SHA-256 tool schema pin captured at user approval / tool binding time (`MCPTox`/`MCPSecBench`).
   * If the live tool's canonical digest differs, execution halts fail-closed immediately.
   */
  expectedSchemaSha256?: string;
  /** When true, re-fetches `tools/list` and cryptographically re-verifies pins before invoking `tools/call`. */
  reverifySchemaBeforeCall?: boolean;
  /** Gives the call up: a call not yet made is not made, and one in flight is abandoned. */
  signal?: AbortSignal;
  /** Optional interactive Captain prompt for server-initiated MCP 2026-07-28 `elicitation/create`. */
  elicitationPrompt?: McpElicitationCaptainPrompt;
  /** Optional `AgentSpecMonitor` enforced during server-initiated MCP URL elicitations. */
  agentSpec?: AgentSpecMonitor;
}

export interface McpServerRuntimeStatus {
  id: string;
  connected: boolean;
  tools: readonly McpToolDescriptor[];
  error: string | null;
  lockfileDrift?: McpLockfileVerificationResult | null;
  warnings?: readonly string[];
}

export type McpLockfileMode = "tofu" | "strict" | "off";

export interface McpHubOptions {
  /** Initial delay before auto-reconnecting a crashed MCP server (default 1000ms). */
  reconnectBaseMs?: number;
  /** Cap for exponential backoff between reconnect attempts (default 30000ms). */
  reconnectMaxMs?: number;
  /** Maximum consecutive automatic reconnect attempts after a crash (default 5; 0 disables). */
  maxReconnectAttempts?: number;
  /** How long a server must stay connected before resetting consecutive crash backoff (default 30000ms). */
  stableConnectionMs?: number;
  /** Optional pre-configured canonical SHA-256 lockfile store (`mcp-tools.lock.json`). */
  lockfile?: McpLockfileStore;
  /** Optional path to persist `mcp-tools.lock.json` automatically. */
  lockfilePath?: string;
  /**
   * Lockfile enforcement mode:
   * - `"tofu"` (default): pins tools on initial connect of a newly seen server, then fails closed on any subsequent drift or shadow tool.
   * - `"strict"`: fails closed even on first connect until human signs off via `approveServerLockfile()` / `approvePendingDrift()`.
   * - `"off"`: disables lockfile enforcement (testing/migration only).
   */
  lockfileMode?: McpLockfileMode;
  /** Optional shared sliding-window cross-tool sequence guard (OWASP MCP10). */
  sequenceGuard?: ToolSequenceGuard;
  /** Optional MCP `2026-07-28` form/URL elicitation security controller. */
  elicitationController?: McpElicitationController;
  /** Optional interactive Captain prompt wired into the default `McpElicitationController`. */
  elicitationPrompt?: McpElicitationCaptainPrompt;
}

/** A server refused because its tools changed since they were pinned, for the user to review. */
export interface McpPendingDriftReview {
  serverId: string;
  /** Names the definitions the server offers now; approving must name the same one. */
  fingerprint: string;
  reason: string;
  /** Every changed, added and removed tool written out whole, before and after: what is approved. */
  summary: string;
  changes: {
    kind: McpToolSchemaDiff["kind"];
    toolName: string;
    fields: McpSchemaFieldChange[];
  }[];
}
