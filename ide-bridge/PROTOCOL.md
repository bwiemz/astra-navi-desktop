# Astra Navi IDE Bridge Protocol (v1)

This document specifies the authenticated loopback protocol spoken between **Astra Navi Desktop** (`src/core/ideBridge.ts`) and IDE extensions (VS Code in `ide-bridge/vscode/`, as well as future JetBrains / Neovim / Zed plugins).

## 1. Discovery & Authentication

Astra Navi Desktop binds an HTTP/1.1 + WebSocket server **strictly on `127.0.0.1`** (ephemeral or configured port) and atomically writes a discovery state file with mode `0600` (directory mode `0700`) **outside** Astra's sealed data directory:

1. `ASTRA_IDE_BRIDGE_STATE` environment variable override (when set)
2. Linux: `$XDG_RUNTIME_DIR/astra-navi/ide-bridge.json` (fallback: `$XDG_CACHE_HOME/astra-navi/ide-bridge.json` or `~/.cache/astra-navi/ide-bridge.json`)
3. macOS: `~/Library/Caches/astra-navi/ide-bridge.json`
4. Windows: `%LOCALAPPDATA%\astra-navi\ide-bridge.json`

### Discovery File Schema

```json
{
  "port": 41234,
  "token": "<64-char hex bearer secret>",
  "pid": 12345,
  "protocolVersion": 1,
  "host": "127.0.0.1",
  "startedAt": "2026-12-06T23:30:00.000Z"
}
```

### Security Rules (Mandatory)
- Every HTTP request and WebSocket upgrade MUST present `Authorization: Bearer <token>`.
- Tokens MUST NEVER be placed in URL query strings, log lines, or user-visible status messages.
- Server verifies tokens with constant-time comparison (`SHA-256` + `timingSafeEqual`).
- Server rejects non-loopback peers, browser `Origin` headers (anti-CSRF), and non-loopback `Host` headers (anti-DNS-rebinding).
- Every file/workspace path is canonicalized top-down resolving symlinks and rejecting loops or workspace escapes.
- Workspace allowlists fail closed (`allowConnectedIdeWorkspaces` defaults to `false`). Whenever `allowedWorkspaces` is configured, IDE-advertised workspaces in `ide/hello` and `ide/workspacesChanged` are strictly intersected against `allowedWorkspaces` so an IDE can never widen access to `/` or `$HOME`.
- Concurrent WebSocket sessions are hard-capped (`maxSessions`, default `8`; excess upgrades receive HTTP `503 Service Unavailable`).
- Per-session cached diagnostics (`diagnosticsByFile`) are hard-capped (`500` files, `200` diagnostics per file, `5,000` total diagnostics per session) with bounded string lengths (`message <= 1000`, `source <= 80`, `code <= 64`, `file/uri <= 1024`).

---

## 2. IDE Extension WebSocket Channel (`GET /ws`)

IDE extensions connect as WebSocket clients to `ws://127.0.0.1:<port>/ws` with header `Authorization: Bearer <token>`. All messages are UTF-8 JSON-RPC 2.0 objects.

### 2.1 Handshake

**Extension -> Bridge** (`ide/hello`):
```json
{
  "jsonrpc": "2.0",
  "method": "ide/hello",
  "params": {
    "clientId": "vscode-<uuid>",
    "ide": "vscode",
    "ideVersion": "1.148.0",
    "extensionVersion": "0.1.0",
    "protocolVersion": 1,
    "workspaces": ["/abs/path/to/workspace"],
    "capabilities": ["diagnostics", "cursorContext", "runTests", "openLocation"]
  }
}
```

**Bridge -> Extension** (`bridge/welcome`):
```json
{
  "jsonrpc": "2.0",
  "method": "bridge/welcome",
  "params": {
    "protocolVersion": 1,
    "sessionId": "ide-<uuid>",
    "serverPid": 12345
  }
}
```

### 2.2 Extension -> Bridge Push Notifications

- `ide/workspacesChanged`: `{ "workspaces": ["/abs/path"] }`
- `ide/diagnosticsChanged`: `{ "fullSync": true, "diagnostics": [IdeDiagnostic] }` or `{ "file": "/abs/file.ts", "diagnostics": [IdeDiagnostic] }`
- `ide/cursorChanged`: `{ "cursor": IdeCursorContext | null }`
- `ide/ping`: `{}` -> Bridge replies `bridge/pong`

### 2.3 Bridge -> Extension RPC Requests (JSON-RPC 2.0 with `id`)

#### `ide/getDiagnostics`
- **Params**: `{ "workspace"?: string, "file"?: string, "severity"?: "error" | "warning" | "info" | "hint" }`
- **Result**: `{ "diagnostics": IdeDiagnostic[] }`

```ts
interface IdeDiagnostic {
  file: string;        // absolute filesystem path
  uri?: string;        // file:// URI
  line: number;        // 1-based start line
  column: number;      // 1-based start column
  endLine: number;     // 1-based end line
  endColumn: number;   // 1-based end column
  severity: "error" | "warning" | "info" | "hint";
  message: string;
  source?: string;     // e.g. "ts", "eslint", "rust-analyzer"
  code?: string | number;
}
```

#### `ide/getCursorContext`
- **Params**: `{ "workspace"?: string, "includeHover"?: boolean, "includeDefinitions"?: boolean }`
- **Result**: `{ "cursor": IdeCursorContext | null }`

