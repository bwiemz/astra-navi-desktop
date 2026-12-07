# Astra Navi IDE Bridge (VS Code Extension)

Connects Visual Studio Code to Astra Navi Desktop over an authenticated loopback WebSocket (`127.0.0.1` only, `Authorization: Bearer <token>`).

## Capabilities
- **Live Diagnostics**: Streams and serves `vscode.languages.getDiagnostics()` (TypeScript, ESLint, rust-analyzer, Pylance, etc.).
- **Cursor Symbol & Context**: Resolves active editor line, selection, enclosing + exact symbol (`vscode.executeDocumentSymbolProvider`), hover signatures (`vscode.executeHoverProvider`), and definitions (`vscode.executeDefinitionProvider`).
- **Structured Test Execution**: Executes workspace-contained tests (`vitest`, `jest`, `node --test`, `npm test`, `pytest`, `cargo test`, `go test`, `dotnet test`) without shell interpolation and returns structured pass/fail counts and failure diagnostics.

## Build & Package

```bash
node ide-bridge/vscode/build.mjs          # builds ide-bridge/vscode/out/extension.js
node ide-bridge/vscode/build.mjs --vsix   # builds dist/astra-navi-ide-bridge-0.1.0.vsix
code --install-extension dist/astra-navi-ide-bridge-0.1.0.vsix
```

## Live End-to-End Test (Real VS Code Extension Host)

```bash
node ide-bridge/vscode/test/runLiveVscodeTest.mjs
```
