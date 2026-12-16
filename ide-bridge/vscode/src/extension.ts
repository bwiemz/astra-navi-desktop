import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import * as vscode from "vscode";
import { AstraBridgeWsClient, type BridgeConnectionState } from "./bridgeClient.ts";
import {
  isVscodeRemoteUri,
  mapLocalPathToRemoteUri,
  mapRemoteWorkspaceUri,
  resolveVscodeUriToLocalPath,
  sanitizeRemoteWorkspaceMap,
  type RemoteWorkspaceMapping,
} from "./remoteWorkspace.ts";
import {
  executeWorkspaceTests,
  isInsideWorkspace,
  matchesCancelTestRunFilter,
  resolveCanonicalSync,
} from "./testRunner.ts";

const SYMBOL_KIND_NAMES: readonly string[] = [
  "file",
  "module",
  "namespace",
  "package",
  "class",
  "method",
  "property",
  "field",
  "constructor",
  "enum",
  "interface",
  "function",
  "variable",
  "constant",
  "string",
  "number",
  "boolean",
  "array",
  "object",
  "key",
  "null",
  "enumMember",
  "struct",
  "event",
  "operator",
  "typeParameter",
];

interface SerializedRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

interface SerializedSymbol {
  name: string;
  kind: string;
  detail?: string;
  containerName?: string;
  range: SerializedRange;
  selectionRange?: SerializedRange;
}

interface SerializedDiagnostic {
  file: string;
  uri: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  severity: "error" | "warning" | "info" | "hint";
  message: string;
  source?: string;
  code?: string | number;
}

interface SerializedCursorContext {
  file: string;
  uri: string;
  languageId: string;
  line: number;
  column: number;
  lineText: string;
  selection: string;
  word?: string;
  symbol: SerializedSymbol | null;
  enclosingSymbol: SerializedSymbol | null;
  hover?: string[];
  definitions?: Array<{
    file: string;
    line: number;
    column: number;
    endLine: number;
    endColumn: number;
  }>;
  active: boolean;
  selectionRange: SerializedRange;
  documentVersion: number;
  dirty: boolean;
}

function symbolKindName(kind: number): string {
  return SYMBOL_KIND_NAMES[kind] ?? "symbol";
}

function serializeRange(range: vscode.Range): SerializedRange {
  return {
    startLine: range.start.line + 1,
    startColumn: range.start.character + 1,
    endLine: range.end.line + 1,
    endColumn: range.end.character + 1,
  };
}

function severityName(severity: number): "error" | "warning" | "info" | "hint" {
  switch (severity) {
    case vscode.DiagnosticSeverity.Error:
      return "error";
    case vscode.DiagnosticSeverity.Warning:
      return "warning";
    case vscode.DiagnosticSeverity.Hint:
      return "hint";
    default:
      return "info";
  }
}

function serializeDiagnostic(
  uri: vscode.Uri,
  diag: vscode.Diagnostic,
  resolvedLocalPath?: string,
): SerializedDiagnostic {
  let code: string | number | undefined;
  if (typeof diag.code === "string" || typeof diag.code === "number") {
    code = diag.code;
  } else if (diag.code && typeof diag.code === "object" && "value" in diag.code) {
    code = diag.code.value;
  }
  return {
    file: resolvedLocalPath ?? uri.fsPath,
    uri: uri.toString(),
    line: diag.range.start.line + 1,
    column: diag.range.start.character + 1,
    endLine: diag.range.end.line + 1,
    endColumn: diag.range.end.character + 1,
    severity: severityName(diag.severity),
    message: diag.message,
    ...(diag.source ? { source: diag.source } : {}),
    ...(code !== undefined ? { code } : {}),
  };
}

function getRemoteWorkspaceMap(): RemoteWorkspaceMapping[] {
  const raw = vscode.workspace
    .getConfiguration("astraIdeBridge")
    .get<unknown>("remoteWorkspaceMap", []);
  return sanitizeRemoteWorkspaceMap(raw);
}

