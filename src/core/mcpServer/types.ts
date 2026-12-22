import type { ActionLog } from "../actionLog.ts";
import type { CapabilityGrant, CapabilityGrantStore } from "../capabilityGrants.ts";
import type { CostAuditLog } from "../costAudit.ts";
import type { EncryptedStore, KeyringSecretBackend } from "../encryptedStore.ts";
import type { EpisodicGraph } from "../episodic.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import type { GuidedCoach } from "../guidedCoach.ts";
import type {
  ListenerTokenInput,
  McpServerScope,
  MemoryAccessScope,
  NormalizedMemoryAccessScope,
} from "../listenerSecurity.ts";
import type { Memory, MemoryStore } from "../memory.ts";
import type { PolicyContext } from "../permissions.ts";
import type { ToolSequenceGuard } from "../riskRules.ts";
import type { LocalSecretBackendProbe } from "../secrets.ts";

export interface McpTokenBinding {
  principal: string;
  taskId?: string;
  scopes?: readonly string[];
  memoryScope?: MemoryAccessScope;
}

export interface McpServerOptions {
  transport?: "stdio" | "http";
  host?: string;
  port?: number;
  dataDir?: string;
  encryptedStore?: EncryptedStore;
  keyring?: KeyringSecretBackend;
  secretBackend?: LocalSecretBackendProbe;
  passphrase?: string;
  bearerToken?: string;
  bearerTokenScopes?: readonly string[];
  bearerTokenMemoryScope?: MemoryAccessScope;
  tokens?: readonly ListenerTokenInput[];
  /** Server-side mapping of bearer tokens to authenticated principals and optional bound taskIds. */
  tokenBindings?: Readonly<Record<string, McpTokenBinding>>;
  /** Server-configured principal identity when using single bearerToken or stdio transport. */
  principal?: string;
  allowedHosts?: readonly string[];
  allowedOrigins?: readonly string[];
  rateLimitPerMinute?: number;
  rateLimitNow?: () => number;
  maxBodyBytes?: number;
  maxSseClients?: number;
  maxSseClientsPerClient?: number;
  sseHeartbeatMs?: number;
  headersTimeoutMs?: number;
  requestTimeoutMs?: number;
  keepAliveTimeoutMs?: number;
  maxConnections?: number;
  memory?: MemoryStore;
  episodicGraph?: EpisodicGraph;
  exclusionPolicy?: ExclusionPolicy;
  grants?: CapabilityGrantStore;
  activeGrant?: CapabilityGrant;
  taskId?: string;
  policyContext?: PolicyContext | (() => PolicyContext);
  sequenceGuard?: ToolSequenceGuard;
  actionLog?: ActionLog;
  costAudit?: CostAuditLog;
  coach?: GuidedCoach;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  serverInfo?: { name: string; version: string };
}

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean };
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface AuthenticatedMcpIdentity {
  tokenId: string;
  principal: string;
  taskId: string | null;
  strictPrincipal: boolean;
  scopes: readonly string[];
  memoryScope: NormalizedMemoryAccessScope;
}

export type McpGrantCheckResult =
  | { ok: true; grantId?: string; taskId?: string; pathGlobs?: readonly string[] }
  | { ok: false; reason: string };

export interface McpRpcResult {
  hasResponse: boolean;
  response?: Record<string, unknown>;
  issuedSessionId?: string;
}

export interface McpGrantCheckHost {
  readonly options: McpServerOptions;
  readonly transport: "stdio" | "http";
  readonly sessionAuth: Map<string, AuthenticatedMcpIdentity>;
}

export interface McpRpcHost extends McpGrantCheckHost {
  readonly protocolVersion: string;
  readonly serverInfo: { name: string; version: string };
  readonly memory: MemoryStore | null;
  readonly episodicGraph: EpisodicGraph | null;
  resolveStdioIdentity(): AuthenticatedMcpIdentity;
  resolvePolicyContext(): PolicyContext;
  getExclusionPolicy(): ExclusionPolicy | undefined;
  getSequenceGuard(ctx?: PolicyContext): ToolSequenceGuard;
  hasScope(identity: AuthenticatedMcpIdentity | undefined, scope: McpServerScope): boolean;
  isMemoryAllowed(
    m: Memory,
    ctx?: PolicyContext,
    pathGlobs?: readonly string[],
    authIdentity?: AuthenticatedMcpIdentity,
  ): boolean;
  listFilteredMemories(
    ctx?: PolicyContext,
    pathGlobs?: readonly string[],
    authIdentity?: AuthenticatedMcpIdentity,
  ): Memory[];
  recordAudit(
    tool: string,
    detail: string,
    outcome: "done" | "failed" | "refused",
    grantId?: string,
    taskId?: string,
  ): void;
}
