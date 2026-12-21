import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { AstraDaemon, DaemonSubsystemContext } from "../daemon/runtime.ts";
import { A2aDaemonWiring } from "./a2aDaemon.ts";
import type { A2aPolicyEngine } from "./a2aPolicyEngine.ts";
import type { A2aTransport, A2aTransportOptions } from "./a2aTransport.ts";
import { A2A_FREE_BUSY_SKILL } from "./a2aTrustStore.ts";
import type { ActionLog } from "./actionLog.ts";
import {
  getDefaultWorkspaceWorkflowRuntime,
  type AgentJob,
  type AgentQueueManager,
} from "./agentQueue.ts";
import { canonicalizeGrantPathSync, type CapabilityGrantStore } from "./capabilityGrants.ts";
import type { Config } from "./config.ts";
import type { CostAuditLog } from "./costAudit.ts";
import { EncryptedStore, type KeyringSecretBackend } from "./encryptedStore.ts";
import { EpisodicGraph, type EpisodeRecord } from "./episodic.ts";
import { LocalEventBus } from "./eventBus.ts";
import {
  extractUrlCandidateFromRef,
  getCrossSlashAtPlusVariants,
  type ExclusionPolicy,
} from "./exclusionPolicy.ts";
import {
  ListenerClientTokens,
  isClientTokenListener,
  type ClientTokenListener,
} from "./listenerClientTokens.ts";
import {
  ALL_LOCAL_API_SCOPES,
  ALL_MCP_SERVER_SCOPES,
  DEFAULT_HTTP_REQUEST_TIMEOUT_MS,
  ListenerTokenRegistry,
  MCP_STDIO_IN_DAEMON_ERROR,
  PerClientRateLimiter,
  SseClientRegistry,
  applyHardenedHttpServerTimeouts,
  buildHardenedHttpServerOptions,
  disableSocketTimeoutForSse,
  extractBearerToken,
  formatHostForUrl,
  hearOutBytesFor,
  hearOutRequestBody,
  isMemoryInAccessScope,
  listenerTokenWeakness,
  normalizeClientIp,
  scrubSecretsRecursive,
  validateHttpHostHeader,
  validateHttpOriginHeader,
  validateListenerBindHost,
  weakListenerTokenMessage,
  type ListenerTokenInput,
  type LocalApiScope,
  type MemoryAccessScope,
  type MemoryScopeCandidate,
  type MemorySensitivity,
  type MemoryVisibility,
  type VerifiedListenerToken,
} from "./listenerSecurity.ts";
import type { McpHub } from "./mcpClient.ts";
import { extractMemoryPathRefs, McpServer, type McpServerOptions } from "./mcpServer.ts";
import {
  inferProvenanceClass,
  isActiveMemory,
  isUntrustedOrLocalOnlyMemory,
  MemoryStore,
  type Memory,
} from "./memory.ts";
import type { OfflineCoordinator } from "./offlineCoordinator.ts";
import { herPrivateDirs } from "./paths.ts";
import type { PolicyContext } from "./permissions.ts";
import type { PluginSandbox } from "./pluginSandbox.ts";
import { withPathCheckMemo } from "./pathCheckMemo.ts";
import { decodeFileUriInput, isPrivatePath, isSensitivePath, safePercentDecode } from "./riskRules.ts";
import {
  resolveDefaultEncryptedStoreOptions,
  withoutSecrets,
  type LocalSecretBackendProbe,
} from "./secrets.ts";
import { HerStore } from "./store.ts";
import { floatToPcm16le } from "./voice/pcm16.ts";
import type { WorkflowRecorder } from "./workflowRecorder.ts";
import type { WorkflowRunner } from "./workflowRunner.ts";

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

const DEFAULT_RATE_LIMIT_PER_MIN = 120;
const DEFAULT_MAX_BODY_BYTES = 256 * 1024;
/**
 * How long a Wyoming satellite's request may take. Speaking on the processor takes a good
 * part of the length of the sound it makes (more on a small board), and the first request
 * also loads the voice, so the bridge's usual 15 seconds would cut longer sentences off.
 */
const WYOMING_REQUEST_TIMEOUT_MS = 60_000;
/** The most sound one request to speak returns, as 16-bit PCM: the bridge's own cap. */
const WYOMING_MAX_SPEECH_BYTES = 2 * 1024 * 1024;

function safeDecodePathParam(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch (err) {
    if (err instanceof URIError) {
      return null;
    }
    throw err;
  }
}

function toMemoryScopeCandidate(data: Record<string, unknown>): MemoryScopeCandidate {
  const namespace = typeof data["namespace"] === "string" ? data["namespace"] : undefined;
  const rawVis =
    typeof data["visibility"] === "string" ? data["visibility"].trim().toLowerCase() : undefined;
  const visibility: MemoryVisibility | undefined =
    rawVis === "public" || rawVis === "shared" || rawVis === "private" ? rawVis : undefined;
  const rawSens =
    typeof data["sensitivity"] === "string" ? data["sensitivity"].trim().toLowerCase() : undefined;
  const sensitivity: MemorySensitivity | undefined =
    rawSens === "normal" || rawSens === "sensitive" ? rawSens : undefined;
  const kind = typeof data["kind"] === "string" ? (data["kind"] as Memory["kind"]) : undefined;
  const tags = Array.isArray(data["tags"])
    ? data["tags"].filter((t): t is string => typeof t === "string")
    : undefined;
  return {
    ...(namespace !== undefined ? { namespace } : {}),
    ...(visibility !== undefined ? { visibility } : {}),
    ...(sensitivity !== undefined ? { sensitivity } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(tags !== undefined ? { tags } : {}),
  };
}

function scrubUnknown(value: unknown): unknown {
  return scrubSecretsRecursive(value, withoutSecrets);
}

/**
 * A job carries no memory-scope labels, yet its title, task and output can quote anything
 * she has read: private notes, facts from an email connector, a web page. So a token sees
 * that text only when its memory scope already reaches everything (every namespace,
 * private visibility, every kind, episodes); any narrower token sees the job's metadata.
 */
function mayReadTaskContent(identity: VerifiedListenerToken): boolean {
  const scope = identity.memoryScope;
  return (
    scope.allowAllNamespaces &&
    scope.visibilities.includes("private") &&
    scope.kinds === null &&
    scope.allowEpisodes
  );
}

const TASK_EVENT_SEGMENTS = new Set(["task", "tasks", "job", "jobs", "queue"]);
const TASK_METADATA_KEYS = [
  "id",
  "jobId",
  "taskId",
  "type",
  "state",
  "status",
  "priority",
  "createdAt",
  "startedAt",
  "finishedAt",
  "workspaceId",
  "workflowId",
] as const;

function isTaskEventName(eventName: string): boolean {
  return eventName
    .toLowerCase()
    .split(/[./:_-]/)
    .some((segment) => TASK_EVENT_SEGMENTS.has(segment.trim()));
}

function pickTaskMetadata(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of TASK_METADATA_KEYS) {
    const v = value[key];
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) {
      out[key] = v;
    }
  }
  return out;
}

/** The metadata of a task event: ids, states and times, never titles, task text or output. */
function taskEventMetadata(data: Record<string, unknown>): Record<string, unknown> {
  const job = data["job"];
  return {
    ...pickTaskMetadata(data),
    ...(typeof job === "object" && job !== null && !Array.isArray(job)
      ? {
          job: {
            ...pickTaskMetadata(job as Record<string, unknown>),
            hasOutput: (job as Record<string, unknown>)["output"] !== undefined,
            hasError: Boolean((job as Record<string, unknown>)["error"]),
          },
        }
      : {}),
    contentWithheld: true,
  };
}

function describeJobForClient(job: AgentJob, withContent: boolean): Record<string, unknown> {
  const metadata: Record<string, unknown> = {
    id: job.id,
    status: job.status,
    state: job.state,
    priority: job.priority,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    ...(job.workspaceId !== undefined ? { workspaceId: job.workspaceId } : {}),
    ...(job.workflowId !== undefined ? { workflowId: job.workflowId } : {}),
    hasOutput: job.output !== undefined,
    hasError: Boolean(job.error),
  };
  if (!withContent) {
    return { ...metadata, contentWithheld: true };
  }
  return {
    ...metadata,
    title: job.title,
    task: job.task,
    ...(job.output !== undefined ? { output: job.output } : {}),
    ...(job.error !== undefined ? { error: job.error } : {}),
    contentWithheld: false,
  };
}

export class LocalApiServer {
  private readonly options: LocalApiServerOptions;
  private readonly host: string;
  private readonly requestedPort: number;
  private boundPort = 0;
  private readonly rateLimitPerMinute: number;
  private readonly maxBodyBytes: number;
  private readonly tokenRegistry: ListenerTokenRegistry;
  private readonly preAuthLimiter: PerClientRateLimiter;
  private readonly clientLimiter: PerClientRateLimiter;
  private readonly sseClients: SseClientRegistry<VerifiedListenerToken>;
  private memory: MemoryStore | null;
  private episodicGraph: EpisodicGraph | null;
  private ownedStore: HerStore | null = null;
  private server: Server | null = null;
  private listenBaseUrl = "";
  private unsubscribeBus: (() => void) | null = null;

