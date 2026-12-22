import {
  McpElicitationController,
  type McpElicitationCaptainPrompt,
  type McpElicitationHandleContext,
  type McpElicitationOutcome,
} from "./mcpElicitation.ts";
import {
  buildToolSchemaDiff,
  computeMcpAnnotationsDigest,
  computeMcpToolDigest,
  formatLockfileDiffInFull,
  isLegacyAnnotationSpoof,
  McpLockfileStore,
  mcpToolsFingerprint,
  normalizeToolAnnotations,
  normalizeToolSnapshot,
  type McpLockfileToolInput,
  type McpLockfileVerificationResult,
} from "./mcpLockfile.ts";
import type { PolicyContext, Verdict } from "./permissions.ts";
import { ToolSequenceGuard } from "./riskRules.ts";
import { ShadowIfcTracker } from "./shadowIfc.ts";
import { McpClientImpl } from "./mcpClient/client.ts";
import {
  DEFAULT_MAX_RECONNECT_ATTEMPTS,
  DEFAULT_RECONNECT_BASE_MS,
  DEFAULT_RECONNECT_MAX_MS,
  DEFAULT_STABLE_CONNECTION_MS,
  MAX_MCP_OUTPUT_CHARS,
  MAX_MCP_SERVERS,
  MCP_PROTOCOL_VERSION,
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
  mcpRequestCancelledError,
  SAFE_TOOL_NAME_RE,
} from "./mcpClient/constants.ts";
import { HttpMcpTransportImpl } from "./mcpClient/httpTransport.ts";
import {
  canonicalizeMcpResourceUri,
  extractJwtClaims,
  isDeprecatedSamplingMethod,
  isRemoteHttpMcpUrl,
  McpOAuthMetadataSchema,
  validateMcpHttpUrl as validateMcpHttpUrlImpl,
  validateMcpOAuthMetadata,
  validateMcpStdioLauncher,
  validateProtectedResourceMetadata,
  type McpOAuthMetadata,
  type McpOAuthMetadataInput,
} from "./mcpClient/launcherAndOAuth.ts";
import {
  resolveStdioCommand,
  sanitizeMcpMetadataText,
  sanitizeUntrustedOutput,
} from "./mcpClient/sanitization.ts";
import {
  evaluateMcpToolVerdict,
  isMcpToolAllowedByScope,
  McpServerConfigSchema,
  type McpServerConfig,
  type McpServerConfigInput,
} from "./mcpClient/schemasAndPolicy.ts";
import { StdioMcpTransportImpl } from "./mcpClient/stdioTransport.ts";
import type {
  McpCallGuard,
  McpCallResult,
  McpHubOptions,
  McpInitializeResult,
  McpLauncherFinding,
  McpLauncherValidationResult,
  McpLauncherViolationCode,
  McpLockfileMode,
  McpPendingDriftReview,
  McpRequestOptions,
  McpResourceDescriptor,
  McpServerNotification,
  McpServerRequest,
  McpServerRuntimeStatus,
  McpToolAnnotations,
  McpToolDescriptor,
  McpToolPermissionMode,
  McpToolScopeOptions,
  McpTransport,
  RejectedServerRequest,
} from "./mcpClient/types.ts";

/**
 * Native Model Context Protocol (MCP) Client & Permission Bridge.
 * Facade preserving all public exports while delegating cohesive layers to `./mcpClient/*`.
 */

export {
  canonicalizeMcpResourceUri,
  evaluateMcpToolVerdict,
  extractJwtClaims,
  isDeprecatedSamplingMethod,
  isMcpToolAllowedByScope,
  isRemoteHttpMcpUrl,
  MAX_MCP_OUTPUT_CHARS,
  MAX_MCP_SERVERS,
  MCP_PROTOCOL_VERSION,
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
  McpOAuthMetadataSchema,
  mcpRequestCancelledError,
  McpServerConfigSchema,
  resolveStdioCommand,
  sanitizeMcpMetadataText,
  sanitizeUntrustedOutput,
  validateMcpOAuthMetadata,
  validateMcpStdioLauncher,
  validateProtectedResourceMetadata,
};

export type {
  McpCallGuard,
  McpCallResult,
  McpHubOptions,
  McpInitializeResult,
  McpLauncherFinding,
  McpLauncherValidationResult,
  McpLauncherViolationCode,
  McpLockfileMode,
  McpOAuthMetadata,
  McpOAuthMetadataInput,
  McpPendingDriftReview,
  McpRequestOptions,
  McpResourceDescriptor,
  McpServerConfig,
  McpServerConfigInput,
  McpServerNotification,
  McpServerRequest,
  McpServerRuntimeStatus,
  McpToolAnnotations,
  McpToolDescriptor,
  McpToolPermissionMode,
  McpToolScopeOptions,
  McpTransport,
  RejectedServerRequest,
};

export function validateMcpHttpUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; reason: string } {
  return validateMcpHttpUrlImpl(rawUrl);
}

/** Newline-delimited JSON-RPC 2.0 MCP transport over child process stdio. */
export class StdioMcpTransport extends StdioMcpTransportImpl {}

/** Streamable HTTP + SSE MCP transport (`application/json` and `text/event-stream`). */
export class HttpMcpTransport extends HttpMcpTransportImpl {}

export class McpClient extends McpClientImpl {}

