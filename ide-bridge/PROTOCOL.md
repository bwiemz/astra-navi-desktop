# Astra Navi IDE Bridge Protocol (v1)

This document specifies the authenticated loopback protocol spoken between **Astra Navi Desktop** (`src/core/ideBridge.ts`) and IDE extensions:
- **VS Code / Remote-SSH / WSL**: `ide-bridge/vscode/`
- **JetBrains (Rider, CLion, IntelliJ IDEA, PyCharm, WebStorm, GoLand, RustRover)**: `ide-bridge/jetbrains/`
- **Neovim (Zero-Dependency LuaJIT `vim.uv`)**: `ide-bridge/neovim/`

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
  selectionRange?: { startLine: number; startColumn: number; endLine: number; endColumn: number }; // 1-based
  documentVersion?: number; // the IDE's document version, a non-negative integer
  dirty?: boolean;          // true when the document has unsaved edits
}
```

`selectionRange`, `documentVersion` and `dirty` are optional; clients that omit them keep working. The range is
1-based like `line` and `column`, and its end is exclusive for every client (the column just past the last
selected character); an empty selection is sent as a range whose start equals its end, and the
Bridge decides what that means. The Bridge drops an invalid `selectionRange` (a non-integer, zero or negative
number, or an end before the start) as a whole and keeps the rest of the cursor; likewise a `documentVersion`
that is not a non-negative integer, or a `dirty` that is not a boolean. No selection text travels in these fields.
Per client: VS Code adds 1 to its 0-based `Position`, with `document.version` and `document.isDirty`; JetBrains
adds 1 to the 0-based `LogicalPosition`, with `modificationStamp` and `isDocumentUnsaved`; Neovim sends
`getpos` values as they are (already 1-based, byte columns, ends ordered), with `changedtick` and `modified`, and
the caret as an empty range outside visual mode. Neovim's end is made exclusive by adding the byte length of the
character at the end position (a `$` end is clamped to the line length + 1; linewise ends at line length + 1).
Neovim blockwise visual mode has no single range, so it omits `selectionRange`.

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

## 4. Multi-IDE Implementations

### 4.1 JetBrains Rider / CLion / IntelliJ / PyCharm / WebStorm (`ide-bridge/jetbrains/`)

A single cross-IDE Kotlin/JVM IntelliJ Platform plugin targeting `2024.3+` (build `243+`) with **only** `<depends>com.intellij.modules.platform</depends>` and **ZERO C# ReSharper backend DLLs**:

1. **Discovery (`DiscoveryWatcher.kt`)**: Watches `ide-bridge.json` via `java.nio.file.WatchService`, strictly rejects any non-`127.0.0.1` host or query string, and passes `Authorization: Bearer <token>` exclusively via HTTP header (never in URLs or logs).
2. **Frontend Diagnostics (`DiagnosticsCollector.kt`)**: Reads `DocumentMarkupModel.forDocument(doc, project, false)` / `MarkupModelEx` via `HighlightInfo.fromRangeHighlighter(highlighter)`. In JetBrains Rider, ReSharper projects C++/UHT/Clang diagnostics onto the IntelliJ frontend `DocumentMarkupModel`, capturing live diagnostics with zero C# backend code. Debounced and capped at `<= 200` diagnostics/file (`<= 5,000` total).
3. **Cursor & Containment (`CursorAndNavigation.kt`)**: Reads active editor file, 1-based line/col, selection, word, and PSI / `StructureView` symbol context. Executes `ide/openLocation` only after canonicalizing both project `basePath` and target with `Path.toRealPath()`, strictly rejecting `..`, NUL/control characters, symlink escapes, and non-regular files.
4. **Transport (`IdeBridgeClient.kt` & `AstraIdeBridgeService.kt`)**: Uses JDK 17 `java.net.http.HttpClient` WebSocket with exponential reconnect backoff (`1 s` -> `30 s`), advertises `ide` / `clientName` (e.g. `"jetbrains-rider"`, `"jetbrains-clion"`, `"jetbrains-intellij"`), and delegates `ide/runTests` cleanly via `{ "delegateToDirect": true }`.

### 4.2 Zero-Dependency Neovim LuaJIT Plugin (`ide-bridge/neovim/`)

A 100% pure LuaJIT plugin with **zero external dependencies** (uses built-in `vim.uv` + LuaJIT `bit`, with an injectable transport/POSIX FFI fallback for direct standalone `luajit` testing):

1. **RFC 6455 Client (`lua/astra_bridge/ws.lua`)**: Pure-Lua SHA-1 (RFC 3174), Base64, random 4-byte masking keys (`/dev/urandom` or `vim.uv.random`), fragmented text/ping/pong/close framing, strictly restricted to `127.0.0.1` loopback.
2. **Canonical Containment (`lua/astra_bridge/workspace.lua`)**: Resolves workspace roots and target paths via `vim.uv.fs_realpath` (or POSIX `realpath(3)`), strictly rejecting `..`, NUL/control bytes, symlink escapes outside open workspaces, and non-regular files.
3. **Protocol & Autocmds (`lua/astra_bridge/protocol.lua`, `init.lua`, `plugin/astra_bridge.lua`)**: Discovers `ide-bridge.json`, sends `ide/hello` (`ide: "neovim"`, `clientName: "neovim"`), maps `vim.diagnostic.get()` on `DiagnosticChanged`, publishes debounced cursor + cached `vim.lsp` `textDocument/documentSymbol` context on `CursorMoved` / `BufEnter`, handles `ide/openLocation` via `vim.cmd.edit` + `nvim_win_set_cursor`, and exposes `:AstraBridgeStatus`, `:AstraBridgeReconnect`, and `:AstraBridgeDisconnect`.

---

## 5. VS Code Remote-SSH / WSL (`remoteWorkspaceMap`)

Both `ide-bridge/vscode` (`astraIdeBridge.remoteWorkspaceMap`) and `IdeBridgeServer` (`options.remoteWorkspaceMap`) support opt-in URI mapping for Remote-SSH and WSL workspaces:

```json
[
  {
    "remoteAuthority": "ssh-remote+devbox",
    "remoteRoot": "/home/dev/project",
    "localRoot": "/mnt/devbox/project"
  },
  {
    "remoteAuthority": "wsl+Ubuntu",
    "remoteRoot": "/home/dev/project",
    "localRoot": "/mnt/wsl-share/project"
  }
]
```

### Security Rules (Fail-Closed)
- Defaults to `[]` (fail-closed): when empty, ALL `vscode-remote://...` URIs are strictly rejected (`undefined`).
- Only `ssh-remote+<host>` and `wsl+<distro>` authorities matching a configured entry are accepted (percent-decoded before comparison).
- `remoteRoot` MUST be a non-root POSIX path (bare `/` is refused).
- Any `..` traversal segment (raw or percent-decoded), NUL/control character, backslash, query/fragment, or symlink inside `localRoot` resolving outside `localRoot` is **strictly rejected**.
- Mapped `localRoot` and resolved target paths are **strictly intersected with `allowedWorkspaces`** on `IdeBridgeServer`.

