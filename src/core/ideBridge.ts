import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  applyHardenedHttpServerTimeouts,
  buildHardenedHttpServerOptions,
} from "./listenerSecurity.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  CANCEL_RPC_SETTLE_MS,
  DEFAULT_MAX_BRIDGE_SESSIONS,
  DEFAULT_RPC_TIMEOUT_MS,
  DEFAULT_TEST_TIMEOUT_MS,
  HOST_TEST_EXECUTION_NOTICE,
  IDE_BRIDGE_PROTOCOL_VERSION,
  IdeTestRunConflictError,
  MAX_DIAGNOSTIC_FILE_PATH_CHARS,
  MAX_DIAGNOSTIC_FILES_PER_SESSION,
  MAX_DIAGNOSTICS_PER_FILE,
  MAX_TEST_OUTPUT_CHARS,
  MAX_TEST_TIMEOUT_MS,
  MAX_TOTAL_DIAGNOSTICS_PER_SESSION,
  MIN_TEST_TIMEOUT_MS,
} from "./ideBridge/constants.ts";
import {
  defaultIdeBridgeStatePath,
  readIdeBridgeState,
  removeIdeBridgeStateFileIfOwned,
  writeIdeBridgeStateFile,
} from "./ideBridge/discovery.ts";
import {
  canonicalFoldersAsync,
  canonicalizeEachOnce,
  canonicalizeWorkspaceDir,
  decodeFileUriInput,
  hasControlChars,
  isInsideCanonical,
  isNormalizedInside,
  isPathInsideWorkspace,
  isVscodeRemoteUri,
  mapLocalPathToRemoteUri,
  mapRemoteWorkspaceUri,
  normalizeCompare,
  resolveCanonicalPath,
  resolveCanonicalPathSync,
} from "./ideBridge/pathContainment.ts";
import {
  normalizeCursorContext,
  normalizeDiagnostic,
  replyStaysInside,
  verifyBearerToken,
} from "./ideBridge/protocol.ts";
import {
  handleIdeHttpRequest,
  handleIdeWsUpgrade,
} from "./ideBridge/serverTransport.ts";
import {
  hasForbiddenCommandChars,
  isAllowedIdeTestCommand,
  resolveNodeTestProgram,
  resolveProgramOnPath,
  resolveSafeTestInvocation,
  sanitizeWorkspaceTestTarget,
} from "./ideBridge/testCommand.ts";
import {
  buildSanitizedTestEnv,
  describeCodeRunTestsRequest,
  extractCodeRunTestsArgs,
  isCodeRunTestsToolName,
  previewTestCommand,
} from "./ideBridge/testPreview.ts";
import {
  parseTestRunOutput,
  runDirectWorkspaceTests,
} from "./ideBridge/testRunner.ts";
import type {
  ExtractedCodeRunTestsArgs,
  IdeBridgeContextSnapshot,
  IdeBridgeRedactionConfig,
  IdeBridgeServerOptions,
  IdeBridgeState,
  IdeBridgeTokenReadyEvent,
  IdeBridgeTransportHost,
  IdeClientSession,
  IdeConnectedClientView,
  IdeCursorContext,
  IdeCursorQuery,
  IdeCursorResponse,
  IdeDiagnostic,
  IdeDiagnosticsQuery,
  IdeDiagnosticsResponse,
  IdeDiagnosticSeverity,
  IdeLocation,
  IdeOpenLocationQuery,
  IdeOpenLocationResponse,
  IdePresenceClientView,
  IdeRange,
  IdeRunTestsQuery,
  IdeSymbolInfo,
  IdeTestCommandPreview,
  IdeTestFailure,
  IdeTestRunResult,
  NodeTestRuntimeLookup,
  OpenCheck,
  OpenFileHalf,
  OpenSessionHalf,
  RemoteWorkspaceMapping,
  ResolvedTestInvocation,
} from "./ideBridge/types.ts";

export {
  IDE_BRIDGE_PROTOCOL_VERSION,
  DEFAULT_TEST_TIMEOUT_MS,
  MIN_TEST_TIMEOUT_MS,
  MAX_TEST_TIMEOUT_MS,
  DEFAULT_MAX_BRIDGE_SESSIONS,
  MAX_DIAGNOSTIC_FILES_PER_SESSION,
  MAX_DIAGNOSTICS_PER_FILE,
  MAX_TOTAL_DIAGNOSTICS_PER_SESSION,
  HOST_TEST_EXECUTION_NOTICE,
  IdeTestRunConflictError,
  defaultIdeBridgeStatePath,
  readIdeBridgeState,
  decodeFileUriInput,
  resolveCanonicalPathSync,
  resolveCanonicalPath,
  normalizeCompare,
  isNormalizedInside,
  isPathInsideWorkspace,
  canonicalizeWorkspaceDir,
  canonicalizeEachOnce,
  isVscodeRemoteUri,
  mapRemoteWorkspaceUri,
  mapLocalPathToRemoteUri,
  verifyBearerToken,
  hasForbiddenCommandChars,
  isAllowedIdeTestCommand,
  sanitizeWorkspaceTestTarget,
  resolveProgramOnPath,
  resolveNodeTestProgram,
  resolveSafeTestInvocation,
  previewTestCommand,
  isCodeRunTestsToolName,
  extractCodeRunTestsArgs,
  describeCodeRunTestsRequest,
  buildSanitizedTestEnv,
  parseTestRunOutput,
  runDirectWorkspaceTests,
};

export type {
  IdeDiagnosticSeverity,
  IdeDiagnostic,
  IdeRange,
  IdeSymbolInfo,
  IdeLocation,
  IdeCursorContext,
  IdeTestFailure,
  IdeTestRunResult,
  IdeBridgeState,
  IdeConnectedClientView,
  IdePresenceClientView,
  IdeDiagnosticsQuery,
  IdeDiagnosticsResponse,
  IdeCursorQuery,
  IdeCursorResponse,
  IdeOpenLocationQuery,
  IdeOpenLocationResponse,
  OpenCheck,
  IdeRunTestsQuery,
  IdeBridgeRedactionConfig,
  IdeBridgeTokenReadyEvent,
  RemoteWorkspaceMapping,
  IdeBridgeContextSnapshot,
  IdeBridgeServerOptions,
  ResolvedTestInvocation,
  NodeTestRuntimeLookup,
  IdeTestCommandPreview,
  ExtractedCodeRunTestsArgs,
};

// ---------- Desktop IDE Bridge Server ----------

export class IdeBridgeServer {
  private readonly requestedPort: number;
  private readonly token: string;
  private readonly stateFilePath: string | null;
  private readonly rpcTimeoutMs: number;
  private readonly allowedWorkspacesSource: readonly string[] | (() => readonly string[]);
  private readonly remoteWorkspaceMapSource:
    | readonly RemoteWorkspaceMapping[]
    | (() => readonly RemoteWorkspaceMapping[]);
  private readonly allowConnectedIdeWorkspaces: boolean;
  private readonly maxSessions: number;
  private readonly maxDiagnosticFilesPerSession: number;
  private readonly maxDiagnosticsPerFile: number;
  private readonly maxTotalDiagnosticsPerSession: number;
  private readonly onTokenReadyCallback: ((event: IdeBridgeTokenReadyEvent) => void) | undefined;
  private readonly onStopCallback: (() => void) | undefined;
  private server: Server | null = null;
  private boundPort = 0;
  private startedAt = "";
  private readonly sessions = new Map<string, IdeClientSession>();
  private readonly diagnosticsListeners = new Set<(diagnostics: readonly IdeDiagnostic[]) => void>();
  private readonly clientsListeners = new Set<() => void>();
  private activeTestRun: { runId: string; controller: AbortController } | null = null;
  private rpcSeq = 0;

