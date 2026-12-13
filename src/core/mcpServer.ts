import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ActionLog } from "./actionLog.ts";
import {
  canonicalizeGrantPathSync,
  extractCompositePathChainTargets,
  extractPolicyRequestPaths,
  matchNormalizedGlob,
  PATH_BEARING_GRANT_TOOLS,
  RequestPathDepthError,
  type CapabilityGrant,
  type CapabilityGrantStore,
} from "./capabilityGrants.ts";
import type { CostAuditLog } from "./costAudit.ts";
import { EncryptedStore, type KeyringSecretBackend } from "./encryptedStore.ts";
import { EpisodicGraph, type EpisodeRecord } from "./episodic.ts";
import {
  extractMemoryPathRefs,
  extractUrlCandidateFromRef,
  getCrossSlashAtPlusVariants,
  type ExclusionPolicy,
  type MemoryRefTarget,
} from "./exclusionPolicy.ts";
import type { GuidedCoach } from "./guidedCoach.ts";
import {
  ALL_MCP_SERVER_SCOPES,
  DEFAULT_HTTP_REQUEST_TIMEOUT_MS,
  ListenerTokenRegistry,
  PerClientRateLimiter,
  SseClientRegistry,
  applyHardenedHttpServerTimeouts,
  buildHardenedHttpServerOptions,
  disableSocketTimeoutForSse,
  extractBearerToken,
  hearOutBytesFor,
  hearOutRequestBody,
  isMemoryInAccessScope,
  normalizeClientIp,
  normalizeMemoryAccessScope,
  scrubSecretsRecursive,
  sha256Hex,
  validateHttpHostHeader,
  validateHttpOriginHeader,
  validateListenerBindHost,
  type ListenerTokenInput,
  type McpServerScope,
  type MemoryAccessScope,
  type NormalizedMemoryAccessScope,
} from "./listenerSecurity.ts";
import {
  inferProvenanceClass,
  isActiveMemory,
  isUntrustedOrLocalOnlyMemory,
  MemoryStore,
  type Memory,
} from "./memory.ts";
import { withPathCheckMemo } from "./pathCheckMemo.ts";
import { isPrivatePath, isSensitivePath, type PolicyContext } from "./permissions.ts";
import {
  classifyToolSequenceRole,
  decodeFileUriInput,
  safePercentDecode,
  ToolSequenceGuard,
  type ToolSequenceClassification,
} from "./riskRules.ts";
import {
  resolveDefaultEncryptedStoreOptions,
  withoutSecrets,
  type LocalSecretBackendProbe,
} from "./secrets.ts";
import { HerStore } from "./store.ts";

export const MCP_SERVER_PROTOCOL_VERSION = "2026-07-28" as const;
const MAX_HTTP_BODY_BYTES = 256 * 1024;
const DEFAULT_SEARCH_LIMIT = 8;
const DEFAULT_RATE_LIMIT_PER_MIN = 120;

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

interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean };
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const EXPOSED_TOOLS: readonly McpToolDef[] = [
  {
    name: "memory_search",
    description: "Search active, non-excluded user memories and episodes (read-only).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query text." },
        limit: { type: "number", description: "Maximum results to return (1-25)." },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "memory_get",
    description: "Read a single active, non-excluded memory record by ID (read-only).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Memory record identifier." },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "episodic_search",
    description: "Query active, non-excluded contextual episodes (read-only).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        participant: { type: "string" },
        filePattern: { type: "string" },
        app: { type: "string" },
        limit: { type: "number" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
];

function decodeFileUriPath(raw: string): string {
  return decodeFileUriInput(raw);
}

export { extractMemoryPathRefs, type MemoryRefTarget };

interface AuthenticatedMcpIdentity {
  tokenId: string;
  principal: string;
  taskId: string | null;
  strictPrincipal: boolean;
  scopes: readonly string[];
  memoryScope: NormalizedMemoryAccessScope;
}

export class McpServer {
  private readonly options: McpServerOptions;
  private readonly transport: "stdio" | "http";
  private readonly host: string;
  private readonly requestedPort: number;
  private boundPort = 0;
  private readonly serverInfo: { name: string; version: string };
  private readonly maxBodyBytes: number;
  private readonly tokenRegistry: ListenerTokenRegistry;
  private readonly strictPrincipalByTokenId = new Map<string, boolean>();
  private readonly preAuthLimiter: PerClientRateLimiter;
  private readonly clientLimiter: PerClientRateLimiter;
  private readonly sseClients: SseClientRegistry<AuthenticatedMcpIdentity>;
  private readonly fallbackSequenceGuard = new ToolSequenceGuard();
  private memory: MemoryStore | null;
  private episodicGraph: EpisodicGraph | null;
  private ownedStore: HerStore | null = null;
  private httpServer: Server | null = null;
  private listenBaseUrl = "";
  private readonly sessionAuth = new Map<string, AuthenticatedMcpIdentity>();
  private stdioSessionId: string | null = null;
  private stdioStopping = false;
  private stdioDataHandler: ((chunk: Buffer | string) => void) | null = null;
  private stdioEndHandler: (() => void) | null = null;
  private stdioResolve: (() => void) | null = null;

  constructor(options: McpServerOptions = {}) {
    this.options = options;
    this.transport = options.transport ?? "http";

    const tokenEntries: ListenerTokenInput[] = [];
    if (options.bearerToken && options.bearerToken.trim()) {
      const tok = options.bearerToken.trim();
      const explicitPrincipal = options.principal?.trim();
      const tokenHash = sha256Hex(tok).slice(0, 16);
      const id = "primary";
      this.strictPrincipalByTokenId.set(id, Boolean(explicitPrincipal));
      tokenEntries.push({
        id,
        label: "Primary MCP Token",
        token: tok,
        principal: explicitPrincipal || `mcp:token:${tokenHash}`,
        ...(options.taskId?.trim() ? { taskId: options.taskId.trim() } : {}),
        scopes: options.bearerTokenScopes ?? ALL_MCP_SERVER_SCOPES,
        memoryScope: options.bearerTokenMemoryScope,
      });
    }

    for (const entry of options.tokens ?? []) {
      const trimmedTok = typeof entry?.token === "string" ? entry.token.trim() : "";
      const id =
        entry?.id?.trim() || (trimmedTok ? `tok_${sha256Hex(trimmedTok).slice(0, 12)}` : undefined);
      if (id) {
        this.strictPrincipalByTokenId.set(id, Boolean(entry.principal?.trim()));
      }
      tokenEntries.push({
        ...entry,
        ...(id ? { id } : {}),
      });
    }

    if (options.tokenBindings) {
      for (const [tok, binding] of Object.entries(options.tokenBindings)) {
        const trimmedTok = tok.trim();
        if (!trimmedTok) continue;
        const id = `binding_${sha256Hex(trimmedTok).slice(0, 12)}`;
        this.strictPrincipalByTokenId.set(id, true);
        tokenEntries.push({
          id,
          label: `Bound MCP Token (${binding.principal.trim()})`,
          token: trimmedTok,
          principal: binding.principal.trim(),
          ...(binding.taskId?.trim() ? { taskId: binding.taskId.trim() } : {}),
          scopes: binding.scopes ?? ALL_MCP_SERVER_SCOPES,
          memoryScope: binding.memoryScope,
        });
      }
    }

    if (this.transport === "http" && tokenEntries.length === 0) {
      throw new Error('McpServer requires a non-empty bearerToken when transport is "http".');
    }

    this.tokenRegistry = new ListenerTokenRegistry(tokenEntries, {
      defaultScopes: ["read:memory"],
    });

    this.host = (options.host ?? "127.0.0.1").trim();
    if (this.transport === "http") {
      const bindCheck = validateListenerBindHost("mcpServer", this.host);
      if (!bindCheck.ok) {
        throw new Error(`Refused non-loopback McpServer bind host "${this.host}": ${bindCheck.reason}`);
      }
      this.host = bindCheck.host;
    }
    this.requestedPort = options.port ?? 0;
    this.serverInfo = options.serverInfo ?? { name: "astra-navi-mcp", version: "1.0.0" };
    const rateLimitPerMinute = Math.max(
      1,
      Math.trunc(options.rateLimitPerMinute ?? DEFAULT_RATE_LIMIT_PER_MIN),
    );
    this.preAuthLimiter = new PerClientRateLimiter({
      limit: Math.max(rateLimitPerMinute * 2, 60),
      windowMs: 60_000,
      now: options.rateLimitNow,
    });
    this.clientLimiter = new PerClientRateLimiter({
      limit: rateLimitPerMinute,
      windowMs: 60_000,
      now: options.rateLimitNow,
    });
    this.sseClients = new SseClientRegistry<AuthenticatedMcpIdentity>({
      maxClients: options.maxSseClients ?? 16,
      maxPerClient: options.maxSseClientsPerClient ?? 4,
      heartbeatMs: options.sseHeartbeatMs ?? 25_000,
    });
    this.maxBodyBytes = Math.max(1024, Math.trunc(options.maxBodyBytes ?? MAX_HTTP_BODY_BYTES));
    this.memory = options.memory ?? null;
    this.episodicGraph = options.episodicGraph ?? null;
  }