  constructor(options: LocalApiServerOptions) {
    const tokenEntries: ListenerTokenInput[] = [...(options.tokens ?? [])];
    if (options.bearerToken && options.bearerToken.trim()) {
      tokenEntries.push({
        id: "primary",
        label: "Primary Local API Token",
        token: options.bearerToken.trim(),
        scopes: options.bearerTokenScopes ?? ALL_LOCAL_API_SCOPES,
        memoryScope: options.bearerTokenMemoryScope,
      });
    }
    if (tokenEntries.length === 0) {
      throw new Error("LocalApiServer requires a non-empty bearerToken or tokens list.");
    }
    this.tokenRegistry = new ListenerTokenRegistry(tokenEntries, {
      defaultScopes: ["read:health"],
    });
    this.options = options;
    const rawHost = (options.host ?? "127.0.0.1").trim();
    const bindCheck = validateListenerBindHost("localApi", rawHost);
    if (!bindCheck.ok) {
      throw new Error(`Refused non-loopback LocalApiServer bind host "${rawHost}": ${bindCheck.reason}`);
    }
    this.host = bindCheck.host;
    this.requestedPort = options.port ?? 0;
    this.rateLimitPerMinute = Math.max(
      1,
      Math.trunc(options.rateLimitPerMinute ?? DEFAULT_RATE_LIMIT_PER_MIN),
    );
    this.preAuthLimiter = new PerClientRateLimiter({
      limit: Math.max(this.rateLimitPerMinute * 2, 60),
      windowMs: 60_000,
      now: options.rateLimitNow,
    });
    this.clientLimiter = new PerClientRateLimiter({
      limit: this.rateLimitPerMinute,
      windowMs: 60_000,
      now: options.rateLimitNow,
    });
    this.sseClients = new SseClientRegistry<VerifiedListenerToken>({
      maxClients: options.maxSseClients ?? 16,
      maxPerClient: options.maxSseClientsPerClient ?? 4,
      heartbeatMs: options.sseHeartbeatMs ?? 25_000,
    });
    this.maxBodyBytes = Math.max(1024, Math.trunc(options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES));
    this.memory = options.memory ?? null;
    this.episodicGraph = options.episodicGraph ?? null;
  }

  get baseUrl(): string {
    return this.listenBaseUrl;
  }

  get url(): string {
    return this.listenBaseUrl;
  }

  private resolvePolicyContext(): PolicyContext {
    if (typeof this.options.policyContext === "function") {
      return this.options.policyContext();
    }
    return this.options.policyContext ?? { workspace: process.cwd() };
  }

  private async ensureStoresLoaded(): Promise<void> {
    if (this.memory) return;
    if (!this.options.dataDir) return;
    const encryptedStore =
      this.options.encryptedStore ??
      new EncryptedStore(
        resolveDefaultEncryptedStoreOptions({
          dataDir: this.options.dataDir,
          keyring: this.options.keyring,
          secretBackend: this.options.secretBackend,
          passphrase: this.options.passphrase,
        }),
      );
    encryptedStore.verifyKeyAccess();
    const store = new HerStore(join(this.options.dataDir, "her.db"), { encryptedStore });
    try {
      store.ensureM2Tables();
      const memory = new MemoryStore(join(this.options.dataDir, "memory.json"), store, {
        encryptedStore,
      });
      await memory.load();
      this.ownedStore = store;
      this.memory = memory;
      if (!this.episodicGraph) {
        this.episodicGraph = new EpisodicGraph(store);
      }
    } catch (error) {
      store.close();
      throw error;
    }
  }

  private getExclusionPolicy(): ExclusionPolicy | undefined {
    return this.options.exclusionPolicy ?? this.memory?.getExclusionPolicy?.() ?? undefined;
  }

  private isMemoryAllowed(
    m: Memory,
    ctx: PolicyContext = this.resolvePolicyContext(),
    identity?: VerifiedListenerToken,
  ): boolean {
    if (!isActiveMemory(m) || isUntrustedOrLocalOnlyMemory(m)) return false;
    if (identity && !isMemoryInAccessScope(m, identity.memoryScope)) return false;
    if (this.getExclusionPolicy()?.isMemoryExcluded(m)) return false;
    for (const { ref, isUrlField } of extractMemoryPathRefs(m)) {
      if (!this.isEpisodeRefAllowed(ref, isUrlField, ctx)) {
        return false;
      }
    }
    for (const fieldText of [
      m.text,
      ...(m.points ?? []),
      m.reason,
      m.value,
      m.subject,
      m.field,
    ]) {
      const trimmed = fieldText?.trim();
      if (!trimmed) continue;
      for (const { ref, isUrlField } of extractMemoryPathRefs({ sourceExcerpt: trimmed })) {
        if (!this.isEpisodeRefAllowed(ref, isUrlField, ctx)) {
          return false;
        }
      }
    }
    return true;
  }

  private isEpisodeRefAllowed(
    rawRef: string,
    isUrlField: boolean,
    ctx: PolicyContext,
  ): boolean {
    const decodedUri = decodeFileUriInput(rawRef);
    const decodedPct = safePercentDecode(decodedUri);
    const slashNorm = decodedPct.replace(/\\/g, "/");
    let winNorm = slashNorm.replace(/^\/([a-zA-Z]:\/)/, "$1").replace(/^\/+(?=~(?:\/|$))/, "");
    if (process.platform !== "win32") {
      winNorm = winNorm.replace(/^[A-Za-z]:(?=~(?:\/|$))/, "");
    }
    const canon = canonicalizeGrantPathSync(winNorm, {
      home: ctx.home,
      workspace: ctx.workspace,
    });
    const variants = new Set<string>([rawRef, decodedUri, decodedPct, slashNorm, winNorm, canon]);
    for (const atPlusVar of getCrossSlashAtPlusVariants(rawRef)) {
      const apUri = decodeFileUriInput(atPlusVar);
      const apPct = safePercentDecode(apUri).replace(/\\/g, "/");
      let apWin = apPct.replace(/^\/([a-zA-Z]:\/)/, "$1").replace(/^\/+(?=~(?:\/|$))/, "");
      if (process.platform !== "win32") {
        apWin = apWin.replace(/^[A-Za-z]:(?=~(?:\/|$))/, "");
      }
      const apCanon = canonicalizeGrantPathSync(apWin, {
        home: ctx.home,
        workspace: ctx.workspace,
      });
      variants.add(atPlusVar);
      variants.add(apUri);
      variants.add(apPct);
      variants.add(apWin);
      variants.add(apCanon);
    }
    if (process.platform !== "win32") {
      for (const v of [...variants]) {
        if (/^[A-Za-z]:(?=[\\/]|~(?:[\\/]|$))/.test(v)) {
          const stripped = v.replace(/^[A-Za-z]:(?=[\\/]|~(?:[\\/]|$))/, "");
          variants.add(stripped);
          variants.add(
            canonicalizeGrantPathSync(stripped, {
              home: ctx.home,
              workspace: ctx.workspace,
            }),
          );
        }
      }
    }
    for (const candidate of variants) {
      if (isSensitivePath(candidate) || isPrivatePath(candidate, ctx)) {
        return false;
      }
    }
    const exclusionPolicy = this.getExclusionPolicy();
    if (exclusionPolicy) {
      const urlCand = extractUrlCandidateFromRef(rawRef) ?? extractUrlCandidateFromRef(decodedPct);
      if (
        (isUrlField ||
          urlCand !== null ||
          /^[a-z][a-z0-9+.-]*:\/\//i.test(rawRef) ||
          /^file:(?:\/|~|[A-Za-z]:)/i.test(rawRef) ||
          /^file:/i.test(decodedPct)) &&
        (exclusionPolicy.isExcluded({ url: rawRef }) ||
          exclusionPolicy.isExcluded({ url: decodedPct }) ||
          (urlCand !== null && exclusionPolicy.isExcluded({ url: urlCand })))
      ) {
        return false;
      }
      if (exclusionPolicy.isExcluded({ path: rawRef })) {
        return false;
      }
      if (
        decodedPct !== rawRef &&
        exclusionPolicy.isExcluded({ path: decodedPct })
      ) {
        return false;
      }
    }
    return true;
  }

  private isEpisodeAllowed(ep: EpisodeRecord, ctx: PolicyContext): boolean {
    if (
      ep.provenanceClass === "outside_tainted" ||
      (ep.validUntil !== null && ep.validUntil !== undefined)
    ) {
      return false;
    }
    if (this.getExclusionPolicy()?.isEpisodeExcluded(ep)) {
      return false;
    }
    const fileUri = ep.context?.fileUri?.trim();
    if (fileUri) {
      if (!this.isEpisodeRefAllowed(fileUri, false, ctx)) return false;
      for (const { ref, isUrlField } of extractMemoryPathRefs({ sourceExcerpt: fileUri })) {
        if (!this.isEpisodeRefAllowed(ref, isUrlField, ctx)) return false;
      }
    }
    const url = ep.context?.url?.trim();
    if (url) {
      if (!this.isEpisodeRefAllowed(url, true, ctx)) return false;
      for (const { ref, isUrlField } of extractMemoryPathRefs({ tags: [`url:${url}`] })) {
        if (!this.isEpisodeRefAllowed(ref, isUrlField, ctx)) return false;
      }
    }
    for (const fieldText of [
      ep.summary,
      ep.context?.windowTitle,
      ep.context?.calendarEvent,
      ep.context?.transcriptExcerpt,
      ...(ep.context?.participants ?? []),
    ]) {
      const trimmed = fieldText?.trim();
      if (!trimmed) continue;
      for (const { ref, isUrlField } of extractMemoryPathRefs({ sourceExcerpt: trimmed })) {
        if (!this.isEpisodeRefAllowed(ref, isUrlField, ctx)) return false;
      }
    }
    return true;
  }

  private getExternalReadBlockReason(ctx: PolicyContext): string | null {
    if (ctx.handsOff === true) {
      return "Hands-off mode blocks external API reads.";
    }
    if (
      ctx.visualTaint === true ||
      ctx.sight?.isVisuallyTainted() === true ||
      ctx.readOutsideText === true
    ) {
      return "Active taint latch blocks external API reads.";
    }
    return null;
  }

