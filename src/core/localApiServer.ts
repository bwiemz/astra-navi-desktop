import { generateKeyPairSync, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { AstraDaemon, DaemonSubsystemContext } from "../daemon/runtime.ts";
import type { A2aPolicyEngine } from "./a2aPolicyEngine.ts";
import { A2aTransport, type A2aTransportOptions } from "./a2aTransport.ts";
import type { ActionLog } from "./actionLog.ts";
import type { AgentQueueManager } from "./agentQueue.ts";
import {
  canonicalizeGrantPathSync,
  extractPolicyRequestPaths,
  RequestPathDepthError,
  type CapabilityGrantStore,
} from "./capabilityGrants.ts";
import type { Config } from "./config.ts";
import type { CostAuditLog } from "./costAudit.ts";
import { EncryptedStore, type KeyringSecretBackend } from "./encryptedStore.ts";
import { EpisodicGraph, type EpisodeRecord } from "./episodic.ts";
import { LocalEventBus } from "./eventBus.ts";
import { getCrossSlashAtPlusVariants, type ExclusionPolicy } from "./exclusionPolicy.ts";
import { formatHostForUrl, validateListenerBindHost } from "./listenerSecurity.ts";
import type { McpHub } from "./mcpClient.ts";
import { extractMemoryPathRefs, McpServer, type McpServerOptions } from "./mcpServer.ts";
import { inferProvenanceClass, isActiveMemory, MemoryStore, type Memory } from "./memory.ts";
import type { OfflineCoordinator } from "./offlineCoordinator.ts";
import type { PolicyContext } from "./permissions.ts";
import type { PluginSandbox } from "./pluginSandbox.ts";
import { decodeFileUriInput, isPrivatePath, isSensitivePath, safePercentDecode } from "./riskRules.ts";
import {
  resolveDefaultEncryptedStoreOptions,
  withoutSecrets,
  type LocalSecretBackendProbe,
} from "./secrets.ts";
import { generateSelfSignedCertPem } from "./selfSignedCert.ts";
import { HerStore } from "./store.ts";
import type { WorkflowRecorder } from "./workflowRecorder.ts";
import type { WorkflowRunner } from "./workflowRunner.ts";

export interface LocalApiServerOptions {
  host?: string;
  port?: number;
  bearerToken: string;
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
  agentQueue?: AgentQueueManager;
  workflowRecorder?: WorkflowRecorder;
  workflowRunner?: WorkflowRunner;
  mcpHub?: McpHub;
  mcpServer?: McpServer;
  a2aPolicy?: A2aPolicyEngine;
  a2aTransport?: A2aTransport;
  rateLimitPerMinute?: number;
  maxBodyBytes?: number;
}

interface LocalTaskFallback {
  id: string;
  title: string;
  task: string;
  priority: number;
  status: string;
  createdAt: string;
}

const DEFAULT_RATE_LIMIT_PER_MIN = 120;
const DEFAULT_MAX_BODY_BYTES = 256 * 1024;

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

function bearerTokensMatch(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader || !expectedToken) return false;
  const prefix = "Bearer ";
  if (!authHeader.startsWith(prefix)) return false;
  const presented = Buffer.from(authHeader.slice(prefix.length), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (presented.length !== expected.length) return false;
  return timingSafeEqual(presented, expected);
}

function scrubUnknown(value: unknown, depth = 0): unknown {
  if (depth > 16) return "[truncated]";
  if (typeof value === "string") return withoutSecrets(value);
  if (Array.isArray(value)) return value.map((item) => scrubUnknown(item, depth + 1));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubUnknown(v, depth + 1);
    }
    return out;
  }
  return value;
}

export class LocalApiServer {
  private readonly options: LocalApiServerOptions;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly rateLimitPerMinute: number;
  private readonly maxBodyBytes: number;
  private memory: MemoryStore | null;
  private episodicGraph: EpisodicGraph | null;
  private ownedStore: HerStore | null = null;
  private server: Server | null = null;
  private listenBaseUrl = "";
  private readonly sseClients = new Set<ServerResponse>();
  private readonly requestTimestamps: number[] = [];
  private readonly fallbackTasks: LocalTaskFallback[] = [];
  private unsubscribeBus: (() => void) | null = null;