  constructor(options: IdeBridgeServerOptions = {}) {
    this.requestedPort = options.port ?? 0;
    this.token = options.token?.trim() || randomBytes(32).toString("hex");
    this.stateFilePath =
      options.stateFilePath === undefined ? defaultIdeBridgeStatePath() : options.stateFilePath;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.allowedWorkspacesSource = options.allowedWorkspaces ?? [];
    this.remoteWorkspaceMapSource = options.remoteWorkspaceMap ?? [];
    this.allowConnectedIdeWorkspaces = options.allowConnectedIdeWorkspaces ?? false;
    this.maxSessions = Math.max(
      1,
      Math.trunc(options.maxSessions ?? DEFAULT_MAX_BRIDGE_SESSIONS),
    );
    this.maxDiagnosticFilesPerSession = Math.max(
      1,
      Math.trunc(options.maxDiagnosticFilesPerSession ?? MAX_DIAGNOSTIC_FILES_PER_SESSION),
    );
    this.maxDiagnosticsPerFile = Math.max(
      1,
      Math.trunc(options.maxDiagnosticsPerFile ?? MAX_DIAGNOSTICS_PER_FILE),
    );
    this.maxTotalDiagnosticsPerSession = Math.max(
      1,
      Math.trunc(options.maxTotalDiagnosticsPerSession ?? MAX_TOTAL_DIAGNOSTICS_PER_SESSION),
    );
    this.onTokenReadyCallback = options.onTokenReady;
    this.onStopCallback = options.onStop;
  }

  private configuredAllowedWorkspaceEntries(): readonly string[] {
    return typeof this.allowedWorkspacesSource === "function"
      ? this.allowedWorkspacesSource()
      : this.allowedWorkspacesSource;
  }

  private getConfiguredAllowedWorkspaces(): string[] {
    const raw = this.configuredAllowedWorkspaceEntries();
    const out = new Set<string>();
    for (const item of raw) {
      if (typeof item !== "string" || !item.trim()) continue;
      try {
        out.add(canonicalizeWorkspaceDir(item));
      } catch {
        // Skip non-existent or invalid configured roots; fail closed if none remain.
      }
    }
    return [...out];
  }

  /**
   * Returns all canonical workspace root paths currently permitted by this bridge:
   * explicitly configured `allowedWorkspaces`, or (ONLY when `allowedWorkspaces` is empty AND
   * `allowConnectedIdeWorkspaces` is explicitly enabled) workspace folders opened in actively
   * connected IDE sessions. A connected IDE can never widen a non-empty `allowedWorkspaces` list.
   */
  getAllowedWorkspaces(): string[] {
    return this.allowedWorkspacesFrom(this.getConfiguredAllowedWorkspaces());
  }

  /** `getAllowedWorkspaces()` looked up with fs.promises, for the file half of `openLocation`. */
  private async allowedWorkspacesAsync(): Promise<string[]> {
    return this.allowedWorkspacesFrom(
      await canonicalFoldersAsync(this.configuredAllowedWorkspaceEntries()),
    );
  }

  private allowedWorkspacesFrom(configured: string[]): string[] {
    if (configured.length > 0) {
      return configured;
    }
    if (this.allowConnectedIdeWorkspaces) {
      return this.listWorkspaces();
    }
    return [];
  }

  /** Read-only summary of cached diagnostics per connected session (for bounds verification). */
  getDiagnosticsCacheStats(): Array<{ sessionId: string; files: number; totalDiagnostics: number }> {
    return [...this.sessions.values()].map((s) => {
      let totalDiagnostics = 0;
      for (const list of s.diagnosticsByFile.values()) {
        totalDiagnostics += list.length;
      }
      return {
        sessionId: s.sessionId,
        files: s.diagnosticsByFile.size,
        totalDiagnostics,
      };
    });
  }

  private assertWorkspaceAllowed(canonWorkspace: string): void {
    const allowed = this.getAllowedWorkspaces();
    if (allowed.length === 0) {
      throw new Error(
        "Refused workspace request: no approved or connected IDE workspace is configured.",
      );
    }
    if (!allowed.some((root) => isPathInsideWorkspace(canonWorkspace, root))) {
      throw new Error(
        `Refused workspace outside allowed workspace roots: "${canonWorkspace}".`,
      );
    }
  }

  get port(): number {
    return this.boundPort;
  }

  get url(): string {
    return this.boundPort > 0 ? `http://127.0.0.1:${this.boundPort}` : "";
  }

  get bearerToken(): string {
    return this.token;
  }

  get discoveryPath(): string | null {
    return this.stateFilePath;
  }

  /**
   * Returns a `ConfigRedactionSource`-compatible slice so `supportBundle.ts` ALWAYS redacts
   * this server's ephemeral session bearer token and loopback endpoint.
   */
  getRedactionConfig(): IdeBridgeRedactionConfig {
    return {
      ideBridge: {
        token: this.token,
        bearerToken: this.token,
        ...(this.url ? { endpoint: this.url } : {}),
      },
    };
  }

  private getRemoteWorkspaceMap(): readonly RemoteWorkspaceMapping[] {
    const raw =
      typeof this.remoteWorkspaceMapSource === "function"
        ? this.remoteWorkspaceMapSource()
        : this.remoteWorkspaceMapSource;
    return Array.isArray(raw) ? raw : [];
  }

  private mapRemoteUriForServer(rawUri: string): string | undefined {
    const configured = this.getConfiguredAllowedWorkspaces();
    // Fail closed when no allowedWorkspaces AND connected IDE workspaces are disabled.
    if (configured.length === 0 && !this.allowConnectedIdeWorkspaces) {
      return undefined;
    }
    return mapRemoteWorkspaceUri(
      rawUri,
      this.getRemoteWorkspaceMap(),
      configured.length > 0 ? configured : undefined,
    );
  }

