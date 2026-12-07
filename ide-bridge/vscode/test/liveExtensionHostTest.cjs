/* eslint-disable */
"use strict";

const { existsSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const vscode = require("vscode");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

exports.run = async function run() {
  const workspaceDir = process.env.ASTRA_LIVE_WORKSPACE;
  const readyFile = process.env.ASTRA_LIVE_READY_FILE;
  const doneFile = process.env.ASTRA_LIVE_DONE_FILE;

  if (!workspaceDir || !readyFile || !doneFile) {
    throw new Error("Missing ASTRA_LIVE_WORKSPACE, ASTRA_LIVE_READY_FILE, or ASTRA_LIVE_DONE_FILE.");
  }

  const ext = vscode.extensions.getExtension("astra-navi.astra-navi-ide-bridge");
  if (!ext) {
    throw new Error("Extension astra-navi.astra-navi-ide-bridge was not loaded by VS Code.");
  }
  const api = await ext.activate();

  // Open the real TypeScript fixture file and position the cursor on calculateResonance.
  const tsPath = join(workspaceDir, "src", "resonance.ts");
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(tsPath));
  const editor = await vscode.window.showTextDocument(doc, { preview: false });

  // Line 2 (0-based line 1): `export function calculateResonance(frequencyHz: number, gain: number): number {`
  const cursorPos = new vscode.Position(1, 20);
  editor.selection = new vscode.Selection(cursorPos, cursorPos);

  // Wait for both: bridge connection AND real TypeScript language server diagnostics + document symbols.
  const deadline = Date.now() + 45_000;
  let tsDiagnostics = [];
  let docSymbols = [];
  let connected = false;

  while (Date.now() < deadline) {
    if (api && typeof api.getConnectionState === "function") {
      connected = api.getConnectionState() === "connected";
    }
    tsDiagnostics = vscode.languages.getDiagnostics(doc.uri);
    try {
      const syms = await vscode.commands.executeCommand(
        "vscode.executeDocumentSymbolProvider",
        doc.uri,
      );
      if (Array.isArray(syms)) docSymbols = syms;
    } catch {
      // TS server still warming up
    }
    // Keep cursor firmly positioned on calculateResonance
    editor.selection = new vscode.Selection(cursorPos, cursorPos);
    if (connected && tsDiagnostics.length > 0 && docSymbols.length > 0) {
      break;
    }
    await sleep(300);
  }

  writeFileSync(
    readyFile,
    JSON.stringify(
      {
        connected,
        vscodeVersion: vscode.version,
        file: doc.uri.fsPath,
        diagnosticCount: tsDiagnostics.length,
        symbolCount: docSymbols.length,
        cursorLine: editor.selection.active.line + 1,
        cursorColumn: editor.selection.active.character + 1,
      },
      null,
      2,
    ),
    "utf8",
  );

  // Keep extension host alive until external Astra harness finishes all live queries.
  const waitDeadline = Date.now() + 60_000;
  while (Date.now() < waitDeadline) {
    if (existsSync(doneFile)) {
      break;
    }
    await sleep(150);
  }
};
