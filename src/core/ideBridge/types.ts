import type { Socket } from "node:net";

export type IdeDiagnosticSeverity = "error" | "warning" | "info" | "hint";

export interface IdeDiagnostic {
  file: string;
  uri?: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  severity: IdeDiagnosticSeverity;
  message: string;
  source?: string;
  code?: string | number;
}

export interface IdeRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

export interface IdeSymbolInfo {
  name: string;
  kind: string;
  detail?: string;
  containerName?: string;
  range: IdeRange;
  selectionRange?: IdeRange;
}

export interface IdeLocation {
  file: string;
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
}

export interface IdeCursorContext {
  file: string;
  uri?: string;
  languageId: string;
  line: number;
  column: number;
  lineText: string;
  selection: string;
  word?: string;
  symbol: IdeSymbolInfo | null;
  enclosingSymbol?: IdeSymbolInfo | null;
  hover?: string[];
  definitions?: IdeLocation[];
  active?: boolean;
  /** Where the selection sits, 1-based. Empty selection = start equals end. Optional: old clients omit it. */
  selectionRange?: IdeRange;
  /** The IDE's document version at this moment. Optional. */
  documentVersion?: number;
  /** True when the document has edits not yet saved. Optional. */
  dirty?: boolean;
}

export interface IdeTestFailure {
  name: string;
  file?: string;
  line?: number;
  message: string;
}

export interface IdeTestRunResult {
  ok: boolean;
  runner: string;
  exitCode: number;
  passed: number;
  failed: number;
  skipped: number;
  durationMs: number;
  failures: IdeTestFailure[];
  output: string;
  summary: string;
  via: "ide" | "direct";
  timedOut?: boolean;
  cancelled?: boolean;
  command?: string;
}

export interface IdeBridgeState {
  port: number;
  token: string;
  pid: number;
  protocolVersion: number;
  host: "127.0.0.1";
  startedAt: string;
}

export interface IdeConnectedClientView {
  sessionId: string;
  clientId: string;
  ide: string;
  ideVersion?: string;
  extensionVersion?: string;
  protocolVersion: number;
  workspaces: string[];
  capabilities: string[];
  connectedAt: string;
  lastSeenAt: string;
}

/** What her presence may know of an IDE: its kind, its open folders, when it was last heard. */
export type IdePresenceClientView = Pick<
  IdeConnectedClientView,
  "ide" | "workspaces" | "lastSeenAt"
>;

export interface IdeDiagnosticsQuery {
  workspace?: string;
  file?: string;
  severity?: IdeDiagnosticSeverity;
}

export interface IdeDiagnosticsResponse {
  ok: boolean;
  diagnostics: IdeDiagnostic[];
  total: number;
  errors: number;
  warnings: number;
  info: number;
  hints: number;
  source: "ide" | "none";
  clientId?: string;
  reason?: string;
}

export interface IdeCursorQuery {
  workspace?: string;
  includeHover?: boolean;
  includeDefinitions?: boolean;
}

export interface IdeCursorResponse {
  ok: boolean;
  cursor: IdeCursorContext | null;
  source: "ide" | "none";
  clientId?: string;
  reason?: string;
}

export interface IdeOpenLocationQuery {
  workspace?: string;
  file: string;
  line: number;
  column?: number;
  preserveFocus?: boolean;
  preview?: boolean;
}

export interface IdeOpenLocationResponse {
  ok: boolean;
  file?: string;
  line?: number;
  column?: number;
  source: "ide" | "none";
  clientId?: string;
  reason?: string;
}

/**
 * One half of `openLocation`'s check: a yes with what it found, or a no. `refused: true` is a no
 * that `openLocation` throws; `refused: false` one it answers with `ok: false`.
 */
export type OpenCheck<T> = ({ ok: true } & T) | { ok: false; refused: boolean; reason: string };