  private isRecordPayloadAllowed(
    value: unknown,
    ctx: PolicyContext,
    depth = 0,
  ): boolean {
    if (depth > 8 || value === null || value === undefined) return true;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (!trimmed) return true;
      for (const { ref, isUrlField } of extractMemoryPathRefs({ sourceExcerpt: trimmed })) {
        if (!this.isEpisodeRefAllowed(ref, isUrlField, ctx)) return false;
      }
      return true;
    }
    if (Array.isArray(value)) {
      return value.every((item) => this.isRecordPayloadAllowed(item, ctx, depth + 1));
    }
    if (typeof value === "object") {
      const obj = value as Record<string, unknown>;
      // `readOutsideText` marks a queued job whose run read outside text (AgentJob).
      if (
        obj["tainted"] === true ||
        obj["provenanceClass"] === "outside_tainted" ||
        obj["readOutsideText"] === true
      ) {
        return false;
      }
      for (const v of Object.values(obj)) {
        if (!this.isRecordPayloadAllowed(v, ctx, depth + 1)) return false;
      }
    }
    return true;
  }

  private isEventVisibleToClient(
    eventName: string,
    data: Record<string, unknown>,
    identity: VerifiedListenerToken,
  ): boolean {
    if (!this.tokenRegistry.hasScope(identity, "read:events")) {
      return false;
    }
    const segments = eventName
      .trim()
      .toLowerCase()
      .split(/[./:_-]/)
      .map((s) => s.trim())
      .filter(Boolean);

    if (segments.includes("memory") || segments.includes("memories")) {
      if (!this.tokenRegistry.hasScope(identity, "read:memory")) return false;
      if (!isMemoryInAccessScope(toMemoryScopeCandidate(data), identity.memoryScope)) {
        return false;
      }
      const nested = data["memory"];
      if (
        typeof nested === "object" &&
        nested !== null &&
        !Array.isArray(nested) &&
        !isMemoryInAccessScope(
          toMemoryScopeCandidate(nested as Record<string, unknown>),
          identity.memoryScope,
        )
      ) {
        return false;
      }
      const batch = data["memories"];
      if (Array.isArray(batch)) {
        for (const item of batch) {
          if (
            typeof item === "object" &&
            item !== null &&
            !Array.isArray(item) &&
            !isMemoryInAccessScope(
              toMemoryScopeCandidate(item as Record<string, unknown>),
              identity.memoryScope,
            )
          ) {
            return false;
          }
        }
      }
    }
    if (segments.includes("task") || segments.includes("tasks")) {
      if (!this.tokenRegistry.hasScope(identity, "read:tasks")) return false;
    }
    if (segments.includes("workflow") || segments.includes("workflows")) {
      if (!this.tokenRegistry.hasScope(identity, "read:workflows")) return false;
    }
    if (segments.includes("mcp")) {
      if (!this.tokenRegistry.hasScope(identity, "read:mcp")) return false;
    }
    if (segments.includes("a2a")) {
      if (!this.tokenRegistry.hasScope(identity, "read:a2a")) return false;
    }
    if (segments.includes("health")) {
      if (!this.tokenRegistry.hasScope(identity, "read:health")) return false;
    }
    return true;
  }

  private sanitizeMemory(m: Memory): Record<string, unknown> {
    return {
      id: m.id,
      kind: m.kind,
      text: withoutSecrets(m.text),
      provenanceClass: inferProvenanceClass(m),
      tags: m.tags.map((t) => withoutSecrets(t)),
      ...(m.namespace ? { namespace: m.namespace } : {}),
      ...(m.visibility ? { visibility: m.visibility } : {}),
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
    };
  }

  emitEvent(eventName: string, data: Record<string, unknown> = {}): void {
    const cleanName = eventName.replace(/[\r\n]/g, "").trim() || "message";
    const ctx = this.resolvePolicyContext();
    if (this.getExternalReadBlockReason(ctx) !== null) {
      return;
    }
    if (!this.isRecordPayloadAllowed(data, ctx)) {
      return;
    }
    const scrubbedData = scrubUnknown(data) as Record<string, unknown>;
    const at = new Date().toISOString();
    const frameFor = (payload: Record<string, unknown>): string =>
      `event: ${cleanName}\ndata: ${JSON.stringify({ event: cleanName, data: payload, at })}\n\n`;
    const serialized = frameFor(scrubbedData);
    // Task events can carry a job's text; tokens that may not read it get metadata only.
    const metadataOnly = isTaskEventName(cleanName)
      ? frameFor(taskEventMetadata(scrubbedData))
      : serialized;
    for (const client of this.sseClients.entries()) {
      if (!this.isEventVisibleToClient(cleanName, data, client.identity)) {
        continue;
      }
      this.sseClients.writeFrame(
        client,
        mayReadTaskContent(client.identity) ? serialized : metadataOnly,
      );
    }
    if (this.options.eventBus?.isEnabled()) {
      this.options.eventBus.emit({
        source: "api",
        topic: cleanName,
        payload: scrubbedData,
      });
    }
  }

  publish(eventName: string, data: Record<string, unknown> = {}): void {
    this.emitEvent(eventName, data);
  }

  private readJsonBody(req: IncomingMessage): Promise<
    | { ok: true; data: Record<string, unknown> }
    | { ok: false; status: 400 | 408 | 413; error: string }
  > {
    const bodyTimeoutMs = Math.max(
      100,
      this.options.requestTimeoutMs ?? DEFAULT_HTTP_REQUEST_TIMEOUT_MS,
    );
    return new Promise((resolveBody) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let done = false;

      const onData = (chunk: Buffer): void => {
        if (done) return;
        total += chunk.length;
        if (total > this.maxBodyBytes) {
          done = true;
          cleanup();
          // The rest is read and dropped first, so the client can read the 413 (see the helper).
          void hearOutRequestBody(req, hearOutBytesFor(this.maxBodyBytes)).then(() =>
            resolveBody({ ok: false, status: 413, error: "Payload too large" }),
          );
          return;
        }
        chunks.push(chunk);
      };

      const onEnd = (): void => {
        if (done) return;
        done = true;
        cleanup();
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        if (!raw) {
          resolveBody({ ok: true, data: {} });
          return;
        }
        try {
          const parsed = JSON.parse(raw) as unknown;
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            resolveBody({ ok: false, status: 400, error: "Expected JSON object body" });
            return;
          }
          resolveBody({ ok: true, data: parsed as Record<string, unknown> });
        } catch {
          resolveBody({ ok: false, status: 400, error: "Invalid JSON body" });
        }
      };

      const onError = (): void => {
        if (done) return;
        done = true;
        cleanup();
        resolveBody({ ok: false, status: 400, error: "Request stream error" });
      };

      const onClose = (): void => {
        if (done) return;
        done = true;
        cleanup();
        resolveBody({ ok: false, status: 400, error: "Request stream closed" });
      };

      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        cleanup();
        req.pause();
        resolveBody({ ok: false, status: 408, error: "Request body timeout" });
      }, bodyTimeoutMs);
      timer.unref?.();

      const cleanup = (): void => {
        clearTimeout(timer);
        req.off("data", onData);
        req.off("end", onEnd);
        req.off("error", onError);
        req.off("close", onClose);
      };

      req.on("data", onData);
      req.on("end", onEnd);
      req.on("error", onError);
      req.on("close", onClose);
    });
  }

  private sendJson(
    res: ServerResponse,
    status: number,
    body: unknown,
    extraHeaders: Record<string, string> = {},
  ): void {
    if (res.destroyed || res.writableEnded) return;
    const scrubbed = scrubUnknown(body);
    const json = JSON.stringify(scrubbed);
    const shouldClose = status === 408 || status === 413;
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(Buffer.byteLength(json)),
      ...extraHeaders,
      ...(shouldClose ? { Connection: "close" } : {}),
    });
    res.end(json, () => {
      if (shouldClose) {
        res.socket?.destroy();
      }
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const hostCheck = validateHttpHostHeader(req, {
      mode: "loopback",
      expectedPort: this.boundPort || undefined,
      allowedHosts: this.options.allowedHosts,
    });
    if (!hostCheck.ok) {
      this.sendJson(res, 403, { error: hostCheck.reason });
      return;
    }

    const originCheck = validateHttpOriginHeader(req, {
      expectedPort: this.boundPort || undefined,
      allowedOrigins: this.options.allowedOrigins,
      boundHost: this.host,
    });
    if (!originCheck.ok) {
      this.sendJson(res, 403, { error: originCheck.reason });
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    if (method === "OPTIONS") {
      this.sendJson(res, 403, { error: "Cross-origin preflight requests are disabled." });
      return;
    }

    const clientIp = normalizeClientIp(req.socket?.remoteAddress);
    // Only failed sign-ins spend this per-address budget. Once it is used up, the address
    // is refused unless it presents a strong token: someone guessing from the same address
    // (every loopback client shares one) cannot lock out a client holding a strong token,
    // and cannot go on guessing a weak one.
    const preAuthKey = `ip:${clientIp}`;
    const overBudget = this.preAuthLimiter.check(preAuthKey);
    const identity = this.tokenRegistry.verify(extractBearerToken(req.headers.authorization), {
      strongOnly: !overBudget.allowed,
    });
    if (!identity) {
      const preAuthRate = overBudget.allowed ? this.preAuthLimiter.consume(preAuthKey) : overBudget;
      if (!preAuthRate.allowed) {
        this.sendJson(
          res,
          429,
          { error: "Rate limit exceeded" },
          { "Retry-After": String(preAuthRate.retryAfterSeconds) },
        );
        return;
      }
      this.sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    const clientKey = `ip:${clientIp}|tok:${identity.id}`;
    const rate = this.clientLimiter.consume(clientKey);
    if (!rate.allowed) {
      this.sendJson(
        res,
        429,
        { error: "Rate limit exceeded" },
        { "Retry-After": String(rate.retryAfterSeconds) },
      );
      return;
    }

    const pathname = (req.url ?? "/").split("?")[0] ?? "/";

    if (method === "GET" && pathname === "/v1/health") {
      if (!this.tokenRegistry.hasScope(identity, "read:health")) {
        this.sendJson(res, 403, { error: "Insufficient token scope." });
        return;
      }
      const ctx = this.resolvePolicyContext();
      const offline = this.options.offlineCoordinator?.getState() ?? {
        online: true,
        mode: "normal" as const,
        reason: null,
        forcedOffline: false,
        autoDetect: false,
        lastCheckedAt: null,
        queuedJobs: 0,
      };
      this.sendJson(res, 200, {
        ok: true,
        mode: offline.mode,
        offline,
        handsOff: ctx.handsOff === true,
        version: "1.0.0",
      });
      return;
    }

    if (/^\/v1\/workflows\/[^/]+\/run$/.test(pathname)) {
      this.sendJson(res, 404, {
        error: "LocalApiServer is strictly read-only; workflow execution is disabled.",
      });
      return;
    }

    if (
      pathname === "/v1/run_command" ||
      pathname === "/v1/operate" ||
      pathname === "/v1/commands" ||
      pathname.startsWith("/v1/tools/")
    ) {
      this.sendJson(res, 404, {
        error: "LocalApiServer is strictly read-only; command and tool execution routes are disabled.",
      });
      return;
    }

    if (pathname === "/v1/tasks" && method !== "GET") {
      this.sendJson(
        res,
        405,
        { error: "LocalApiServer is strictly read-only; POST /v1/tasks is disabled." },
        { Allow: "GET" },
      );
      return;
    }

    const requireActiveReadAccess = (requiredScope: LocalApiScope): PolicyContext | null => {
      if (!this.tokenRegistry.hasScope(identity, requiredScope)) {
        this.sendJson(res, 403, { error: "Insufficient token scope." });
        return null;
      }
      const ctx = this.resolvePolicyContext();
      const blockReason = this.getExternalReadBlockReason(ctx);
      if (blockReason) {
        this.sendJson(res, 403, { error: blockReason });
        return null;
      }
      return ctx;
    };

    if (method === "GET" && pathname === "/v1/events") {
      const ctx = requireActiveReadAccess("read:events");
      if (!ctx) return;
      const added = this.sseClients.tryAdd(req, res, clientKey, identity);
      if (!added.ok) {
        this.sendJson(res, added.status, { error: added.reason });
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      disableSocketTimeoutForSse(req, res);
      this.sseClients.writeFrame(added.entry, ": connected\n\n");
      return;
    }

    if (method === "POST" && pathname === "/v1/memory/search") {
      const ctx = requireActiveReadAccess("read:memory");
      if (!ctx) return;
      const body = await this.readJsonBody(req);
      if (!body.ok) {
        this.sendJson(res, body.status, { error: body.error });
        return;
      }
      const query = body.data["query"];
      if (typeof query !== "string" || !query.trim()) {
        this.sendJson(res, 400, { error: "Missing required string field: query" });
        return;
      }
      const limit =
        typeof body.data["limit"] === "number" && Number.isFinite(body.data["limit"])
          ? Math.max(1, Math.min(50, Math.trunc(body.data["limit"])))
          : 10;

      // One batch of checks: a path shared by many hits is resolved once (pathCheckMemo).
      const { results, episodes } = withPathCheckMemo(() => {
        const seenIds = new Set<string>();
        const rejectedIds = new Set<string>();
        const results: Record<string, unknown>[] = [];
        if (this.memory) {
          for (const hit of this.memory.search(query, limit * 2)) {
            if (seenIds.has(hit.id) || rejectedIds.has(hit.id)) continue;
            if (!this.isMemoryAllowed(hit, ctx, identity)) {
              rejectedIds.add(hit.id);
              continue;
            }
            seenIds.add(hit.id);
            results.push(this.sanitizeMemory(hit));
          }
          const lowerQ = query.trim().toLowerCase();
          for (const candidate of this.memory.all()) {
            if (results.length >= limit) break;
            if (seenIds.has(candidate.id) || rejectedIds.has(candidate.id)) {
              continue;
            }
            if (
              !candidate.text.toLowerCase().includes(lowerQ) &&
              !candidate.tags.some((t) => t.toLowerCase().includes(lowerQ))
            ) {
              continue;
            }
            if (!this.isMemoryAllowed(candidate, ctx, identity)) {
              rejectedIds.add(candidate.id);
              continue;
            }
            seenIds.add(candidate.id);
            results.push(this.sanitizeMemory(candidate));
          }
        }

        const episodes =
          this.episodicGraph && identity.memoryScope.allowEpisodes
            ? this.episodicGraph
                .queryEpisodes({
                  query,
                  limit: Math.min(200, limit * 5),
                  includeInvalidated: false,
                  includeOutsideTainted: false,
                  exclusionPolicy: this.getExclusionPolicy(),
                })
                .filter((ep) => this.isEpisodeAllowed(ep, ctx))
                .slice(0, limit)
                .map((ep) => ({
                  id: ep.id,
                  kind: ep.kind,
                  at: ep.at,
                  activeApp: ep.activeApp,
                  summary: withoutSecrets(ep.summary),
                }))
            : [];
        return { results, episodes };
      });

      this.sendJson(res, 200, { results: results.slice(0, limit), episodes });
      return;
    }

    if (method === "GET" && pathname === "/v1/memory") {
      const ctx = requireActiveReadAccess("read:memory");
      if (!ctx) return;
      const memories = withPathCheckMemo(() =>
        (this.memory?.all() ?? [])
          .filter((m) => this.isMemoryAllowed(m, ctx, identity))
          .map((m) => this.sanitizeMemory(m)),
      );
      this.sendJson(res, 200, { memories });
      return;
    }

    if (method === "GET" && pathname.startsWith("/v1/memory/")) {
      const ctx = requireActiveReadAccess("read:memory");
      if (!ctx) return;
      const memId = safeDecodePathParam(pathname.slice("/v1/memory/".length));
      if (memId === null) {
        this.sendJson(res, 400, { error: "Invalid URL encoding" });
        return;
      }
      const found = memId ? this.memory?.get(memId) : undefined;
      if (!found || !this.isMemoryAllowed(found, ctx, identity)) {
        this.sendJson(res, 404, { error: "Memory not found" });
        return;
      }
      this.sendJson(res, 200, { memory: this.sanitizeMemory(found) });
      return;
    }

    if (method === "GET" && pathname === "/v1/tasks") {
      const ctx = requireActiveReadAccess("read:tasks");
      if (!ctx) return;
      const queueMgr =
        typeof this.options.agentQueue === "function"
          ? this.options.agentQueue()
          : this.options.agentQueue;
      const contentScope = mayReadTaskContent(identity);
      // A tainted or excluded job is not listed at all, not even its id; the rest are
      // listed with their text only for a token whose scope already reaches everything.
      const tasks = (queueMgr ? queueMgr.listSync() : [])
        .filter((job) => this.isRecordPayloadAllowed(job, ctx))
        .map((job) => describeJobForClient(job, contentScope));
      this.sendJson(res, 200, { tasks });
      return;
    }

    if (method === "GET" && pathname === "/v1/workflows") {
      const ctx = requireActiveReadAccess("read:workflows");
      if (!ctx) return;
      const wfRecorder =
        typeof this.options.workflowRecorder === "function"
          ? this.options.workflowRecorder()
          : this.options.workflowRecorder;
      const workflows = wfRecorder ? await wfRecorder.list() : [];
      this.sendJson(res, 200, {
        workflows: workflows
          .filter(
            (w) =>
              w.provenanceClass !== "outside_tainted" &&
              w.status !== "revoked" &&
              this.isRecordPayloadAllowed(w.name, ctx),
          )
          .map((w) => ({
            id: w.id,
            name: withoutSecrets(w.name),
            version: w.version,
            status: w.status,
            stepCount: w.steps.length,
            updatedAt: w.updatedAt,
          })),
      });
      return;
    }

    if (method === "GET" && pathname === "/v1/mcp") {
      const ctx = requireActiveReadAccess("read:mcp");
      if (!ctx) return;
      const inboundTools = this.options.mcpHub
        ? this.options.mcpHub.listPrefixedTools().map((t) => ({
            fullName: t.fullName,
            serverId: t.serverId,
            description: withoutSecrets(t.tool.description ?? ""),
          }))
        : [];
      const mcpSrv =
        typeof this.options.mcpServer === "function"
          ? this.options.mcpServer()
          : this.options.mcpServer;
      const outboundServer = mcpSrv
        ? {
            running: Boolean(mcpSrv.baseUrl),
            baseUrl: mcpSrv.baseUrl || null,
          }
        : null;
      this.sendJson(res, 200, { inboundTools, outboundServer });
      return;
    }

    if (method === "GET" && pathname === "/v1/a2a") {
      const ctx = requireActiveReadAccess("read:a2a");
      if (!ctx) return;
      const a2aPolicy =
        typeof this.options.a2aPolicy === "function"
          ? this.options.a2aPolicy()
          : this.options.a2aPolicy;
      const peers = a2aPolicy ? a2aPolicy.listPeers() : {};
      const rulesCount = a2aPolicy ? a2aPolicy.listRules().length : 0;
      const a2aTx =
        typeof this.options.a2aTransport === "function"
          ? this.options.a2aTransport()
          : this.options.a2aTransport;
      const transport = a2aTx
        ? {
            nodeId: a2aTx.nodeId,
            url: a2aTx.url || null,
            outboxCount: a2aTx.getOutbox().length,
          }
        : null;
      this.sendJson(res, 200, { peers, rulesCount, transport });
      return;
    }

    if (
      pathname === "/v1/health" ||
      pathname === "/v1/events" ||
      pathname === "/v1/memory" ||
      pathname.startsWith("/v1/memory/") ||
      pathname === "/v1/workflows" ||
      pathname === "/v1/mcp" ||
      pathname === "/v1/a2a"
    ) {
      this.sendJson(
        res,
        405,
        { error: `Method ${method} is not allowed on read-only endpoint.` },
        { Allow: "GET" },
      );
      return;
    }

    this.sendJson(res, 404, { error: "Not found" });
  }

  async start(): Promise<void> {
    if (this.server) return;
    const bindCheck = validateListenerBindHost("localApi", this.host);
    if (!bindCheck.ok) {
      throw new Error(`Refused non-loopback LocalApiServer bind host "${this.host}".`);
    }
    await this.ensureStoresLoaded();

    if (this.options.eventBus && !this.unsubscribeBus) {
      this.unsubscribeBus = this.options.eventBus.subscribeAll("local-api-sse", (ev) => {
        if (ev.source === "api") return;
        this.emitEvent(`${ev.source}.${ev.topic}`, ev.payload);
      });
    }

    const timeoutOpts = {
      headersTimeoutMs: this.options.headersTimeoutMs,
      requestTimeoutMs: this.options.requestTimeoutMs,
      keepAliveTimeoutMs: this.options.keepAliveTimeoutMs,
    };
    const server = createServer(buildHardenedHttpServerOptions(timeoutOpts), (req, res) => {
      void this.handleRequest(req, res).catch((err: unknown) => {
        if (!res.headersSent) {
          this.sendJson(res, 500, {
            error: withoutSecrets(err instanceof Error ? err.message : String(err)),
          });
        }
      });
    });
    applyHardenedHttpServerTimeouts(server, timeoutOpts);
    server.on("clientError", (_err, socket) => socket.destroy());

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(this.requestedPort, this.host, () => {
        server.off("error", rejectListen);
        resolveListen();
      });
    });

    this.server = server;
    const addr = server.address() as AddressInfo;
    this.boundPort = addr.port;
    const formattedHost = this.host.includes(":") && !this.host.startsWith("[")
      ? `[${this.host}]`
      : this.host;
    this.listenBaseUrl = `http://${formattedHost}:${addr.port}`;
  }

  async stop(): Promise<void> {
    if (this.unsubscribeBus) {
      this.unsubscribeBus();
      this.unsubscribeBus = null;
    }
    this.sseClients.closeAll();

    if (this.server) {
      const srv = this.server;
      this.server = null;
      this.boundPort = 0;
      this.listenBaseUrl = "";
      srv.closeAllConnections?.();
      await new Promise<void>((resolveClose) => {
        srv.close(() => resolveClose());
      });
    }

    if (this.ownedStore) {
      this.ownedStore.close();
      this.ownedStore = null;
    }
  }

  async close(): Promise<void> {
    await this.stop();
  }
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

export interface EcosystemSubsystemDeps {
  eventBus?: LocalEventBus;
  enableEventBus?: boolean;
  mcpServer?: McpServer;
  mcpServerOptions?: McpServerOptions;
  startMcpServer?: boolean;
  localApiServer?: LocalApiServer;
  localApiOptions?: Omit<LocalApiServerOptions, "memory" | "offlineCoordinator" | "mcpHub" | "eventBus">;
  startLocalApi?: boolean;
  a2aPolicy?: A2aPolicyEngine;
  a2aTransport?: A2aTransport;
  a2aFactory?: (opts: Partial<A2aTransportOptions> & { host: string; port: number; lanOptIn: boolean; bearerToken: string; allowPublicRelay: boolean }) => Promise<A2aTransport> | A2aTransport;
  wyomingBridge?: WyomingBridgeLike;
  wyomingFactory?: (opts: {
    host: string;
    port: number;
    lanOptIn: boolean;
    bus: LocalEventBus;
    authToken: string;
  }) => Promise<WyomingBridgeLike> | WyomingBridgeLike;
  pluginSandbox?: PluginSandbox;
  exclusionPolicy?: ExclusionPolicy;
}

export interface EcosystemSubsystemHandle {
  eventBus: LocalEventBus;
  mcpServer: McpServer | null;
  localApiServer: LocalApiServer | null;
  a2aPolicy: A2aPolicyEngine | null;
  /** Sealed trust store + policy for enrolled A2A peers (null until A2A is first used). */
  a2aWiring: A2aDaemonWiring | null;
  a2aTransport: A2aTransport | null;
  wyomingBridge: WyomingBridgeLike | null;
  pluginSandbox: PluginSandbox | null;
  syncFromConfig(cfg: Config): Promise<void>;
  getListenersStatus(): ListenersRuntimeStatus;
}

/**
 * Registers the M6 Ecosystem subsystem (`"ecosystem"`) onto `AstraDaemon`, wiring
 * `LocalEventBus`, opt-in `McpServer`, `LocalApiServer`, `A2aPolicyEngine`,
 * `A2aTransport`, `WyomingBridgeServer`, and `PluginSandbox`.
 * By default (when `listeners.*.enabled === false` and no explicit test overrides
 * are passed), ZERO TCP/HTTP listeners are created or bound on daemon boot.
 */
export function registerEcosystemSubsystem(
  daemon: AstraDaemon,
  deps: EcosystemSubsystemDeps = {},
): EcosystemSubsystemHandle {
  const eventBus = deps.eventBus ?? new LocalEventBus({ enabled: deps.enableEventBus ?? false });
  const externalMcp = Boolean(deps.mcpServer || deps.startMcpServer || deps.mcpServerOptions);
  const externalLocalApi = Boolean(deps.localApiServer || deps.startLocalApi || deps.localApiOptions);
  const externalA2a = Boolean(deps.a2aTransport);
  const externalWyoming = Boolean(deps.wyomingBridge);

  let mcpServer: McpServer | null = deps.mcpServer ?? null;
  let localApiServer: LocalApiServer | null = deps.localApiServer ?? null;
  let a2aTransport: A2aTransport | null = deps.a2aTransport ?? null;
  let wyomingBridge: WyomingBridgeLike | null = deps.wyomingBridge ?? null;
  let syncHttpServer: Server | null = null;
  let syncBaseUrl: string | null = null;
  let ctxRef: DaemonSubsystemContext | null = null;

  let activeLocalApiSig = "";
  let activeMcpSig = "";
  let activeA2aSig = "";
  let activeWyomingSig = "";
  let activeSyncSig = "";

  const listenerErrors: Record<"localApi" | "mcpServer" | "a2a" | "wyoming" | "sync", string | null> = {
    localApi: null,
    mcpServer: null,
    a2a: null,
    wyoming: null,
    sync: null,
  };

  const livePolicyContext = (ctx: DaemonSubsystemContext): (() => PolicyContext) => {
    return () => ({
      workspace: daemon.getWorkspaceDir(),
      home: daemon.getEnvironment()?.home,
      privateDirs: [
        ...new Set([
          ...herPrivateDirs(ctx.dataDir, daemon.getWorkspaceDir()),
          ...daemon.getPrivateDirs(),
        ]),
      ],
      handsOff: daemon.getConfigStore().value.handsOff,
      sight: daemon.getSight() ?? undefined,
      // The conversation's taint latch (SECURITY.md §5a): while she holds outside text,
      // listeners refuse to hand her data to other programs.
      readOutsideText: daemon.getBrain()?.hasReadOutsideText() === true,
    });
  };
  let a2aWiring: A2aDaemonWiring | null = null;
  const ensureA2aWiring = (ctx: DaemonSubsystemContext): A2aDaemonWiring => {
    if (a2aWiring) return a2aWiring;
    const encryptedStore = ctx.encryptedStore ?? ctx.store.getEncryptedStore() ?? undefined;
    if (!encryptedStore) {
      throw new Error("A2A needs the daemon's encrypted store to keep its keys sealed.");
    }
    a2aWiring = new A2aDaemonWiring({
      dataDir: ctx.dataDir,
      encryptedStore,
      policyContext: livePolicyContext(ctx),
      agenda: () => ctx.daemon.getAgenda(),
      ...(deps.a2aPolicy ? { policyEngine: deps.a2aPolicy } : {}),
      home: daemon.getEnvironment()?.home,
      workspace: daemon.getWorkspaceDir(),
    });
    return a2aWiring;
  };
  const requireA2aWiring = (): A2aDaemonWiring => {
    if (!ctxRef) throw new Error("The ecosystem subsystem has not started.");
    return ensureA2aWiring(ctxRef);
  };
  let clientTokens: ListenerClientTokens | null = null;
  /** Sealed per-client tokens; null when the daemon has no encrypted store to seal them. */
  const listenerClients = (ctx: DaemonSubsystemContext): ListenerClientTokens | null => {
    if (clientTokens) return clientTokens;
    const encryptedStore = ctx.encryptedStore ?? ctx.store.getEncryptedStore() ?? undefined;
    if (!encryptedStore) return null;
    clientTokens = new ListenerClientTokens({ encryptedStore });
    return clientTokens;
  };
  /**
   * Part of a listener's restart signature. Never throws: an unreadable token file must
   * not stop the other listeners. Building the listener reads the tokens again inside its
   * own try, so that listener alone fails, with the reason in its status.
   */
  const clientTokenSignature = (
    ctx: DaemonSubsystemContext,
    listener: ClientTokenListener,
  ): string => {
    try {
      return listenerClients(ctx)?.signature(listener) ?? "";
    } catch {
      return "unreadable";
    }
  };
  const requireListenerClients = (): ListenerClientTokens => {
    const clients = ctxRef ? listenerClients(ctxRef) : null;
    if (!clients) throw new Error("Client tokens need the daemon's encrypted store.");
    return clients;
  };
  const clientTokenListener = (raw: unknown): ClientTokenListener => {
    if (!isClientTokenListener(raw)) {
      throw new Error('listener must be "localApi", "mcpServer" or "wyoming".');
    }
    return raw;
  };
  const activeA2aPolicy = (): A2aPolicyEngine | null =>
    deps.a2aPolicy ?? a2aWiring?.policy ?? null;

  /** Wyoming satellites feed her voice input; with her hands off they are refused. */
  const wyomingGate = (): string | null =>
    daemon.getConfigStore().value.handsOff
      ? "Hands-off mode is on: satellite input is refused until it is turned off."
      : null;

  /**
   * A satellite's request to speak, answered in her own voice by the daemon. The voice loads
   * on the first request and is refused, with the reason, while it is off or not on this
   * computer; speech that would pass the bridge's size cap stops there, not after it is made.
   */
  const wyomingSpeech = async (
    text: string,
    asked: { voice?: string; language?: string },
  ): Promise<{ audioPcm: Buffer; format: { rate: number; width: number; channels: number } }> => {
    const spoken = await daemon.speak({
      text,
      voice: asked.voice,
      language: asked.language,
      maxAudioBytes: WYOMING_MAX_SPEECH_BYTES,
      signal: AbortSignal.timeout(WYOMING_REQUEST_TIMEOUT_MS),
    });
    return {
      audioPcm: floatToPcm16le(spoken.samples),
      format: { rate: spoken.sampleRate, width: 2, channels: 1 },
    };
  };

  /**
   * What a satellite heard, turned into words by the daemon on this computer. Refused, with
   * the reason, for sound it cannot read and while the speech model is neither here nor
   * allowed to be fetched; never answered with an empty transcript in place of a refusal.
   */
  const wyomingHearing = (
    audioPcm: Buffer,
    format: { rate: number; width: number; channels: number },
  ): Promise<{ text: string }> => daemon.hearSpeech(audioPcm, format);

  /**
   * A token typed or pasted into config.json may be short or patterned. Such a listener is
   * not started (its status says why); the other listeners and the daemon carry on.
   */
  const refuseWeakToken = (listenerName: string, token: string): void => {
    const weakness = listenerTokenWeakness(token);
    if (weakness) throw new Error(weakListenerTokenMessage(listenerName, weakness));
  };
  const syncFromConfig = async (cfg: Config, throwOnError = true): Promise<void> => {
    if (!ctxRef) return;
    const ctx = ctxRef;
    const listeners = cfg.listeners;
    const errors: Error[] = [];
    eventBus.setEnabled(Boolean(deps.enableEventBus || cfg.tier10?.pushEvents));

    if (!externalMcp) {
      const mc = listeners.mcpServer;
      if (!mc.enabled) {
        if (mcpServer) {
          await mcpServer.stop().catch(() => undefined);
          mcpServer = null;
        }
        activeMcpSig = "";
        listenerErrors.mcpServer = null;
      } else {
        const sig = JSON.stringify([
          mc.transport,
          mc.host,
          mc.port,
          mc.bearerToken,
          mc.allowedNamespaces,
          mc.allowedVisibilities,
          clientTokenSignature(ctx, "mcpServer"),
        ]);
        if (!mcpServer || sig !== activeMcpSig) {
          if (mcpServer) {
            await mcpServer.stop().catch(() => undefined);
            mcpServer = null;
          }
          try {
            if (mc.transport !== "http") {
              throw new Error(MCP_STDIO_IN_DAEMON_ERROR);
            }
            const bindCheck = validateListenerBindHost("mcpServer", mc.host);
            if (!bindCheck.ok) throw new Error(bindCheck.reason);
            const normalizedHost = bindCheck.host;
            if (!mc.bearerToken.trim()) {
              throw new Error("MCP HTTP server requires an explicit bearer token before enabling.");
            }
            refuseWeakToken("The MCP server", mc.bearerToken);
            const mcpMemoryScope = {
              namespaces: mc.allowedNamespaces,
              visibilities: mc.allowedVisibilities,
            };
            const nextMcp = new McpServer({
              transport: "http",
              host: normalizedHost,
              port: mc.port,
              bearerToken: mc.bearerToken.trim(),
              bearerTokenMemoryScope: mcpMemoryScope,
              // Each issued client has its own token, identity and rate budget.
              tokens:
                listenerClients(ctx)?.tokenInputs("mcpServer", {
                  scopes: ALL_MCP_SERVER_SCOPES,
                  memoryScope: mcpMemoryScope,
                }) ?? [],
              dataDir: ctx.dataDir,
              encryptedStore: ctx.encryptedStore ?? ctx.store.getEncryptedStore() ?? undefined,
              memory: ctx.memory,
              episodicGraph: ctx.daemon.getEpisodicGraph() ?? undefined,
              exclusionPolicy: deps.exclusionPolicy ?? ctx.memory.getExclusionPolicy() ?? undefined,
              policyContext: livePolicyContext(ctx),
              sequenceGuard: ctx.daemon.getSequenceGuard(),
            });
            await nextMcp.start();
            mcpServer = nextMcp;
            activeMcpSig = sig;
            listenerErrors.mcpServer = null;
          } catch (err) {
            const msg = withoutSecrets(err instanceof Error ? err.message : String(err));
            listenerErrors.mcpServer = msg;
            activeMcpSig = "";
            errors.push(new Error(msg));
          }
        }
      }
    }

    if (!externalA2a) {
      let ac = listeners.a2a;
      if (ac.certPem?.trim() && ac.keyPem?.trim() && !deps.a2aFactory) {
        // A TLS key in config.json is plain text: seal it into the A2A identity and drop it.
        try {
          ensureA2aWiring(ctx).trust.adoptTls(ac.keyPem.trim(), ac.certPem.trim());
          const current = ctx.config.value.listeners;
          await ctx.config.update({
            listeners: {
              ...current,
              a2a: { ...current.a2a, certPem: undefined, keyPem: undefined },
            },
          });
          ac = { ...ac, certPem: undefined, keyPem: undefined };
        } catch (err) {
          errors.push(
            new Error(withoutSecrets(err instanceof Error ? err.message : String(err))),
          );
        }
      }
      if (!ac.enabled) {
        if (a2aTransport) {
          await a2aTransport.close().catch(() => undefined);
          a2aTransport = null;
          a2aWiring?.attach(null);
        }
        activeA2aSig = "";
        listenerErrors.a2a = null;
      } else {
        const sig = JSON.stringify([
          ac.lanOptIn,
          ac.host,
          ac.port,
          ac.bearerToken,
          ac.allowPublicRelay,
          ac.caPem ?? "",
          ac.certPem ?? "",
          ac.keyPem ?? "",
          ac.allowedClientCertSha256 ?? [],
        ]);
        if (!a2aTransport || sig !== activeA2aSig) {
          if (a2aTransport) {
            await a2aTransport.close().catch(() => undefined);
            a2aTransport = null;
            a2aWiring?.attach(null);
          }
          try {
            const bindCheck = validateListenerBindHost("a2a", ac.host, {
              lanOptIn: ac.lanOptIn,
              allowPublicHostPolicy: ac.allowPublicRelay,
            });
            if (!bindCheck.ok) throw new Error(bindCheck.reason);
            if (!ac.bearerToken.trim()) {
              throw new Error("A2A listener requires an explicit bearer token before enabling.");
            }
            let nextA2a: A2aTransport;
            if (deps.a2aFactory) {
              nextA2a = await deps.a2aFactory({
                host: bindCheck.host,
                port: ac.port,
                lanOptIn: ac.lanOptIn,
                bearerToken: ac.bearerToken.trim(),
                allowPublicRelay: ac.allowPublicRelay,
              });
            } else {
              // Sealed identity + enrolled peers (pinned keys, certs, per-peer tokens) +
              // the policy engine with one allow rule per peer.
              nextA2a = ensureA2aWiring(ctx).buildTransport({
                host: bindCheck.host,
                port: ac.port,
                lanOptIn: ac.lanOptIn,
                allowPublicRelay: ac.allowPublicRelay,
                ...(ac.caPem?.trim() ? { caPem: ac.caPem.trim() } : {}),
                ...(ac.allowedClientCertSha256?.length
                  ? { allowedClientCertSha256: ac.allowedClientCertSha256 }
                  : {}),
              });
            }
            await nextA2a.start();
            a2aTransport = nextA2a;
            if (!deps.a2aFactory) a2aWiring?.attach(nextA2a);
            activeA2aSig = sig;
            listenerErrors.a2a = null;
          } catch (err) {
            const msg = withoutSecrets(err instanceof Error ? err.message : String(err));
            listenerErrors.a2a = msg;
            activeA2aSig = "";
            errors.push(new Error(msg));
          }
        }
      }
    }

    if (!externalWyoming) {
      const wc = listeners.wyoming;
      if (!wc.enabled) {
        if (wyomingBridge) {
          await wyomingBridge.stop().catch(() => undefined);
          wyomingBridge = null;
        }
        activeWyomingSig = "";
        listenerErrors.wyoming = null;
      } else {
        const sig = JSON.stringify([
          wc.lanOptIn,
          wc.host,
          wc.port,
          wc.authToken,
          clientTokenSignature(ctx, "wyoming"),
        ]);
        if (!wyomingBridge || sig !== activeWyomingSig) {
          if (wyomingBridge) {
            await wyomingBridge.stop().catch(() => undefined);
            wyomingBridge = null;
          }
          try {
            const bindCheck = validateListenerBindHost("wyoming", wc.host, {
              lanOptIn: wc.lanOptIn,
            });
            if (!bindCheck.ok) throw new Error(bindCheck.reason);
            if (!wc.authToken.trim()) {
              throw new Error("Wyoming listener requires an explicit auth token before enabling.");
            }
            refuseWeakToken("The Wyoming bridge", wc.authToken);
            const nextWyoming = deps.wyomingFactory
              ? await deps.wyomingFactory({
                  host: bindCheck.host,
                  port: wc.port,
                  lanOptIn: wc.lanOptIn,
                  bus: eventBus,
                  authToken: wc.authToken.trim(),
                })
              : await (async () => {
                  const mod = await import("./wyomingMultiRoom.ts");
                  const sentinel = daemon.getResourceGovernor()?.tier1Sentinel;
                  const sharedRouter = daemon.getRoomProtocols().getWyomingRouter();
                  return new mod.WyomingMultiRoomBridgeServer({
                    host: bindCheck.host,
                    port: wc.port,
                    lanOptIn: wc.lanOptIn,
                    authToken: wc.authToken.trim(),
                    tokens: listenerClients(ctx)?.tokenInputs("wyoming") ?? [],
                    bus: eventBus,
                    inputGate: wyomingGate,
                    router: sharedRouter,
                    ...(sentinel ? { sentinelPlane: sentinel } : {}),
                    // The voices she really has here, each with the languages it speaks. If the
                    // speech library cannot be read, the listener still starts (asking her to
                    // speak then fails with the reason) and describes itself as it used to.
                    info: {
                      voices: await daemon.speechVoices().catch(() => undefined),
                      asrModel: {
                        name: "whisper-multilingual",
                        description:
                          "Whisper (multilingual), run on this computer. Fetched only once its download is allowed.",
                      },
                    },
                    onTranscribe: wyomingHearing,
                    // Asked each time the listener is described: true once the model is on
                    // this computer or the user has allowed fetching it.
                    asrInstalled: () => daemon.canHearSpeech(),
                    onSynthesize: wyomingSpeech,
                    requestTimeoutMs: WYOMING_REQUEST_TIMEOUT_MS,
                    maxTtsAudioBytes: WYOMING_MAX_SPEECH_BYTES,
                  });
                })();
            await nextWyoming.start();
            wyomingBridge = nextWyoming;
            activeWyomingSig = sig;
            listenerErrors.wyoming = null;
          } catch (err) {
            const msg = withoutSecrets(err instanceof Error ? err.message : String(err));
            listenerErrors.wyoming = msg;
            activeWyomingSig = "";
            errors.push(new Error(msg));
          }
        }
      }
    }

    if (!externalLocalApi) {
      const lc = listeners.localApi;
      if (!lc.enabled) {
        if (localApiServer) {
          await localApiServer.stop().catch(() => undefined);
          localApiServer = null;
        }
        activeLocalApiSig = "";
        listenerErrors.localApi = null;
      } else {
        const sig = JSON.stringify([
          lc.host,
          lc.port,
          lc.bearerToken,
          lc.allowedNamespaces,
          lc.allowedVisibilities,
          clientTokenSignature(ctx, "localApi"),
        ]);
        if (!localApiServer || sig !== activeLocalApiSig) {
          if (localApiServer) {
            await localApiServer.stop().catch(() => undefined);
            localApiServer = null;
          }
          try {
            const bindCheck = validateListenerBindHost("localApi", lc.host);
            if (!bindCheck.ok) throw new Error(bindCheck.reason);
            if (!lc.bearerToken.trim()) {
              throw new Error("Local API listener requires an explicit bearer token before enabling.");
            }
            refuseWeakToken("The Local API", lc.bearerToken);
            const apiMemoryScope = {
              namespaces: lc.allowedNamespaces,
              visibilities: lc.allowedVisibilities,
            };
            const nextLocalApi = new LocalApiServer({
              host: bindCheck.host,
              port: lc.port,
              bearerToken: lc.bearerToken.trim(),
              bearerTokenMemoryScope: apiMemoryScope,
              // Each issued client has its own token, identity and rate budget.
              tokens:
                listenerClients(ctx)?.tokenInputs("localApi", {
                  scopes: ALL_LOCAL_API_SCOPES,
                  memoryScope: apiMemoryScope,
                }) ?? [],
              dataDir: ctx.dataDir,
              encryptedStore: ctx.encryptedStore ?? ctx.store.getEncryptedStore() ?? undefined,
              memory: ctx.memory,
              episodicGraph: ctx.daemon.getEpisodicGraph() ?? undefined,
              exclusionPolicy: deps.exclusionPolicy ?? ctx.memory.getExclusionPolicy() ?? undefined,
              offlineCoordinator: ctx.offlineCoordinator,
              mcpHub: ctx.mcpHub,
              mcpServer: () => mcpServer,
              a2aPolicy: activeA2aPolicy,
              a2aTransport: () => a2aTransport,
              agentQueue: () =>
                ctx.daemon.getAgentQueue() ?? getDefaultWorkspaceWorkflowRuntime()?.agentQueue,
              workflowRecorder: () => ctx.daemon.getWorkflowRecorder() ?? undefined,
              eventBus,
              policyContext: livePolicyContext(ctx),
            });
            await nextLocalApi.start();
            localApiServer = nextLocalApi;
            activeLocalApiSig = sig;
            listenerErrors.localApi = null;
          } catch (err) {
            const msg = withoutSecrets(err instanceof Error ? err.message : String(err));
            listenerErrors.localApi = msg;
            activeLocalApiSig = "";
            errors.push(new Error(msg));
          }
        }
      }
    }

    if (throwOnError && errors.length > 0) {
      throw errors[0];
    }

    const sc = listeners.sync;
    const stopSyncServer = async (): Promise<void> => {
      if (!syncHttpServer) return;
      const srv = syncHttpServer;
      syncHttpServer = null;
      syncBaseUrl = null;
      srv.closeAllConnections?.();
      await new Promise<void>((resolveClose) => {
        srv.close(() => resolveClose());
      });
    };
    if (!sc?.enabled) {
      await stopSyncServer();
      ctx.daemon.cancelSyncPairingIfActive();
      activeSyncSig = "";
      listenerErrors.sync = null;
      ctx.daemon.notifySyncStateChange();
    } else {
      const sig = JSON.stringify([sc.lanOptIn, sc.host, sc.port]);
      if (!syncHttpServer || sig !== activeSyncSig) {
        await stopSyncServer();
        try {
          const bindCheck = validateListenerBindHost("sync", sc.host, {
            lanOptIn: sc.lanOptIn,
          });
          if (!bindCheck.ok) throw new Error(bindCheck.reason);
          const { engine, bridge } = ctx.daemon.ensureSyncSubsystem();
          const pairing = ctx.daemon.getSyncPairing();
          const srv = createServer((req, res) => {
            // One-time-code pairing; refuses unless a code was opened on this device.
            const handled =
              req.url === "/sync/pair" || req.url === "/sync/pair/confirm"
                ? pairing.handleHttp(req, res)
                : engine.handleHttpRequest(req, res, {
                    beforeExport: async () => {
                      await bridge.pushLocalChanges();
                    },
                    onMerged: async (_applied, senderNodeId) => {
                      await bridge.applyRemoteChanges();
                      ctx.daemon.noteSyncPeerMerged(senderNodeId);
                    },
                  });
            void handled.catch(() => {
              if (!res.headersSent) res.writeHead(500);
              res.end();
            });
          });
          applyHardenedHttpServerTimeouts(srv);
          await new Promise<void>((resolveListen, rejectListen) => {
            srv.once("error", rejectListen);
            srv.listen(sc.port, bindCheck.host, () => {
              srv.off("error", rejectListen);
              resolveListen();
            });
          });
          const addr = srv.address() as AddressInfo | null;
          syncHttpServer = srv;
          syncBaseUrl = addr ? `http://${formatHostForUrl(addr.address)}:${addr.port}` : null;
          activeSyncSig = sig;
          listenerErrors.sync = null;
          ctx.daemon.notifySyncStateChange();
        } catch (err) {
          const msg = withoutSecrets(err instanceof Error ? err.message : String(err));
          listenerErrors.sync = msg;
          activeSyncSig = "";
          errors.push(new Error(msg));
          ctx.daemon.notifySyncStateChange();
        }
      }
    }

    if (throwOnError && errors.length > 0) {
      throw errors[0];
    }
  };

  const getListenersStatus = (): ListenersRuntimeStatus => {
    const cfg = daemon.getConfigStore().value.listeners;
    const wyomingAddr = wyomingBridge?.address() ?? null;
    const wyomingUrl = wyomingAddr
      ? `wyoming://${formatHostForUrl(wyomingAddr.host)}:${wyomingAddr.port}`
      : null;
    return {
      localApi: {
        enabled: cfg.localApi.enabled || Boolean(localApiServer),
        running: Boolean(localApiServer?.baseUrl),
        host: cfg.localApi.host,
        port: cfg.localApi.port,
        baseUrl: localApiServer?.baseUrl || null,
        error: listenerErrors.localApi,
      },
      mcpServer: {
        enabled: cfg.mcpServer.enabled || Boolean(mcpServer),
        running: Boolean(mcpServer?.baseUrl),
        host: cfg.mcpServer.host,
        port: cfg.mcpServer.port,
        baseUrl: mcpServer?.baseUrl || null,
        error: listenerErrors.mcpServer,
      },
      a2a: {
        enabled: cfg.a2a.enabled || Boolean(a2aTransport),
        running: Boolean(a2aTransport?.url),
        host: cfg.a2a.host,
        port: cfg.a2a.port,
        baseUrl: a2aTransport?.url || null,
        lanOptIn: cfg.a2a.lanOptIn,
        error: listenerErrors.a2a,
      },
      wyoming: {
        enabled: cfg.wyoming.enabled || Boolean(wyomingBridge),
        running: Boolean(wyomingAddr),
        host: cfg.wyoming.host,
        port: wyomingAddr?.port ?? cfg.wyoming.port,
        baseUrl: wyomingUrl,
        lanOptIn: cfg.wyoming.lanOptIn,
        error: listenerErrors.wyoming,
      },
      sync: {
        enabled: cfg.sync.enabled || Boolean(syncHttpServer),
        running: Boolean(syncBaseUrl),
        host: cfg.sync.host,
        port:
          syncHttpServer && typeof syncHttpServer.address() === "object" && syncHttpServer.address() !== null
            ? (syncHttpServer.address() as AddressInfo).port
            : cfg.sync.port,
        baseUrl: syncBaseUrl,
        lanOptIn: cfg.sync.lanOptIn,
        error: listenerErrors.sync,
      },
    };
  };

  daemon.registerSubsystem("ecosystem", {
    async start(ctx) {
      ctxRef = ctx;
      if (
        !mcpServer &&
        (deps.startMcpServer || deps.mcpServerOptions) &&
        (deps.mcpServerOptions?.transport ?? "http") !== "http"
      ) {
        // Never await an MCP stdio loop here: it would hold daemon boot until stdin closes.
        listenerErrors.mcpServer = MCP_STDIO_IN_DAEMON_ERROR;
      } else if (!mcpServer && (deps.startMcpServer || deps.mcpServerOptions)) {
        const mcpTransport = deps.mcpServerOptions?.transport ?? "http";
        const hasMcpAuth =
          deps.mcpServerOptions?.bearerToken !== undefined ||
          Boolean(deps.mcpServerOptions?.tokens?.length) ||
          Boolean(deps.mcpServerOptions?.tokenBindings);
        const mcpToken =
          !hasMcpAuth && mcpTransport === "http"
            ? randomUUID()
            : deps.mcpServerOptions?.bearerToken;
        mcpServer = new McpServer({
          transport: mcpTransport,
          dataDir: ctx.dataDir,
          encryptedStore: ctx.encryptedStore ?? ctx.store.getEncryptedStore() ?? undefined,
          memory: ctx.memory,
          episodicGraph: ctx.daemon.getEpisodicGraph() ?? undefined,
          exclusionPolicy: deps.exclusionPolicy ?? ctx.memory.getExclusionPolicy() ?? undefined,
          policyContext: livePolicyContext(ctx),
          sequenceGuard: ctx.daemon.getSequenceGuard(),
          ...deps.mcpServerOptions,
          ...(mcpTransport === "http" && mcpToken !== undefined ? { bearerToken: mcpToken } : {}),
        });
        await mcpServer.start();
      }
      if (!localApiServer && (deps.startLocalApi || deps.localApiOptions)) {
        const hasApiAuth =
          deps.localApiOptions?.bearerToken !== undefined ||
          Boolean(deps.localApiOptions?.tokens?.length);
        const token = !hasApiAuth ? randomUUID() : deps.localApiOptions?.bearerToken;
        localApiServer = new LocalApiServer({
          ...deps.localApiOptions,
          ...(token !== undefined ? { bearerToken: token } : {}),
          dataDir: ctx.dataDir,
          encryptedStore: ctx.encryptedStore ?? ctx.store.getEncryptedStore() ?? undefined,
          memory: ctx.memory,
          episodicGraph: ctx.daemon.getEpisodicGraph() ?? undefined,
          exclusionPolicy: deps.exclusionPolicy ?? ctx.memory.getExclusionPolicy() ?? undefined,
          offlineCoordinator: ctx.offlineCoordinator,
          mcpHub: ctx.mcpHub,
          mcpServer: () => mcpServer,
          a2aPolicy: activeA2aPolicy,
          a2aTransport: () => a2aTransport,
          agentQueue:
            deps.localApiOptions?.agentQueue ??
            (() => ctx.daemon.getAgentQueue() ?? getDefaultWorkspaceWorkflowRuntime()?.agentQueue),
          workflowRecorder:
            deps.localApiOptions?.workflowRecorder ??
            (() => ctx.daemon.getWorkflowRecorder() ?? undefined),
          eventBus,
          policyContext: livePolicyContext(ctx),
        });
        await localApiServer.start();
      }
      await syncFromConfig(ctx.config.value, false);
    },
    async stop() {
      await localApiServer?.stop().catch(() => undefined);
      localApiServer = null;
      await mcpServer?.stop().catch(() => undefined);
      mcpServer = null;
      await a2aTransport?.close().catch(() => undefined);
      a2aTransport = null;
      a2aWiring?.attach(null);
      await wyomingBridge?.stop().catch(() => undefined);
      wyomingBridge = null;
      if (syncHttpServer) {
        const srv = syncHttpServer;
        syncHttpServer = null;
        syncBaseUrl = null;
        srv.closeAllConnections?.();
        await new Promise<void>((resolveClose) => {
          srv.close(() => resolveClose());
        });
      }
      await deps.pluginSandbox?.dispose().catch(() => undefined);
      eventBus.dispose();
    },
    health() {
      return {
        ok: true,
        detail: `M6 ecosystem ready (api=${localApiServer?.baseUrl || "off"}, mcp=${mcpServer?.baseUrl || "off"}, a2a=${a2aTransport?.url || "off"}, wyoming=${wyomingBridge?.address() ? "on" : "off"}, sync=${syncBaseUrl || "off"})`,
      };
    },
    rpcHandlers: {
      "ecosystem.health": async () => {
        const status = getListenersStatus();
        return {
          ok: true,
          apiUrl: status.localApi.baseUrl,
          mcpUrl: status.mcpServer.baseUrl,
          a2aUrl: status.a2a.baseUrl,
          wyomingAddress: wyomingBridge?.address() ?? null,
          syncUrl: status.sync?.baseUrl ?? null,
          listeners: status,
          eventBusEnabled: eventBus.isEnabled(),
          offline: ctxRef?.offlineCoordinator.getState() ?? null,
        };
      },
      "ecosystem.events.publish": async (params) => {
        const eventName = typeof params["event"] === "string" ? params["event"] : "ecosystem.event";
        const data =
          typeof params["data"] === "object" && params["data"] !== null && !Array.isArray(params["data"])
            ? (params["data"] as Record<string, unknown>)
            : {};
        localApiServer?.emitEvent(eventName, data);
        return { ok: true };
      },
      "ecosystem.listeners.clients.list": async (params) => ({
        clients: requireListenerClients().list(clientTokenListener(params["listener"])),
      }),
      "ecosystem.listeners.clients.issue": async (params) => {
        const listener = clientTokenListener(params["listener"]);
        const issued = requireListenerClients().issue(listener, params["label"]);
        // Restart the listener so the new token is accepted. A listener on port 0 comes
        // back on a new port. If it does not come back, say why with the token, which is
        // saved either way.
        if (ctxRef) await syncFromConfig(ctxRef.config.value, false);
        return { ...issued, listenerError: listenerErrors[listener] };
      },
      "ecosystem.listeners.clients.revoke": async (params) => {
        const listener = clientTokenListener(params["listener"]);
        const revoked = requireListenerClients().revoke(listener, String(params["id"] ?? ""));
        if (revoked && ctxRef) await syncFromConfig(ctxRef.config.value, false);
        return { revoked, listenerError: listenerErrors[listener] };
      },
      "ecosystem.a2a.card": async () => requireA2aWiring().card(),
      "ecosystem.a2a.peers": async () => ({ peers: requireA2aWiring().trust.summaries() }),
      "ecosystem.a2a.enroll": async (params) => requireA2aWiring().enroll(params),
      "ecosystem.a2a.setOutboundToken": async (params) => ({
        peer: requireA2aWiring().setOutboundToken(String(params["peerId"] ?? ""), params["token"]),
      }),
      "ecosystem.a2a.remove": async (params) => ({
        removed: requireA2aWiring().remove(String(params["peerId"] ?? "")),
      }),
      "ecosystem.a2a.ask": async (params) =>
        requireA2aWiring().ask(
          String(params["peerId"] ?? ""),
          String(params["skillId"] ?? A2A_FREE_BUSY_SKILL),
          typeof params["payload"] === "object" &&
            params["payload"] !== null &&
            !Array.isArray(params["payload"])
            ? (params["payload"] as Record<string, unknown>)
            : {},
        ),
      "ecosystem.a2a.evaluate": async (params) => {
        const policy = activeA2aPolicy();
        if (!policy) {
          throw new Error("A2aPolicyEngine is not configured on ecosystem subsystem.");
        }
        return policy.evaluate({
          peerId: String(params["peerId"] ?? ""),
          direction: params["direction"] === "inbound" ? "inbound" : "outbound",
          skillId: String(params["skillId"] ?? ""),
          payload:
            typeof params["payload"] === "object" && params["payload"] !== null
              ? (params["payload"] as Record<string, unknown>)
              : {},
          ...(Array.isArray(params["sourcePaths"])
            ? { sourcePaths: params["sourcePaths"].map(String) }
            : {}),
        });
      },
    },
  });

  return {
    eventBus,
    get mcpServer() {
      return mcpServer;
    },
    get localApiServer() {
      return localApiServer;
    },
    get a2aPolicy() {
      return activeA2aPolicy();
    },
    get a2aWiring() {
      return a2aWiring;
    },
    get a2aTransport() {
      return a2aTransport;
    },
    get wyomingBridge() {
      return wyomingBridge;
    },
    pluginSandbox: deps.pluginSandbox ?? null,
    syncFromConfig: (cfg: Config) => syncFromConfig(cfg, true),
    getListenersStatus,
  };
}
