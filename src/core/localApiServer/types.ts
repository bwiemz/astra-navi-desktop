import type { A2aPolicyEngine } from "../a2aPolicyEngine.ts";
import type { A2aTransport } from "../a2aTransport.ts";
import type { ActionLog } from "../actionLog.ts";
import type { AgentQueueManager } from "../agentQueue.ts";
import type { CapabilityGrantStore } from "../capabilityGrants.ts";
import type { CostAuditLog } from "../costAudit.ts";
import type { EncryptedStore, KeyringSecretBackend } from "../encryptedStore.ts";
import type { EpisodicGraph } from "../episodic.ts";
import type { LocalEventBus } from "../eventBus.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import type {
  ListenerTokenInput,
  LocalApiScope,
  MemoryAccessScope,
} from "../listenerSecurity.ts";
import type { McpHub } from "../mcpClient.ts";
import type { McpServer } from "../mcpServer.ts";
import type { MemoryStore } from "../memory.ts";
import type { OfflineCoordinator } from "../offlineCoordinator.ts";
import type { PolicyContext } from "../permissions.ts";
import type { LocalSecretBackendProbe } from "../secrets.ts";
import type { WorkflowRecorder } from "../workflowRecorder.ts";
import type { WorkflowRunner } from "../workflowRunner.ts";

export interface LocalApiServerOptions {
  host?: string;
  port?: number;
  bearerToken?: string;
  bearerTokenScopes?: readonly LocalApiScope[];
  bearerTokenMemoryScope?: MemoryAccessScope;
  tokens?: readonly ListenerTokenInput[];
  allowedHosts?: readonly string[];
  allowedOrigins?: readonly string[];
  dataDir?: string;
  encryptedStore?: EncryptedStore;
  keyring?: KeyringSecretBackend;
  secretBackend?: LocalSecretBackendProbe;
  passphrase?: string;
  memory?: MemoryStore;
  episodicGraph?: EpisodicGraph;
  exclusionPolicy?: ExclusionPolicy;
  offlineCoordinator?: OfflineCoordinator;
  eventBus?: LocalEventBus;
  capabilityGrants?: CapabilityGrantStore;
  policyContext?: PolicyContext | (() => PolicyContext);
  actionLog?: ActionLog;
  costAudit?: CostAuditLog;
  agentQueue?: AgentQueueManager | (() => AgentQueueManager | null | undefined);
  workflowRecorder?: WorkflowRecorder | (() => WorkflowRecorder | null | undefined);
  workflowRunner?: WorkflowRunner;
  mcpHub?: McpHub;
  mcpServer?: McpServer | (() => McpServer | null | undefined);
  a2aPolicy?: A2aPolicyEngine | (() => A2aPolicyEngine | null | undefined);
  a2aTransport?: A2aTransport | (() => A2aTransport | null | undefined);
  rateLimitPerMinute?: number;
  rateLimitNow?: () => number;
  maxBodyBytes?: number;
  maxSseClients?: number;
  maxSseClientsPerClient?: number;
  sseHeartbeatMs?: number;
  headersTimeoutMs?: number;
  requestTimeoutMs?: number;
  keepAliveTimeoutMs?: number;
}

export interface WyomingBridgeLike {
  start(): Promise<{ host: string; port: number }>;
  stop(): Promise<void>;
  address(): { host: string; port: number } | null;
}

export interface ListenerRuntimeState {
  enabled: boolean;
  running: boolean;
  host: string;
  port: number;
  baseUrl: string | null;
  lanOptIn?: boolean;
  error: string | null;
}

export interface ListenersRuntimeStatus {
  localApi: ListenerRuntimeState;
  mcpServer: ListenerRuntimeState;
  a2a: ListenerRuntimeState;
  wyoming: ListenerRuntimeState;
  sync?: ListenerRuntimeState;
}