function getWorkspacePaths(): string[] {
  const remoteMap = getRemoteWorkspaceMap();
  const out: string[] = [];
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const resolved = resolveVscodeUriToLocalPath(folder.uri, remoteMap);
    if (resolved) out.push(resolved);
  }
  return out;
}

function isDocumentSymbol(
  item: vscode.DocumentSymbol | vscode.SymbolInformation,
): item is vscode.DocumentSymbol {
  return "selectionRange" in item && "children" in item;
}

function isLocationLink(
  item: vscode.Location | vscode.LocationLink,
): item is vscode.LocationLink {
  return "targetUri" in item;
}

function findSymbolChainAtPosition(
  symbols: readonly vscode.DocumentSymbol[],
  position: vscode.Position,
  ancestors: vscode.DocumentSymbol[] = [],
): vscode.DocumentSymbol[] {
  for (const sym of symbols) {
    if (sym.range.contains(position)) {
      const deeper = findSymbolChainAtPosition(sym.children ?? [], position, [...ancestors, sym]);
      return deeper.length > 0 ? deeper : [...ancestors, sym];
    }
  }
  return [];
}

function extractHoverText(hovers: readonly vscode.Hover[] | undefined): string[] {
  if (!Array.isArray(hovers)) return [];
  const out: string[] = [];
  for (const hover of hovers) {
    for (const part of hover.contents ?? []) {
      if (typeof part === "string") {
        const t = part.trim();
        if (t) out.push(t);
      } else if (part && typeof part === "object" && "value" in part) {
        const t = String(part.value ?? "").trim();
        if (t) out.push(t);
      }
    }
  }
  return out;
}

let activeClient: AstraBridgeWsClient | null = null;