export interface IdeRunTestsQuery {
  workspace: string;
  target?: string;
  filter?: string;
  command?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface IdeBridgeRedactionConfig {
  ideBridge: {
    token: string;
    bearerToken: string;
    endpoint?: string;
  };
}

export interface IdeBridgeTokenReadyEvent {
  token: string;
  endpoint: string;
  port: number;
  stateFilePath: string | null;
  redaction: IdeBridgeRedactionConfig;
}

export interface RemoteWorkspaceMapping {
  /** Remote authority, e.g. `"ssh-remote+devbox"` or `"wsl+Ubuntu"`. */
  remoteAuthority: string;
  /** Absolute POSIX root path on the remote host/distro, e.g. `"/home/dev/project"`. */
  remoteRoot: string;
  /** Canonical local host directory mapped to `remoteRoot`, e.g. `"/mnt/devbox/project"`. */
  localRoot: string;
}

export interface IdeBridgeContextSnapshot {
  clients: IdeConnectedClientView[];
  workspaces: string[];
  cursor: IdeCursorContext | null;
  diagnostics: IdeDiagnostic[];
}

export interface IdeBridgeServerOptions {
  /** Port to listen on (0 = ephemeral loopback port). */
  port?: number;
  /** Override bearer token (defaults to 32 random bytes hex). */
  token?: string;
  /** Override discovery state file path (null disables writing a discovery file). */
  stateFilePath?: string | null;
  /** RPC timeout for diagnostics/cursor queries to connected IDE extensions. */
  rpcTimeoutMs?: number;
  /**
   * Explicitly approved workspace roots (static list or dynamic supplier).
   * Workspace-scoped queries must reside inside one of these roots. Whenever non-empty,
   * any workspace folder advertised by a connected IDE is strictly intersected with these roots.
   */
  allowedWorkspaces?: readonly string[] | (() => readonly string[]);
  /**
   * Opt-in Remote-SSH / WSL URI mappings (`vscode-remote://ssh-remote+<host>/...` and
   * `vscode-remote://wsl+<distro>/...` -> canonical local host paths).
   * Defaults to `[]` (fail-closed: all remote URIs are rejected unless explicitly mapped
   * AND strictly intersected with `allowedWorkspaces`).
   */
  remoteWorkspaceMap?:
    | readonly RemoteWorkspaceMapping[]
    | (() => readonly RemoteWorkspaceMapping[]);
  /**
   * Whether workspaces opened in actively connected IDE sessions are permitted when
   * `allowedWorkspaces` is empty. Defaults to `false` (fail closed). Even when `true`,
   * connected IDE workspaces can NEVER widen a non-empty `allowedWorkspaces` list.
   */
  allowConnectedIdeWorkspaces?: boolean;
  /** Maximum concurrent WebSocket IDE sessions (default 8). Excess upgrades receive HTTP 503. */
  maxSessions?: number;
  /** Maximum distinct files cached in `diagnosticsByFile` per session (default 500). */
  maxDiagnosticFilesPerSession?: number;
  /** Maximum diagnostics cached per file per session (default 200). */
  maxDiagnosticsPerFile?: number;
  /** Maximum total diagnostics cached across all files per session (default 5000). */
  maxTotalDiagnosticsPerSession?: number;
  /**
   * Optional callback invoked upon start with the active per-session bearer token and
   * `ConfigRedactionSource`-compatible `ideBridge` entry so `supportBundle.ts` always redacts it.
   */
  onTokenReady?: (event: IdeBridgeTokenReadyEvent) => void;
  /** Optional callback invoked when the server stops. */
  onStop?: () => void;
}

/** Canonical path result produced by top-down symlink resolution. */
export interface CanonicalPath {
  path: string;
  loop: boolean;
}

export interface ResolvedTestInvocation {
  runner: string;
  program: string;
  args: string[];
  displayCommand: string;
  jsonReporter?: "vitest" | "jest";
  /**
   * Extra per-child environment overrides injected strictly into the single spawned child
   * process (e.g. `ELECTRON_RUN_AS_NODE=1` ONLY when running under Electron without `node` on `PATH`).
   */
  envOverrides?: Readonly<Record<string, string>>;
}

export interface NodeTestRuntimeLookup {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  execPath?: string;
  isElectron?: boolean;
}

export interface IdeTestCommandPreview {
  ok: boolean;
  workspace: string;
  runner?: string;
  program?: string;
  args?: string[];
  argv?: string[];
  command: string;
  error?: string;
  hostExecutionNotice: string;
}

export interface ExtractedCodeRunTestsArgs {
  command?: string;
  target?: string;
  filter?: string;
  conflictError?: string;
}

export interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface IdeClientSession {
  sessionId: string;
  socket: Socket;
  clientId: string;
  ide: string;
  ideVersion?: string;
  extensionVersion?: string;
  protocolVersion: number;
  workspaces: string[];
  /**
   * Every folder the IDE says it has open, unfiltered by the allowed roots. Her presence reads it
   * (through `listPresenceClients()`) to pick the window she goes to, and `openLocation` reads it
   * (its local entries, below) only to choose which session opens a file that an approved build
   * root already permits (G30). That request carries only the file's path, line and column. These
   * folders grant nothing by themselves: never use them for a permission, a tool's workspace, a
   * context answer or a log line.
   */
  presenceWorkspaces: string[];
  /**
   * The entries of `presenceWorkspaces` the IDE named as local paths, not through a remote URI:
   * only these may pick the session for a build-root file (G30). A remote window never does.
   */
  localPresenceWorkspaces: string[];
  capabilities: Set<string>;
  connectedAt: string;
  lastSeenAt: string;
  diagnosticsByFile: Map<string, IdeDiagnostic[]>;
  lastCursor: IdeCursorContext | null;
  pendingRpc: Map<string, PendingRpc>;
  sendJson: (payload: Record<string, unknown>) => void;
  close: () => void;
}

/** The file half as `openLocation` uses it: also the canonical workspace its query named. */
export type OpenFileHalf = OpenCheck<{ file: string; workspace: string | undefined }>;

/**
 * Where an IDE's reply to `ide/openLocation` may point: inside one of the session's permission
 * workspaces, as always; or, on a build-root pick (G30), inside one of the build roots that
 * permit the file and inside one of that session's local presence folders.
 */
export type ReplyBounds =
  { workspaces: readonly string[] } | { buildRoots: readonly string[]; folders: readonly string[] };

/** The session half as `openLocation` uses it: the session and its reply bounds, or a no. */
export type OpenSessionHalf =
  | { ok: true; session: IdeClientSession; replyBounds: ReplyBounds }
  | { ok: false; refused: true; reason: string }
  | { ok: false; refused: false; source: "ide" | "none"; clientId?: string; reason: string };

/** Host contract delegated by `IdeBridgeServer` to `serverTransport.ts`. */
export interface IdeBridgeTransportHost {
  readonly boundPort: number;
  readonly token: string;
  readonly maxSessions: number;
  readonly maxDiagnosticFilesPerSession: number;
  readonly maxDiagnosticsPerFile: number;
  readonly maxTotalDiagnosticsPerSession: number;
  readonly allowConnectedIdeWorkspaces: boolean;
  readonly sessions: Map<string, IdeClientSession>;
  getConfiguredAllowedWorkspaces(): string[];
  getRemoteWorkspaceMap(): readonly RemoteWorkspaceMapping[];
  mapRemoteUriForServer(rawUri: string): string | undefined;
  listClients(): IdeConnectedClientView[];
  listWorkspaces(): string[];
  getDiagnostics(query: IdeDiagnosticsQuery): Promise<IdeDiagnosticsResponse>;
  getCursorContext(query: IdeCursorQuery): Promise<IdeCursorResponse>;
  openLocation(query: IdeOpenLocationQuery): Promise<IdeOpenLocationResponse>;
  runTests(query: IdeRunTestsQuery): Promise<IdeTestRunResult>;
  emitDiagnosticsSnapshot(): void;
  emitClientsChanged(): void;
}
