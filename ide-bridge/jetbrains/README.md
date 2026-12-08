# Astra Navi IDE Bridge — JetBrains Plugin

Single cross-IDE Kotlin/JVM IntelliJ Platform plugin targeting **JetBrains Rider, CLion, IntelliJ IDEA, PyCharm, WebStorm, GoLand, and RustRover** (2024.3+, build `243+`).

## Architecture Highlights

- **Zero C# / ReSharper Backend DLL:** Depends solely on `com.intellij.modules.platform`. In JetBrains Rider, ReSharper's C++/UHT/Clang daemon highlights are projected into the IntelliJ frontend `DocumentMarkupModel`; `DiagnosticsCollector` reads them directly via `HighlightInfo.fromRangeHighlighter(highlighter)` with zero native or .NET backend assemblies.
- **Protocol v1 Conformant:** Speaks the exact JSON-RPC 2.0 WebSocket protocol documented in [`../PROTOCOL.md`](../PROTOCOL.md) (`ide/hello`, `ide/diagnosticsChanged`, `ide/cursorChanged`, `ide/workspacesChanged`, `ide/ping`, and incoming RPCs `ide/getDiagnostics`, `ide/getCursorContext`, `ide/openLocation`, `ide/runTests`).
- **Strict Loopback & Containment Security:**
  - `DiscoveryWatcher` watches `ide-bridge.json` via `java.nio.file.WatchService` and strictly rejects any non-`127.0.0.1` host.
  - Bearer tokens are transmitted exclusively in the `Authorization: Bearer <token>` WebSocket handshake header and are never placed in URLs or logs.
  - `CursorAndNavigation` canonicalizes both project `basePath` and target paths with `Path.toRealPath()`, strictly rejecting `..` traversals, NUL/control characters, symlink escapes outside the project root, and non-regular files.

## Building

Requires JDK 17+ and Gradle 8.10+:

```bash
cd ide-bridge/jetbrains
gradle buildPlugin
```

The installable ZIP archive is generated under `build/distributions/`. Install in Rider/IntelliJ/CLion via **Settings -> Plugins -> Gear Icon -> Install Plugin from Disk...**.