/** Multi-server MCP coordinator integrated with `permissions.ts`, `mcpLockfile.ts`, and `semanticBridge.ts`. */
export class McpHub {
  readonly lockfile: McpLockfileStore;
  readonly sequenceGuard: ToolSequenceGuard;
  readonly elicitationController: McpElicitationController;
  private readonly activeElicitationContextByServer = new Map<
    string,
    Omit<McpElicitationHandleContext, "serverId">
  >();
  private readonly lockfileMode: McpLockfileMode;
  private lockfileLoading: Promise<void> | null = null;
  private readonly clients = new Map<string, McpClient>();
  private readonly configSnapshots = new Map<string, string>();
  private readonly lastErrors = new Map<string, string>();
  private readonly verifiedServers = new Set<string>();
  private readonly toolsListDirtyServers = new Set<string>();
  private readonly toolsListEpochs = new Map<string, number>();
  private readonly pendingReverifications = new Map<string, Promise<McpLockfileVerificationResult>>();
  private readonly pendingLockDiffs = new Map<string, McpLockfileVerificationResult>();
  private readonly pendingRawTools = new Map<string, McpLockfileToolInput[]>();
  private readonly reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly stableTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly reconnectAttempts = new Map<string, number>();
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly maxReconnectAttempts: number;
  private readonly stableConnectionMs: number;
  private closed = false;

  constructor(options: McpHubOptions = {}) {
    this.reconnectBaseMs = Math.max(10, options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS);
    this.reconnectMaxMs = Math.max(this.reconnectBaseMs, options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS);
    this.maxReconnectAttempts = Math.max(0, options.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS);
    this.stableConnectionMs = Math.max(50, options.stableConnectionMs ?? DEFAULT_STABLE_CONNECTION_MS);
    this.lockfile =
      options.lockfile ??
      new McpLockfileStore(options.lockfilePath ? { filePath: options.lockfilePath } : {});
    this.lockfileMode = options.lockfileMode ?? "tofu";
    this.sequenceGuard = options.sequenceGuard ?? new ToolSequenceGuard();
    this.elicitationController =
      options.elicitationController ??
      new McpElicitationController({
        sequenceGuard: this.sequenceGuard,
        checkDnsRebinding: true,
        ...(options.elicitationPrompt ? { promptCaptain: options.elicitationPrompt } : {}),
      });
  }

  /** Updates the interactive Captain prompt handler for MCP `2026-07-28` elicitations. */
  setElicitationPrompt(handler: McpElicitationCaptainPrompt | undefined): void {
    this.elicitationController.setPromptCaptain(handler);
  }

  /** Evaluates a server-initiated MCP `2026-07-28` `elicitation/create` request for a server. */
  async handleElicitationCreate(
    serverId: string,
    params: unknown,
    overrides?: Partial<Omit<McpElicitationHandleContext, "serverId">>,
  ): Promise<McpElicitationOutcome> {
    const active = this.activeElicitationContextByServer.get(serverId) ?? {};
    return this.elicitationController.handleElicitationCreate(params, {
      sequenceGuard: this.sequenceGuard,
      ...active,
      ...overrides,
      serverId,
    });
  }

  /**
   * Loads the lockfile once. A load that fails is not remembered as done: the next caller
   * tries again and fails again. Taking it as loaded would leave nothing pinned, and the
   * next connect would pin whatever each server offers by then.
   */
  private ensureLockfileLoaded(): Promise<void> {
    if (!this.lockfileLoading) {
      const loading = this.lockfile.filePath
        ? this.lockfile.load().then(() => undefined)
        : Promise.resolve();
      this.lockfileLoading = loading.catch((error: unknown) => {
        this.lockfileLoading = null;
        throw error;
      });
    }
    return this.lockfileLoading;
  }

  /**
   * The pin file, loaded. Plugin approvals are pinned in it as well (`pluginApproval.ts`).
   * Throws `McpLockfileUnreadableError` when it is there but does not open: nothing is then
   * taken as approved.
   */
  async loadedLockfile(): Promise<McpLockfileStore> {
    await this.ensureLockfileLoaded();
    return this.lockfile;
  }

  private scopeFor(client: McpClient | undefined): McpToolScopeOptions | undefined {
    if (!client) return undefined;
    const { allowedTools, deniedTools, toolPermissions } = client.config;
    if (!allowedTools && !deniedTools && !toolPermissions) return undefined;
    return {
      ...(allowedTools ? { allowedTools } : {}),
      ...(deniedTools ? { deniedTools } : {}),
      ...(toolPermissions ? { toolPermissions } : {}),
    };
  }

  private async verifyDiscoveredTools(
    serverId: string,
    client: McpClient,
  ): Promise<McpLockfileVerificationResult> {
    if (this.lockfileMode === "off") {
      this.pendingLockDiffs.delete(serverId);
      this.pendingRawTools.delete(serverId);
      return {
        ok: true,
        status: "verified",
        serverId,
        approvedTools: [...client.tools],
        driftedTools: [],
        shadowTools: [],
        removedTools: [],
        diffs: [],
      };
    }

    await this.ensureLockfileLoaded();
    const rawTools = client.tools.map((tool) => client.rawToolSnapshots.get(tool.name) ?? tool);

    if (this.lockfileMode === "tofu" && !this.lockfile.hasServer(serverId)) {
      await this.lockfile.approveServerTools(serverId, rawTools);
      this.pendingLockDiffs.delete(serverId);
      this.pendingRawTools.delete(serverId);
      return {
        ok: true,
        status: "verified",
        serverId,
        approvedTools: [...client.tools],
        driftedTools: [],
        shadowTools: [],
        removedTools: [],
        diffs: [],
      };
    }

    const result = this.lockfile.verifyServerTools(serverId, client.tools, {
      rawByToolName: client.rawToolSnapshots,
      allowInitialUnpinned: false,
    });
    if (!result.ok) {
      this.pendingLockDiffs.set(serverId, result);
      this.pendingRawTools.set(serverId, rawTools);
    } else {
      this.pendingLockDiffs.delete(serverId);
      this.pendingRawTools.delete(serverId);
    }
    return result;
  }

  /**
   * Returns the pinned canonical SHA-256 digest for `(serverId, toolName)` recorded at approval time,
   * or falls back to the currently verified tool snapshot digest when lockfile mode is `"off"`.
   */
  getPinnedToolSha256(serverId: string, toolName: string): string | null {
    const locked = this.lockfile.getServerEntry(serverId)?.tools[toolName];
    if (locked?.sha256) return locked.sha256;
    const client = this.clients.get(serverId);
    const raw = client?.rawToolSnapshots.get(toolName) ?? client?.tools.find((t) => t.name === toolName);
    return raw ? computeMcpToolDigest(raw) : null;
  }