  /**
   * Returns a live workspace-contained context snapshot across connected IDE sessions
   * (clients, approved workspaces, most-recent allowed cursor, and cached diagnostics).
   */
  getContext(query: { workspace?: string } = {}): IdeBridgeContextSnapshot {
    let scopeRoots: string[] | null = null;
    if (typeof query.workspace === "string" && query.workspace.trim()) {
      const rawWs = query.workspace.trim();
      const mapped = isVscodeRemoteUri(rawWs) ? this.mapRemoteUriForServer(rawWs) : rawWs;
      if (!mapped) {
        return { clients: this.listClients(), workspaces: this.listWorkspaces(), cursor: null, diagnostics: [] };
      }
      const canonWs = canonicalizeWorkspaceDir(mapped);
      this.assertWorkspaceAllowed(canonWs);
      scopeRoots = [canonWs];
    }

    const permitted = this.getAllowedWorkspaces();
    const isAllowed = (filePath: string): boolean => {
      const roots = scopeRoots ?? permitted;
      return roots.length > 0 && roots.some((root) => isPathInsideWorkspace(filePath, root));
    };

    const orderedSessions = [...this.sessions.values()].sort((a, b) =>
      b.lastSeenAt.localeCompare(a.lastSeenAt),
    );

    let cursor: IdeCursorContext | null = null;
    for (const s of orderedSessions) {
      if (s.lastCursor && isAllowed(s.lastCursor.file)) {
        cursor = { ...s.lastCursor };
        break;
      }
    }

    const diagnostics: IdeDiagnostic[] = [];
    for (const s of orderedSessions) {
      for (const list of s.diagnosticsByFile.values()) {
        for (const diag of list) {
          if (isAllowed(diag.file)) {
            diagnostics.push({ ...diag });
          }
        }
      }
    }

    return {
      clients: this.listClients(),
      workspaces: this.listWorkspaces(),
      cursor,
      diagnostics,
    };
  }

  /** Returns all cached diagnostics currently pushed by connected IDE sessions. */
  getCachedDiagnostics(): IdeDiagnostic[] {
    const out: IdeDiagnostic[] = [];
    for (const session of this.sessions.values()) {
      for (const list of session.diagnosticsByFile.values()) {
        for (const diag of list) {
          out.push({ ...diag });
        }
      }
    }
    return out;
  }

  /** Subscribes to live diagnostic push updates from connected IDE sessions (for `EditorLspBridge`). */
  onDiagnosticsChanged(listener: (diagnostics: readonly IdeDiagnostic[]) => void): () => void {
    this.diagnosticsListeners.add(listener);
    return () => {
      this.diagnosticsListeners.delete(listener);
    };
  }

  private emitDiagnosticsSnapshot(): void {
    if (this.diagnosticsListeners.size === 0) return;
    const snapshot = this.getCachedDiagnostics();
    for (const listener of this.diagnosticsListeners) {
      try {
        listener(snapshot);
      } catch {
        // Isolate listener failures so IDE sessions are never disrupted.
      }
    }
  }

  /**
   * Subscribes to IDE sessions coming, changing their folders and going: whatever "can open"
   * (`openSessionFor`) answered may have changed.
   */
  onClientsChanged(listener: () => void): () => void {
    this.clientsListeners.add(listener);
    return () => {
      this.clientsListeners.delete(listener);
    };
  }

  private emitClientsChanged(): void {
    for (const listener of this.clientsListeners) {
      try {
        listener();
      } catch {
        // Isolate listener failures so IDE sessions are never disrupted.
      }
    }
  }

  isRunning(): boolean {
    return this.server !== null && this.boundPort > 0;
  }

  listClients(): IdeConnectedClientView[] {
    return [...this.sessions.values()].map((s) => ({
      sessionId: s.sessionId,
      clientId: s.clientId,
      ide: s.ide,
      ...(s.ideVersion ? { ideVersion: s.ideVersion } : {}),
      ...(s.extensionVersion ? { extensionVersion: s.extensionVersion } : {}),
      protocolVersion: s.protocolVersion,
      workspaces: [...s.workspaces],
      capabilities: [...s.capabilities],
      connectedAt: s.connectedAt,
      lastSeenAt: s.lastSeenAt,
    }));
  }

  /**
   * Which IDE has which folders open. Her presence reads it to pick the window she goes to, and
   * `openLocation` reads it only to choose which session opens a file that an approved build root
   * already permits (G30). That request carries only the file's path, line and column. These
   * folders grant nothing by themselves: never use them for a permission, a tool's workspace, a
   * context answer or a log line. They are not filtered by the allowed roots.
   */
  listPresenceClients(): IdePresenceClientView[] {
    return [...this.sessions.values()].map((s) => ({
      ide: s.ide,
      workspaces: [...s.presenceWorkspaces],
      lastSeenAt: s.lastSeenAt,
    }));
  }

  listWorkspaces(): string[] {
    const out = new Set<string>();
    for (const s of this.sessions.values()) {
      for (const ws of s.workspaces) out.add(ws);
    }
    return [...out];
  }

  async start(): Promise<IdeBridgeState> {
    if (this.server) {
      return {
        port: this.boundPort,
        token: this.token,
        pid: process.pid,
        protocolVersion: IDE_BRIDGE_PROTOCOL_VERSION,
        host: "127.0.0.1",
        startedAt: this.startedAt,
      };
    }

    const server = createServer(buildHardenedHttpServerOptions(), (req, res) => {
      void handleIdeHttpRequest(this.transportHost(), req, res);
    });
    applyHardenedHttpServerTimeouts(server);
    server.on("upgrade", (req, socket: Socket, head) => {
      handleIdeWsUpgrade(this.transportHost(), req, socket, head);
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(this.requestedPort, "127.0.0.1", () => {
        server.removeListener("error", rejectListen);
        resolveListen();
      });
    });

    const addr = server.address() as AddressInfo | null;
    if (!addr || typeof addr === "string") {
      server.close();
      throw new Error("IDE Bridge failed to bind a loopback TCP port.");
    }

    this.server = server;
    this.boundPort = addr.port;
    this.startedAt = new Date().toISOString();

    const state: IdeBridgeState = {
      port: this.boundPort,
      token: this.token,
      pid: process.pid,
      protocolVersion: IDE_BRIDGE_PROTOCOL_VERSION,
      host: "127.0.0.1",
      startedAt: this.startedAt,
    };

    if (this.stateFilePath) {
      await writeIdeBridgeStateFile(this.stateFilePath, state);
    }

    this.onTokenReadyCallback?.({
      token: this.token,
      endpoint: this.url,
      port: this.boundPort,
      stateFilePath: this.stateFilePath,
      redaction: this.getRedactionConfig(),
    });

    return state;
  }

  async stop(): Promise<void> {
    if (this.activeTestRun) {
      this.activeTestRun.controller.abort(new Error("IDE Bridge server stopping."));
    }
    for (const session of this.sessions.values()) {
      session.close();
    }
    this.sessions.clear();
    this.emitDiagnosticsSnapshot();

    const srv = this.server;
    this.server = null;
    const prevPort = this.boundPort;
    this.boundPort = 0;

    if (srv && prevPort > 0) {
      await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
    }

    if (this.stateFilePath) {
      await removeIdeBridgeStateFileIfOwned(this.stateFilePath, this.token);
    }
    this.onStopCallback?.();
  }

  // ---------- Query API (usable directly in-process OR over HTTP) ----------