---

## 6. Async Long-Build Streaming to Phone & Watch (`AsyncLongBuildTracker`)

Sync `ide/runTests` calls remain hard-capped at `<= 25,000 ms` inside `PluginSandbox`'s `30 s` ceiling. Long-running builds (`> 25 s`) for **Unreal (`UnrealBuildTool`)**, **CMake**, **CTest**, **Gradle**, and **Maven** run asynchronously outside the plugin sandbox via `AsyncLongBuildTracker` (`src/core/unrealBuildWatch.ts`):

- **Tracked State**: `buildId`, `tool` (`unreal | cmake | ctest | gradle | maven`), `projectName`, `status` (`queued | building | failed | succeeded | cancelled`), `progressPct` (`0..100`), `elapsedMs`, `errorCount`, `warningCount`, and scrubbed `firstError` (`{ file, line, column?, code?, message }`).
- **Live Line Streaming (`ingestOutputLine`)**: Parses UBT/UHT/MSVC/Clang/CMake/CTest/Gradle/Maven progress (`[12/40]`, `[42%]`, `> Task :app:compile`, etc.) and emits `LongBuildCompanionUpdate` snapshots via `onCompanionProgress` with concise Phone/Watch Mission Inbox cards (e.g., `"Unreal Build: 42% (2 errors — Player.cpp:118)"`) and automatic `jumpToError` metadata on red builds.
- **Safety & Memory Bounds**: Strictly in-memory (`0` disk plaintext), hard-capped at `<= 8` tracked builds and `<= 100` diagnostics per build, all messages/codes scrubbed via `withoutSecrets`, and immediate `handsOff` cancellation via `cancelAll(reason)`.