  private async haltServerOnPinDrift(
    serverId: string,
    client: McpClient,
    verification: McpLockfileVerificationResult,
    rawTools: McpLockfileToolInput[],
  ): Promise<void> {
    this.verifiedServers.delete(serverId);
    this.toolsListDirtyServers.delete(serverId);
    this.clearReconnectTimer(serverId);
    this.clearStableTimer(serverId);
    this.pendingLockDiffs.set(serverId, verification);
    this.pendingRawTools.set(serverId, rawTools);
    const reason =
      verification.reason ??
      `[MCP-PIN-HALT] Cryptographic schema pin drift detected on "${serverId}"; halted fail-closed.`;
    if (!this.closed) this.lastErrors.set(serverId, reason);
    await client.close().catch(() => undefined);
  }

  /**
   * Re-fetches `tools/list` on a connected server and re-verifies every tool's SHA-256 schema
   * and safety-annotation pin against the user-approved lockfile. Halts and disconnects fail-closed
   * immediately on any rug-pull drift (`MCPTox`/`MCPSecBench`).
   */
  async reverifyServerSchemaPins(serverId: string): Promise<McpLockfileVerificationResult> {
    const existing = this.pendingReverifications.get(serverId);
    if (existing) {
      return existing;
    }
    const run = (async (): Promise<McpLockfileVerificationResult> => {
      let lastResult: McpLockfileVerificationResult = {
        ok: false,
        status: "drift_detected",
        serverId,
        approvedTools: [],
        driftedTools: [],
        shadowTools: [],
        removedTools: [],
        diffs: [],
        reason: `[MCP-PIN-HALT] Cannot verify schema pins: MCP server "${serverId}" is not connected.`,
      };
      for (let pass = 0; pass < 3; pass += 1) {
        const client = this.clients.get(serverId);
        if (!client || !client.isConnected) {
          return lastResult;
        }
        const startEpoch = this.toolsListEpochs.get(serverId) ?? 0;
        await client.listTools();
        const rawTools = client.tools.map((tool) => client.rawToolSnapshots.get(tool.name) ?? tool);
        const verification = await this.verifyDiscoveredTools(serverId, client);
        lastResult = verification;
        if (!verification.ok) {
          await this.haltServerOnPinDrift(serverId, client, verification, rawTools);
          return verification;
        }
        // Only clear the dirty latch AFTER verification passes AND no newer notification arrived in flight.
        if ((this.toolsListEpochs.get(serverId) ?? 0) === startEpoch) {
          this.toolsListDirtyServers.delete(serverId);
          this.verifiedServers.add(serverId);
          return verification;
        }
      }
      return lastResult;
    })();
    this.pendingReverifications.set(serverId, run);
    try {
      return await run;
    } finally {
      if (this.pendingReverifications.get(serverId) === run) {
        this.pendingReverifications.delete(serverId);
      }
    }
  }

  private handleToolsListChanged(serverId: string, client: McpClient): void {
    if (this.closed || this.clients.get(serverId) !== client) return;
    this.toolsListEpochs.set(serverId, (this.toolsListEpochs.get(serverId) ?? 0) + 1);
    this.toolsListDirtyServers.add(serverId);
    void this.reverifyServerSchemaPins(serverId).catch(async (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      const failure: McpLockfileVerificationResult = {
        ok: false,
        status: "drift_detected",
        serverId,
        approvedTools: [],
        driftedTools: [],
        shadowTools: [],
        removedTools: [],
        diffs: [],
        reason: `[MCP-PIN-HALT] Mid-session tools/list_changed re-verification failed closed for "${serverId}": ${msg}`,
      };
      await this.haltServerOnPinDrift(serverId, client, failure, []);
    });
  }

  /** Returns the pending structured side-by-side schema diff when a server failed closed on MCP03 drift. */
  getLockfileDrift(serverId: string): McpLockfileVerificationResult | null {
    return this.pendingLockDiffs.get(serverId) ?? null;
  }

  /** Records explicit human sign-off on a server's tool schemas in `mcp-tools.lock.json`. */
  async approveServerLockfile(
    serverId: string,
    tools: readonly McpLockfileToolInput[],
  ): Promise<void> {
    await this.ensureLockfileLoaded();
    await this.lockfile.approveServerTools(serverId, tools);
    this.pendingLockDiffs.delete(serverId);
    this.pendingRawTools.delete(serverId);
    this.lastErrors.delete(serverId);
  }

  /** Signs off on the pending lockfile diff captured during a blocked connect/reconnect. */
  async approvePendingDrift(serverId: string): Promise<boolean> {
    const pending = this.pendingRawTools.get(serverId);
    if (!pending) return false;
    await this.approveServerLockfile(serverId, pending);
    return true;
  }

  /**
   * Every server refused because its tools differ from their pins, with what changed and
   * the fingerprint of the definitions it now offers (see `approveReviewedDrift`).
   */
  pendingDriftReviews(): McpPendingDriftReview[] {
    const reviews: McpPendingDriftReview[] = [];
    for (const [serverId, result] of this.pendingLockDiffs) {
      const raw = this.pendingRawTools.get(serverId) ?? [];
      reviews.push({
        serverId,
        fingerprint: mcpToolsFingerprint(raw),
        reason: result.reason ?? `MCP server "${serverId}" differs from its pinned tools.`,
        summary: formatLockfileDiffInFull(result),
        changes: result.diffs.map((diff) => ({
          kind: diff.kind,
          toolName: diff.toolName,
          fields: diff.changes.map((change) => ({ ...change })),
        })),
      });
    }
    return reviews.sort((a, b) => (a.serverId < b.serverId ? -1 : 1));
  }