  private selectSession(workspace?: string, requiredCapability?: string): IdeClientSession | null {
    const candidates = [...this.sessions.values()].filter(
      (s) => !requiredCapability || s.capabilities.has(requiredCapability),
    );
    if (candidates.length === 0) return null;

    if (!workspace) {
      return candidates.sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))[0] ?? null;
    }

    const canonTarget = resolveCanonicalPathSync(resolve(decodeFileUriInput(workspace)));
    if (canonTarget.loop) return null;
    const normTarget = normalizeCompare(canonTarget.path);

    // 1. Exact workspace match
    const exact = candidates
      .filter((s) => s.workspaces.some((w) => normalizeCompare(w) === normTarget))
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
    if (exact[0]) return exact[0];

    // 2. Client whose workspace contains requested path (or requested workspace contains client workspace)
    const containing = candidates
      .filter((s) =>
        s.workspaces.some((w) => {
          const nw = normalizeCompare(w);
          return isNormalizedInside(normTarget, nw) || isNormalizedInside(nw, normTarget);
        }),
      )
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
    return containing[0] ?? null;
  }

  private async callSessionRpc(
    session: IdeClientSession,
    method: string,
    params: Record<string, unknown>,
    timeoutMs = this.rpcTimeoutMs,
    options?: {
      signal?: AbortSignal;
      onCancel?: (rpcId: string) => void;
      cancelSettleMs?: number;
    },
  ): Promise<unknown> {
    const id = `rpc-${++this.rpcSeq}-${randomUUID().slice(0, 8)}`;
    const signal = options?.signal;
    if (signal?.aborted) {
      throw new Error(`IDE RPC "${method}" cancelled.`);
    }
    return new Promise<unknown>((resolveRpc, rejectRpc) => {
      let cancelSettleTimer: NodeJS.Timeout | undefined;
      let cancelSent = false;

      const cleanup = (): void => {
        clearTimeout(timer);
        if (cancelSettleTimer) clearTimeout(cancelSettleTimer);
        signal?.removeEventListener("abort", onAbort);
      };

      const finishResolve = (value: unknown): void => {
        cleanup();
        resolveRpc(value);
      };

      const finishReject = (err: Error): void => {
        cleanup();
        rejectRpc(err);
      };

      const sendCancelOnce = (): void => {
        if (cancelSent) return;
        cancelSent = true;
        try {
          options?.onCancel?.(id);
        } catch {
          // ignore cancel notification transport errors
        }
      };

      const onAbort = (): void => {
        sendCancelOnce();
        const settleMs = options?.cancelSettleMs ?? CANCEL_RPC_SETTLE_MS;
        if (settleMs <= 0) {
          session.pendingRpc.delete(id);
          finishReject(new Error(`IDE RPC "${method}" cancelled.`));
          return;
        }
        if (!cancelSettleTimer) {
          cancelSettleTimer = setTimeout(() => {
            session.pendingRpc.delete(id);
            finishReject(new Error(`IDE RPC "${method}" cancelled.`));
          }, settleMs);
          cancelSettleTimer.unref();
        }
      };

      const timer = setTimeout(() => {
        sendCancelOnce();
        session.pendingRpc.delete(id);
        finishReject(new Error(`IDE RPC "${method}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref();

      signal?.addEventListener("abort", onAbort, { once: true });

      session.pendingRpc.set(id, { resolve: finishResolve, reject: finishReject, timer });
      try {
        session.sendJson({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        session.pendingRpc.delete(id);
        finishReject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async getDiagnostics(query: IdeDiagnosticsQuery = {}): Promise<IdeDiagnosticsResponse> {
    let canonWorkspace: string | undefined;
    if (typeof query.workspace === "string" && query.workspace.trim()) {
      const rawWs = query.workspace.trim();
      const resolvedWs = isVscodeRemoteUri(rawWs) ? this.mapRemoteUriForServer(rawWs) : rawWs;
      if (!resolvedWs) {
        throw new Error("Refused unmapped or unsafe remote workspace URI.");
      }
      canonWorkspace = canonicalizeWorkspaceDir(resolvedWs);
      this.assertWorkspaceAllowed(canonWorkspace);
    }

    let targetFileCanon: string | undefined;
    if (typeof query.file === "string" && query.file.trim()) {
      const rawFileInput = query.file.trim();
      const rawFile = isVscodeRemoteUri(rawFileInput)
        ? this.mapRemoteUriForServer(rawFileInput)
        : rawFileInput;
      if (!rawFile) {
        throw new Error("Refused unmapped or unsafe remote file URI.");
      }
      if (canonWorkspace) {
        if (!isPathInsideWorkspace(rawFile, canonWorkspace)) {
          throw new Error("Refused diagnostic inspection outside the workspace.");
        }
        const absFile = isAbsolute(decodeFileUriInput(rawFile))
          ? decodeFileUriInput(rawFile)
          : join(canonWorkspace, decodeFileUriInput(rawFile));
        const res = resolveCanonicalPathSync(resolve(absFile));
        if (res.loop) throw new Error("Refused diagnostic path with symlink loop.");
        targetFileCanon = res.path;
      } else {
        const decoded = decodeFileUriInput(rawFile);
        const res = resolveCanonicalPathSync(resolve(decoded));
        if (res.loop) throw new Error("Refused diagnostic path with symlink loop.");
        targetFileCanon = res.path;
      }
    }

    const session = this.selectSession(canonWorkspace, "diagnostics") ?? this.selectSession(canonWorkspace);
    if (!session) {
      return {
        ok: false,
        diagnostics: [],
        total: 0,
        errors: 0,
        warnings: 0,
        info: 0,
        hints: 0,
        source: "none",
        reason: canonWorkspace
          ? `No connected IDE session has workspace "${canonWorkspace}" open.`
          : "No IDE extension is currently connected to Astra's IDE Bridge.",
      };
    }

    const permittedRoots = this.getAllowedWorkspaces();
    const allowedRoots = canonWorkspace
      ? [canonWorkspace]
      : session.workspaces.filter((ws) =>
          permittedRoots.some((root) => isPathInsideWorkspace(ws, root)),
        );
    if (allowedRoots.length === 0) {
      return {
        ok: false,
        diagnostics: [],
        total: 0,
        errors: 0,
        warnings: 0,
        info: 0,
        hints: 0,
        source: "ide",
        clientId: session.clientId,
        reason: "Refused unscoped diagnostic inspection because the connected IDE has no approved open workspaces.",
      };
    }
    const isAllowedFile = (filePath: string): boolean =>
      allowedRoots.some((root) => isPathInsideWorkspace(filePath, root));
    if (targetFileCanon && !isAllowedFile(targetFileCanon)) {
      throw new Error("Refused diagnostic inspection outside the workspace.");
    }

    let rawList: unknown[] = [];
    if (session.capabilities.has("diagnostics")) {
      try {
        const rpcRes = (await this.callSessionRpc(session, "ide/getDiagnostics", {
          ...(canonWorkspace ? { workspace: canonWorkspace } : {}),
          ...(targetFileCanon ? { file: targetFileCanon } : {}),
          ...(query.severity ? { severity: query.severity } : {}),
        })) as Record<string, unknown> | null;
        if (rpcRes && Array.isArray(rpcRes["diagnostics"])) {
          rawList = rpcRes["diagnostics"];
        }
      } catch {
        rawList = [...session.diagnosticsByFile.values()].flat();
      }
    } else {
      rawList = [...session.diagnosticsByFile.values()].flat();
    }

    let items = rawList
      .map((item) => normalizeDiagnostic(item, (uri) => this.mapRemoteUriForServer(uri)))
      .filter((d): d is IdeDiagnostic => d !== null)
      .filter((d) => isAllowedFile(d.file));
    if (targetFileCanon) {
      const targetNorm = normalizeCompare(targetFileCanon);
      items = items.filter((d) => {
        const c = resolveCanonicalPathSync(resolve(d.file));
        return !c.loop && isNormalizedInside(normalizeCompare(c.path), targetNorm);
      });
    }
    if (query.severity) {
      items = items.filter((d) => d.severity === query.severity);
    }

    const errors = items.filter((d) => d.severity === "error").length;
    const warnings = items.filter((d) => d.severity === "warning").length;
    const info = items.filter((d) => d.severity === "info").length;
    const hints = items.filter((d) => d.severity === "hint").length;

    return {
      ok: true,
      diagnostics: items.slice(0, 200),
      total: items.length,
      errors,
      warnings,
      info,
      hints,
      source: "ide",
      clientId: session.clientId,
    };
  }

  async getCursorContext(query: IdeCursorQuery = {}): Promise<IdeCursorResponse> {
    let canonWorkspace: string | undefined;
    if (typeof query.workspace === "string" && query.workspace.trim()) {
      const rawWs = query.workspace.trim();
      const resolvedWs = isVscodeRemoteUri(rawWs) ? this.mapRemoteUriForServer(rawWs) : rawWs;
      if (!resolvedWs) {
        throw new Error("Refused unmapped or unsafe remote workspace URI.");
      }
      canonWorkspace = canonicalizeWorkspaceDir(resolvedWs);
      this.assertWorkspaceAllowed(canonWorkspace);
    }

    const session =
      this.selectSession(canonWorkspace, "cursorContext") ?? this.selectSession(canonWorkspace);
    if (!session) {
      return {
        ok: false,
        cursor: null,
        source: "none",
        reason: canonWorkspace
          ? `No connected IDE session has workspace "${canonWorkspace}" open.`
          : "No IDE extension is currently connected to Astra's IDE Bridge.",
      };
    }

    const permittedRoots = this.getAllowedWorkspaces();
    const allowedRoots = canonWorkspace
      ? [canonWorkspace]
      : session.workspaces.filter((ws) =>
          permittedRoots.some((root) => isPathInsideWorkspace(ws, root)),
        );
    if (allowedRoots.length === 0) {
      return {
        ok: false,
        cursor: null,
        source: "ide",
        clientId: session.clientId,
        reason: "Refused unscoped cursor context because the connected IDE has no approved open workspaces.",
      };
    }
    const isAllowedFile = (filePath: string): boolean =>
      allowedRoots.some((root) => isPathInsideWorkspace(filePath, root));

    let cursor: IdeCursorContext | null;
    if (session.capabilities.has("cursorContext")) {
      try {
        const rpcRes = (await this.callSessionRpc(session, "ide/getCursorContext", {
          ...(canonWorkspace ? { workspace: canonWorkspace } : {}),
          includeHover: query.includeHover ?? true,
          includeDefinitions: query.includeDefinitions ?? true,
        })) as Record<string, unknown> | null;
        cursor = normalizeCursorContext(rpcRes?.["cursor"] ?? null, (uri) =>
          this.mapRemoteUriForServer(uri),
        );
      } catch {
        cursor = session.lastCursor;
      }
    } else {
      cursor = session.lastCursor;
    }

    if (!cursor) {
      return {
        ok: true,
        cursor: null,
        source: "ide",
        clientId: session.clientId,
        reason: "No active text editor is open in the connected IDE.",
      };
    }

    if (!isAllowedFile(cursor.file)) {
      return {
        ok: false,
        cursor: null,
        source: "ide",
        clientId: session.clientId,
        reason: "Refused cursor context because the active editor file is outside the approved workspace.",
      };
    }

    if (cursor.definitions) {
      cursor = {
        ...cursor,
        definitions: cursor.definitions.filter((d) => isAllowedFile(d.file)),
      };
    }

    return {
      ok: true,
      cursor,
      source: "ide",
      clientId: session.clientId,
    };
  }

  /**
   * The file half of `openLocation`: the canonical regular file `file` names, inside the allowed
   * roots or one of `extraRoots` (approved build roots). The extra roots count for this check
   * only, never through `getAllowedWorkspaces()`. Every lookup of a local path goes through
   * fs.promises; a `vscode-remote://` name is still mapped through his remote map as before.
   */
  async checkOpenFile(
    file: string,
    extraRoots: readonly string[] = [],
  ): Promise<OpenCheck<{ file: string }>> {
    const checked = await this.openFileHalf({ file }, extraRoots);
    return checked.ok ? { ok: true, file: checked.file } : checked;
  }

  /**
   * The session half of `openLocation`: the connected IDE that would open `file` (canonical, as
   * `checkOpenFile` gives it) and advertises openLocation. It never asks whether the file exists
   * or what it is; today's rule, which comes first and unchanged, still resolves the paths it
   * compares as it always has. Only for a file under one of `extraRoots` may the build-root pick
   * (G30) name a session where today's rule finds none holding the file. `extraRoots` are
   * compared as given, with no lookup, so pass them canonical.
   */
  openSessionFor(
    file: string,
    extraRoots: readonly string[] = [],
  ): OpenCheck<{ clientId: string; ide: string }> {
    if (typeof file !== "string" || !isAbsolute(file)) {
      return { ok: false, refused: true, reason: "Refused invalid file path." };
    }
    const picked = this.openSessionHalf(file, extraRoots);
    return picked.ok
      ? { ok: true, clientId: picked.session.clientId, ide: picked.session.ide }
      : { ok: false, refused: picked.refused, reason: picked.reason };
  }

  async openLocation(
    query: IdeOpenLocationQuery,
    extraRoots: readonly string[] = [],
  ): Promise<IdeOpenLocationResponse> {
    const checked = await this.openFileHalf(query, extraRoots);
    if (!checked.ok) {
      if (checked.refused) throw new Error(checked.reason);
      return { ok: false, source: "none", reason: checked.reason };
    }
    const { file: targetFileCanon, workspace: canonWorkspace } = checked;

    const line =
      typeof query.line === "number" && Number.isFinite(query.line)
        ? Math.max(1, Math.round(query.line))
        : 1;
    const column =
      typeof query.column === "number" && Number.isFinite(query.column)
        ? Math.max(1, Math.round(query.column))
        : 1;

    const picked = this.openSessionHalf(targetFileCanon, extraRoots, canonWorkspace);
    if (!picked.ok) {
      if (picked.refused) throw new Error(picked.reason);
      return {
        ok: false,
        source: picked.source,
        ...(picked.clientId !== undefined ? { clientId: picked.clientId } : {}),
        reason: picked.reason,
      };
    }
    const { session, replyBounds } = picked;

    // A build-root pick (G30) sends only the file and its place: never a workspace.
    const rpcRes = (await this.callSessionRpc(session, "ide/openLocation", {
      ...(canonWorkspace && "workspaces" in replyBounds ? { workspace: canonWorkspace } : {}),
      file: targetFileCanon,
      line,
      column,
      preserveFocus: query.preserveFocus === true,
      preview: query.preview === true,
    })) as Record<string, unknown> | null;

    if (!rpcRes || rpcRes["ok"] !== true) {
      return {
        ok: false,
        source: "ide",
        clientId: session.clientId,
        reason:
          typeof rpcRes?.["reason"] === "string"
            ? withoutSecrets(rpcRes["reason"]).slice(0, 400)
            : "IDE extension refused or failed to open the location.",
      };
    }

    const openedFileInput = typeof rpcRes["file"] === "string" ? rpcRes["file"] : targetFileCanon;
    const openedFileRaw = isVscodeRemoteUri(openedFileInput)
      ? this.mapRemoteUriForServer(openedFileInput)
      : openedFileInput;
    if (!openedFileRaw || !replyStaysInside(openedFileRaw, replyBounds)) {
      throw new Error("Refused IDE response referencing a file outside the approved workspace.");
    }

    const openedLine =
      typeof rpcRes["line"] === "number" && Number.isFinite(rpcRes["line"])
        ? Math.max(1, Math.round(rpcRes["line"]))
        : line;
    const openedColumn =
      typeof rpcRes["column"] === "number" && Number.isFinite(rpcRes["column"])
        ? Math.max(1, Math.round(rpcRes["column"]))
        : column;

    return {
      ok: true,
      file: openedFileRaw,
      line: openedLine,
      column: openedColumn,
      source: "ide",
      clientId: session.clientId,
    };
  }

  /**
   * The file half, in the order `openLocation` has always checked: the path, a query's workspace
   * (kept on its sync checks; `checkOpenFile` never names one), the canonical path, the roots,
   * then the regular file. A no it used to throw is `refused: true`, with the same words.
   */
  private async openFileHalf(
    query: { file: unknown; workspace?: string | undefined },
    extraRoots: readonly string[],
  ): Promise<OpenFileHalf> {
    const refuse = (reason: string): OpenFileHalf => ({ ok: false, refused: true, reason });
    if (typeof query.file !== "string") {
      return refuse("Refused invalid file path.");
    }
    if (query.file.includes("\0") || hasControlChars(query.file)) {
      return refuse("Refused invalid or unsafe file path.");
    }
    const rawFile = query.file.trim();
    if (!rawFile || rawFile.length > MAX_DIAGNOSTIC_FILE_PATH_CHARS) {
      return refuse("Refused invalid or unsafe file path.");
    }

    let canonWorkspace: string | undefined;
    if (typeof query.workspace === "string" && query.workspace.trim()) {
      const rawWs = query.workspace.trim();
      const resolvedWs = isVscodeRemoteUri(rawWs) ? this.mapRemoteUriForServer(rawWs) : rawWs;
      if (!resolvedWs) {
        return refuse("Refused unmapped or unsafe remote workspace URI.");
      }
      try {
        canonWorkspace = canonicalizeWorkspaceDir(resolvedWs);
        this.assertWorkspaceAllowed(canonWorkspace);
      } catch (err) {
        return refuse(err instanceof Error ? err.message : String(err));
      }
    }

    const mappedRemoteFile = isVscodeRemoteUri(rawFile)
      ? this.mapRemoteUriForServer(rawFile)
      : rawFile;
    if (!mappedRemoteFile) {
      return refuse("Refused unmapped or unsafe remote file URI.");
    }
    if (canonWorkspace && !isPathInsideWorkspace(mappedRemoteFile, canonWorkspace)) {
      return refuse("Refused opening file outside the workspace.");
    }

    const decodedFile = decodeFileUriInput(mappedRemoteFile).trim();
    if (!decodedFile || decodedFile.includes("\0") || hasControlChars(decodedFile)) {
      return refuse("Refused invalid or unsafe file path.");
    }
    if (!isAbsolute(decodedFile) && !canonWorkspace) {
      return refuse("Refused relative file path without an approved workspace.");
    }

    const absFile = isAbsolute(decodedFile)
      ? decodedFile
      : join(canonWorkspace ?? "", decodedFile);
    const canonRes = await resolveCanonicalPath(resolve(absFile));
    if (canonRes.loop) {
      return refuse("Refused file path with symlink loop.");
    }
    const targetFileCanon = canonRes.path;

    // Enforce global workspace containment BEFORE any filesystem existence checks.
    const [allowedRoots, buildRoots] = await Promise.all([
      this.allowedWorkspacesAsync(),
      canonicalFoldersAsync(extraRoots),
    ]);
    const permittedRoots = [...allowedRoots, ...buildRoots];
    if (permittedRoots.length === 0) {
      return refuse(
        "Refused workspace request: no approved or connected IDE workspace is configured.",
      );
    }
    if (!permittedRoots.some((root) => isInsideCanonical(targetFileCanon, root))) {
      return refuse("Refused opening file outside the approved workspace.");
    }
    if (canonWorkspace && !isPathInsideWorkspace(targetFileCanon, canonWorkspace)) {
      return refuse("Refused opening file outside the workspace.");
    }

    let st;
    try {
      st = await stat(targetFileCanon);
    } catch {
      return {
        ok: false,
        refused: false,
        reason: `File does not exist inside the approved workspace: "${targetFileCanon}".`,
      };
    }
    if (!st.isFile()) {
      return refuse("Refused opening a path that is not a regular file.");
    }
    return { ok: true, file: targetFileCanon, workspace: canonWorkspace };
  }

  /**
   * The session half: today's rule first, unchanged (the session the query's workspace or the
   * file's folder picks, holding the file in its permission workspaces). Only where no such
   * session holds the file may the build-root pick (G30) name one; with none, today's no stands.
   */
  private openSessionHalf(
    file: string,
    extraRoots: readonly string[],
    canonWorkspace?: string,
  ): OpenSessionHalf {
    const cannotOpen = (session: IdeClientSession): OpenSessionHalf => ({
      ok: false,
      refused: false,
      source: "ide",
      clientId: session.clientId,
      reason: "Connected IDE extension does not advertise the openLocation capability.",
    });

    const sessionHint = canonWorkspace ?? dirname(file);
    const session =
      this.selectSession(sessionHint, "openLocation") ?? this.selectSession(sessionHint);
    let todaysNo: OpenSessionHalf;
    if (!session) {
      todaysNo = {
        ok: false,
        refused: false,
        source: "none",
        reason: canonWorkspace
          ? `No connected IDE session has workspace "${canonWorkspace}" open.`
          : "No IDE extension is currently connected to Astra's IDE Bridge.",
      };
    } else {
      const permittedRoots = this.getAllowedWorkspaces();
      const sessionAllowedRoots = session.workspaces.filter((ws) =>
        permittedRoots.some((root) => isPathInsideWorkspace(ws, root)),
      );
      if (sessionAllowedRoots.some((ws) => isPathInsideWorkspace(file, ws))) {
        return session.capabilities.has("openLocation")
          ? { ok: true, session, replyBounds: { workspaces: sessionAllowedRoots } }
          : cannotOpen(session);
      }
      todaysNo = {
        ok: false,
        refused: true,
        reason: "Refused opening file outside the connected IDE's approved open workspaces.",
      };
    }

    const pick = this.buildRootSessionFor(file, extraRoots);
    if (!pick) return todaysNo;
    return pick.session.capabilities.has("openLocation")
      ? {
          ok: true,
          session: pick.session,
          replyBounds: { buildRoots: pick.buildRoots, folders: pick.folders },
        }
      : cannotOpen(pick.session);
  }

  /**
   * G30: which session opens a file that an approved build root (one of `extraRoots`) already
   * permits. The permission is that root plus the file half's disk check; a session's presence
   * folders only pick the window. A session qualifies when one of its local presence folders
   * holds the file: a folder inside the file's folder does not count, nor does one named through
   * a remote URI. The order is total, never "first to say hello": a session advertising
   * openLocation first, then the longest folder, then the latest heard, then the lowest sessionId.
   *
   * Every bridge session is authenticated by the bearer token in the user-only state file; there
   * is no separate pairing state, so a session picked here is trusted no further than that.
   */
  private buildRootSessionFor(
    file: string,
    extraRoots: readonly string[],
  ): { session: IdeClientSession; buildRoots: string[]; folders: string[] } | null {
    const fileNorm = normalizeCompare(resolve(file));
    const buildRoots = extraRoots.filter(
      (root) => isAbsolute(root) && isNormalizedInside(fileNorm, normalizeCompare(resolve(root))),
    );
    if (buildRoots.length === 0) return null;
    const ranked = [...this.sessions.values()]
      .map((session) => ({
        session,
        longest: Math.max(
          -1,
          ...session.localPresenceWorkspaces
            .map((folder) => normalizeCompare(folder))
            .filter((folder) => isNormalizedInside(fileNorm, folder))
            .map((folder) => folder.length),
        ),
      }))
      .filter(({ longest }) => longest >= 0)
      .sort(
        (a, b) =>
          Number(b.session.capabilities.has("openLocation")) -
            Number(a.session.capabilities.has("openLocation")) ||
          b.longest - a.longest ||
          b.session.lastSeenAt.localeCompare(a.session.lastSeenAt) ||
          Number(a.session.sessionId > b.session.sessionId) -
            Number(a.session.sessionId < b.session.sessionId),
      );
    const top = ranked[0];
    return top
      ? { session: top.session, buildRoots, folders: [...top.session.localPresenceWorkspaces] }
      : null;
  }

  async runTests(query: IdeRunTestsQuery): Promise<IdeTestRunResult> {
    const canonWorkspace = canonicalizeWorkspaceDir(query.workspace);
    this.assertWorkspaceAllowed(canonWorkspace);
    // Validate command / target / filter upfront before dispatching anywhere
    if (typeof query.command === "string" && hasControlChars(query.command)) {
      throw new Error("Refused disallowed test runner command with control characters.");
    }
    const rawCommand = typeof query.command === "string" ? query.command.trim() : "";
    const isGoCommand = rawCommand === "go test" || rawCommand.startsWith("go test ");
    const safeTarget =
      typeof query.target === "string" && (query.target.trim() || hasControlChars(query.target))
        ? sanitizeWorkspaceTestTarget(query.target, canonWorkspace, {
            ...(isGoCommand || (!rawCommand && existsSync(join(canonWorkspace, "go.mod")))
              ? { allowGoEllipsis: true }
              : {}),
          })
        : undefined;
    const resolvedPreview = resolveSafeTestInvocation(canonWorkspace, {
      ...(query.command !== undefined ? { command: query.command } : {}),
      ...(safeTarget !== undefined ? { target: safeTarget } : {}),
      ...(query.filter !== undefined ? { filter: query.filter } : {}),
    });

    if (this.activeTestRun !== null) {
      throw new IdeTestRunConflictError("A test run is already in progress.");
    }

    const timeoutMs = Math.max(
      MIN_TEST_TIMEOUT_MS,
      Math.min(MAX_TEST_TIMEOUT_MS, Math.round(query.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS)),
    );

    const runId = `run-${randomUUID()}`;
    const runController = new AbortController();
    const forwardCallerAbort = (): void => {
      runController.abort(query.signal?.reason ?? new Error("Test run cancelled."));
    };
    if (query.signal) {
      if (query.signal.aborted) {
        forwardCallerAbort();
      } else {
        query.signal.addEventListener("abort", forwardCallerAbort, { once: true });
      }
    }

    this.activeTestRun = { runId, controller: runController };

    try {
      if (runController.signal.aborted) {
        return {
          ok: false,
          runner: resolvedPreview?.runner ?? "none",
          exitCode: -1,
          passed: 0,
          failed: 0,
          skipped: 0,
          durationMs: 0,
          failures: [],
          output: "",
          summary: `${resolvedPreview?.runner ?? "tests"}: cancelled`,
          via: "direct",
          cancelled: true,
          ...(resolvedPreview?.displayCommand ? { command: resolvedPreview.displayCommand } : {}),
        };
      }

      const session = this.selectSession(canonWorkspace, "runTests");
      if (session) {
        try {
          const rpcTimeoutMs = Math.min(27_000, timeoutMs + 2_000);
          const rpcRes = (await this.callSessionRpc(
            session,
            "ide/runTests",
            {
              runId,
              workspace: canonWorkspace,
              ...(safeTarget ? { target: safeTarget } : {}),
              ...(query.filter ? { filter: query.filter } : {}),
              ...(query.command ? { command: query.command } : {}),
              timeoutMs,
            },
            rpcTimeoutMs,
            {
              signal: runController.signal,
              onCancel: (rpcId) => {
                session.sendJson({
                  jsonrpc: "2.0",
                  method: "ide/cancelRunTests",
                  params: { runId, requestId: rpcId },
                });
              },
            },
          )) as Record<string, unknown> | null;

          if (rpcRes && rpcRes["delegateToDirect"] !== true) {
            const exitCode = typeof rpcRes["exitCode"] === "number" ? rpcRes["exitCode"] : -1;
            const passed = Math.max(0, Math.round(Number(rpcRes["passed"] ?? 0)));
            const failed = Math.max(0, Math.round(Number(rpcRes["failed"] ?? 0)));
            const skipped = Math.max(0, Math.round(Number(rpcRes["skipped"] ?? 0)));
            const durationMs = Math.max(0, Math.round(Number(rpcRes["durationMs"] ?? 0)));
            const runner = typeof rpcRes["runner"] === "string" ? rpcRes["runner"] : "ide";
            const output =
              typeof rpcRes["output"] === "string"
                ? withoutSecrets(rpcRes["output"]).slice(0, MAX_TEST_OUTPUT_CHARS)
                : "";
            const summary =
              typeof rpcRes["summary"] === "string"
                ? withoutSecrets(rpcRes["summary"]).slice(0, 1000)
                : `${runner}: ${passed} passed, ${failed} failed, ${skipped} skipped (exit ${exitCode})`;
            const rawFailures = Array.isArray(rpcRes["failures"]) ? rpcRes["failures"] : [];
            const failures: IdeTestFailure[] = rawFailures
              .map((f): IdeTestFailure | null => {
                if (!f || typeof f !== "object") return null;
                const rec = f as Record<string, unknown>;
                const name = typeof rec["name"] === "string" ? rec["name"] : "test";
                const message = typeof rec["message"] === "string" ? withoutSecrets(rec["message"]) : "";
                const file =
                  typeof rec["file"] === "string" && isPathInsideWorkspace(rec["file"], canonWorkspace)
                    ? rec["file"]
                    : undefined;
                return {
                  name: name.slice(0, 300),
                  ...(file ? { file } : {}),
                  ...(typeof rec["line"] === "number" ? { line: Math.max(1, Math.round(rec["line"])) } : {}),
                  message: message.slice(0, 1000),
                };
              })
              .filter((f): f is IdeTestFailure => f !== null)
              .slice(0, 50);

            const cancelled = rpcRes["cancelled"] === true || runController.signal.aborted;
            const ok = !cancelled && Boolean(rpcRes["ok"]) && exitCode === 0 && failed === 0;
            return {
              ok,
              runner,
              exitCode,
              passed,
              failed,
              skipped,
              durationMs,
              failures,
              output,
              summary,
              via: "ide",
              ...(rpcRes["timedOut"] === true ? { timedOut: true } : {}),
              ...(cancelled ? { cancelled: true } : {}),
              ...(typeof rpcRes["command"] === "string" ? { command: rpcRes["command"] } : {}),
            };
          }
        } catch (err) {
          if (runController.signal.aborted) {
            return {
              ok: false,
              runner: resolvedPreview?.runner ?? "ide",
              exitCode: -1,
              passed: 0,
              failed: 0,
              skipped: 0,
              durationMs: 0,
              failures: [],
              output: "",
              summary: `${resolvedPreview?.runner ?? "ide"}: cancelled`,
              via: "ide",
              cancelled: true,
              ...(resolvedPreview?.displayCommand ? { command: resolvedPreview.displayCommand } : {}),
            };
          }
          const msg = err instanceof Error ? err.message : String(err);
          if (/already in progress/i.test(msg)) {
            throw new IdeTestRunConflictError("A test run is already in progress.", { cause: err });
          }
          // If IDE dropped mid-request before returning, fall through to direct runner only when session is gone
          if (this.sessions.has(session.sessionId)) {
            throw new Error("Connected IDE extension failed while executing tests.", {
              cause: err,
            });
          }
        }
      }

      return await runDirectWorkspaceTests({
        ...query,
        workspace: canonWorkspace,
        timeoutMs,
        signal: runController.signal,
      });
    } finally {
      query.signal?.removeEventListener("abort", forwardCallerAbort);
      if (this.activeTestRun?.runId === runId) {
        this.activeTestRun = null;
      }
    }
  }
  private transportHost(): IdeBridgeTransportHost {
    return {
      boundPort: this.boundPort,
      token: this.token,
      maxSessions: this.maxSessions,
      maxDiagnosticFilesPerSession: this.maxDiagnosticFilesPerSession,
      maxDiagnosticsPerFile: this.maxDiagnosticsPerFile,
      maxTotalDiagnosticsPerSession: this.maxTotalDiagnosticsPerSession,
      allowConnectedIdeWorkspaces: this.allowConnectedIdeWorkspaces,
      sessions: this.sessions,
      getConfiguredAllowedWorkspaces: () => this.getConfiguredAllowedWorkspaces(),
      getRemoteWorkspaceMap: () => this.getRemoteWorkspaceMap(),
      mapRemoteUriForServer: (rawUri) => this.mapRemoteUriForServer(rawUri),
      listClients: () => this.listClients(),
      listWorkspaces: () => this.listWorkspaces(),
      getDiagnostics: (query) => this.getDiagnostics(query),
      getCursorContext: (query) => this.getCursorContext(query),
      openLocation: (query) => this.openLocation(query),
      runTests: (query) => this.runTests(query),
      emitDiagnosticsSnapshot: () => this.emitDiagnosticsSnapshot(),
      emitClientsChanged: () => this.emitClientsChanged(),
    };
  }
}


export interface AutoStartIdeBridgeOptions extends IdeBridgeServerOptions {
  /**
   * Optional hook invoked immediately with the live `ConfigRedactionSource`-compatible
   * `{ ideBridge: { token, bearerToken, endpoint } }` payload so `supportBundle.ts` always
   * scrubs the ephemeral bearer token.
   */
  registerRedaction?: (source: IdeBridgeRedactionConfig) => void;
}

export type AutoStartIdeBridgeResult =
  | {
      ok: true;
      server: IdeBridgeServer;
      state: IdeBridgeState;
      redaction: IdeBridgeRedactionConfig;
      discoveryWritten: boolean;
      discoveryWarning?: string;
    }
  | {
      ok: false;
      server: null;
      state: null;
      redaction: null;
      discoveryWritten: false;
      error: string;
    };

/**
 * Auto-starts `IdeBridgeServer` on loopback (`127.0.0.1`) with a per-session CSPRNG bearer token,
 * strict `Host`/`Origin` anti-CSRF/DNS-rebinding validation, zero-friction `0o600` durable
 * discovery state pointer for VS Code, and automatic `supportBundle.ts` redaction registration.
 * Never throws on startup failure; fails closed cleanly so daemon boot stays healthy.
 */
export async function autoStartIdeBridge(
  options: AutoStartIdeBridgeOptions = {},
): Promise<AutoStartIdeBridgeResult> {
  const { registerRedaction, onTokenReady, ...serverOptions } = options;
  const requestedStateFile =
    serverOptions.stateFilePath === undefined
      ? defaultIdeBridgeStatePath()
      : serverOptions.stateFilePath;

  const notifyToken = (event: IdeBridgeTokenReadyEvent): void => {
    registerRedaction?.(event.redaction);
    onTokenReady?.(event);
  };

  const primary = new IdeBridgeServer({
    port: 0,
    ...serverOptions,
    stateFilePath: requestedStateFile,
    onTokenReady: notifyToken,
  });

  try {
    const state = await primary.start();
    const redaction = primary.getRedactionConfig();
    return {
      ok: true,
      server: primary,
      state,
      redaction,
      discoveryWritten: requestedStateFile !== null,
    };
  } catch (err) {
    await primary.stop().catch(() => undefined);
    const primaryReason = err instanceof Error ? err.message : String(err);
    // If writing the ephemeral discovery pointer failed (e.g. unsafe/read-only path), retry
    // strictly in-memory with `stateFilePath: null` so loopback in-process queries still work.
    if (requestedStateFile !== null && /discovery|EACCES|EPERM|EROFS|symlink/i.test(primaryReason)) {
      const memOnly = new IdeBridgeServer({
        port: 0,
        ...serverOptions,
        stateFilePath: null,
        onTokenReady: notifyToken,
      });
      try {
        const state = await memOnly.start();
        const redaction = memOnly.getRedactionConfig();
        return {
          ok: true,
          server: memOnly,
          state,
          redaction,
          discoveryWritten: false,
          discoveryWarning: withoutSecrets(primaryReason),
        };
      } catch (fallbackErr) {
        await memOnly.stop().catch(() => undefined);
        return {
          ok: false,
          server: null,
          state: null,
          redaction: null,
          discoveryWritten: false,
          error: withoutSecrets(
            fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
          ),
        };
      }
    }
    return {
      ok: false,
      server: null,
      state: null,
      redaction: null,
      discoveryWritten: false,
      error: withoutSecrets(primaryReason),
    };
  }
}