export function activate(context: vscode.ExtensionContext): {
  getConnectionState: () => BridgeConnectionState;
  reconnect: () => Promise<void>;
} {
  const output = vscode.window.createOutputChannel("Astra IDE Bridge");
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = "astraIdeBridge.status";
  statusBar.show();

  const clientId = `vscode-${randomUUID().slice(0, 12)}`;
  const extVersion =
    typeof context.extension.packageJSON["version"] === "string"
      ? context.extension.packageJSON["version"]
      : "0.1.0";

  let lastTrackedEditor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
  let runningTests = false;
  let activeTestRun: {
    runId?: string;
    requestId?: string;
    controller: AbortController;
  } | null = null;

  const cancelActiveTestRun = (filter?: { runId?: string; requestId?: string }, reason?: string): boolean => {
    if (!activeTestRun || !matchesCancelTestRunFilter(activeTestRun, filter)) {
      return false;
    }
    activeTestRun.controller.abort(new Error(reason ?? "Cancelled by Astra IDE Bridge."));
    return true;
  };

  const updateStatusBar = (state: BridgeConnectionState, detail?: string): void => {
    if (runningTests) {
      statusBar.text = "$(beaker) Astra IDE: Running tests...";
      statusBar.tooltip = "Astra Navi IDE Bridge is running workspace tests";
      return;
    }
    if (state === "connected") {
      statusBar.text = "$(plug) Astra IDE: Connected";
      statusBar.tooltip = `Astra Navi IDE Bridge connected (${detail ?? "127.0.0.1"})`;
    } else if (state === "connecting") {
      statusBar.text = "$(sync~spin) Astra IDE: Connecting...";
      statusBar.tooltip = `Connecting to Astra Navi IDE Bridge (${detail ?? ""})`;
    } else {
      statusBar.text = "$(debug-disconnect) Astra IDE: Disconnected";
      statusBar.tooltip = `Astra Navi IDE Bridge disconnected${detail ? ` (${detail})` : ""}. Click for options.`;
    }
  };

  const isAllowedByOpenScope = (filePath: string, workspace?: string): boolean => {
    const openRoots = getWorkspacePaths();
    if (openRoots.length === 0) return false;
    if (workspace) {
      if (!openRoots.some((root) => isInsideWorkspace(workspace, root))) return false;
      return isInsideWorkspace(filePath, workspace);
    }
    return openRoots.some((root) => isInsideWorkspace(filePath, root));
  };

  const collectDiagnostics = (filter?: {
    workspace?: string;
    file?: string;
    severity?: string;
  }): SerializedDiagnostic[] => {
    const out: SerializedDiagnostic[] = [];
    const remoteMap = getRemoteWorkspaceMap();
    for (const [uri, list] of vscode.languages.getDiagnostics()) {
      const localPath = resolveVscodeUriToLocalPath(uri, remoteMap);
      if (!localPath) continue;
      if (!isAllowedByOpenScope(localPath, filter?.workspace)) continue;
      if (filter?.file && !isInsideWorkspace(localPath, filter.file)) continue;
      for (const d of list) {
        const serialized = serializeDiagnostic(uri, d, localPath);
        if (filter?.severity && serialized.severity !== filter.severity) continue;
        out.push(serialized);
      }
    }
    return out;
  };

  const resolveActiveEditor = (): { editor: vscode.TextEditor | undefined; active: boolean } => {
    const remoteMap = getRemoteWorkspaceMap();
    if (vscode.window.activeTextEditor) {
      lastTrackedEditor = vscode.window.activeTextEditor;
      return { editor: vscode.window.activeTextEditor, active: true };
    }
    if (lastTrackedEditor && vscode.window.visibleTextEditors.includes(lastTrackedEditor)) {
      return { editor: lastTrackedEditor, active: false };
    }
    const visible = vscode.window.visibleTextEditors.find(
      (e) => resolveVscodeUriToLocalPath(e.document.uri, remoteMap) !== undefined,
    );
    if (visible) {
      lastTrackedEditor = visible;
      return { editor: visible, active: false };
    }
    return { editor: undefined, active: false };
  };

  const collectCursorContext = async (options?: {
    workspace?: string;
    includeHover?: boolean;
    includeDefinitions?: boolean;
  }): Promise<SerializedCursorContext | null> => {
    const { editor, active } = resolveActiveEditor();
    if (!editor) return null;

    const doc = editor.document;
    const remoteMap = getRemoteWorkspaceMap();
    const docLocalPath = resolveVscodeUriToLocalPath(doc.uri, remoteMap);
    if (!docLocalPath || !isAllowedByOpenScope(docLocalPath, options?.workspace)) {
      return null;
    }

    const pos = editor.selection.active;
    const lineText = pos.line < doc.lineCount ? doc.lineAt(pos.line).text : "";
    const selectionText = editor.selection.isEmpty ? "" : doc.getText(editor.selection);
    const wordRange = doc.getWordRangeAtPosition(pos);
    const word = wordRange ? doc.getText(wordRange) : undefined;

    let symbol: SerializedSymbol | null = null;
    let enclosingSymbol: SerializedSymbol | null = null;

    try {
      const rawSymbols = await vscode.commands.executeCommand<
        Array<vscode.DocumentSymbol | vscode.SymbolInformation> | undefined
      >("vscode.executeDocumentSymbolProvider", doc.uri);

      if (Array.isArray(rawSymbols) && rawSymbols.length > 0) {
        const first = rawSymbols[0];
        if (first && isDocumentSymbol(first)) {
          const chain = findSymbolChainAtPosition(
            rawSymbols as vscode.DocumentSymbol[],
            pos,
          );
          const innermost = chain.at(-1);
          const parent = chain.length >= 2 ? chain.at(-2) : undefined;
          if (innermost) {
            symbol = {
              name: innermost.name,
              kind: symbolKindName(innermost.kind),
              ...(innermost.detail ? { detail: innermost.detail } : {}),
              ...(parent ? { containerName: parent.name } : {}),
              range: serializeRange(innermost.range),
              selectionRange: serializeRange(innermost.selectionRange),
            };
          }
          if (parent) {
            enclosingSymbol = {
              name: parent.name,
              kind: symbolKindName(parent.kind),
              ...(parent.detail ? { detail: parent.detail } : {}),
              range: serializeRange(parent.range),
              selectionRange: serializeRange(parent.selectionRange),
            };
          }
        } else {
          const infos = (rawSymbols as vscode.SymbolInformation[]).filter((s) =>
            s.location.range.contains(pos),
          );
          infos.sort((a, b) => {
            const spanA =
              (a.location.range.end.line - a.location.range.start.line) * 10000 +
              (a.location.range.end.character - a.location.range.start.character);
            const spanB =
              (b.location.range.end.line - b.location.range.start.line) * 10000 +
              (b.location.range.end.character - b.location.range.start.character);
            return spanA - spanB;
          });
          const best = infos[0];
          if (best) {
            symbol = {
              name: best.name,
              kind: symbolKindName(best.kind),
              ...(best.containerName ? { containerName: best.containerName } : {}),
              range: serializeRange(best.location.range),
            };
          }
        }
      }
    } catch {
      // Document symbol provider unavailable for this document
    }

    let hover: string[] | undefined;
    if (options?.includeHover !== false) {
      try {
        const rawHovers = await vscode.commands.executeCommand<vscode.Hover[] | undefined>(
          "vscode.executeHoverProvider",
          doc.uri,
          pos,
        );
        const texts = extractHoverText(rawHovers);
        if (texts.length > 0) hover = texts;
      } catch {
        // Hover provider unavailable
      }
    }

    let definitions: SerializedCursorContext["definitions"];
    if (options?.includeDefinitions !== false) {
      try {
        const rawDefs = await vscode.commands.executeCommand<
          Array<vscode.Location | vscode.LocationLink> | undefined
        >("vscode.executeDefinitionProvider", doc.uri, pos);
        if (Array.isArray(rawDefs) && rawDefs.length > 0) {
          definitions = rawDefs
            .map((d) => {
              const uri = isLocationLink(d) ? d.targetUri : d.uri;
              const range = isLocationLink(d)
                ? (d.targetSelectionRange ?? d.targetRange)
                : d.range;
              const defLocalPath = resolveVscodeUriToLocalPath(uri, remoteMap);
              if (!defLocalPath) return null;
              if (!isAllowedByOpenScope(defLocalPath, options?.workspace)) {
                return null;
              }
              return {
                file: defLocalPath,
                line: range.start.line + 1,
                column: range.start.character + 1,
                endLine: range.end.line + 1,
                endColumn: range.end.character + 1,
              };
            })
            .filter((d): d is NonNullable<typeof d> => d !== null);
        }
      } catch {
        // Definition provider unavailable
      }
    }

    return {
      file: docLocalPath,
      uri: doc.uri.toString(),
      languageId: doc.languageId,
      line: pos.line + 1,
      column: pos.character + 1,
      lineText,
      selection: selectionText,
      ...(word ? { word } : {}),
      symbol,
      enclosingSymbol,
      ...(hover && hover.length > 0 ? { hover } : {}),
      ...(definitions && definitions.length > 0 ? { definitions } : {}),
      active,
      selectionRange: {
        startLine: editor.selection.start.line + 1,
        startColumn: editor.selection.start.character + 1,
        endLine: editor.selection.end.line + 1,
        endColumn: editor.selection.end.character + 1,
      },
      documentVersion: doc.version,
      dirty: doc.isDirty,
    };
  };

  const client = new AstraBridgeWsClient({
    getStateFileOverride: () =>
      vscode.workspace.getConfiguration("astraIdeBridge").get<string>("stateFilePath", ""),
    getReconnectMs: () =>
      vscode.workspace.getConfiguration("astraIdeBridge").get<number>("reconnectIntervalMs", 2500),
    getHelloPayload: () => ({
      clientId,
      ide: "vscode",
      ideVersion: vscode.version,
      extensionVersion: extVersion,
      protocolVersion: 1,
      workspaces: getWorkspacePaths(),
      capabilities: ["diagnostics", "cursorContext", "runTests", "openLocation"],
    }),
    callbacks: {
      onStateChange: (state, detail) => {
        if (state === "disconnected" && activeTestRun?.requestId) {
          cancelActiveTestRun(undefined, "Disconnected from Astra IDE Bridge.");
        }
        updateStatusBar(state, detail);
      },
      onWelcome: (sessionId) => {
        output.appendLine(`Handshake accepted by Astra IDE Bridge (session ${sessionId}).`);
        client.sendJson({
          jsonrpc: "2.0",
          method: "ide/diagnosticsChanged",
          params: { fullSync: true, diagnostics: collectDiagnostics() },
        });
        void collectCursorContext({ includeHover: false, includeDefinitions: false }).then(
          (cursor) => {
            client.sendJson({
              jsonrpc: "2.0",
              method: "ide/cursorChanged",
              params: { cursor },
            });
          },
        );
      },
      onLog: (msg) => output.appendLine(`[${new Date().toISOString()}] ${msg}`),
      onNotification: (method, params) => {
        if (method === "ide/cancelRunTests") {
          const cancelled = cancelActiveTestRun({
            ...(typeof params["runId"] === "string" ? { runId: params["runId"] } : {}),
            ...(typeof params["requestId"] === "string" ? { requestId: params["requestId"] } : {}),
          });
          if (cancelled) {
            output.appendLine("\n--- Test run cancelled by Astra IDE Bridge ---");
          }
        }
      },
      onRpcRequest: async (method, params, requestId) => {
        const assertRequestedWorkspaceOpen = (
          reqWorkspace: string,
          actionLabel: string,
        ): string => {
          const openWorkspaces = getWorkspacePaths();
          const remoteMap = getRemoteWorkspaceMap();
          const mappedWs = isVscodeRemoteUri(reqWorkspace)
            ? mapRemoteWorkspaceUri(reqWorkspace, remoteMap, openWorkspaces)
            : reqWorkspace;
          if (!mappedWs) {
            throw new Error(
              `Refused ${actionLabel} for an unmapped or unsafe remote workspace URI.`,
            );
          }
          const canonReq = resolveCanonicalSync(resolve(mappedWs));
          if (canonReq.loop) {
            throw new Error("Refused workspace path with symbolic link loop.");
          }
          const allowedOpen = openWorkspaces.some((ws) => isInsideWorkspace(canonReq.path, ws));
          if (!allowedOpen) {
            throw new Error(
              `Refused ${actionLabel} for a folder not open in this VS Code window.`,
            );
          }
          return canonReq.path;
        };

        switch (method) {
          case "ide/getDiagnostics": {
            const reqWs =
              typeof params["workspace"] === "string" ? params["workspace"].trim() : "";
            const verifiedWs = reqWs
              ? assertRequestedWorkspaceOpen(reqWs, "diagnostic inspection")
              : undefined;
            const diagnostics = collectDiagnostics({
              ...(verifiedWs ? { workspace: verifiedWs } : {}),
              ...(typeof params["file"] === "string" ? { file: params["file"] } : {}),
              ...(typeof params["severity"] === "string" ? { severity: params["severity"] } : {}),
            });
            return { diagnostics };
          }
          case "ide/getCursorContext": {
            const reqWs =
              typeof params["workspace"] === "string" ? params["workspace"].trim() : "";
            const verifiedWs = reqWs
              ? assertRequestedWorkspaceOpen(reqWs, "cursor inspection")
              : undefined;
            const cursor = await collectCursorContext({
              ...(verifiedWs ? { workspace: verifiedWs } : {}),
              ...(typeof params["includeHover"] === "boolean"
                ? { includeHover: params["includeHover"] }
                : {}),
              ...(typeof params["includeDefinitions"] === "boolean"
                ? { includeDefinitions: params["includeDefinitions"] }
                : {}),
            });
            return { cursor };
          }
          case "ide/openLocation": {
            const rawInputFile = typeof params["file"] === "string" ? params["file"] : "";
            const hasCtrl = [...rawInputFile].some((ch) => {
              const code = ch.charCodeAt(0);
              return code < 0x20 || code === 0x7f;
            });
            const rawFile = rawInputFile.trim();
            if (!rawFile || rawFile.length > 1024 || rawInputFile.includes("\0") || hasCtrl) {
              throw new Error("Refused invalid file path for ide/openLocation.");
            }
            const reqWs =
              typeof params["workspace"] === "string" ? params["workspace"].trim() : "";
            const verifiedWs = reqWs
              ? assertRequestedWorkspaceOpen(reqWs, "file navigation")
              : undefined;
            const remoteMap = getRemoteWorkspaceMap();
            const openWorkspaces = getWorkspacePaths();
            const mappedFile = isVscodeRemoteUri(rawFile)
              ? mapRemoteWorkspaceUri(rawFile, remoteMap, verifiedWs ? [verifiedWs] : openWorkspaces)
              : rawFile;
            if (!mappedFile) {
              throw new Error("Refused unmapped or unsafe remote file URI for ide/openLocation.");
            }
            if (!isAbsolute(mappedFile) && !verifiedWs) {
              throw new Error(
                "Refused relative file path without an open workspace for ide/openLocation.",
              );
            }
            const absCandidate = isAbsolute(mappedFile)
              ? mappedFile
              : join(verifiedWs ?? "", mappedFile);
            if (!isAllowedByOpenScope(absCandidate, verifiedWs)) {
              throw new Error("Refused opening file outside open VS Code workspace folders.");
            }
            const canonFile = resolveCanonicalSync(resolve(absCandidate));
            if (canonFile.loop) {
              throw new Error("Refused file path with symbolic link loop.");
            }
            if (!isAllowedByOpenScope(canonFile.path, verifiedWs)) {
              throw new Error("Refused opening file outside open VS Code workspace folders.");
            }
            let st;
            try {
              st = statSync(canonFile.path);
            } catch {
              throw new Error("Refused opening missing file outside or absent from workspace.");
            }
            if (!st.isFile()) {
              throw new Error("Refused opening a non-file path.");
            }

            const rawLine =
              typeof params["line"] === "number" && Number.isFinite(params["line"])
                ? Math.max(1, Math.round(params["line"]))
                : 1;
            const rawCol =
              typeof params["column"] === "number" && Number.isFinite(params["column"])
                ? Math.max(1, Math.round(params["column"]))
                : 1;

            const matchingRemoteFolder = (vscode.workspace.workspaceFolders ?? []).find((folder) => {
              if (folder.uri.scheme !== "vscode-remote") return false;
              const folderLocal = resolveVscodeUriToLocalPath(folder.uri, remoteMap);
              return Boolean(folderLocal && isInsideWorkspace(canonFile.path, folderLocal));
            });
            const remoteTargetUri = matchingRemoteFolder
              ? mapLocalPathToRemoteUri(canonFile.path, remoteMap, matchingRemoteFolder.uri.authority)
              : undefined;
            const openUri = remoteTargetUri
              ? vscode.Uri.parse(remoteTargetUri, true)
              : vscode.Uri.file(canonFile.path);

            const doc = await vscode.workspace.openTextDocument(openUri);
            const editor = await vscode.window.showTextDocument(doc, {
              preview: params["preview"] === true,
              preserveFocus: params["preserveFocus"] === true,
            });
            const line0 = Math.max(0, Math.min(Math.max(0, doc.lineCount - 1), rawLine - 1));
            const lineLen = line0 < doc.lineCount ? doc.lineAt(line0).text.length : 0;
            const col0 = Math.max(0, Math.min(lineLen, rawCol - 1));
            const pos = new vscode.Position(line0, col0);
            editor.selection = new vscode.Selection(pos, pos);
            editor.revealRange(
              new vscode.Range(pos, pos),
              vscode.TextEditorRevealType.InCenterIfOutsideViewport,
            );
            lastTrackedEditor = editor;

            const cursor = await collectCursorContext({
              ...(verifiedWs ? { workspace: verifiedWs } : {}),
              includeHover: false,
              includeDefinitions: false,
            });
            client.sendJson({
              jsonrpc: "2.0",
              method: "ide/cursorChanged",
              params: { cursor },
            });

            return {
              ok: true,
              file: canonFile.path,
              line: line0 + 1,
              column: col0 + 1,
            };
          }
          case "ide/runTests": {
            const reqWs = typeof params["workspace"] === "string" ? params["workspace"].trim() : "";
            const openWorkspaces = getWorkspacePaths();
            const targetWorkspace = reqWs || openWorkspaces[0] || "";
            if (!targetWorkspace) {
              throw new Error("No open VS Code workspace folder to run tests in.");
            }
            const verifiedWs = assertRequestedWorkspaceOpen(targetWorkspace, "test execution");

            if (activeTestRun || runningTests) {
              throw new Error("A test run is already in progress.");
            }

            const controller = new AbortController();
            const runId = typeof params["runId"] === "string" ? params["runId"].trim() : undefined;
            activeTestRun = {
              ...(runId ? { runId } : {}),
              ...(requestId ? { requestId } : {}),
              controller,
            };
            runningTests = true;
            updateStatusBar(client.connectionState);
            output.appendLine(`\n--- Running tests in ${verifiedWs} ---`);
            try {
              const result = await executeWorkspaceTests({
                workspace: verifiedWs,
                allowedWorkspaces: openWorkspaces,
                ...(typeof params["target"] === "string" ? { target: params["target"] } : {}),
                ...(typeof params["filter"] === "string" ? { filter: params["filter"] } : {}),
                ...(typeof params["command"] === "string" ? { command: params["command"] } : {}),
                ...(typeof params["timeoutMs"] === "number" ? { timeoutMs: params["timeoutMs"] } : {}),
                signal: controller.signal,
                onOutput: (chunk) => output.append(chunk),
              });
              output.appendLine(`\n--- Test run finished: ${result.summary} ---`);
              return result;
            } finally {
              if (activeTestRun?.controller === controller) {
                activeTestRun = null;
              }
              runningTests = false;
              updateStatusBar(
                client.connectionState,
                client.connectedPort ? `127.0.0.1:${client.connectedPort}` : undefined,
              );
            }
          }
          case "ide/cancelRunTests": {
            const cancelled = cancelActiveTestRun({
              ...(typeof params["runId"] === "string" ? { runId: params["runId"] } : {}),
              ...(typeof params["requestId"] === "string" ? { requestId: params["requestId"] } : {}),
            });
            return { ok: true, cancelled };
          }
          default:
            throw new Error(`Unsupported IDE Bridge RPC method "${method}".`);
        }
      },
    },
  });

  activeClient = client;

  let cursorTimer: NodeJS.Timeout | null = null;
  const pushCursorDebounced = (): void => {
    if (cursorTimer) clearTimeout(cursorTimer);
    cursorTimer = setTimeout(() => {
      cursorTimer = null;
      if (client.connectionState !== "connected") return;
      void collectCursorContext({ includeHover: false, includeDefinitions: false }).then((cursor) => {
        client.sendJson({
          jsonrpc: "2.0",
          method: "ide/cursorChanged",
          params: { cursor },
        });
      });
    }, 150);
    cursorTimer.unref();
  };

  context.subscriptions.push(
    output,
    statusBar,
    {
      dispose: () => {
        if (cursorTimer) clearTimeout(cursorTimer);
        cancelActiveTestRun(undefined, "VS Code extension disposing.");
        client.dispose();
        if (activeClient === client) activeClient = null;
      },
    },
    vscode.languages.onDidChangeDiagnostics((event) => {
      if (client.connectionState !== "connected") return;
      const remoteMap = getRemoteWorkspaceMap();
      for (const uri of event.uris) {
        const localPath = resolveVscodeUriToLocalPath(uri, remoteMap);
        if (!localPath) continue;
        if (!isAllowedByOpenScope(localPath)) continue;
        const list = vscode.languages
          .getDiagnostics(uri)
          .map((d) => serializeDiagnostic(uri, d, localPath));
        client.sendJson({
          jsonrpc: "2.0",
          method: "ide/diagnosticsChanged",
          params: { file: localPath, diagnostics: list },
        });
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      if (client.connectionState !== "connected") return;
      client.sendJson({
        jsonrpc: "2.0",
        method: "ide/workspacesChanged",
        params: { workspaces: getWorkspacePaths() },
      });
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (
        client.connectionState === "connected" &&
        event.affectsConfiguration("astraIdeBridge.remoteWorkspaceMap")
      ) {
        client.sendJson({
          jsonrpc: "2.0",
          method: "ide/workspacesChanged",
          params: { workspaces: getWorkspacePaths() },
        });
      }
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) lastTrackedEditor = editor;
      pushCursorDebounced();
    }),
    vscode.window.onDidChangeTextEditorSelection((event) => {
      lastTrackedEditor = event.textEditor;
      pushCursorDebounced();
    }),
    vscode.commands.registerCommand("astraIdeBridge.connect", async () => {
      await client.connect();
    }),
    vscode.commands.registerCommand("astraIdeBridge.disconnect", () => {
      client.disconnect();
    }),
    vscode.commands.registerCommand("astraIdeBridge.status", () => {
      const state = client.connectionState;
      const port = client.connectedPort;
      void vscode.window.showInformationMessage(
        state === "connected"
          ? `Astra IDE Bridge: Connected on 127.0.0.1:${port ?? "?"} (${getWorkspacePaths().length} workspace(s)).`
          : `Astra IDE Bridge: ${state}. Run "Astra IDE Bridge: Connect / Reconnect" when Astra Navi is running.`,
      );
    }),
    vscode.commands.registerCommand("astraIdeBridge.runTests", async () => {
      const ws = getWorkspacePaths()[0];
      if (!ws) {
        void vscode.window.showWarningMessage("Astra IDE Bridge: Open a workspace folder first.");
        return;
      }
      if (activeTestRun || runningTests) {
        void vscode.window.showWarningMessage("Astra IDE Bridge: A test run is already in progress.");
        return;
      }
      const controller = new AbortController();
      activeTestRun = { controller };
      runningTests = true;
      updateStatusBar(client.connectionState);
      output.show(true);
      try {
        const res = await executeWorkspaceTests({
          workspace: ws,
          allowedWorkspaces: getWorkspacePaths(),
          signal: controller.signal,
          onOutput: (chunk) => output.append(chunk),
        });
        void vscode.window.showInformationMessage(`Astra IDE Tests: ${res.summary}`);
      } finally {
        if (activeTestRun?.controller === controller) {
          activeTestRun = null;
        }
        runningTests = false;
        updateStatusBar(
          client.connectionState,
          client.connectedPort ? `127.0.0.1:${client.connectedPort}` : undefined,
        );
      }
    }),
  );

  updateStatusBar("disconnected");
  const autoConnect = vscode.workspace
    .getConfiguration("astraIdeBridge")
    .get<boolean>("autoConnect", true);
  if (autoConnect) {
    void client.connect();
  }

  return {
    getConnectionState: () => client.connectionState,
    reconnect: () => client.connect(),
  };
}

export function deactivate(): void {
  activeClient?.dispose();
  activeClient = null;
}