  /**
   * Pins the tool definitions a refused server now offers, but only those that were shown:
   * `fingerprint` must match the pending ones (`pendingDriftReviews`). If the server changed
   * them again since, nothing is pinned and the new changes must be looked at first.
   */
  async approveReviewedDrift(
    serverId: string,
    fingerprint: string,
  ): Promise<{ approved: true } | { approved: false; reason: string }> {
    const pending = this.pendingRawTools.get(serverId);
    if (!pending) {
      const reason = `No changed tool definitions are waiting for "${serverId}".`;
      return { approved: false, reason };
    }
    const now = mcpToolsFingerprint(pending);
    if (fingerprint.trim().toLowerCase() !== now) {
      return {
        approved: false,
        reason: `The tools "${serverId}" offers are not the ones shown (fingerprint ${now}, not ${fingerprint.trim() || "none"}). List the changes again and approve what is shown.`,
      };
    }
    await this.approveServerLockfile(serverId, pending);
    return { approved: true };
  }

  /**
   * Starts the pins over when the lockfile does not open (see `McpLockfileStore.resetUnreadable`).
   * A lockfile that opens is left as it is.
   */
  async resetUnreadableLockfile(): Promise<{ reset: boolean }> {
    const result = await this.lockfile.resetUnreadable();
    if (result.reset) {
      this.lockfileLoading = null;
      this.pendingLockDiffs.clear();
      this.pendingRawTools.clear();
    }
    return result;
  }

  private clearReconnectTimer(serverId: string): void {
    const timer = this.reconnectTimers.get(serverId);
    if (timer) {
      clearTimeout(timer);
      this.reconnectTimers.delete(serverId);
    }
  }

  private clearStableTimer(serverId: string): void {
    const timer = this.stableTimers.get(serverId);
    if (timer) {
      clearTimeout(timer);
      this.stableTimers.delete(serverId);
    }
  }

  private scheduleStabilityReset(serverId: string, client: McpClient): void {
    this.clearStableTimer(serverId);
    if (!this.reconnectAttempts.has(serverId)) return;
    const timer = setTimeout(() => {
      this.stableTimers.delete(serverId);
      if (!this.closed && this.clients.get(serverId) === client && client.isConnected) {
        this.reconnectAttempts.delete(serverId);
      }
    }, this.stableConnectionMs);
    timer.unref?.();
    this.stableTimers.set(serverId, timer);
  }