  constructor(options: LocalApiServerOptions) {
    if (!options.bearerToken || !options.bearerToken.trim()) {
      throw new Error("LocalApiServer requires a non-empty bearerToken.");
    }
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

  private isMemoryAllowed(m: Memory, ctx: PolicyContext = this.resolvePolicyContext()): boolean {
    if (!isActiveMemory(m)) return false;
    if (this.options.exclusionPolicy?.isMemoryExcluded(m)) return false;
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
    if (this.options.exclusionPolicy) {
      if (
        (isUrlField ||
          /^[a-z][a-z0-9+.-]*:\/\//i.test(rawRef) ||
          /^file:(?:\/|~|[A-Za-z]:)/i.test(rawRef) ||
          /^file:/i.test(decodedPct)) &&
        (this.options.exclusionPolicy.isExcluded({ url: rawRef }) ||
          this.options.exclusionPolicy.isExcluded({ url: decodedPct }))
      ) {
        return false;
      }
      for (const candidate of variants) {
        if (this.options.exclusionPolicy.isExcluded({ path: candidate })) {
          return false;
        }
      }
    }
    return true;
  }

  private isEpisodeAllowed(ep: EpisodeRecord, ctx: PolicyContext): boolean {
    if (this.options.exclusionPolicy?.isEpisodeExcluded(ep)) {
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

  private extractRequestPaths(
    bodyData: Record<string, unknown>,
    nested?: Record<string, unknown>,
  ): string[] {
    return extractPolicyRequestPaths([bodyData, nested]);
  }

  private async extractWorkflowPaths(
    wfId: string,
    params: Readonly<Record<string, unknown>>,
  ): Promise<string[]> {
    const wfSpec =
      (await this.options.workflowRecorder?.load(wfId)) ??
      (await this.options.workflowRunner?.getWorkflow?.(wfId)) ??
      null;
    if (!wfSpec) return [];
    const subst = (raw: string): string =>
      raw.replace(/\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}/g, (match, name: string) => {
        if (!Object.hasOwn(params, name)) return match;
        const val = params[name];
        if (val === undefined || val === null) return match;
        return String(val);
      });
    const sources: unknown[] = [];
    for (const step of wfSpec.steps) {
      const renderedArgs: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(step.args)) {
        renderedArgs[k] = typeof v === "string" ? subst(v) : v;
      }
      sources.push(renderedArgs);
      if (typeof step.command === "string") {
        sources.push({ command: subst(step.command) });
      }
      if (typeof step.action === "string") {
        sources.push({ action: subst(step.action) });
      }
      if (typeof step.selector === "string") {
        sources.push({ selector: subst(step.selector) });
      } else if (step.selector !== undefined) {
        sources.push({ selector: step.selector });
      }
      if (step.preCheck && "path" in step.preCheck && typeof step.preCheck.path === "string") {
        sources.push({ path: subst(step.preCheck.path) });
      }
      if (step.postCheck && "path" in step.postCheck && typeof step.postCheck.path === "string") {
        sources.push({ path: subst(step.postCheck.path) });
      }
    }
    return extractPolicyRequestPaths(sources);
  }

  private checkAndConsumeGrant(
    toolCandidates: readonly string[],
    ctx: PolicyContext,
    bodyData: Record<string, unknown>,
    paths: readonly string[] = [],
  ): { ok: true; grantId?: string; pathGlobs?: readonly string[] } | { ok: false; reason: string } {
    const grants = this.options.capabilityGrants;
    if (!grants) {
      return { ok: true };
    }
    const reqTaskId =
      typeof bodyData["taskId"] === "string" && bodyData["taskId"].trim()
        ? bodyData["taskId"].trim()
        : undefined;
    const ctxTaskId = ctx.taskId?.trim() || undefined;
    if (reqTaskId && ctxTaskId && reqTaskId !== ctxTaskId) {
      return { ok: false, reason: "Mismatched taskId for CapabilityGrant." };
    }
    const effectiveTaskId = reqTaskId ?? ctxTaskId;
    if (!effectiveTaskId) {
      return {
        ok: false,
        reason: "Local API execution requires an explicit taskId bound to a CapabilityGrant.",
      };
    }

    const now = Date.now();
    for (const toolName of toolCandidates) {
      const matched = grants.match({
        taskId: effectiveTaskId,
        toolName,
        paths,
        requiresPathMatch: true,
        readOutsideText: ctx.readOutsideText,
        home: ctx.home,
        workspace: ctx.workspace,
        now,
      });
      if (matched) {
        if (!grants.consume(matched.grantId, now)) {
          return { ok: false, reason: "CapabilityGrant invocation quota exhausted." };
        }
        return {
          ok: true,
          grantId: matched.grantId,
          ...(matched.pathGlobs ? { pathGlobs: matched.pathGlobs } : {}),
        };
      }
    }
    return {
      ok: false,
      reason: `No active CapabilityGrant permits "${toolCandidates[0] ?? "action"}".`,
    };
  }

  private sanitizeMemory(m: Memory): Record<string, unknown> {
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

  emitEvent(eventName: string, data: Record<string, unknown> = {}): void {
    const cleanName = eventName.replace(/[\r\n]/g, "").trim() || "message";
    const scrubbedData = scrubUnknown(data) as Record<string, unknown>;
    const envelope = {
      event: cleanName,
      data: scrubbedData,
      at: new Date().toISOString(),
    };
    const serialized = `event: ${cleanName}\ndata: ${JSON.stringify(envelope)}\n\n`;
    for (const client of this.sseClients) {
      if (client.writableEnded || client.destroyed) {
        this.sseClients.delete(client);
        continue;
      }
      client.write(serialized);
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

  private checkRateLimit(): boolean {
    const now = Date.now();
    const cutoff = now - 60_000;
    while (this.requestTimestamps.length > 0 && (this.requestTimestamps[0] ?? 0) <= cutoff) {
      this.requestTimestamps.shift();
    }
    if (this.requestTimestamps.length >= this.rateLimitPerMinute) {
      return false;
    }
    this.requestTimestamps.push(now);
    return true;
  }

  private readJsonBody(req: IncomingMessage): Promise<
    | { ok: true; data: Record<string, unknown> }
    | { ok: false; status: 400 | 413; error: string }
  > {
    return new Promise((resolveBody) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let done = false;

      req.on("data", (chunk: Buffer) => {
        if (done) return;
        total += chunk.length;
        if (total > this.maxBodyBytes) {
          done = true;
          req.pause();
          resolveBody({ ok: false, status: 413, error: "Payload too large" });
          return;
        }
        chunks.push(chunk);
      });

      req.on("end", () => {
        if (done) return;
        done = true;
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
      });

      req.on("error", () => {
        if (done) return;
        done = true;
        resolveBody({ ok: false, status: 400, error: "Request stream error" });
      });
    });
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    const scrubbed = scrubUnknown(body);
    const json = JSON.stringify(scrubbed);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(Buffer.byteLength(json)),
      ...(status === 413 ? { Connection: "close" } : {}),
    });
    res.end(json);
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!bearerTokensMatch(req.headers.authorization, this.options.bearerToken)) {
      this.sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    if (!this.checkRateLimit()) {
      this.sendJson(res, 429, { error: "Rate limit exceeded" });
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";

    if (method === "GET" && pathname === "/v1/health") {
      const offline = this.options.offlineCoordinator?.getState() ?? {
        online: true,
        mode: "normal" as const,
        reason: null,
        forcedOffline: false,
        lastCheckedAt: null,
        queuedJobs: 0,
      };
      this.sendJson(res, 200, {
        ok: true,
        mode: offline.mode,
        offline,
        version: "1.0.0",
      });
      return;
    }

    if (method === "GET" && pathname === "/v1/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(": connected\n\n");
      this.sseClients.add(res);
      req.on("close", () => {
        this.sseClients.delete(res);
      });
      return;
    }

    if (method === "POST" && pathname === "/v1/memory/search") {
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

      const ctx = this.resolvePolicyContext();
      const seenIds = new Set<string>();
      const results: Record<string, unknown>[] = [];
      if (this.memory) {
        for (const hit of this.memory.search(query, limit * 2)) {
          if (!this.isMemoryAllowed(hit, ctx) || seenIds.has(hit.id)) continue;
          seenIds.add(hit.id);
          results.push(this.sanitizeMemory(hit));
        }
        const lowerQ = query.trim().toLowerCase();
        for (const candidate of this.memory.all()) {
          if (results.length >= limit) break;
          if (!this.isMemoryAllowed(candidate, ctx) || seenIds.has(candidate.id)) continue;
          if (
            candidate.text.toLowerCase().includes(lowerQ) ||
            candidate.tags.some((t) => t.toLowerCase().includes(lowerQ))
          ) {
            seenIds.add(candidate.id);
            results.push(this.sanitizeMemory(candidate));
          }
        }
      }

      const episodes = this.episodicGraph
        ? this.episodicGraph
            .queryEpisodes({
              query,
              limit: Math.min(200, limit * 5),
              includeInvalidated: false,
              includeOutsideTainted: false,
              exclusionPolicy: this.options.exclusionPolicy,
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

      this.sendJson(res, 200, { results: results.slice(0, limit), episodes });
      return;
    }

    if (method === "GET" && pathname === "/v1/memory") {
      const ctx = this.resolvePolicyContext();
      const memories = (this.memory?.all() ?? [])
        .filter((m) => this.isMemoryAllowed(m, ctx))
        .map((m) => this.sanitizeMemory(m));
      this.sendJson(res, 200, { memories });
      return;
    }

    if (method === "GET" && pathname.startsWith("/v1/memory/")) {
      const memId = safeDecodePathParam(pathname.slice("/v1/memory/".length));
      if (memId === null) {
        this.sendJson(res, 400, { error: "Invalid URL encoding" });
        return;
      }
      const ctx = this.resolvePolicyContext();
      const found = memId ? this.memory?.get(memId) : undefined;
      if (!found || !this.isMemoryAllowed(found, ctx)) {
        this.sendJson(res, 404, { error: "Memory not found" });
        return;
      }
      this.sendJson(res, 200, { memory: this.sanitizeMemory(found) });
      return;
    }

    if (method === "GET" && pathname === "/v1/tasks") {
      const tasks = this.options.agentQueue
        ? this.options.agentQueue.listSync()
        : [...this.fallbackTasks];
      this.sendJson(res, 200, { tasks });
      return;
    }

    if (method === "POST" && pathname === "/v1/tasks") {
      const body = await this.readJsonBody(req);
      if (!body.ok) {
        this.sendJson(res, body.status, { error: body.error });
        return;
      }
      const title = body.data["title"];
      if (typeof title !== "string" || !title.trim()) {
        this.sendJson(res, 400, { error: "Missing required string field: title" });
        return;
      }
      const ctx = this.resolvePolicyContext();
      if (ctx.handsOff === true) {
        this.sendJson(res, 403, { error: "Hands-off mode blocks task creation." });
        return;
      }
      const taskGrantTools =
        typeof body.data["workflowId"] === "string" && body.data["workflowId"].trim()
          ? [`workflow:${body.data["workflowId"].trim()}`, "task.create", "tasks.enqueue", "agent_queue"]
          : ["task.create", "tasks.enqueue", "agent_queue"];
      let taskPaths: string[];
      try {
        taskPaths = this.extractRequestPaths(body.data);
      } catch (err) {
        if (err instanceof RequestPathDepthError) {
          this.sendJson(res, 403, { error: err.message });
          return;
        }
        throw err;
      }
      const taskGrantCheck = this.checkAndConsumeGrant(
        taskGrantTools,
        ctx,
        body.data,
        taskPaths,
      );
      if (!taskGrantCheck.ok) {
        this.sendJson(res, 403, { error: taskGrantCheck.reason });
        return;
      }

      if (this.options.agentQueue) {
        const job = await this.options.agentQueue.enqueue({
          title: title.trim(),
          ...(typeof body.data["task"] === "string" ? { task: body.data["task"] } : {}),
          ...(typeof body.data["priority"] === "number"
            ? { priority: body.data["priority"] }
            : {}),
          ...(typeof body.data["workspaceId"] === "string"
            ? { workspaceId: body.data["workspaceId"] }
            : {}),
          ...(typeof body.data["workflowId"] === "string"
            ? { workflowId: body.data["workflowId"] }
            : {}),
        });
        this.emitEvent("task.created", { id: job.id, title: job.title, state: job.state });
        this.sendJson(res, 201, { task: job });
        return;
      }

      const taskRecord: LocalTaskFallback = {
        id: `task_${randomUUID()}`,
        title: title.trim(),
        task: typeof body.data["task"] === "string" ? body.data["task"] : title.trim(),
        priority: typeof body.data["priority"] === "number" ? body.data["priority"] : 0,
        status: "queued",
        createdAt: new Date().toISOString(),
      };
      this.fallbackTasks.push(taskRecord);
      this.emitEvent("task.created", { id: taskRecord.id, title: taskRecord.title, status: taskRecord.status });
      this.sendJson(res, 201, { task: taskRecord });
      return;
    }

    if (method === "GET" && pathname === "/v1/workflows") {
      const workflows = this.options.workflowRecorder
        ? await this.options.workflowRecorder.list()
        : [];
      this.sendJson(res, 200, {
        workflows: workflows.map((w) => ({
          id: w.id,
          name: w.name,
          version: w.version,
          status: w.status,
          stepCount: w.steps.length,
          updatedAt: w.updatedAt,
        })),
      });
      return;
    }

    const wfRunMatch = /^\/v1\/workflows\/([^/]+)\/run$/.exec(pathname);
    if (method === "POST" && wfRunMatch?.[1]) {
      const wfId = safeDecodePathParam(wfRunMatch[1]);
      if (wfId === null) {
        this.sendJson(res, 400, { error: "Invalid URL encoding" });
        return;
      }
      const body = await this.readJsonBody(req);
      if (!body.ok) {
        this.sendJson(res, body.status, { error: body.error });
        return;
      }
      const ctx = this.resolvePolicyContext();
      if (ctx.handsOff === true) {
        this.sendJson(res, 403, { error: "Hands-off mode blocks workflow execution." });
        return;
      }
      const params =
        typeof body.data["params"] === "object" &&
        body.data["params"] !== null &&
        !Array.isArray(body.data["params"])
          ? (body.data["params"] as Record<string, unknown>)
          : {};
      let wfCombinedPaths: string[];
      try {
        const reqPaths = this.extractRequestPaths(body.data, params);
        const stepPaths = this.options.capabilityGrants
          ? await this.extractWorkflowPaths(wfId, params)
          : [];
        wfCombinedPaths = [...new Set([...reqPaths, ...stepPaths])];
      } catch (err) {
        if (err instanceof RequestPathDepthError) {
          this.sendJson(res, 403, { error: err.message });
          return;
        }
        throw err;
      }
      const wfGrantCheck = this.checkAndConsumeGrant(
        [`workflow:${wfId}`, "workflow.run", "workflow_run"],
        ctx,
        body.data,
        wfCombinedPaths,
      );
      if (!wfGrantCheck.ok) {
        this.sendJson(res, 403, { error: wfGrantCheck.reason });
        return;
      }
      if (!this.options.workflowRunner) {
        this.sendJson(res, 404, { error: "WorkflowRunner is not configured." });
        return;
      }
      try {
        const result =
          wfGrantCheck.pathGlobs && wfGrantCheck.pathGlobs.length > 0
            ? await this.options.workflowRunner.execute(wfId, params, {
                enforcedPathGlobs: wfGrantCheck.pathGlobs,
                enforcedHome: ctx.home,
                enforcedWorkspace: ctx.workspace,
              })
            : await this.options.workflowRunner.execute(wfId, params);
        this.emitEvent("workflow.executed", { workflowId: wfId, ok: result.ok });
        this.sendJson(res, 200, { result });
      } catch (err) {
        this.sendJson(res, 404, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (method === "GET" && pathname === "/v1/mcp") {
      const inboundTools = this.options.mcpHub
        ? this.options.mcpHub.listPrefixedTools().map((t) => ({
            fullName: t.fullName,
            serverId: t.serverId,
            description: withoutSecrets(t.tool.description ?? ""),
          }))
        : [];
      const outboundServer = this.options.mcpServer
        ? {
            running: Boolean(this.options.mcpServer.baseUrl),
            baseUrl: this.options.mcpServer.baseUrl || null,
          }
        : null;
      this.sendJson(res, 200, { inboundTools, outboundServer });
      return;
    }

    if (method === "GET" && pathname === "/v1/a2a") {
      const peers = this.options.a2aPolicy ? this.options.a2aPolicy.listPeers() : {};
      const rulesCount = this.options.a2aPolicy ? this.options.a2aPolicy.listRules().length : 0;
      const transport = this.options.a2aTransport
        ? {
            nodeId: this.options.a2aTransport.nodeId,
            url: this.options.a2aTransport.url || null,
            outboxCount: this.options.a2aTransport.getOutbox().length,
          }
        : null;
      this.sendJson(res, 200, { peers, rulesCount, transport });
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

    const server = createServer((req, res) => {
      void this.handleRequest(req, res).catch((err: unknown) => {
        if (!res.headersSent) {
          this.sendJson(res, 500, {
            error: withoutSecrets(err instanceof Error ? err.message : String(err)),
          });
        }
      });
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(this.requestedPort, this.host, () => {
        server.off("error", rejectListen);
        resolveListen();
      });
    });

    this.server = server;
    const addr = server.address() as AddressInfo;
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
    for (const client of this.sseClients) {
      if (!client.writableEnded) {
        client.end();
      }
    }
    this.sseClients.clear();

    if (this.server) {
      const srv = this.server;
      this.server = null;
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
  let ctxRef: DaemonSubsystemContext | null = null;

  let activeLocalApiSig = "";
  let activeMcpSig = "";
  let activeA2aSig = "";
  let activeWyomingSig = "";

  const listenerErrors: Record<"localApi" | "mcpServer" | "a2a" | "wyoming", string | null> = {
    localApi: null,
    mcpServer: null,
    a2a: null,
    wyoming: null,
  };

  const livePolicyContext = (ctx: DaemonSubsystemContext): (() => PolicyContext) => {
    return () => ({
      workspace: daemon.getWorkspaceDir(),
      home: daemon.getEnvironment()?.home,
      privateDirs: [ctx.dataDir],
      handsOff: daemon.getConfigStore().value.handsOff,
      sight: daemon.getSight() ?? undefined,
    });
  };

  const syncFromConfig = async (cfg: Config, throwOnError = true): Promise<void> => {
    if (!ctxRef) return;
    const ctx = ctxRef;
    const listeners = cfg.listeners;
    const errors: Error[] = [];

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
        const sig = JSON.stringify([mc.transport, mc.host, mc.port, mc.bearerToken]);
        if (!mcpServer || sig !== activeMcpSig) {
          if (mcpServer) {
            await mcpServer.stop().catch(() => undefined);
            mcpServer = null;
          }
          try {
            if (mc.transport === "http") {
              const bindCheck = validateListenerBindHost("mcpServer", mc.host);
              if (!bindCheck.ok) throw new Error(bindCheck.reason);
              if (!mc.bearerToken.trim()) {
                throw new Error("MCP HTTP server requires an explicit bearer token before enabling.");
              }
            }
            const nextMcp = new McpServer({
              transport: mc.transport,
              host: mc.host,
              port: mc.port,
              ...(mc.transport === "http" ? { bearerToken: mc.bearerToken.trim() } : {}),
              dataDir: ctx.dataDir,
              encryptedStore: ctx.encryptedStore ?? ctx.store.getEncryptedStore() ?? undefined,
              memory: ctx.memory,
              episodicGraph: ctx.daemon.getEpisodicGraph() ?? undefined,
              exclusionPolicy: deps.exclusionPolicy,
              policyContext: livePolicyContext(ctx),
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
      const ac = listeners.a2a;
      if (!ac.enabled) {
        if (a2aTransport) {
          await a2aTransport.close().catch(() => undefined);
          a2aTransport = null;
        }
        activeA2aSig = "";
        listenerErrors.a2a = null;
      } else {
        const sig = JSON.stringify([ac.lanOptIn, ac.host, ac.port, ac.bearerToken, ac.allowPublicRelay]);
        if (!a2aTransport || sig !== activeA2aSig) {
          if (a2aTransport) {
            await a2aTransport.close().catch(() => undefined);
            a2aTransport = null;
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
              const kp = generateKeyPairSync("ed25519", {
                publicKeyEncoding: { type: "spki", format: "pem" },
                privateKeyEncoding: { type: "pkcs8", format: "pem" },
              });
              const tlsCert = generateSelfSignedCertPem({
                commonName: "astra-a2a",
                ipAddresses: [bindCheck.host],
                days: 30,
              });
              nextA2a = new A2aTransport({
                nodeId: "astra-local",
                host: bindCheck.host,
                port: ac.port,
                lanOptIn: ac.lanOptIn,
                allowPublicRelay: ac.allowPublicRelay,
                mode: "https",
                tls: {
                  keyPem: tlsCert.keyPem,
                  certPem: tlsCert.certPem,
                  requestCert: true,
                },
                privateKeyPem: kp.privateKey,
                publicKeyPem: kp.publicKey,
                policyEngine: deps.a2aPolicy,
              });
            }
            await nextA2a.start();
            a2aTransport = nextA2a;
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
        const sig = JSON.stringify([wc.lanOptIn, wc.host, wc.port, wc.authToken]);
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
            const nextWyoming = deps.wyomingFactory
              ? await deps.wyomingFactory({
                  host: bindCheck.host,
                  port: wc.port,
                  lanOptIn: wc.lanOptIn,
                  bus: eventBus,
                  authToken: wc.authToken.trim(),
                })
              : await (async () => {
                  const mod = await import("../../plugins/home-assistant-mqtt/wyoming.ts");
                  return new mod.WyomingBridgeServer({
                    host: bindCheck.host,
                    port: wc.port,
                    lanOptIn: wc.lanOptIn,
                    bus: eventBus,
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
            const nextLocalApi = new LocalApiServer({
              host: bindCheck.host,
              port: lc.port,
              bearerToken: lc.bearerToken.trim(),
              dataDir: ctx.dataDir,
              encryptedStore: ctx.encryptedStore ?? ctx.store.getEncryptedStore() ?? undefined,
              memory: ctx.memory,
              episodicGraph: ctx.daemon.getEpisodicGraph() ?? undefined,
              exclusionPolicy: deps.exclusionPolicy,
              offlineCoordinator: ctx.offlineCoordinator,
              mcpHub: ctx.mcpHub,
              mcpServer: mcpServer ?? undefined,
              a2aPolicy: deps.a2aPolicy,
              a2aTransport: a2aTransport ?? undefined,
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
    };
  };

  daemon.registerSubsystem("ecosystem", {
    async start(ctx) {
      ctxRef = ctx;
      if (!mcpServer && (deps.startMcpServer || deps.mcpServerOptions)) {
        const mcpTransport = deps.mcpServerOptions?.transport ?? "http";
        const mcpToken =
          deps.mcpServerOptions?.bearerToken === undefined && mcpTransport === "http"
            ? randomUUID()
            : deps.mcpServerOptions?.bearerToken;
        mcpServer = new McpServer({
          transport: mcpTransport,
          dataDir: ctx.dataDir,
          encryptedStore: ctx.encryptedStore ?? ctx.store.getEncryptedStore() ?? undefined,
          memory: ctx.memory,
          episodicGraph: ctx.daemon.getEpisodicGraph() ?? undefined,
          exclusionPolicy: deps.exclusionPolicy,
          policyContext: livePolicyContext(ctx),
          ...deps.mcpServerOptions,
          ...(mcpTransport === "http" ? { bearerToken: mcpToken } : {}),
        });
        await mcpServer.start();
      }
      if (!localApiServer && (deps.startLocalApi || deps.localApiOptions)) {
        const token = deps.localApiOptions?.bearerToken ?? randomUUID();
        localApiServer = new LocalApiServer({
          ...deps.localApiOptions,
          bearerToken: token,
          dataDir: ctx.dataDir,
          encryptedStore: ctx.encryptedStore ?? ctx.store.getEncryptedStore() ?? undefined,
          memory: ctx.memory,
          episodicGraph: ctx.daemon.getEpisodicGraph() ?? undefined,
          exclusionPolicy: deps.exclusionPolicy,
          offlineCoordinator: ctx.offlineCoordinator,
          mcpHub: ctx.mcpHub,
          mcpServer: mcpServer ?? undefined,
          a2aPolicy: deps.a2aPolicy,
          a2aTransport: a2aTransport ?? undefined,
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
      await wyomingBridge?.stop().catch(() => undefined);
      wyomingBridge = null;
      await deps.pluginSandbox?.dispose().catch(() => undefined);
      eventBus.dispose();
    },
    health() {
      return {
        ok: true,
        detail: `M6 ecosystem ready (api=${localApiServer?.baseUrl || "off"}, mcp=${mcpServer?.baseUrl || "off"}, a2a=${a2aTransport?.url || "off"}, wyoming=${wyomingBridge?.address() ? "on" : "off"})`,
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
      "ecosystem.a2a.evaluate": async (params) => {
        if (!deps.a2aPolicy) {
          throw new Error("A2aPolicyEngine is not configured on ecosystem subsystem.");
        }
        return deps.a2aPolicy.evaluate({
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
    a2aPolicy: deps.a2aPolicy ?? null,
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