```ts
interface IdeCursorContext {
  file: string;
  uri?: string;
  languageId: string;
  line: number;        // 1-based cursor line
  column: number;      // 1-based cursor column
  lineText: string;
  selection: string;
  word?: string;
  symbol: {
    name: string;
    kind: string;
    detail?: string;
    containerName?: string;
    range: { startLine: number; startColumn: number; endLine: number; endColumn: number };
    selectionRange?: { startLine: number; startColumn: number; endLine: number; endColumn: number };
  } | null;
  enclosingSymbol?: IdeSymbolInfo | null;
  hover?: string[];
  definitions?: Array<{ file: string; line: number; column: number; endLine?: number; endColumn?: number }>;
  active?: boolean;
}
```

#### `ide/openLocation`
- **Params**: `{ "workspace"?: string, "file": string, "line": number, "column"?: number, "preserveFocus"?: boolean, "preview"?: boolean }`
- **Result**: `{ "ok": true, "file": string, "line": number, "column": number }`
- **Security**: Both the Bridge (`allowedWorkspaces`) and the IDE extension (`vscode.workspace.workspaceFolders`) enforce strict top-down canonical path containment before opening any document, refusing relative escapes, symlink loops, non-regular files, and any file outside approved open workspaces.

#### `ide/runTests`
- **Params**: `{ "runId"?: string, "workspace": string, "target"?: string, "filter"?: string, "command"?: string, "timeoutMs"?: number }`
- **Result**: `IdeTestRunResult` (or `{ "delegateToDirect": true }` to defer to Astra's direct workspace runner)
- **Concurrency & Timeouts**:
  - Only **1 active test run** is allowed at a time in both the Bridge (`HTTP 409 Conflict`) and the IDE extension (JSON-RPC error `"A test run is already in progress."`).
  - Timeout limits fit strictly inside the `30,000 ms` `PluginSandbox` ceiling:
    - `timeoutMs` range: `1,000 ms` .. `25,000 ms` (default `20,000 ms`)
    - Bridge -> IDE RPC timeout: `min(27,000 ms, timeoutMs + 2,000 ms)`
    - Plugin HTTP fetch timeout: `min(28,000 ms, timeoutMs + 2,500 ms)`
- **Cancellation (`ide/cancelRunTests`)**:
  - When an HTTP client disconnects mid-run on `POST /v1/run-tests` or a run times out, the Bridge immediately aborts direct process groups (POSIX `-pgid` `SIGTERM` -> `SIGKILL` / Windows `taskkill /T /F`) and sends a JSON-RPC `ide/cancelRunTests` notification `{ "runId": string, "requestId": string }` to the connected IDE so the IDE aborts its `AbortController` and kills its runner process group immediately.

```ts
interface IdeTestRunResult {
  ok: boolean;
  runner: string;      // e.g. "vitest", "jest", "node-test", "pytest", "cargo", "go", "npm"
  exitCode: number;
  passed: number;
  failed: number;
  skipped: number;
  durationMs: number;
  failures: Array<{ name: string; file?: string; line?: number; message: string }>;
  output: string;
  summary: string;
  via: "ide" | "direct";
  timedOut?: boolean;
  cancelled?: boolean;
  command?: string;
}
```

---

## 3. Desktop HTTP Query API (For `coding-companion` Plugin & Clients)

All endpoints listen on `http://127.0.0.1:<port>` and require `Authorization: Bearer <token>`.

| Method & Path | Request Body | Response |
| --- | --- | --- |
| `GET /health` | — | `{ ok, protocolVersion, pid, connectedClients, workspaces }` |
| `GET /v1/workspaces` | — | `{ ok, clients, workspaces }` |
| `POST /v1/diagnostics` | `{ workspace?, file?, severity? }` | `{ ok, diagnostics, total, errors, warnings, info, hints, source, clientId? }` |
| `POST /v1/cursor` | `{ workspace?, includeHover?, includeDefinitions? }` | `{ ok, cursor, source, clientId?, reason? }` |
| `POST /v1/open-location` | `{ workspace?, file, line, column?, preserveFocus?, preview? }` | `{ ok, file?, line?, column?, source, clientId?, reason? }` |
| `POST /v1/run-tests` | `{ workspace, target?, filter?, command?, timeoutMs? }` | `IdeTestRunResult` |

### Implementing a JetBrains Plugin
A JetBrains IntelliJ Platform plugin (Kotlin/Java) implements Section 1 & Section 2 only:
1. Read `ide-bridge.json` (watch parent directory for restarts).
2. Connect via OkHttp/Java `HttpClient` WebSocket to `ws://127.0.0.1:<port>/ws` with `Authorization: Bearer <token>`.
3. Send `ide/hello` with `ide: "jetbrains"`, open project `basePath` list as `workspaces`, and `capabilities: ["diagnostics", "cursorContext", "runTests"]`.
4. Answer `ide/getDiagnostics` via `DaemonCodeAnalyzerImpl.getFileLevelHighlights` / `MarkupModel`, `ide/getCursorContext` via `FileEditorManager` + PSI (`PsiElement` / `DocumentationProvider`), and `ide/runTests` via IntelliJ Run Configurations or direct workspace execution.