  private hasConfiguredHttpTokens(): boolean {
    const hasExplicitTokens =
      Boolean(this.options.tokens?.some((t) => typeof t.token === "string" && t.token.trim().length > 0)) ||
      Boolean(
        this.options.tokenBindings &&
          Object.keys(this.options.tokenBindings).some((k) => k.trim().length > 0),
      );
    if (hasExplicitTokens) return true;
    return Boolean(this.options.bearerToken && this.options.bearerToken.trim().length > 0);
  }

  private authenticateHttpRequest(
    authHeader: string | string[] | undefined,
    options: { strongOnly?: boolean } = {},
  ): AuthenticatedMcpIdentity | null {
    if (!this.hasConfiguredHttpTokens()) {
      return null;
    }
    const presented = extractBearerToken(authHeader);
    if (!presented) return null;
    const verified = this.tokenRegistry.verify(presented, options);
    if (!verified) return null;
    return {
      tokenId: verified.id,
      principal: verified.principal,
      taskId: verified.taskId?.trim() || this.options.taskId?.trim() || null,
      strictPrincipal: this.strictPrincipalByTokenId.get(verified.id) ?? false,
      scopes: verified.scopes,
      memoryScope: verified.memoryScope,
    };
  }

  private resolveStdioIdentity(): AuthenticatedMcpIdentity {
    const explicitPrincipal = this.options.principal?.trim();
    return {
      tokenId: "stdio",
      principal: explicitPrincipal || "mcp:stdio",
      taskId: this.options.taskId?.trim() || null,
      strictPrincipal: Boolean(explicitPrincipal),
      scopes: this.options.bearerTokenScopes ?? ALL_MCP_SERVER_SCOPES,
      memoryScope: normalizeMemoryAccessScope(this.options.bearerTokenMemoryScope),
    };
  }

  private hasScope(identity: AuthenticatedMcpIdentity | undefined, scope: McpServerScope): boolean {
    return Boolean(identity && identity.scopes.includes(scope));
  }

  private getExclusionPolicy(): ExclusionPolicy | undefined {
    return this.options.exclusionPolicy ?? this.memory?.getExclusionPolicy() ?? undefined;
  }

  private getExternalReadBlockReason(ctx: PolicyContext): string | null {
    if (ctx.handsOff === true) {
      return "Hands-off mode blocks MCP external access.";
    }
    if (
      ctx.visualTaint === true ||
      ctx.sight?.isVisuallyTainted() === true ||
      ctx.readOutsideText === true
    ) {
      return "Active taint latch blocks MCP external reads.";
    }
    return null;
  }

