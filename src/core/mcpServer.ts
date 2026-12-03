import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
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
  getCrossSlashAtPlusVariants,
  type ExclusionPolicy,
  type MemoryRefTarget,
} from "./exclusionPolicy.ts";
import type { GuidedCoach } from "./guidedCoach.ts";
import { validateListenerBindHost } from "./listenerSecurity.ts";
import { inferProvenanceClass, isActiveMemory, MemoryStore, type Memory } from "./memory.ts";
import { isPrivatePath, isSensitivePath, type PolicyContext } from "./permissions.ts";
import { decodeFileUriInput, safePercentDecode, type ToolSequenceGuard } from "./riskRules.ts";
import {
  resolveDefaultEncryptedStoreOptions,
  withoutSecrets,
  type LocalSecretBackendProbe,
} from "./secrets.ts";
import { HerStore } from "./store.ts";

export const MCP_SERVER_PROTOCOL_VERSION = "2026-07-28" as const;
const MAX_HTTP_BODY_BYTES = 256 * 1024;
const DEFAULT_SEARCH_LIMIT = 8;

export interface McpTokenBinding {
  principal: string;
  taskId?: string;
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
  /** Server-side mapping of bearer tokens to authenticated principals and optional bound taskIds. */
  tokenBindings?: Readonly<Record<string, McpTokenBinding>>;
  /** Server-configured principal identity when using single bearerToken or stdio transport. */
  principal?: string;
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

function bearerTokensMatch(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader || !expectedToken || !expectedToken.trim()) return false;
  const prefix = "Bearer ";
  if (!authHeader.startsWith(prefix)) return false;
  const presented = Buffer.from(authHeader.slice(prefix.length), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (presented.length !== expected.length) return false;
  return timingSafeEqual(presented, expected);
}

function decodeFileUriPath(raw: string): string {
  return decodeFileUriInput(raw);
}

export { extractMemoryPathRefs, type MemoryRefTarget };

interface AuthenticatedMcpIdentity {
  principal: string;
  taskId: string | null;
  strictPrincipal: boolean;
}

export class McpServer {
  private readonly options: McpServerOptions;
  private readonly transport: "stdio" | "http";
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly serverInfo: { name: string; version: string };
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
    const hasBindings =
      Boolean(options.tokenBindings) &&
      Object.keys(options.tokenBindings ?? {}).some((k) => k.trim().length > 0);
    if (
      this.transport === "http" &&
      !hasBindings &&
      (!options.bearerToken || !options.bearerToken.trim())
    ) {
      throw new Error('McpServer requires a non-empty bearerToken when transport is "http".');
    }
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
    this.memory = options.memory ?? null;
    this.episodicGraph = options.episodicGraph ?? null;
  }

  private authenticateHttpRequest(authHeader: string | undefined): AuthenticatedMcpIdentity | null {
    const bindings = this.options.tokenBindings;
    if (bindings) {
      let matched: AuthenticatedMcpIdentity | null = null;
      for (const [tok, binding] of Object.entries(bindings)) {
        if (!tok.trim()) continue;
        if (bearerTokensMatch(authHeader, tok)) {
          matched = {
            principal: binding.principal.trim(),
            taskId: binding.taskId?.trim() || null,
            strictPrincipal: true,
          };
        }
      }
      if (matched) return matched;
    }
    const expectedToken = this.options.bearerToken?.trim() ? this.options.bearerToken : "";
    if (!expectedToken || !bearerTokensMatch(authHeader, expectedToken)) {
      return null;
    }
    const explicitPrincipal = this.options.principal?.trim();
    const tokenHash = createHash("sha256").update(expectedToken).digest("hex").slice(0, 16);
    return {
      principal: explicitPrincipal || `mcp:token:${tokenHash}`,
      taskId: this.options.taskId?.trim() || null,
      strictPrincipal: Boolean(explicitPrincipal),
    };
  }

  private resolveStdioIdentity(): AuthenticatedMcpIdentity {
    const explicitPrincipal = this.options.principal?.trim();
    return {
      principal: explicitPrincipal || "mcp:stdio",
      taskId: this.options.taskId?.trim() || null,
      strictPrincipal: Boolean(explicitPrincipal),
    };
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
  ): boolean {
    if (!isActiveMemory(m)) return false;
    if (this.options.exclusionPolicy?.isMemoryExcluded(m)) return false;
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
  ): Memory[] {
    if (!this.memory) return [];
    return this.memory.all().filter((m) => this.isMemoryAllowed(m, ctx, pathGlobs));
  }