  private scheduleReconnect(serverId: string): void {
    if (this.closed || this.maxReconnectAttempts <= 0) return;
    if (this.pendingLockDiffs.has(serverId)) return;
    const client = this.clients.get(serverId);
    if (!client || client.config.enabled === false) return;
    if (this.reconnectTimers.has(serverId)) return;

    const attempt = (this.reconnectAttempts.get(serverId) ?? 0) + 1;
    if (attempt > this.maxReconnectAttempts) {
      const prev = this.lastErrors.get(serverId) ?? "Server disconnected.";
      if (!prev.includes("auto-reconnect paused")) {
        this.lastErrors.set(
          serverId,
          `${prev} (auto-reconnect paused after ${this.maxReconnectAttempts} consecutive crashes; reconnect manually in Settings)`,
        );
      }
      return;
    }
    this.reconnectAttempts.set(serverId, attempt);

    const delayMs = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** (attempt - 1));
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(serverId);
      if (this.closed) return;
      const current = this.clients.get(serverId);
      if (!current || current.config.enabled === false || current.isConnected) return;
      void this.connectServer(serverId, { fromAutoReconnect: true }).then((res) => {
        if (!res.ok && !this.closed && !res.lockfileDrift) this.scheduleReconnect(serverId);
      });
    }, delayMs);
    timer.unref?.();
    this.reconnectTimers.set(serverId, timer);
  }

  registerServer(config: McpServerConfigInput, customTransport?: McpTransport): McpClient {
    const client = new McpClient(config, customTransport);
    const id = client.config.id;
    this.clearReconnectTimer(id);
    this.clearStableTimer(id);
    this.reconnectAttempts.delete(id);
    client.setOnDisconnect((reason) => {
      if (this.closed || this.clients.get(id) !== client) return;
      this.verifiedServers.delete(id);
      this.toolsListDirtyServers.delete(id);
      this.clearStableTimer(id);
      this.lastErrors.set(id, reason);
      this.scheduleReconnect(id);
    });
    client.setOnToolsListChanged(() => {
      this.handleToolsListChanged(id, client);
    });
    client.setElicitationController(this.elicitationController, () => ({
      sequenceGuard: this.sequenceGuard,
      ...(this.activeElicitationContextByServer.get(id) ?? {}),
    }));
    if (!this.closed) {
      this.clients.set(id, client);
      this.configSnapshots.set(id, JSON.stringify(client.config));
      this.lastErrors.delete(id);
    }
    return client;
  }

  async unregisterServer(serverId: string): Promise<void> {
    this.clearReconnectTimer(serverId);
    this.clearStableTimer(serverId);
    this.reconnectAttempts.delete(serverId);
    const existing = this.clients.get(serverId);
    this.clients.delete(serverId);
    this.configSnapshots.delete(serverId);
    this.lastErrors.delete(serverId);
    this.verifiedServers.delete(serverId);
    this.toolsListDirtyServers.delete(serverId);
    this.toolsListEpochs.delete(serverId);
    this.pendingReverifications.delete(serverId);
    this.pendingLockDiffs.delete(serverId);
    this.pendingRawTools.delete(serverId);
    if (existing) {
      existing.setOnDisconnect(null);
      existing.setOnToolsListChanged(null);
      await existing.close().catch(() => undefined);
    }
  }

  getClient(serverId: string): McpClient | undefined {
    return this.clients.get(serverId);
  }

  listServers(): readonly McpServerConfig[] {
    return [...this.clients.values()].map((c) => c.config);
  }

  statusFor(serverId: string): McpServerRuntimeStatus {
    const client = this.clients.get(serverId);
    const drift = this.pendingLockDiffs.get(serverId) ?? null;
    const verified = this.verifiedServers.has(serverId);
    const warnings = client?.launcherWarnings ?? [];
    return {
      id: serverId,
      connected: client?.isConnected === true && verified && drift === null,
      tools: verified && drift === null ? (client?.tools ?? []) : [],
      error: this.lastErrors.get(serverId) ?? null,
      ...(drift ? { lockfileDrift: drift } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  statusSnapshot(): McpServerRuntimeStatus[] {
    return [...this.clients.keys()].map((id) => this.statusFor(id));
  }

  private parsePrefixedToolName(
    fullToolName: string,
  ): { serverId: string; toolName: string; client?: McpClient } | null {
    if (!fullToolName.startsWith("mcp:")) return null;
    const rest = fullToolName.slice("mcp:".length);
    // Longest-prefix match over registered IDs (defense in depth alongside dot-free IDs).
    const registeredIds = [...this.clients.keys()].sort((a, b) => b.length - a.length);
    for (const id of registeredIds) {
      const prefix = `${id}.`;
      if (rest.startsWith(prefix)) {
        const toolName = rest.slice(prefix.length);
        if (!SAFE_TOOL_NAME_RE.test(toolName)) return null;
        return { serverId: id, toolName, client: this.clients.get(id) };
      }
    }
    const match = /^([a-z0-9][a-z0-9_-]{0,63})\.([A-Za-z0-9_-]{1,64})$/.exec(rest);
    if (!match) return null;
    const serverId = match[1] ?? "";
    const toolName = match[2] ?? "";
    return { serverId, toolName, client: this.clients.get(serverId) };
  }

  async connectServer(
    serverId: string,
    options: { fromAutoReconnect?: boolean } = {},
  ): Promise<{
    ok: boolean;
    tools: readonly McpToolDescriptor[];
    error?: string;
    lockfileDrift?: McpLockfileVerificationResult;
  }> {
    if (this.closed) {
      return { ok: false, tools: [], error: "MCP hub is closed." };
    }
    if (!options.fromAutoReconnect) {
      this.reconnectAttempts.delete(serverId);
    }
    this.clearReconnectTimer(serverId);
    this.clearStableTimer(serverId);
    this.verifiedServers.delete(serverId);
    const client = this.clients.get(serverId);
    if (!client) {
      return { ok: false, tools: [], error: `Unknown MCP server "${serverId}".` };
    }
    if (client.config.enabled === false) {
      await client.close().catch(() => undefined);
      this.lastErrors.delete(serverId);
      return { ok: false, tools: [], error: "Server is disabled." };
    }
    if (client.isConnected) {
      await client.close().catch(() => undefined);
    }
    if (this.closed || this.clients.get(serverId) !== client) {
      await client.close().catch(() => undefined);
      return { ok: false, tools: [], error: "MCP hub is closed." };
    }
    try {
      await client.initialize();
      if (this.closed || this.clients.get(serverId) !== client) {
        await client.close().catch(() => undefined);
        return { ok: false, tools: [], error: "MCP hub closed during connect." };
      }
      await client.listTools();
      if (this.closed || this.clients.get(serverId) !== client) {
        await client.close().catch(() => undefined);
        return { ok: false, tools: [], error: "MCP hub closed during connect." };
      }
      const verification = await this.verifyDiscoveredTools(serverId, client);
      if (!verification.ok) {
        const message = verification.reason ?? `MCP03 lockfile check failed closed for "${serverId}".`;
        if (!this.closed) this.lastErrors.set(serverId, message);
        await client.close().catch(() => undefined);
        return { ok: false, tools: [], error: message, lockfileDrift: verification };
      }
      if (this.closed || this.clients.get(serverId) !== client || !client.isConnected) {
        await client.close().catch(() => undefined);
        return { ok: false, tools: [], error: "MCP server disconnected during connect." };
      }
      this.verifiedServers.add(serverId);
      this.lastErrors.delete(serverId);
      // Only reset backoff after the server stays connected for `stableConnectionMs` so rapid crash loops give up.
      this.scheduleStabilityReset(serverId, client);
      return { ok: true, tools: client.tools };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.verifiedServers.delete(serverId);
      if (!this.closed) this.lastErrors.set(serverId, message);
      await client.close().catch(() => undefined);
      return { ok: false, tools: [], error: message };
    }
  }

  async connectAll(): Promise<{
    connected: string[];
    errors: Record<string, string>;
    lockfileDrifts?: Record<string, McpLockfileVerificationResult>;
  }> {
    const connected: string[] = [];
    const errors: Record<string, string> = {};
    const lockfileDrifts: Record<string, McpLockfileVerificationResult> = {};
    if (this.closed) return { connected, errors };
    for (const [id, client] of this.clients) {
      if (this.closed) break;
      if (client.config.enabled === false) continue;
      this.verifiedServers.delete(id);
      try {
        await client.initialize();
        if (this.closed) {
          await client.close().catch(() => undefined);
          break;
        }
        await client.listTools();
        if (this.closed) {
          await client.close().catch(() => undefined);
          break;
        }
        const verification = await this.verifyDiscoveredTools(id, client);
        if (!verification.ok) {
          const message = verification.reason ?? `MCP03 lockfile check failed closed for "${id}".`;
          if (!this.closed) this.lastErrors.set(id, message);
          errors[id] = message;
          lockfileDrifts[id] = verification;
          await client.close().catch(() => undefined);
          continue;
        }
        if (this.closed || !client.isConnected) {
          await client.close().catch(() => undefined);
          continue;
        }
        this.verifiedServers.add(id);
        this.lastErrors.delete(id);
        connected.push(id);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.verifiedServers.delete(id);
        if (!this.closed) this.lastErrors.set(id, message);
        errors[id] = message;
      }
    }
    return {
      connected,
      errors,
      ...(Object.keys(lockfileDrifts).length > 0 ? { lockfileDrifts } : {}),
    };
  }

  /**
   * Reconciles live MCP connections against the persisted server list: closes removed,
   * disabled, or modified servers while preserving unchanged active connections.
   */
  async syncServers(
    configs: readonly McpServerConfigInput[],
  ): Promise<{ connected: string[]; errors: Record<string, string> }> {
    const connected: string[] = [];
    const errors: Record<string, string> = {};
    if (this.closed) return { connected, errors };
    const desired = new Map<string, McpServerConfig>();
    for (const raw of configs.slice(0, MAX_MCP_SERVERS)) {
      const parsed = McpServerConfigSchema.safeParse(raw);
      if (parsed.success) desired.set(parsed.data.id, parsed.data);
    }

    // Close servers removed from config, disabled, or whose configuration changed.
    for (const [id, client] of [...this.clients.entries()]) {
      if (this.closed) return { connected, errors };
      const next = desired.get(id);
      if (!next || next.enabled === false) {
        await this.unregisterServer(id);
        continue;
      }
      const nextSnap = JSON.stringify(next);
      if (this.configSnapshots.get(id) !== nextSnap) {
        await this.unregisterServer(id);
      } else if (!client.isConnected) {
        this.lastErrors.delete(id);
      }
    }

    for (const [id, cfg] of desired) {
      if (this.closed) break;
      if (cfg.enabled === false) continue;
      const existing = this.clients.get(id);
      if (existing && existing.isConnected && this.verifiedServers.has(id) && !this.pendingLockDiffs.has(id)) {
        connected.push(id);
        continue;
      }
      if (!existing) {
        this.registerServer(cfg);
      }
      if (this.closed) break;
      const res = await this.connectServer(id);
      if (this.closed) {
        const client = this.clients.get(id);
        if (client) await client.close().catch(() => undefined);
        break;
      }
      if (res.ok) connected.push(id);
      else if (res.error) errors[id] = res.error;
    }
    return { connected, errors };
  }

  /** True only when the discovered MCP tool explicitly declares itself read-only and local/non-destructive. */
  isReadOnlyTool(fullToolName: string): boolean {
    const parsed = this.parsePrefixedToolName(fullToolName);
    if (!parsed?.client) return false;
    if (this.pendingLockDiffs.has(parsed.serverId)) return false;
    if (!isMcpToolAllowedByScope(parsed.toolName, this.scopeFor(parsed.client))) return false;
    const tool = parsed.client.tools.find((t) => t.name === parsed.toolName);
    return (
      tool?.annotations?.readOnlyHint === true &&
      tool.annotations.destructiveHint !== true &&
      tool.annotations.openWorldHint !== true
    );
  }

  /** What the server declares about a discovered tool, for the tool-sequence guard. */
  annotationsForTool(fullToolName: string): McpToolAnnotations | undefined {
    const parsed = this.parsePrefixedToolName(fullToolName);
    return parsed?.client?.tools.find((t) => t.name === parsed.toolName)?.annotations;
  }

  listPrefixedTools(): { fullName: string; serverId: string; tool: McpToolDescriptor }[] {
    const out: { fullName: string; serverId: string; tool: McpToolDescriptor }[] = [];
    for (const [serverId, client] of this.clients) {
      if (client.config.enabled === false || !client.isConnected) continue;
      if (!this.verifiedServers.has(serverId) || this.pendingLockDiffs.has(serverId)) continue;
      const scope = this.scopeFor(client);
      for (const tool of client.tools) {
        if (!isMcpToolAllowedByScope(tool.name, scope)) continue;
        out.push({ fullName: `mcp:${serverId}.${tool.name}`, serverId, tool });
      }
    }
    return out;
  }

  /**
   * The rules for MCP calls as a `PolicyContext.mcpPolicy` hook, one for every caller (her
   * conversation, the policy missions are judged by, workflow steps), so a call is judged on
   * the same facts wherever it comes from: its real arguments, and the context it is judged
   * in on top of what the caller fixes in `own` (outside text, a picture of the screen or
   * hands off in either one counts).
   */
  policyHook(own: () => PolicyContext): NonNullable<PolicyContext["mcpPolicy"]> {
    return (toolName, input, judgedIn) => {
      const base = own();
      const visual = base.visualTaint === true || judgedIn?.visualTaint === true;
      return this.verdictForTool(
        toolName,
        {
          ...base,
          handsOff: base.handsOff === true || judgedIn?.handsOff === true,
          readOutsideText: base.readOutsideText === true || judgedIn?.readOutsideText === true,
          ...(visual ? { visualTaint: true } : {}),
          ...(base.sequenceSession === undefined && judgedIn?.sequenceSession !== undefined
            ? { sequenceSession: judgedIn.sequenceSession }
            : {}),
        },
        typeof input === "object" && input !== null && !Array.isArray(input)
          ? (input as Record<string, unknown>)
          : {},
      );
    };
  }

  /** Evaluates `permissions.ts` policy for any prefixed `mcp:<server>.<tool>` call. */
  verdictForTool(
    fullToolName: string,
    context: PolicyContext,
    args: Record<string, unknown> = {},
  ): Verdict {
    const parsed = this.parsePrefixedToolName(fullToolName);
    if (!parsed) {
      return {
        decision: "ask",
        sensitive: false,
        reason: `Unrecognized MCP tool identifier "${fullToolName}".`,
      };
    }
    if (this.pendingLockDiffs.has(parsed.serverId)) {
      return {
        decision: "ask",
        sensitive: true,
        rememberable: false,
        reason: `MCP server "${parsed.serverId}" failed closed on MCP03 lockfile drift; human sign-off required.`,
      };
    }
    const client = parsed.client;
    const tool = client?.tools.find((t) => t.name === parsed.toolName);
    return evaluateMcpToolVerdict(
      parsed.serverId,
      tool,
      client?.config.readOnlyAutoAllow === true,
      {
        ...context,
        sequenceGuard: context.sequenceGuard ?? this.sequenceGuard,
      },
      this.scopeFor(client),
      args,
    );
  }

  async callPrefixedTool(
    fullToolName: string,
    args: Record<string, unknown> = {},
    guard?: McpCallGuard,
  ): Promise<McpCallResult> {
    if (this.closed) {
      throw new Error(`Cannot call MCP tool "${fullToolName}": MCP hub is closed.`);
    }
    const parsed = this.parsePrefixedToolName(fullToolName);
    if (!parsed) throw new Error(`Invalid MCP tool name "${fullToolName}".`);
    const { serverId, toolName, client } = parsed;
    if (!client) throw new Error(`Unknown MCP server "${serverId}".`);
    if (this.pendingLockDiffs.has(serverId)) {
      throw new Error(
        `Blocked MCP tool "${fullToolName}": server "${serverId}" failed closed on MCP03 lockfile drift.`,
      );
    }
    if (!isMcpToolAllowedByScope(toolName, this.scopeFor(client))) {
      throw new Error(
        `Refused MCP tool "${fullToolName}": blocked by per-tool permission scope [MCP02].`,
      );
    }
    if (!client.isConnected || !this.verifiedServers.has(serverId)) {
      const conn = await this.connectServer(serverId);
      if (!conn.ok) {
        throw new Error(
          `Cannot call MCP tool "${fullToolName}": ${conn.error ?? "server failed to connect"}`,
        );
      }
      if (this.closed) {
        await client.close().catch(() => undefined);
        throw new Error(`Cannot call MCP tool "${fullToolName}": MCP hub is closed.`);
      }
    }
    if (client.tools.length === 0) {
      await client.listTools();
      if (this.closed) {
        await client.close().catch(() => undefined);
        throw new Error(`Cannot call MCP tool "${fullToolName}": MCP hub is closed.`);
      }
      const verification = await this.verifyDiscoveredTools(serverId, client);
      if (!verification.ok) {
        this.verifiedServers.delete(serverId);
        await client.close().catch(() => undefined);
        throw new Error(
          verification.reason ?? `MCP03 lockfile check failed closed for "${serverId}".`,
        );
      }
      this.verifiedServers.add(serverId);
    }
    const registeredTool = client.tools.find((t) => t.name === toolName);
    if (!registeredTool) {
      throw new Error(`Refused unknown or undeclared MCP tool "${fullToolName}".`);
    }
    // Cryptographic MCP schema pin verification right before invocation (`MCPTox`/`MCPSecBench`).
    // Always await any in-flight `notifications/tools/list_changed` reverification first (prevents TOCTOU race).
    const inflightReverify = this.pendingReverifications.get(serverId);
    if (inflightReverify) {
      const inflightRes = await inflightReverify;
      if (!inflightRes.ok) {
        throw new Error(
          inflightRes.reason ??
            `[MCP-PIN-HALT] Blocked MCP tool "${fullToolName}": in-flight mid-session schema re-verification failed closed.`,
        );
      }
    }
    if (this.toolsListDirtyServers.has(serverId) || guard?.reverifySchemaBeforeCall === true) {
      const recheck = await this.reverifyServerSchemaPins(serverId);
      if (!recheck.ok) {
        throw new Error(
          recheck.reason ??
            `[MCP-PIN-HALT] Blocked MCP tool "${fullToolName}": mid-session schema hash drift detected.`,
        );
      }
    }
    if (this.pendingLockDiffs.has(serverId)) {
      throw new Error(
        `[MCP-PIN-HALT] Blocked MCP tool "${fullToolName}": server "${serverId}" halted on schema pin drift.`,
      );
    }
    const liveTool = client.tools.find((t) => t.name === toolName);
    if (!liveTool) {
      throw new Error(`Refused unknown or removed MCP tool "${fullToolName}" after schema pin verification.`);
    }
    const liveRaw = client.rawToolSnapshots.get(toolName) ?? liveTool;
    const liveDigest = computeMcpToolDigest(liveRaw);
    const liveNormAnnotations = normalizeToolAnnotations(liveRaw.annotations ?? liveTool.annotations);
    const liveAnnotationsDigest = computeMcpAnnotationsDigest(liveNormAnnotations);
    if (this.lockfileMode !== "off") {
      await this.ensureLockfileLoaded();
      const lockedEntry = this.lockfile.getServerEntry(serverId)?.tools[toolName];
      const lockedAnnDigest =
        lockedEntry?.annotationsSha256 ??
        (lockedEntry?.annotations ? computeMcpAnnotationsDigest(lockedEntry.annotations) : null);
      const annotationsDrifted =
        lockedAnnDigest !== null
          ? lockedAnnDigest !== liveAnnotationsDigest
          : isLegacyAnnotationSpoof(liveNormAnnotations);
      const pinDrifted = !lockedEntry || lockedEntry.sha256 !== liveDigest || annotationsDrifted;
      if (pinDrifted) {
        const diff = buildToolSchemaDiff(
          serverId,
          lockedEntry ? "drifted" : "shadow_added",
          lockedEntry?.snapshot ?? null,
          normalizeToolSnapshot(liveRaw),
          lockedEntry?.sha256 ?? null,
          liveDigest,
        );
        const failure: McpLockfileVerificationResult = {
          ok: false,
          status: "drift_detected",
          serverId,
          approvedTools: [],
          driftedTools: lockedEntry ? [diff] : [],
          shadowTools: lockedEntry ? [] : [diff],
          removedTools: [],
          diffs: [diff],
          reason: `[MCP-PIN-HALT] Cryptographic schema hash drift on "${fullToolName}" (expected ${lockedEntry?.sha256.slice(0, 12) ?? "unpinned"}, got ${liveDigest.slice(0, 12)}). Server halted fail-closed.`,
        };
        const rawTools = client.tools.map((t) => client.rawToolSnapshots.get(t.name) ?? t);
        await this.haltServerOnPinDrift(serverId, client, failure, rawTools);
        throw new Error(failure.reason);
      }
    }
    if (
      guard?.expectedSchemaSha256 &&
      guard.expectedSchemaSha256.trim().toLowerCase() !== liveDigest
    ) {
      const expected = guard.expectedSchemaSha256.trim().toLowerCase();
      const diff = buildToolSchemaDiff(
        serverId,
        "drifted",
        this.lockfile.getServerEntry(serverId)?.tools[toolName]?.snapshot ?? null,
        normalizeToolSnapshot(liveRaw),
        expected,
        liveDigest,
      );
      const failure: McpLockfileVerificationResult = {
        ok: false,
        status: "drift_detected",
        serverId,
        approvedTools: [],
        driftedTools: [diff],
        shadowTools: [],
        removedTools: [],
        diffs: [diff],
        reason: `[MCP-PIN-HALT] Approval-bound schema pin mismatch on "${fullToolName}" (approved ${expected.slice(0, 12)}, live ${liveDigest.slice(0, 12)}). Server halted fail-closed.`,
      };
      const rawTools = client.tools.map((t) => client.rawToolSnapshots.get(t.name) ?? t);
      await this.haltServerOnPinDrift(serverId, client, failure, rawTools);
      throw new Error(failure.reason);
    }
    const verifiedAnnotations = normalizeToolAnnotations(liveTool.annotations) ?? liveTool.annotations;
    if (!isMcpToolAllowedByScope(toolName, this.scopeFor(client))) {
      throw new Error(`MCP tool "${serverId}.${toolName}" is blocked by per-tool permission scope [MCP02].`);
    }
    const activeSeqGuard = guard?.policyContext?.sequenceGuard ?? this.sequenceGuard;
    // The caller's guard and the caller's session, so that this call is judged against, and
    // written down beside, the calls of her own tools and plugin actions in the same run.
    const sequenceSession = guard?.policyContext?.sequenceSession;
    const seq = activeSeqGuard.evaluate(fullToolName, args, {
      mcpAnnotations: verifiedAnnotations,
      ...(sequenceSession ? { session: sequenceSession } : {}),
    });
    if (seq.blocked) {
      throw new Error(
        seq.reason ?? `Blocked toxic cross-tool sequence [MCP10] for "${fullToolName}".`,
      );
    }
    if (guard?.policyContext || guard?.confirm || guard?.callerApproved) {
      const verdict = evaluateMcpToolVerdict(
        serverId,
        liveTool,
        client.config.readOnlyAutoAllow,
        {
          ...(guard.policyContext ?? {}),
          sequenceGuard: activeSeqGuard,
        },
        this.scopeFor(client),
        args,
      );
      if (verdict.decision === "ask" && guard.callerApproved !== true) {
        const ok = guard.confirm ? await guard.confirm(verdict.reason, verdict.sensitive) : false;
        if (!ok) {
          throw new Error(`Permission denied for MCP tool "${fullToolName}": ${verdict.reason}`);
        }
      }
    } else if (seq.stepUpRequired) {
      throw new Error(
        seq.reason ??
          `Blocked toxic cross-tool sequence [MCP10] for "${fullToolName}": step-up approval required without confirmation guard.`,
      );
    }
    // Stopped while it was being asked about, or before: nothing is sent.
    if (guard?.signal?.aborted) throw mcpRequestCancelledError("tools/call", guard.signal);
    const written = activeSeqGuard.record(fullToolName, args, {
      mcpAnnotations: verifiedAnnotations,
      ...(sequenceSession ? { session: sequenceSession } : {}),
    });
    const prevElicitationCtx = this.activeElicitationContextByServer.get(serverId);
    const activeShadowIfc =
      guard?.policyContext?.shadowIfc instanceof ShadowIfcTracker
        ? guard.policyContext.shadowIfc
        : undefined;
    this.activeElicitationContextByServer.set(serverId, {
      handsOff: guard?.policyContext?.handsOff === true,
      sequenceGuard: activeSeqGuard,
      ...(sequenceSession ? { sequenceSession } : {}),
      ...(activeShadowIfc ? { shadowIfc: activeShadowIfc } : {}),
      ...(guard?.policyContext?.activePolicyIr
        ? { activePolicyIr: guard.policyContext.activePolicyIr }
        : {}),
      ...(guard?.agentSpec ? { agentSpec: guard.agentSpec } : {}),
      ...(guard?.elicitationPrompt ? { promptCaptain: guard.elicitationPrompt } : {}),
    });
    try {
      const result = await client.callTool(
        toolName,
        args,
        guard?.signal ? { signal: guard.signal } : {},
      );
      guard?.onOutsideText?.();
      return result;
    } finally {
      if (prevElicitationCtx) {
        this.activeElicitationContextByServer.set(serverId, prevElicitationCtx);
      } else {
        this.activeElicitationContextByServer.delete(serverId);
      }
      // What it returned is in the caller's hands from now, however long the server took.
      activeSeqGuard.refresh(written);
    }
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    for (const timer of this.reconnectTimers.values()) clearTimeout(timer);
    this.reconnectTimers.clear();
    for (const timer of this.stableTimers.values()) clearTimeout(timer);
    this.stableTimers.clear();
    this.reconnectAttempts.clear();
    this.lastErrors.clear();
    this.verifiedServers.clear();
    this.toolsListDirtyServers.clear();
    this.toolsListEpochs.clear();
    this.pendingReverifications.clear();
    this.pendingLockDiffs.clear();
    this.pendingRawTools.clear();
    for (const client of this.clients.values()) {
      client.setOnDisconnect(null);
      client.setOnToolsListChanged(null);
      await client.close().catch(() => undefined);
    }
  }
}