  private getRpcBlockReason(ctx: PolicyContext): string | null {
    if (ctx.handsOff === true) {
      return "Hands-off mode blocks MCP external access.";
    }
    if (ctx.visualTaint === true || ctx.sight?.isVisuallyTainted() === true) {
      return "Active visual taint latch blocks MCP external reads.";
    }
    if (ctx.readOutsideText === true && !this.options.grants && !this.options.activeGrant) {
      return "Active taint latch blocks MCP external reads.";
    }
    return null;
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

  private isMemoryAllowed(
    m: Memory,
    ctx: PolicyContext = this.resolvePolicyContext(),
    pathGlobs?: readonly string[],
    authIdentity?: AuthenticatedMcpIdentity,
  ): boolean {
    if (!isActiveMemory(m) || isUntrustedOrLocalOnlyMemory(m)) return false;
    if (authIdentity && !isMemoryInAccessScope(m, authIdentity.memoryScope)) return false;
    if (this.getExclusionPolicy()?.isMemoryExcluded(m)) return false;
    const refs = extractMemoryPathRefs(m);
    const pathTargets: string[] = [];
    for (const { ref, isUrlField, skipPathGlobs } of refs) {
      const check = this.evaluateEpisodeRefForRequest(ref, isUrlField, ctx);
      if (!check.allowed) return false;
      if (check.isPathLike && !skipPathGlobs) {
        pathTargets.push(check.canon);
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
        const check = this.evaluateEpisodeRefForRequest(ref, isUrlField, ctx);
        if (!check.allowed) return false;
      }
    }
    if (pathGlobs && pathGlobs.length > 0 && pathTargets.length > 0) {
      return pathTargets.every((canon) =>
        pathGlobs.some((glob) =>
          matchNormalizedGlob(canon, glob, { home: ctx.home, workspace: ctx.workspace }),
        ),
      );
    }
    return true;
  }

  private listFilteredMemories(
    ctx: PolicyContext = this.resolvePolicyContext(),
    pathGlobs?: readonly string[],
    authIdentity?: AuthenticatedMcpIdentity,
  ): Memory[] {
    if (!this.memory) return [];
    return this.memory.all().filter((m) => this.isMemoryAllowed(m, ctx, pathGlobs, authIdentity));
  }

  private sanitizeMemoryRecord(m: Memory): Record<string, unknown> {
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

  private extractRequestTaskId(params: Record<string, unknown>): string | undefined {
    if (typeof params["taskId"] === "string" && params["taskId"].trim()) {
      return params["taskId"].trim();
    }
    const meta = params["_meta"];
    if (typeof meta === "object" && meta !== null && !Array.isArray(meta)) {
      const metaTaskId = (meta as Record<string, unknown>)["taskId"];
      if (typeof metaTaskId === "string" && metaTaskId.trim()) {
        return metaTaskId.trim();
      }
    }
    return undefined;
  }

  private extractRequestPaths(
    params: Record<string, unknown>,
    args?: Record<string, unknown>,
  ): string[] {
    return extractPolicyRequestPaths([params, args]);
  }

  private getSequenceGuard(ctx?: PolicyContext): ToolSequenceGuard {
    return this.options.sequenceGuard ?? ctx?.sequenceGuard ?? this.fallbackSequenceGuard;
  }

  /** Returns the active `ToolSequenceGuard` enforcing OWASP MCP10 on outbound MCP paths. */
  get sequenceGuard(): ToolSequenceGuard {
    return this.getSequenceGuard(this.resolvePolicyContext());
  }

  private classifyOutboundMcpOperation(
    opName: string,
    args: Record<string, unknown>,
    ctx: PolicyContext,
  ): ToolSequenceClassification {
    if (opName === "resources/read") {
      const uri = typeof args["uri"] === "string" ? args["uri"].trim() : "";
      return {
        role: "private_read",
        sensitive: true,
        ...(uri ? { target: uri } : {}),
        what: uri.startsWith("astra://memory/")
          ? "a saved memory via outbound MCP"
          : "a GuidedCoach resource via outbound MCP",
      };
    }
    if (opName === "memory_search" || opName === "memory_get" || opName === "episodic_search") {
      const target =
        typeof args["id"] === "string"
          ? args["id"].trim()
          : typeof args["query"] === "string"
            ? args["query"].trim().slice(0, 80)
            : opName;
      return {
        role: "private_read",
        sensitive: true,
        target,
        what:
          opName === "episodic_search"
            ? "episodic history via outbound MCP"
            : "saved memories via outbound MCP",
      };
    }
    return classifyToolSequenceRole(`mcp:${opName}`, args, { context: ctx });
  }

  private isSensitiveFilePattern(rawPattern: unknown, ctx: PolicyContext): boolean {
    if (typeof rawPattern !== "string") return false;
    const trimmed = rawPattern.trim();
    if (!trimmed) return false;
    const home = ctx.home ?? homedir();
    const expandTilde = (p: string): string =>
      p === "~"
        ? home
        : p.startsWith("~/") || p.startsWith("~\\")
          ? join(home, p.slice(2).replace(/\\/g, "/"))
          : p;
    const decodedUri = decodeFileUriPath(trimmed);
    const decodedPct = safePercentDecode(decodedUri);
    const baseCandidates = new Set<string>([
      trimmed,
      trimmed.replace(/\\/g, "/"),
      decodedUri,
      decodedUri.replace(/\\/g, "/"),
      decodedPct,
      decodedPct.replace(/\\/g, "/"),
    ]);
    for (const base of [...baseCandidates]) {
      const stripped = base.replace(/[*?[\]{}]+/g, "");
      for (const item of [base, stripped, stripped.replace(/^\/+/, "")]) {
        if (!item) continue;
        let tildeNorm = item.replace(/\\/g, "/").replace(/^\/+(?=~(?:\/|$))/, "");
        if (process.platform !== "win32") {
          tildeNorm = tildeNorm.replace(/^[A-Za-z]:(?=~(?:\/|$))/, "");
        }
        const expanded = expandTilde(tildeNorm).replace(/\\/g, "/");
        const winNorm = expanded.replace(/^\/([a-zA-Z]:\/)/, "$1");
        const canon = canonicalizeGrantPathSync(winNorm, { home, workspace: ctx.workspace });
        const checkVariants = [item, tildeNorm, expanded, winNorm, canon];
        if (process.platform !== "win32" && /^[A-Za-z]:(?=[\\/]|~(?:[\\/]|$))/.test(winNorm)) {
          const driveStripped = winNorm.replace(/^[A-Za-z]:(?=[\\/]|~(?:[\\/]|$))/, "");
          checkVariants.push(
            driveStripped,
            canonicalizeGrantPathSync(driveStripped, { home, workspace: ctx.workspace }),
          );
        }
        for (const variant of checkVariants) {
          if (variant && (isSensitivePath(variant) || isPrivatePath(variant, ctx))) {
            return true;
          }
        }
      }
    }
    return false;
  }

  private evaluateEpisodeRefForRequest(
    rawRef: string,
    isUrlField: boolean,
    ctx: PolicyContext,
  ): { allowed: boolean; isPathLike: boolean; canon: string } {
    const decodedUri = decodeFileUriPath(rawRef);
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
    const isPathLike =
      !isUrlField ||
      /^file:(?:\/\/|\/|(?:~|%7e)(?:[\\/]|%2f|%5c|$)|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$)))/i.test(
        rawRef,
      ) ||
      !/^[a-z][a-z0-9+.-]*:\/\//i.test(rawRef);
    const variants = new Set<string>([rawRef, decodedUri, decodedPct, slashNorm, winNorm, canon]);
    for (const atPlusVar of getCrossSlashAtPlusVariants(rawRef)) {
      const apUri = decodeFileUriPath(atPlusVar);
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
        return { allowed: false, isPathLike, canon };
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
        return { allowed: false, isPathLike, canon };
      }
      if (exclusionPolicy.isExcluded({ path: rawRef })) {
        return { allowed: false, isPathLike, canon };
      }
      if (decodedPct !== rawRef && exclusionPolicy.isExcluded({ path: decodedPct })) {
        return { allowed: false, isPathLike, canon };
      }
    }
    return { allowed: true, isPathLike, canon };
  }

  private isEpisodeAllowedForRequest(
    ep: EpisodeRecord,
    ctx: PolicyContext,
    pathGlobs?: readonly string[],
  ): boolean {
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
    const url = ep.context?.url?.trim();
    const pathTargets: string[] = [];

    if (fileUri) {
      const check = this.evaluateEpisodeRefForRequest(fileUri, false, ctx);
      if (!check.allowed) return false;
      const refs = extractMemoryPathRefs({ sourceExcerpt: fileUri });
      const nonSkippedRefs = refs.filter((r) => !r.isUrlField && !r.skipPathGlobs);
      if (nonSkippedRefs.length > 0) {
        for (const { ref, isUrlField, skipPathGlobs } of refs) {
          const refCheck = this.evaluateEpisodeRefForRequest(ref, isUrlField, ctx);
          if (!refCheck.allowed) return false;
          if (refCheck.isPathLike && !skipPathGlobs) {
            pathTargets.push(refCheck.canon);
          }
        }
      } else {
        pathTargets.push(check.canon);
      }
    }
    if (url) {
      const check = this.evaluateEpisodeRefForRequest(url, true, ctx);
      if (!check.allowed) return false;
      if (check.isPathLike) {
        pathTargets.push(check.canon);
      }
      for (const { ref, isUrlField, skipPathGlobs } of extractMemoryPathRefs({
        tags: [`url:${url}`],
      })) {
        const refCheck = this.evaluateEpisodeRefForRequest(ref, isUrlField, ctx);
        if (!refCheck.allowed) return false;
        if (refCheck.isPathLike && !skipPathGlobs) {
          pathTargets.push(refCheck.canon);
        }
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
        const check = this.evaluateEpisodeRefForRequest(ref, isUrlField, ctx);
        if (!check.allowed) return false;
      }
    }

    if (pathGlobs && pathGlobs.length > 0) {
      if (pathTargets.length === 0) return false;
      return pathTargets.every((canon) =>
        pathGlobs.some((glob) =>
          matchNormalizedGlob(canon, glob, { home: ctx.home, workspace: ctx.workspace }),
        ),
      );
    }
    return true;
  }

  private checkAndConsumeGrant(
    toolName: string,
    ctx: PolicyContext,
    requestTaskId?: string,
    paths: readonly string[] = [],
    sessionId?: string,
    consume = true,
    authIdentity?: AuthenticatedMcpIdentity,
  ):
    | { ok: true; grantId?: string; taskId?: string; pathGlobs?: readonly string[] }
    | { ok: false; reason: string } {
    if (sessionId !== undefined && !this.sessionAuth.has(sessionId)) {
      return { ok: false, reason: "Unknown or expired MCP session." };
    }
    const session = sessionId !== undefined ? this.sessionAuth.get(sessionId) : undefined;
    if (
      session &&
      authIdentity &&
      (session.principal !== authIdentity.principal || session.tokenId !== authIdentity.tokenId)
    ) {
      return { ok: false, reason: "MCP session principal mismatch." };
    }

    const effectivePrincipal = session?.principal ?? authIdentity?.principal;
    const strictPrincipal =
      session?.strictPrincipal ?? authIdentity?.strictPrincipal ?? false;
    const optionsTaskId = this.options.taskId?.trim() || undefined;
    const ctxTaskId = ctx.taskId?.trim() || undefined;
    const sessionTaskId = session?.taskId?.trim() || authIdentity?.taskId?.trim() || undefined;
    const reqTaskId = requestTaskId?.trim() || undefined;
    if (reqTaskId) {
      return {
        ok: false,
        reason: "Client-supplied taskId is not permitted for MCP CapabilityGrant.",
      };
    }
    if (
      this.transport === "http" &&
      !sessionId &&
      !optionsTaskId &&
      !ctxTaskId &&
      !sessionTaskId &&
      [...this.sessionAuth.values()].some((v) => v.taskId !== null)
    ) {
      return {
        ok: false,
        reason: "MCP invocation requires a valid Mcp-Session-Id or explicit taskId.",
      };
    }

    const grants = this.options.grants;
    const activeGrant = this.options.activeGrant;
    if (!grants && !activeGrant) {
      return { ok: true };
    }

    const providedTaskIds = [optionsTaskId, ctxTaskId, sessionTaskId].filter(
      (t): t is string => typeof t === "string" && t.length > 0,
    );
    if (new Set(providedTaskIds).size > 1) {
      return { ok: false, reason: "Mismatched taskId for MCP CapabilityGrant." };
    }
    const effectiveTaskId = providedTaskIds[0];

    const now = Date.now();
    if (activeGrant && grants) {
      const current = grants.get(activeGrant.grantId);
      if (!current) {
        return { ok: false, reason: "Configured CapabilityGrant was not found." };
      }
      if (effectiveTaskId && effectiveTaskId !== current.taskId) {
        return {
          ok: false,
          reason: `CapabilityGrant taskId mismatch (expected "${current.taskId}").`,
        };
      }
      if (current.revoked || now >= current.expiresAt || current.remainingInvocations <= 0) {
        return { ok: false, reason: "CapabilityGrant is revoked, expired, or exhausted." };
      }
      const matched = grants.match({
        taskId: current.taskId,
        ...(effectivePrincipal ? { principal: effectivePrincipal } : {}),
        ...(strictPrincipal ? { requirePrincipalMatch: true } : {}),
        toolName,
        paths,
        requiresPathMatch: true,
        readOutsideText: ctx.readOutsideText,
        home: ctx.home,
        workspace: ctx.workspace,
        now,
      });
      if (!matched || matched.grantId !== current.grantId) {
        return { ok: false, reason: `CapabilityGrant does not permit "${toolName}".` };
      }
      if (consume && !grants.consume(current.grantId, now)) {
        return { ok: false, reason: "CapabilityGrant invocation quota exhausted." };
      }
      return {
        ok: true,
        grantId: current.grantId,
        taskId: current.taskId,
        ...(current.pathGlobs ? { pathGlobs: current.pathGlobs } : {}),
      };
    }

    if (activeGrant && !grants) {
      if (activeGrant.principal) {
        if (!effectivePrincipal || activeGrant.principal !== effectivePrincipal) {
          return { ok: false, reason: "CapabilityGrant principal mismatch." };
        }
      } else if (strictPrincipal) {
        return { ok: false, reason: "CapabilityGrant lacks required authenticated principal binding." };
      }
      if (effectiveTaskId && effectiveTaskId !== activeGrant.taskId) {
        return {
          ok: false,
          reason: `CapabilityGrant taskId mismatch (expected "${activeGrant.taskId}").`,
        };
      }
      if (activeGrant.revoked || now >= activeGrant.expiresAt || activeGrant.remainingInvocations <= 0) {
        return { ok: false, reason: "CapabilityGrant is revoked, expired, or exhausted." };
      }
      if (ctx.readOutsideText === true && activeGrant.allowUnderReadOutsideText !== true) {
        return {
          ok: false,
          reason: "CapabilityGrant does not permit execution under readOutsideText.",
        };
      }
      const toolAllowed =
        activeGrant.tools.includes(toolName) ||
        activeGrant.tools.some(
          (t) => t !== "*.*" && t.endsWith(".*") && t.length > 2 && toolName.startsWith(t.slice(0, -1)),
        );
      if (!toolAllowed) {
        return { ok: false, reason: `CapabilityGrant does not permit "${toolName}".` };
      }
      const pathGlobs = activeGrant.pathGlobs;
      if (PATH_BEARING_GRANT_TOOLS.has(toolName) && (!pathGlobs || pathGlobs.length === 0)) {
        return {
          ok: false,
          reason: `CapabilityGrant requires pathGlobs for path-bearing tool "${toolName}".`,
        };
      }
      if (pathGlobs && pathGlobs.length > 0) {
        if (paths.length === 0) {
          return {
            ok: false,
            reason: `CapabilityGrant requires matching paths for "${toolName}".`,
          };
        }
        const matchesTarget = (target: string): boolean => {
          const canon = canonicalizeGrantPathSync(target, {
            home: ctx.home,
            workspace: ctx.workspace,
          });
          return pathGlobs.some((glob) =>
            matchNormalizedGlob(canon, glob, { home: ctx.home, workspace: ctx.workspace }),
          );
        };
        const allMatch = paths.every((raw) => {
          if (!matchesTarget(raw)) return false;
          for (const target of extractCompositePathChainTargets(raw)) {
            if (!matchesTarget(target)) return false;
          }
          return true;
        });
        if (!allMatch) {
          return {
            ok: false,
            reason: `CapabilityGrant pathGlobs do not permit "${toolName}".`,
          };
        }
      }
      if (consume) {
        activeGrant.remainingInvocations -= 1;
      }
      return {
        ok: true,
        grantId: activeGrant.grantId,
        taskId: activeGrant.taskId,
        ...(activeGrant.pathGlobs ? { pathGlobs: activeGrant.pathGlobs } : {}),
      };
    }

    if (grants) {
      if (!effectiveTaskId) {
        return {
          ok: false,
          reason: "MCP invocation requires an explicit taskId bound to a CapabilityGrant.",
        };
      }
      const matched = grants.match({
        taskId: effectiveTaskId,
        ...(effectivePrincipal ? { principal: effectivePrincipal } : {}),
        ...(strictPrincipal ? { requirePrincipalMatch: true } : {}),
        toolName,
        paths,
        requiresPathMatch: true,
        readOutsideText: ctx.readOutsideText,
        home: ctx.home,
        workspace: ctx.workspace,
        now,
      });
      if (matched && (!consume || grants.consume(matched.grantId, now))) {
        return {
          ok: true,
          grantId: matched.grantId,
          taskId: effectiveTaskId,
          ...(matched.pathGlobs ? { pathGlobs: matched.pathGlobs } : {}),
        };
      }
      return { ok: false, reason: `No active CapabilityGrant permits "${toolName}".` };
    }

    return { ok: true };
  }

  private recordAudit(
    tool: string,
    detail: string,
    outcome: "done" | "failed" | "refused",
    grantId?: string,
    taskId?: string,
  ): void {
    const cleanDetail = withoutSecrets(detail);
    this.options.actionLog?.add({
      at: new Date().toISOString(),
      tool,
      detail: cleanDetail,
      outcome,
      asked: false,
      by: "her",
    });
    this.options.costAudit?.record({
      taskId: taskId ?? this.options.activeGrant?.taskId ?? this.options.taskId ?? "mcp-server",
      kind: "tool_disclosure",
      sourceKind: "mcp_server",
      disclosedDataKinds: [tool],
      disclosedTargets: ["mcp_client"],
      ...(grantId ? { grantId } : {}),
    });
  }

  private async handleRpc(
    rpc: JsonRpcRequest,
    sessionId?: string,
    authIdentity?: AuthenticatedMcpIdentity,
  ): Promise<{
    hasResponse: boolean;
    response?: Record<string, unknown>;
    issuedSessionId?: string;
  }> {
    const id = rpc.id;
    const method = typeof rpc.method === "string" ? rpc.method : "";
    const params =
      typeof rpc.params === "object" && rpc.params !== null && !Array.isArray(rpc.params)
        ? rpc.params
        : {};

    if (id === undefined || method === "notifications/initialized") {
      return { hasResponse: false };
    }

    if (method === "initialize") {
      if (this.extractRequestTaskId(params) !== undefined) {
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: "Invalid params: client-supplied taskId is not permitted in initialize.",
            },
          },
        };
      }
      const sid = randomUUID();
      const identity: AuthenticatedMcpIdentity = authIdentity ?? this.resolveStdioIdentity();
      const boundTaskId =
        identity.taskId ?? this.options.taskId?.trim() ?? this.options.activeGrant?.taskId ?? null;
      if (this.sessionAuth.size >= 4096) {
        const oldest = this.sessionAuth.keys().next().value;
        if (oldest !== undefined) this.sessionAuth.delete(oldest);
      }
      this.sessionAuth.set(sid, {
        tokenId: identity.tokenId,
        principal: identity.principal,
        taskId: boundTaskId,
        strictPrincipal: identity.strictPrincipal,
        scopes: identity.scopes,
        memoryScope: identity.memoryScope,
      });
      return {
        hasResponse: true,
        issuedSessionId: sid,
        response: {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: MCP_SERVER_PROTOCOL_VERSION,
            capabilities: {
              tools: {},
              resources: {},
            },
            serverInfo: this.serverInfo,
          },
        },
      };
    }

    if (method === "tools/list") {
      if (this.extractRequestTaskId(params) !== undefined) {
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: "Invalid params: client-supplied taskId is not permitted in tools/list.",
            },
          },
        };
      }
      if (sessionId !== undefined) {
        const session = this.sessionAuth.get(sessionId);
        if (!session) {
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: { code: -32003, message: "Unknown or expired MCP session." },
            },
          };
        }
        if (
          authIdentity &&
          (session.principal !== authIdentity.principal || session.tokenId !== authIdentity.tokenId)
        ) {
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: { code: -32003, message: "MCP session principal mismatch." },
            },
          };
        }
      }
      const identity = authIdentity ?? this.resolveStdioIdentity();
      const visibleTools = EXPOSED_TOOLS.filter((tool) => {
        if (tool.name === "memory_search" || tool.name === "memory_get") {
          return this.hasScope(identity, "read:memory");
        }
        if (tool.name === "episodic_search") {
          return (
            identity.memoryScope.allowEpisodes &&
            (this.hasScope(identity, "read:episodes") || this.hasScope(identity, "read:memory"))
          );
        }
        return false;
      });
      return {
        hasResponse: true,
        response: {
          jsonrpc: "2.0",
          id,
          result: {
            tools: visibleTools,
          },
        },
      };
    }

    if (method === "resources/list") {
      if (this.extractRequestTaskId(params) !== undefined) {
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: "Invalid params: client-supplied taskId is not permitted in resources/list.",
            },
          },
        };
      }
      const ctx = this.resolvePolicyContext();
      const blockReason = this.getRpcBlockReason(ctx);
      if (blockReason) {
        this.recordAudit("mcp_server:resources/list", blockReason, "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32003, message: blockReason },
          },
        };
      }

      const identity = authIdentity ?? this.resolveStdioIdentity();
      const canReadMemory = this.hasScope(identity, "read:memory");
      const canReadCoach = this.hasScope(identity, "read:coach");
      if (!canReadMemory && !canReadCoach) {
        this.recordAudit("mcp_server:resources/list", "Insufficient token scope", "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32003, message: "Insufficient token scope for MCP resources/list." },
          },
        };
      }

      const reqTaskId = this.extractRequestTaskId(params);
      let reqPaths: string[];
      try {
        reqPaths = this.extractRequestPaths(params);
      } catch (err) {
        if (err instanceof RequestPathDepthError) {
          this.recordAudit("mcp_server:resources/list", err.message, "refused");
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: { code: -32003, message: err.message },
            },
          };
        }
        throw err;
      }
      const grantCheck = this.checkAndConsumeGrant(
        "memory_read",
        ctx,
        reqTaskId,
        reqPaths,
        sessionId,
        false,
        authIdentity,
      );
      if (!grantCheck.ok) {
        this.recordAudit("mcp_server:resources/list", grantCheck.reason, "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32003, message: grantCheck.reason },
          },
        };
      }

      const resources = canReadMemory
        ? this.listFilteredMemories(ctx, grantCheck.pathGlobs, identity).map((m) => ({
            uri: `astra://memory/${m.id}`,
            name: `memory:${m.id}`,
            description: withoutSecrets(m.text).slice(0, 140),
            mimeType: "application/json",
          }))
        : [];

      const coachSession = canReadCoach ? this.options.coach?.getSession() : undefined;
      if (coachSession) {
        resources.push({
          uri: "astra://coach/current",
          name: "coach:current",
          description: withoutSecrets(`GuidedCoach: ${coachSession.task}`).slice(0, 140),
          mimeType: "text/plain",
        });
      }

      return {
        hasResponse: true,
        response: {
          jsonrpc: "2.0",
          id,
          result: { resources },
        },
      };
    }

    if (method === "resources/read") {
      if (this.extractRequestTaskId(params) !== undefined) {
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: "Invalid params: client-supplied taskId is not permitted in resources/read.",
            },
          },
        };
      }
      const uri = typeof params["uri"] === "string" ? params["uri"].trim() : "";
      const ctx = this.resolvePolicyContext();
      const blockReason = this.getRpcBlockReason(ctx);
      if (blockReason) {
        this.recordAudit("mcp_server:resources/read", `${blockReason}: ${uri}`, "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32003, message: blockReason },
          },
        };
      }

      const identity = authIdentity ?? this.resolveStdioIdentity();
      if (uri.startsWith("astra://coach/")) {
        if (!this.hasScope(identity, "read:coach")) {
          this.recordAudit("mcp_server:resources/read", `Insufficient scope for ${uri}`, "refused");
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: { code: -32003, message: "Insufficient token scope for coach resource." },
            },
          };
        }
      } else if (uri.startsWith("astra://memory/")) {
        if (!this.hasScope(identity, "read:memory")) {
          this.recordAudit("mcp_server:resources/read", `Insufficient scope for ${uri}`, "refused");
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: { code: -32003, message: "Insufficient token scope for memory resource." },
            },
          };
        }
      } else if (!this.hasScope(identity, "read:memory") && !this.hasScope(identity, "read:coach")) {
        this.recordAudit("mcp_server:resources/read", `Insufficient scope for ${uri}`, "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32003, message: "Insufficient token scope for MCP resources/read." },
          },
        };
      }

      const reqTaskId = this.extractRequestTaskId(params);
      let reqPaths: string[];
      try {
        reqPaths = this.extractRequestPaths(params);
      } catch (err) {
        if (err instanceof RequestPathDepthError) {
          this.recordAudit("mcp_server:resources/read", err.message, "refused");
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: { code: -32003, message: err.message },
            },
          };
        }
        throw err;
      }
      const seqGuard = this.getSequenceGuard(ctx);
      const readClassified = this.classifyOutboundMcpOperation("resources/read", { uri }, ctx);
      const readSeqEval = seqGuard.evaluate("mcp_server:resources/read", { uri }, {
        context: ctx,
        classified: readClassified,
      });
      if (readSeqEval.blocked) {
        this.recordAudit(
          "mcp_server:resources/read",
          readSeqEval.reason ?? "Blocked by ToolSequenceGuard",
          "refused",
        );
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32003,
              message: readSeqEval.reason ?? "Blocked by ToolSequenceGuard.",
            },
          },
        };
      }

      const grantCheck = this.checkAndConsumeGrant(
        "memory_read",
        ctx,
        reqTaskId,
        reqPaths,
        sessionId,
        true,
        authIdentity,
      );
      if (!grantCheck.ok) {
        this.recordAudit("mcp_server:resources/read", grantCheck.reason, "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32003, message: grantCheck.reason },
          },
        };
      }

      if (uri.startsWith("astra://coach/")) {
        const session = this.options.coach?.getSession();
        if (!session) {
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: { code: -32002, message: "No active GuidedCoach session." },
            },
          };
        }
        const written = seqGuard.record("mcp_server:resources/read", { uri }, {
          context: ctx,
          classified: readClassified,
        });
        const text = withoutSecrets(
          [
            `Task: ${session.task}`,
            ...session.steps.map(
              (s) => `Step ${s.stepIndex + 1}: ${s.title} — ${s.instruction} (${s.ariaAnnouncement})`,
            ),
          ].join("\n"),
        );
        seqGuard.refresh(written);
        this.recordAudit("mcp_server:resources/read", `Read ${uri}`, "done", grantCheck.grantId, grantCheck.taskId);
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            result: {
              contents: [{ uri, mimeType: "text/plain", text }],
            },
          },
        };
      }

      if (uri.startsWith("astra://memory/")) {
        const memId = uri.slice("astra://memory/".length);
        const found = this.memory?.get(memId);
        if (!found || !this.isMemoryAllowed(found, ctx, grantCheck.pathGlobs, identity)) {
          this.recordAudit(
            "mcp_server:resources/read",
            `Denied or missing resource ${uri}`,
            "refused",
            grantCheck.grantId,
            grantCheck.taskId,
          );
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: { code: -32002, message: "Memory resource not found or excluded." },
            },
          };
        }
        const written = seqGuard.record("mcp_server:resources/read", { uri }, {
          context: ctx,
          classified: readClassified,
        });
        const payload = JSON.stringify(this.sanitizeMemoryRecord(found));
        seqGuard.refresh(written);
        this.recordAudit("mcp_server:resources/read", `Read ${uri}`, "done", grantCheck.grantId, grantCheck.taskId);
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            result: {
              contents: [{ uri, mimeType: "application/json", text: payload }],
            },
          },
        };
      }

      return {
        hasResponse: true,
        response: {
          jsonrpc: "2.0",
          id,
          error: { code: -32002, message: `Unknown MCP resource URI "${uri}".` },
        },
      };
    }

    if (method === "tools/call") {
      if (this.extractRequestTaskId(params) !== undefined) {
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: "Invalid params: client-supplied taskId is not permitted in tools/call.",
            },
          },
        };
      }
      const toolName = typeof params["name"] === "string" ? params["name"].trim() : "";
      const args =
        typeof params["arguments"] === "object" &&
        params["arguments"] !== null &&
        !Array.isArray(params["arguments"])
          ? (params["arguments"] as Record<string, unknown>)
          : {};

      const exposed = EXPOSED_TOOLS.find((t) => t.name === toolName);
      if (!exposed) {
        this.recordAudit(`mcp_server:${toolName || "unknown"}`, "Blocked unexposed tool", "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32601,
              message: `Tool "${toolName}" is not exposed by Astra McpServer.`,
            },
          },
        };
      }
      const exposedProps =
        typeof exposed.inputSchema["properties"] === "object" &&
        exposed.inputSchema["properties"] !== null &&
        !Array.isArray(exposed.inputSchema["properties"])
          ? (exposed.inputSchema["properties"] as Record<string, unknown>)
          : {};
      if (
        !Object.prototype.hasOwnProperty.call(exposedProps, "taskId") &&
        Object.prototype.hasOwnProperty.call(args, "taskId") &&
        args["taskId"] !== undefined
      ) {
        this.recordAudit(`mcp_server:${toolName}`, "Client-supplied arguments.taskId rejected", "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: `Invalid params: client-supplied arguments.taskId is not permitted for "${toolName}".`,
            },
          },
        };
      }

      const ctx = this.resolvePolicyContext();
      const blockReason = this.getRpcBlockReason(ctx);
      if (blockReason) {
        this.recordAudit(`mcp_server:${toolName}`, blockReason, "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32003, message: blockReason },
          },
        };
      }

      const identity = authIdentity ?? this.resolveStdioIdentity();
      if (toolName === "memory_search" || toolName === "memory_get") {
        if (!this.hasScope(identity, "read:memory")) {
          this.recordAudit(`mcp_server:${toolName}`, "Insufficient token scope", "refused");
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: { code: -32003, message: `Insufficient token scope for "${toolName}".` },
            },
          };
        }
      } else if (toolName === "episodic_search") {
        if (
          !identity.memoryScope.allowEpisodes ||
          (!this.hasScope(identity, "read:episodes") && !this.hasScope(identity, "read:memory"))
        ) {
          this.recordAudit(`mcp_server:${toolName}`, "Insufficient token scope or episodes disabled", "refused");
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: {
                code: -32003,
                message: "Insufficient token scope or episode access disabled for token.",
              },
            },
          };
        }
      }

      const seqGuard = this.getSequenceGuard(ctx);
      const toolClassified = this.classifyOutboundMcpOperation(toolName, args, ctx);
      const seqEval = seqGuard.evaluate(`mcp_server:${toolName}`, args, {
        context: ctx,
        classified: toolClassified,
      });
      if (seqEval.blocked) {
        this.recordAudit(`mcp_server:${toolName}`, seqEval.reason ?? "Blocked by sequenceGuard", "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32003,
              message: seqEval.reason ?? "Blocked by ToolSequenceGuard.",
            },
          },
        };
      }

      if (
        this.isSensitiveFilePattern(args["filePattern"], ctx) ||
        this.isSensitiveFilePattern(params["filePattern"], ctx)
      ) {
        this.recordAudit(`mcp_server:${toolName}`, "Blocked sensitive filePattern", "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32003,
              message: `Refused sensitive filePattern for "${toolName}".`,
            },
          },
        };
      }

      const reqTaskId = this.extractRequestTaskId(params);
      let reqPaths: string[];
      try {
        reqPaths = this.extractRequestPaths(params, args);
      } catch (err) {
        if (err instanceof RequestPathDepthError) {
          this.recordAudit(`mcp_server:${toolName}`, err.message, "refused");
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: { code: -32003, message: err.message },
            },
          };
        }
        throw err;
      }
      const grantCheck = this.checkAndConsumeGrant(
        toolName,
        ctx,
        reqTaskId,
        reqPaths,
        sessionId,
        true,
        authIdentity,
      );
      if (!grantCheck.ok) {
        this.recordAudit(`mcp_server:${toolName}`, grantCheck.reason, "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32003, message: grantCheck.reason },
          },
        };
      }

      const recordedSeq = seqGuard.record(`mcp_server:${toolName}`, args, {
        context: ctx,
        classified: toolClassified,
      });

      if (toolName === "memory_search") {
        const query = typeof args["query"] === "string" ? args["query"].trim() : "";
        const limit =
          typeof args["limit"] === "number" && Number.isFinite(args["limit"])
            ? Math.max(1, Math.min(25, Math.trunc(args["limit"])))
            : DEFAULT_SEARCH_LIMIT;

        // One batch of checks: a path shared by many hits is resolved once (pathCheckMemo).
        const { matches, episodeMatches } = withPathCheckMemo(() => {
          const seenIds = new Set<string>();
          const rejectedIds = new Set<string>();
          const matches: Record<string, unknown>[] = [];
          if (this.memory && query) {
            for (const hit of this.memory.search(query, limit * 2)) {
              if (seenIds.has(hit.id) || rejectedIds.has(hit.id)) continue;
              if (!this.isMemoryAllowed(hit, ctx, grantCheck.pathGlobs, identity)) {
                rejectedIds.add(hit.id);
                continue;
              }
              seenIds.add(hit.id);
              matches.push(this.sanitizeMemoryRecord(hit));
            }
            const lowerQ = query.toLowerCase();
            for (const candidate of this.memory.all()) {
              if (matches.length >= limit) break;
              if (seenIds.has(candidate.id) || rejectedIds.has(candidate.id)) continue;
              if (
                !candidate.text.toLowerCase().includes(lowerQ) &&
                !candidate.tags.some((t) => t.toLowerCase().includes(lowerQ))
              ) {
                continue;
              }
              if (!this.isMemoryAllowed(candidate, ctx, grantCheck.pathGlobs, identity)) {
                rejectedIds.add(candidate.id);
                continue;
              }
              seenIds.add(candidate.id);
              matches.push(this.sanitizeMemoryRecord(candidate));
            }
          }

          const episodeMatches =
            this.episodicGraph && query && identity.memoryScope.allowEpisodes
              ? this.episodicGraph
                  .queryEpisodes({
                    query,
                    limit: Math.min(200, limit * 5),
                    includeInvalidated: false,
                    includeOutsideTainted: false,
                    exclusionPolicy: this.getExclusionPolicy(),
                  })
                  .filter((ep) => this.isEpisodeAllowedForRequest(ep, ctx, grantCheck.pathGlobs))
                  .slice(0, limit)
                  .map((ep) => ({
                    id: ep.id,
                    kind: ep.kind,
                    summary: withoutSecrets(ep.summary),
                    at: ep.at,
                    activeApp: ep.activeApp,
                  }))
              : [];
          return { matches, episodeMatches };
        });

        const payload = {
          memories: matches.slice(0, limit),
          episodes: episodeMatches,
        };
        seqGuard.refresh(recordedSeq);
        this.recordAudit(
          `mcp_server:${toolName}`,
          `query=${query.slice(0, 80)}`,
          "done",
          grantCheck.grantId,
          grantCheck.taskId,
        );
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(payload) }],
              structuredContent: payload,
            },
          },
        };
      }

      if (toolName === "memory_get") {
        const memId = typeof args["id"] === "string" ? args["id"].trim() : "";
        const found = memId ? this.memory?.get(memId) : undefined;
        if (!found || !this.isMemoryAllowed(found, ctx, grantCheck.pathGlobs, identity)) {
          this.recordAudit(
            `mcp_server:${toolName}`,
            `Denied or missing id=${memId}`,
            "refused",
            grantCheck.grantId,
            grantCheck.taskId,
          );
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: { code: -32002, message: "Memory record not found or excluded." },
            },
          };
        }
        const clean = this.sanitizeMemoryRecord(found);
        seqGuard.refresh(recordedSeq);
        this.recordAudit(`mcp_server:${toolName}`, `id=${memId}`, "done", grantCheck.grantId, grantCheck.taskId);
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(clean) }],
              structuredContent: clean,
            },
          },
        };
      }

      if (toolName === "episodic_search") {
        if (!this.episodicGraph) {
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: JSON.stringify({ episodes: [] }) }],
                structuredContent: { episodes: [] },
              },
            },
          };
        }
        const limit =
          typeof args["limit"] === "number" && Number.isFinite(args["limit"])
            ? Math.max(1, Math.min(25, Math.trunc(args["limit"])))
            : DEFAULT_SEARCH_LIMIT;
        const episodes = this.episodicGraph
          .queryEpisodes({
            ...(typeof args["query"] === "string" ? { query: args["query"] } : {}),
            ...(typeof args["participant"] === "string" ? { participant: args["participant"] } : {}),
            ...(typeof args["filePattern"] === "string" ? { filePattern: args["filePattern"] } : {}),
            ...(typeof args["app"] === "string" ? { app: args["app"] } : {}),
            limit: Math.min(200, limit * 5),
            includeInvalidated: false,
            includeOutsideTainted: false,
            exclusionPolicy: this.getExclusionPolicy(),
          })
          .filter((ep) => this.isEpisodeAllowedForRequest(ep, ctx, grantCheck.pathGlobs))
          .slice(0, limit)
          .map((ep) => ({
            id: ep.id,
            at: ep.at,
            kind: ep.kind,
            activeApp: ep.activeApp,
            mode: ep.mode,
            summary: withoutSecrets(ep.summary),
          }));
        seqGuard.refresh(recordedSeq);
        this.recordAudit(
          `mcp_server:${toolName}`,
          `episodes=${episodes.length}`,
          "done",
          grantCheck.grantId,
          grantCheck.taskId,
        );
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ episodes }) }],
              structuredContent: { episodes },
            },
          },
        };
      }
    }

    return {
      hasResponse: true,
      response: {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method "${method}" not found.` },
      },
    };
  }

  async serveStdio(): Promise<void> {
    await this.ensureStoresLoaded();
    const stdin = this.options.stdin ?? process.stdin;
    const stdout = this.options.stdout ?? process.stdout;
    this.stdioStopping = false;

    let buffer = "";
    let chain = Promise.resolve();

    const processLine = async (line: string): Promise<void> => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        stdout.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`,
        );
        return;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        stdout.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } })}\n`,
        );
        return;
      }
      const out = await this.handleRpc(
        parsed as JsonRpcRequest,
        this.stdioSessionId ?? undefined,
        this.resolveStdioIdentity(),
      );
      if (out.issuedSessionId) {
        this.stdioSessionId = out.issuedSessionId;
      }
      if (out.hasResponse && out.response) {
        stdout.write(`${JSON.stringify(scrubSecretsRecursive(out.response, withoutSecrets))}\n`);
      }
    };

    await new Promise<void>((resolveDone) => {
      this.stdioResolve = resolveDone;
      const onData = (chunk: Buffer | string): void => {
        if (this.stdioStopping) return;
        buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        let nlIdx = buffer.indexOf("\n");
        while (nlIdx !== -1) {
          const line = buffer.slice(0, nlIdx).replace(/\r$/, "");
          buffer = buffer.slice(nlIdx + 1);
          nlIdx = buffer.indexOf("\n");
          chain = chain.then(() => processLine(line)).catch(() => undefined);
        }
      };
      const onEnd = (): void => {
        if (buffer.trim()) {
          const rem = buffer;
          buffer = "";
          chain = chain.then(() => processLine(rem)).catch(() => undefined);
        }
        void chain.finally(() => resolveDone());
      };
      this.stdioDataHandler = onData;
      this.stdioEndHandler = onEnd;
      const emitter = stdin as unknown as NodeJS.EventEmitter;
      emitter.on("data", onData);
      emitter.once("end", onEnd);
    });
  }

  async startStdio(): Promise<void> {
    await this.serveStdio();
  }

  private readJsonBody(req: IncomingMessage): Promise<
    | { ok: true; data: Record<string, unknown> }
    | { ok: false; status: 400 | 408 | 413; error: string; rpcCode?: number }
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
          resolveBody({ ok: false, status: 400, error: "Parse error", rpcCode: -32700 });
          return;
        }
        try {
          const parsed = JSON.parse(raw) as unknown;
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            resolveBody({
              ok: false,
              status: 400,
              error: "Invalid Request: expected JSON-RPC object.",
              rpcCode: -32600,
            });
            return;
          }
          resolveBody({ ok: true, data: parsed as Record<string, unknown> });
        } catch {
          resolveBody({ ok: false, status: 400, error: "Parse error", rpcCode: -32700 });
        }
      };

      const onError = (): void => {
        if (done) return;
        done = true;
        cleanup();
        resolveBody({
          ok: false,
          status: 400,
          error: "Request stream error",
          rpcCode: -32600,
        });
      };

      const onClose = (): void => {
        if (done) return;
        done = true;
        cleanup();
        resolveBody({
          ok: false,
          status: 400,
          error: "Request stream closed",
          rpcCode: -32600,
        });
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

  private sendHttpJson(
    res: ServerResponse,
    status: number,
    body: unknown,
    extraHeaders: Record<string, string> = {},
  ): void {
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    const scrubbed = scrubSecretsRecursive(body, withoutSecrets);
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

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const hostCheck = validateHttpHostHeader(req, {
      mode: "loopback",
      expectedPort: this.boundPort || undefined,
      allowedHosts: this.options.allowedHosts,
    });
    if (!hostCheck.ok) {
      this.sendHttpJson(res, 403, { error: hostCheck.reason });
      return;
    }

    const originCheck = validateHttpOriginHeader(req, {
      expectedPort: this.boundPort || undefined,
      allowedOrigins: this.options.allowedOrigins,
      boundHost: this.host,
    });
    if (!originCheck.ok) {
      this.sendHttpJson(res, 403, { error: originCheck.reason });
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    if (method === "OPTIONS") {
      this.sendHttpJson(res, 403, { error: "Cross-origin preflight requests are disabled." });
      return;
    }

    const clientIp = normalizeClientIp(req.socket?.remoteAddress);
    // Only failed sign-ins spend this per-address budget. Once it is used up, only a strong
    // token gets in: guessing from a shared address can neither lock out a client holding
    // a strong token nor go on guessing a weak one.
    const preAuthKey = `ip:${clientIp}`;
    const overBudget = this.preAuthLimiter.check(preAuthKey);
    const authIdentity = this.authenticateHttpRequest(req.headers.authorization, {
      strongOnly: !overBudget.allowed,
    });
    if (!authIdentity) {
      const preAuthRate = overBudget.allowed ? this.preAuthLimiter.consume(preAuthKey) : overBudget;
      if (!preAuthRate.allowed) {
        this.sendHttpJson(
          res,
          429,
          { error: "Rate limit exceeded" },
          { "Retry-After": String(preAuthRate.retryAfterSeconds) },
        );
        return;
      }
      this.sendHttpJson(res, 401, { error: "Unauthorized" });
      return;
    }

    const clientKey = `ip:${clientIp}|tok:${authIdentity.tokenId}`;
    const rate = this.clientLimiter.consume(clientKey);
    if (!rate.allowed) {
      this.sendHttpJson(
        res,
        429,
        { error: "Rate limit exceeded" },
        { "Retry-After": String(rate.retryAfterSeconds) },
      );
      return;
    }

    if (method === "GET") {
      if (!this.hasScope(authIdentity, "read:events")) {
        this.sendHttpJson(res, 403, { error: "Insufficient token scope." });
        return;
      }
      const blockReason = this.getExternalReadBlockReason(this.resolvePolicyContext());
      if (blockReason) {
        this.sendHttpJson(res, 403, { error: blockReason });
        return;
      }
      const added = this.sseClients.tryAdd(req, res, clientKey, authIdentity);
      if (!added.ok) {
        this.sendHttpJson(res, added.status, { error: added.reason });
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      disableSocketTimeoutForSse(req, res);
      this.sseClients.writeFrame(added.entry, ": mcp-sse-ready\n\n");
      return;
    }

    if (method === "DELETE") {
      const rawSid = req.headers["mcp-session-id"];
      const sid =
        typeof rawSid === "string"
          ? rawSid.trim()
          : Array.isArray(rawSid)
            ? (rawSid[0] ?? "").trim()
            : "";
      if (!sid) {
        this.sendHttpJson(res, 400, { error: "Missing Mcp-Session-Id header." });
        return;
      }
      const existingSession = this.sessionAuth.get(sid);
      if (
        !existingSession ||
        existingSession.principal !== authIdentity.principal ||
        existingSession.tokenId !== authIdentity.tokenId
      ) {
        this.sendHttpJson(res, 404, { error: "Unknown or expired MCP session." });
        return;
      }
      this.sessionAuth.delete(sid);
      res.writeHead(204);
      res.end();
      return;
    }

    if (method !== "POST") {
      this.sendHttpJson(res, 405, { error: "Method not allowed" });
      return;
    }

    const body = await this.readJsonBody(req);
    if (!body.ok) {
      if (body.status === 400) {
        this.sendHttpJson(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: body.rpcCode ?? -32700, message: body.error },
        });
        return;
      }
      this.sendHttpJson(res, body.status, { error: body.error });
      return;
    }

    const rpc = body.data as JsonRpcRequest;
    const rawSid = req.headers["mcp-session-id"];
    const incomingSessionId =
      typeof rawSid === "string"
        ? rawSid.trim() || undefined
        : Array.isArray(rawSid)
          ? rawSid[0]?.trim() || undefined
          : undefined;

    try {
      const out = await this.handleRpc(rpc, incomingSessionId, authIdentity);
      if (res.headersSent || res.writableEnded || res.destroyed) return;
      if (!out.hasResponse || !out.response) {
        res.writeHead(202);
        res.end();
        return;
      }
      const extraHeaders: Record<string, string> = {};
      if (out.issuedSessionId) {
        extraHeaders["Mcp-Session-Id"] = out.issuedSessionId;
      } else if (
        incomingSessionId &&
        this.sessionAuth.has(incomingSessionId) &&
        !(out.response as { error?: unknown }).error
      ) {
        extraHeaders["Mcp-Session-Id"] = incomingSessionId;
      }

      const scrubbedResponse = scrubSecretsRecursive(out.response, withoutSecrets);
      const accept = String(req.headers.accept ?? "").toLowerCase();
      if (accept.includes("text/event-stream") && !accept.includes("application/json")) {
        const sse = `event: message\ndata: ${JSON.stringify(scrubbedResponse)}\n\n`;
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          ...extraHeaders,
        });
        res.end(sse);
        return;
      }
      this.sendHttpJson(res, 200, scrubbedResponse, extraHeaders);
    } catch (err) {
      const rawId = rpc.id;
      const safeId = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
      this.sendHttpJson(res, 500, {
        jsonrpc: "2.0",
        id: safeId,
        error: {
          code: -32603,
          message: withoutSecrets(err instanceof Error ? err.message : String(err)),
        },
      });
    }
  }

  async start(): Promise<void> {
    await this.ensureStoresLoaded();
    if (this.transport === "stdio") {
      await this.serveStdio();
      return;
    }
    if (this.httpServer) return;

    if (!this.hasConfiguredHttpTokens()) {
      throw new Error('McpServer requires a non-empty bearerToken when transport is "http".');
    }
    const bindCheck = validateListenerBindHost("mcpServer", this.host);
    if (!bindCheck.ok) {
      throw new Error(`Refused non-loopback McpServer bind host "${this.host}".`);
    }

    const timeoutOpts = {
      headersTimeoutMs: this.options.headersTimeoutMs,
      requestTimeoutMs: this.options.requestTimeoutMs,
      keepAliveTimeoutMs: this.options.keepAliveTimeoutMs,
      maxConnections: this.options.maxConnections,
    };
    const server = createServer(buildHardenedHttpServerOptions(timeoutOpts), (req, res) => {
      void this.handleHttpRequest(req, res).catch((err: unknown) => {
        if (!res.headersSent && !res.writableEnded && !res.destroyed) {
          this.sendHttpJson(res, 500, {
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32603,
              message: withoutSecrets(err instanceof Error ? err.message : String(err)),
            },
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

    this.httpServer = server;
    const addr = server.address() as AddressInfo;
    this.boundPort = addr.port;
    const formattedHost = this.host.includes(":") && !this.host.startsWith("[")
      ? `[${this.host}]`
      : this.host;
    this.listenBaseUrl = `http://${formattedHost}:${addr.port}`;
  }

  async stop(): Promise<void> {
    this.stdioStopping = true;
    this.sessionAuth.clear();
    this.stdioSessionId = null;
    this.sseClients.closeAll();
    const stdin = (this.options.stdin ?? process.stdin) as unknown as NodeJS.EventEmitter;
    if (this.stdioDataHandler) {
      stdin.off("data", this.stdioDataHandler);
      this.stdioDataHandler = null;
    }
    if (this.stdioEndHandler) {
      stdin.off("end", this.stdioEndHandler);
      this.stdioEndHandler = null;
    }
    this.stdioResolve?.();
    this.stdioResolve = null;

    if (this.httpServer) {
      const srv = this.httpServer;
      this.httpServer = null;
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

export async function createMcpServer(options: McpServerOptions = {}): Promise<McpServer> {
  const server = new McpServer({
    ...options,
    transport: options.transport ?? "http",
  });
  await server.start();
  return server;
}