  private sanitizeMemoryRecord(m: Memory): Record<string, unknown> {
    return {
      id: m.id,
      kind: m.kind,
      text: withoutSecrets(m.text),
      provenanceClass: inferProvenanceClass(m),
      tags: m.tags.map((t) => withoutSecrets(t)),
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
    if (this.options.exclusionPolicy) {
      if (
        (isUrlField ||
          /^[a-z][a-z0-9+.-]*:\/\//i.test(rawRef) ||
          /^file:(?:\/|~|[A-Za-z]:)/i.test(rawRef) ||
          /^file:/i.test(decodedPct)) &&
        (this.options.exclusionPolicy.isExcluded({ url: rawRef }) ||
          this.options.exclusionPolicy.isExcluded({ url: decodedPct }))
      ) {
        return { allowed: false, isPathLike, canon };
      }
      for (const candidate of variants) {
        if (this.options.exclusionPolicy.isExcluded({ path: candidate })) {
          return { allowed: false, isPathLike, canon };
        }
      }
    }
    return { allowed: true, isPathLike, canon };
  }

  private isEpisodeAllowedForRequest(
    ep: EpisodeRecord,
    ctx: PolicyContext,
    pathGlobs?: readonly string[],
  ): boolean {
    if (this.options.exclusionPolicy?.isEpisodeExcluded(ep)) {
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
    if (session && authIdentity && session.principal !== authIdentity.principal) {
      return { ok: false, reason: "MCP session principal mismatch." };
    }

    const effectivePrincipal = session?.principal ?? authIdentity?.principal;
    const strictPrincipal =
      session?.strictPrincipal ?? authIdentity?.strictPrincipal ?? false;
    const optionsTaskId = this.options.taskId?.trim() || undefined;
    const ctxTaskId = ctx.taskId?.trim() || undefined;
    const sessionTaskId = session?.taskId?.trim() || authIdentity?.taskId?.trim() || undefined;
    const reqTaskId = requestTaskId?.trim() || undefined;
    if (
      this.transport === "http" &&
      !sessionId &&
      !reqTaskId &&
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

    const providedTaskIds = [optionsTaskId, ctxTaskId, sessionTaskId, reqTaskId].filter(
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
        principal: identity.principal,
        taskId: boundTaskId,
        strictPrincipal: identity.strictPrincipal,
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
      return {
        hasResponse: true,
        response: {
          jsonrpc: "2.0",
          id,
          result: {
            tools: EXPOSED_TOOLS,
          },
        },
      };
    }

    if (method === "resources/list") {
      const ctx = this.resolvePolicyContext();
      if (ctx.handsOff === true) {
        this.recordAudit("mcp_server:resources/list", "Blocked under handsOff", "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32003, message: "Hands-off mode blocks MCP resource listing." },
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

      const resources = this.listFilteredMemories(ctx, grantCheck.pathGlobs).map((m) => ({
        uri: `astra://memory/${m.id}`,
        name: `memory:${m.id}`,
        description: withoutSecrets(m.text).slice(0, 140),
        mimeType: "application/json",
      }));

      const coachSession = this.options.coach?.getSession();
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
      const uri = typeof params["uri"] === "string" ? params["uri"].trim() : "";
      const ctx = this.resolvePolicyContext();
      if (ctx.handsOff === true) {
        this.recordAudit("mcp_server:resources/read", `Blocked under handsOff: ${uri}`, "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32003, message: "Hands-off mode blocks MCP resource reads." },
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
        const text = withoutSecrets(
          [
            `Task: ${session.task}`,
            ...session.steps.map(
              (s) => `Step ${s.stepIndex + 1}: ${s.title} — ${s.instruction} (${s.ariaAnnouncement})`,
            ),
          ].join("\n"),
        );
        this.recordAudit("mcp_server:resources/read", `Read ${uri}`, "done", grantCheck.grantId);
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
        if (!found || !this.isMemoryAllowed(found, ctx, grantCheck.pathGlobs)) {
          this.recordAudit("mcp_server:resources/read", `Denied or missing resource ${uri}`, "refused");
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: { code: -32002, message: "Memory resource not found or excluded." },
            },
          };
        }
        const payload = JSON.stringify(this.sanitizeMemoryRecord(found));
        this.recordAudit("mcp_server:resources/read", `Read ${uri}`, "done", grantCheck.grantId);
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

      const ctx = this.resolvePolicyContext();
      if (ctx.handsOff === true) {
        this.recordAudit(`mcp_server:${toolName}`, "Blocked under handsOff", "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32003, message: "Hands-off mode blocks MCP tool execution." },
          },
        };
      }

      if (this.options.sequenceGuard) {
        const seqEval = this.options.sequenceGuard.evaluate(toolName, args, { context: ctx });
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
        this.options.sequenceGuard.record(toolName, args, { context: ctx });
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

      if (toolName === "memory_search") {
        const query = typeof args["query"] === "string" ? args["query"].trim() : "";
        const limit =
          typeof args["limit"] === "number" && Number.isFinite(args["limit"])
            ? Math.max(1, Math.min(25, Math.trunc(args["limit"])))
            : DEFAULT_SEARCH_LIMIT;

        const seenIds = new Set<string>();
        const matches: Record<string, unknown>[] = [];
        if (this.memory && query) {
          for (const hit of this.memory.search(query, limit * 2)) {
            if (!this.isMemoryAllowed(hit, ctx, grantCheck.pathGlobs) || seenIds.has(hit.id)) {
              continue;
            }
            seenIds.add(hit.id);
            matches.push(this.sanitizeMemoryRecord(hit));
          }
          const lowerQ = query.toLowerCase();
          for (const candidate of this.listFilteredMemories(ctx, grantCheck.pathGlobs)) {
            if (matches.length >= limit) break;
            if (seenIds.has(candidate.id)) continue;
            if (
              candidate.text.toLowerCase().includes(lowerQ) ||
              candidate.tags.some((t) => t.toLowerCase().includes(lowerQ))
            ) {
              seenIds.add(candidate.id);
              matches.push(this.sanitizeMemoryRecord(candidate));
            }
          }
        }

        const episodeMatches =
          this.episodicGraph && query
            ? this.episodicGraph
                .queryEpisodes({
                  query,
                  limit: Math.min(200, limit * 5),
                  includeInvalidated: false,
                  includeOutsideTainted: false,
                  exclusionPolicy: this.options.exclusionPolicy,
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

        const payload = {
          memories: matches.slice(0, limit),
          episodes: episodeMatches,
        };
        this.recordAudit(`mcp_server:${toolName}`, `query=${query.slice(0, 80)}`, "done", grantCheck.grantId);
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
        if (!found || !this.isMemoryAllowed(found, ctx, grantCheck.pathGlobs)) {
          this.recordAudit(`mcp_server:${toolName}`, `Denied or missing id=${memId}`, "refused", grantCheck.grantId);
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
        this.recordAudit(`mcp_server:${toolName}`, `id=${memId}`, "done", grantCheck.grantId);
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
            exclusionPolicy: this.options.exclusionPolicy,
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
        this.recordAudit(`mcp_server:${toolName}`, `episodes=${episodes.length}`, "done", grantCheck.grantId);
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
      let parsed: JsonRpcRequest;
      try {
        parsed = JSON.parse(trimmed) as JsonRpcRequest;
      } catch {
        stdout.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`,
        );
        return;
      }
      const out = await this.handleRpc(
        parsed,
        this.stdioSessionId ?? undefined,
        this.resolveStdioIdentity(),
      );
      if (out.issuedSessionId) {
        this.stdioSessionId = out.issuedSessionId;
      }
      if (out.hasResponse && out.response) {
        stdout.write(`${JSON.stringify(out.response)}\n`);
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

  async start(): Promise<void> {
    await this.ensureStoresLoaded();
    if (this.transport === "stdio") {
      await this.serveStdio();
      return;
    }
    if (this.httpServer) return;

    const hasBindings =
      Boolean(this.options.tokenBindings) &&
      Object.keys(this.options.tokenBindings ?? {}).some((k) => k.trim().length > 0);
    if (!hasBindings && (!this.options.bearerToken || !this.options.bearerToken.trim())) {
      throw new Error('McpServer requires a non-empty bearerToken when transport is "http".');
    }
    const bindCheck = validateListenerBindHost("mcpServer", this.host);
    if (!bindCheck.ok) {
      throw new Error(`Refused non-loopback McpServer bind host "${this.host}".`);
    }

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const sendJson = (status: number, body: unknown, extraHeaders: Record<string, string> = {}): void => {
        if (res.headersSent || res.writableEnded || res.destroyed) return;
        const json = JSON.stringify(body);
        res.writeHead(status, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": String(Buffer.byteLength(json)),
          ...extraHeaders,
        });
        res.end(json);
      };

      const authIdentity = this.authenticateHttpRequest(req.headers.authorization);
      if (!authIdentity) {
        sendJson(401, { error: "Unauthorized" });
        return;
      }

      if (req.method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(": mcp-sse-ready\n\n");
        req.on("close", () => {
          if (!res.writableEnded) res.end();
        });
        return;
      }

      if (req.method === "DELETE") {
        const rawSid = req.headers["mcp-session-id"];
        const sid =
          typeof rawSid === "string"
            ? rawSid.trim()
            : Array.isArray(rawSid)
              ? (rawSid[0] ?? "").trim()
              : "";
        if (!sid) {
          sendJson(400, { error: "Missing Mcp-Session-Id header." });
          return;
        }
        const existingSession = this.sessionAuth.get(sid);
        if (!existingSession || existingSession.principal !== authIdentity.principal) {
          sendJson(404, { error: "Unknown or expired MCP session." });
          return;
        }
        this.sessionAuth.delete(sid);
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method !== "POST") {
        sendJson(405, { error: "Method not allowed" });
        return;
      }

      const chunks: Buffer[] = [];
      let total = 0;
      let aborted = false;

      req.on("error", () => {
        if (aborted) return;
        aborted = true;
        chunks.length = 0;
        sendJson(400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Request stream error" },
        });
      });

      req.on("data", (chunk: Buffer) => {
        if (aborted) return;
        total += chunk.length;
        if (total > MAX_HTTP_BODY_BYTES) {
          aborted = true;
          chunks.length = 0;
          req.pause();
          sendJson(413, { error: "Payload too large" }, { Connection: "close" });
          return;
        }
        chunks.push(chunk);
      });

      req.on("end", () => {
        if (aborted) return;
        let rpc: JsonRpcRequest;
        try {
          rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonRpcRequest;
        } catch {
          sendJson(400, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          });
          return;
        }

        const rawSid = req.headers["mcp-session-id"];
        const incomingSessionId =
          typeof rawSid === "string"
            ? rawSid.trim() || undefined
            : Array.isArray(rawSid)
              ? rawSid[0]?.trim() || undefined
              : undefined;

        void this.handleRpc(rpc, incomingSessionId, authIdentity)
          .then((out) => {
            if (aborted || res.headersSent || res.writableEnded || res.destroyed) return;
            if (!out.hasResponse || !out.response) {
              res.writeHead(202);
              res.end();
              return;
            }
            const extraHeaders: Record<string, string> = {};
            if (out.issuedSessionId) {
              extraHeaders["Mcp-Session-Id"] = out.issuedSessionId;
            } else if (incomingSessionId && this.sessionAuth.has(incomingSessionId)) {
              extraHeaders["Mcp-Session-Id"] = incomingSessionId;
            }

            const accept = String(req.headers.accept ?? "").toLowerCase();
            if (accept.includes("text/event-stream") && !accept.includes("application/json")) {
              const sse = `event: message\ndata: ${JSON.stringify(out.response)}\n\n`;
              res.writeHead(200, {
                "Content-Type": "text/event-stream; charset=utf-8",
                "Cache-Control": "no-cache",
                ...extraHeaders,
              });
              res.end(sse);
              return;
            }
            sendJson(200, out.response, extraHeaders);
          })
          .catch((err: unknown) => {
            sendJson(500, {
              jsonrpc: "2.0",
              id: rpc.id ?? null,
              error: {
                code: -32603,
                message: withoutSecrets(err instanceof Error ? err.message : String(err)),
              },
            });
          });
      });
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(this.requestedPort, this.host, () => {
        server.off("error", rejectListen);
        resolveListen();
      });
    });

    this.httpServer = server;
    const addr = server.address() as AddressInfo;
    const formattedHost = this.host.includes(":") && !this.host.startsWith("[")
      ? `[${this.host}]`
      : this.host;
    this.listenBaseUrl = `http://${formattedHost}:${addr.port}`;
  }

  async stop(): Promise<void> {
    this.stdioStopping = true;
    this.sessionAuth.clear();
    this.stdioSessionId = null;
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
      this.listenBaseUrl = "";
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
