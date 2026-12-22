import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { EncryptedStore } from "./encryptedStore.ts";
import { EpisodicGraph } from "./episodic.ts";
import {
  extractMemoryPathRefs,
  type ExclusionPolicy,
  type MemoryRefTarget,
} from "./exclusionPolicy.ts";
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
  normalizeClientIp,
  normalizeMemoryAccessScope,
  scrubSecretsRecursive,
  sha256Hex,
  validateHttpHostHeader,
  validateHttpOriginHeader,
  validateListenerBindHost,
  type ListenerTokenInput,
  type McpServerScope,
} from "./listenerSecurity.ts";
import { MemoryStore, type Memory } from "./memory.ts";
import { type PolicyContext } from "./permissions.ts";
import { ToolSequenceGuard } from "./riskRules.ts";
import { resolveDefaultEncryptedStoreOptions, withoutSecrets } from "./secrets.ts";
import { HerStore } from "./store.ts";
import {
  DEFAULT_RATE_LIMIT_PER_MIN,
  MAX_HTTP_BODY_BYTES,
  getExternalReadBlockReason,
  isMemoryAllowedForRequest,
} from "./mcpServer/policyFilters.ts";
import { handleMcpRpc } from "./mcpServer/rpcHandlers.ts";
import type {
  AuthenticatedMcpIdentity,
  JsonRpcRequest,
  McpRpcResult,
  McpServerOptions,
  McpTokenBinding,
} from "./mcpServer/types.ts";

export const MCP_SERVER_PROTOCOL_VERSION = "2026-07-28" as const;

export { extractMemoryPathRefs, type MemoryRefTarget };
export type { McpServerOptions, McpTokenBinding };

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
    return getExternalReadBlockReason(ctx);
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
    return isMemoryAllowedForRequest(m, ctx, this.getExclusionPolicy(), pathGlobs, authIdentity);
  }

  private listFilteredMemories(
    ctx: PolicyContext = this.resolvePolicyContext(),
    pathGlobs?: readonly string[],
    authIdentity?: AuthenticatedMcpIdentity,
  ): Memory[] {
    if (!this.memory) return [];
    return this.memory.all().filter((m) => this.isMemoryAllowed(m, ctx, pathGlobs, authIdentity));
  }

  private getSequenceGuard(ctx?: PolicyContext): ToolSequenceGuard {
    return this.options.sequenceGuard ?? ctx?.sequenceGuard ?? this.fallbackSequenceGuard;
  }

  /** Returns the active `ToolSequenceGuard` enforcing OWASP MCP10 on outbound MCP paths. */
  get sequenceGuard(): ToolSequenceGuard {
    return this.getSequenceGuard(this.resolvePolicyContext());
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
  ): Promise<McpRpcResult> {
    return handleMcpRpc(
      {
        options: this.options,
        transport: this.transport,
        sessionAuth: this.sessionAuth,
        protocolVersion: MCP_SERVER_PROTOCOL_VERSION,
        serverInfo: this.serverInfo,
        memory: this.memory,
        episodicGraph: this.episodicGraph,
        resolveStdioIdentity: () => this.resolveStdioIdentity(),
        resolvePolicyContext: () => this.resolvePolicyContext(),
        getExclusionPolicy: () => this.getExclusionPolicy(),
        getSequenceGuard: (ctx) => this.getSequenceGuard(ctx),
        hasScope: (identity, scope) => this.hasScope(identity, scope),
        isMemoryAllowed: (m, ctx, pathGlobs, identity) =>
          this.isMemoryAllowed(m, ctx, pathGlobs, identity),
        listFilteredMemories: (ctx, pathGlobs, identity) =>
          this.listFilteredMemories(ctx, pathGlobs, identity),
        recordAudit: (tool, detail, outcome, grantId, taskId) =>
          this.recordAudit(tool, detail, outcome, grantId, taskId),
      },
      rpc,
      sessionId,
      authIdentity,
    );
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
