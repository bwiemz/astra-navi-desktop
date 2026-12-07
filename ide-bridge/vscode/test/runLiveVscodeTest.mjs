#!/usr/bin/env node
/* global console, process, setTimeout */
/**
 * Live end-to-end integration test launching REAL VS Code (`/usr/bin/code`) with the
 * built `ide-bridge/vscode/` extension loaded via `--extensionDevelopmentPath` against a
 * temporary TypeScript + test workspace, connected to Astra's real `IdeBridgeServer` and
 * queried through the built `plugins/coding-companion/index.mjs` bundle.
 *
 * Verifies:
 *   1. Real VS Code TypeScript diagnostic (`TS2322` at exact file & line)
 *   2. Real VS Code cursor symbol (`calculateResonance`, kind `function`, hover signature)
 *   3. Real passing tests executed via live VS Code extension (`via: "ide"`, `ok: true`)
 *   4. Real failing tests executed via live VS Code extension (`via: "ide"`, `ok: false`, real failure details)
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { IdeBridgeServer } from "../../../src/core/ideBridge.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const EXT_DIR = resolve(HERE, "..");
const REPO_ROOT = resolve(EXT_DIR, "..", "..");
const CODE_BIN = process.env["ASTRA_VSCODE_BIN"] || "/usr/bin/code";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForFile(path, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      try {
        return JSON.parse(await readFile(path, "utf8"));
      } catch {
        // still writing
      }
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for ${path}`);
}

async function main() {
  if (!existsSync(join(EXT_DIR, "out", "extension.js"))) {
    throw new Error("Build ide-bridge/vscode first: node ide-bridge/vscode/build.mjs");
  }
  if (!existsSync(join(REPO_ROOT, "plugins", "coding-companion", "index.mjs"))) {
    throw new Error("Build plugins first: node scripts/build-plugins.ts");
  }

  const root = await mkdtemp(join(tmpdir(), "astra-live-vscode-"));
  const wsDir = join(root, "workspace");
  const userDataDir = join(root, "user-data");
  const extensionsDir = join(root, "extensions");
  const stateFile = join(root, "ide-bridge.json");
  const readyFile = join(root, "ready.json");
  const doneFile = join(root, "done.signal");

  let bridge = null;
  let codeProc = null;
  let codeStdout = "";
  let codeStderr = "";

  try {
    await mkdir(join(wsDir, "src"), { recursive: true });
    await mkdir(join(wsDir, "tests"), { recursive: true });
    await mkdir(join(userDataDir, "User"), { recursive: true });
    await mkdir(extensionsDir, { recursive: true });

    await writeFile(
      join(userDataDir, "User", "settings.json"),
      JSON.stringify(
        {
          "security.workspace.trust.enabled": false,
          "workbench.startupEditor": "none",
          "telemetry.telemetryLevel": "off",
          "update.mode": "none",
          "extensions.autoUpdate": false,
          "astraIdeBridge.autoConnect": true,
          "astraIdeBridge.reconnectIntervalMs": 500,
        },
        null,
        2,
      ),
      "utf8",
    );

    await writeFile(
      join(wsDir, "package.json"),
      JSON.stringify(
        {
          name: "astra-live-ide-fixture",
          version: "1.0.0",
          type: "module",
          scripts: { test: "node --test" },
        },
        null,
        2,
      ),
      "utf8",
    );

    await writeFile(
      join(wsDir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            strict: true,
            noEmit: true,
          },
          include: ["src/**/*.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );

    const resonanceTs = join(wsDir, "src", "resonance.ts");
    await writeFile(
      resonanceTs,
      [
        "/** Computes harmonic resonance score for a channel. */",
        "export function calculateResonance(frequencyHz: number, gain: number): number {",
        "  return frequencyHz * gain;",
        "}",
        "",
        'export const brokenScore: number = "not-a-number";',
        "",
      ].join("\n"),
      "utf8",
    );

    await writeFile(
      join(wsDir, "tests", "passing.test.mjs"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'test("harmonic multiplication", () => { assert.equal(440 * 2, 880); });',
        'test("gain scaling", () => { assert.equal(100 * 0.5, 50); });',
        "",
      ].join("\n"),
      "utf8",
    );

    await writeFile(
      join(wsDir, "tests", "failing.test.mjs"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'test("baseline passes", () => { assert.equal(1 + 1, 2); });',
        'test("intentional mismatch failure", () => { assert.equal(2 + 2, 5); });',
        "",
      ].join("\n"),
      "utf8",
    );

    bridge = new IdeBridgeServer({ port: 0, stateFilePath: stateFile, allowedWorkspaces: [wsDir] });
    const bridgeState = await bridge.start();
    console.log(
      `[live-vscode] Started Astra IdeBridgeServer on 127.0.0.1:${bridgeState.port} (state=${stateFile})`,
    );

    const codeArgs = [
      wsDir,
      "--new-window",
      "--wait",
      `--user-data-dir=${userDataDir}`,
      `--extensions-dir=${extensionsDir}`,
      `--extensionDevelopmentPath=${EXT_DIR}`,
      `--extensionTestsPath=${join(HERE, "liveExtensionHostTest.cjs")}`,
      "--disable-updates",
      "--skip-welcome",
      "--skip-release-notes",
      "--disable-workspace-trust",
      "--disable-telemetry",
    ];
    if (process.env["WAYLAND_DISPLAY"] && !process.env["DISPLAY"]) {
      codeArgs.push("--ozone-platform=wayland");
    }

    console.log(`[live-vscode] Launching real VS Code: ${CODE_BIN}`);
    codeProc = spawn(CODE_BIN, codeArgs, {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        ASTRA_IDE_BRIDGE_STATE: stateFile,
        ASTRA_LIVE_WORKSPACE: wsDir,
        ASTRA_LIVE_READY_FILE: readyFile,
        ASTRA_LIVE_DONE_FILE: doneFile,
      },
    });
    codeProc.stdout?.on("data", (d) => {
      codeStdout += d.toString("utf8");
    });
    codeProc.stderr?.on("data", (d) => {
      codeStderr += d.toString("utf8");
    });

    const exitPromise = new Promise((resolveExit) => {
      codeProc.once("close", (code, signal) => resolveExit({ code, signal }));
    });

    const ready = await Promise.race([
      waitForFile(readyFile, 50_000),
      exitPromise.then((exitInfo) => {
        throw new Error(
          `VS Code exited before extension host became ready: ${JSON.stringify(exitInfo)}`,
        );
      }),
    ]);
    console.log("[live-vscode] Extension host ready:", JSON.stringify(ready));
    assert.equal(ready.connected, true, "VS Code extension did not connect to Astra IDE Bridge");
    assert.ok(bridge.listClients().length >= 1, "Bridge has no registered VS Code client");

    // Load the REAL built coding-companion plugin bundle (`plugins/coding-companion/index.mjs`)
    const pluginMod = await import(
      pathToFileURL(join(REPO_ROOT, "plugins", "coding-companion", "index.mjs")).href
    );
    const pluginCtx = {
      workspaceDir: wsDir,
      settings: {
        ideBridgeUrl: bridge.url,
        ideBridgeToken: bridge.bearerToken,
      },
    };

    // 1. Live Diagnostics from REAL VS Code TypeScript language server
    const diagRes = await pluginMod.execute(
      { tool: "plugin:code.diagnostics", args: {} },
      { ...pluginCtx, action: "plugin:code.diagnostics" },
    );
    console.log("[live-vscode] 1. LIVE DIAGNOSTICS:", JSON.stringify(diagRes, null, 2));
    assert.equal(diagRes.ok, true, `diagnostics failed: ${JSON.stringify(diagRes)}`);
    assert.ok(diagRes.errors >= 1, "Expected at least 1 live TypeScript error from VS Code");
    const tsErr = diagRes.items.find(
      (d) =>
        d.file.endsWith("resonance.ts") &&
        d.line === 6 &&
        d.severity === "error" &&
        /not assignable to type 'number'/i.test(d.message),
    );
    assert.ok(tsErr, `Expected TS2322 on line 6 of resonance.ts, got: ${JSON.stringify(diagRes.items)}`);

    // 2. Live Cursor Symbol + Hover from REAL VS Code language providers
    const cursorRes = await pluginMod.execute(
      { tool: "plugin:code.cursor_symbol", args: {} },
      { ...pluginCtx, action: "plugin:code.cursor_symbol" },
    );
    console.log("[live-vscode] 2. LIVE CURSOR SYMBOL:", JSON.stringify(cursorRes, null, 2));
    assert.equal(cursorRes.ok, true, `cursor_symbol failed: ${JSON.stringify(cursorRes)}`);
    assert.equal(cursorRes.line, 2);
    assert.equal(cursorRes.symbol?.name, "calculateResonance");
    assert.equal(cursorRes.symbol?.kind, "function");
    assert.ok(
      Array.isArray(cursorRes.hover) &&
        cursorRes.hover.some((h) => /calculateResonance.*frequencyHz:\s*number/i.test(h)),
      `Expected live TS hover signature, got: ${JSON.stringify(cursorRes.hover)}`,
    );

    // 3. Live Passing Tests through REAL VS Code Extension (`via: "ide"`)
    const passRes = await pluginMod.execute(
      {
        tool: "plugin:code.run_tests",
        args: { command: "node --test", target: "tests/passing.test.mjs" },
      },
      { ...pluginCtx, action: "plugin:code.run_tests" },
    );
    console.log("[live-vscode] 3. LIVE PASSING TESTS:", JSON.stringify(passRes, null, 2));
    assert.equal(passRes.ok, true);
    assert.equal(passRes.via, "ide");
    assert.equal(passRes.exitCode, 0);
    assert.equal(passRes.passed, 2);
    assert.equal(passRes.failed, 0);

    // 4. Live Failing Tests through REAL VS Code Extension (`via: "ide"`, real failure details, NOT stub!)
    const failRes = await pluginMod.execute(
      {
        tool: "plugin:code.run_tests",
        args: { command: "node --test", target: "tests/failing.test.mjs" },
      },
      { ...pluginCtx, action: "plugin:code.run_tests" },
    );
    console.log("[live-vscode] 4. LIVE FAILING TESTS:", JSON.stringify(failRes, null, 2));
    assert.equal(failRes.ok, false);
    assert.equal(failRes.via, "ide");
    assert.notEqual(failRes.exitCode, 0);
    assert.equal(failRes.passed, 1);
    assert.equal(failRes.failed, 1);
    assert.ok(Array.isArray(failRes.failures) && failRes.failures.length >= 1);
    assert.ok(!/Not implemented/i.test(String(failRes.reason ?? "")));

    await writeFile(doneFile, "done\n", "utf8");
    const exitInfo = await Promise.race([
      exitPromise,
      sleep(15_000).then(() => ({ code: "timeout", signal: null })),
    ]);
    console.log("[live-vscode] VS Code exited:", JSON.stringify(exitInfo));
    if (exitInfo.code === "timeout") {
      codeProc.kill("SIGTERM");
    }

    console.log("\n[live-vscode] ALL 4 LIVE VS CODE END-TO-END CHECKS PASSED!");
  } catch (err) {
    if (codeStdout) console.error("[live-vscode] VS Code stdout:\n" + codeStdout.slice(-2000));
    if (codeStderr) console.error("[live-vscode] VS Code stderr:\n" + codeStderr.slice(-2000));
    throw err;
  } finally {
    await writeFile(doneFile, "done\n", "utf8").catch(() => undefined);
    if (codeProc && codeProc.exitCode === null) {
      codeProc.kill("SIGTERM");
    }
    await bridge?.stop().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

await main();
