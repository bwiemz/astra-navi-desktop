#!/usr/bin/env node
/**
 * Flagship Daily-Use Live End-to-End Verification: Unreal Engine Red Build -> VS Code Jump ->
 * Shared Attention Pin/Correct -> Conversational Proactivity Tuning -> Post-Game Phone Recap.
 *
 * Launches REAL VS Code (`/usr/bin/code`, 1.148.0) with the built `ide-bridge/vscode`
 * extension connected to a live `IdeBridgeServer` (strictly workspace-contained, zero broad
 * screen capture).
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CompanionSenses } from "../src/core/companionSenses.ts";
import { IdeBridgeServer } from "../src/core/ideBridge.ts";
import { ProactiveTuningEngine, type ProactiveEmission } from "../src/core/proactiveTuning.ts";
import { SharedAttention } from "../src/core/sharedAttention.ts";
import {
  diagnoseRedBuild,
  type UnrealBuildWatcher,
  type UnrealWatchedBuildEvent,
} from "../src/core/unrealBuildWatch.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
const EXT_DIR = join(REPO_ROOT, "ide-bridge", "vscode");
const CODE_BIN = process.env["ASTRA_VSCODE_BIN"] || "/usr/bin/code";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForJsonFile(path: string, timeoutMs: number): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      try {
        return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
      } catch {
        // still writing
      }
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for ${path}`);
}

async function waitForCondition(
  label: string,
  predicate: () => boolean,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(80);
  }
  throw new Error(`Timed out waiting for condition: ${label}`);
}

async function main(): Promise<void> {
  if (!existsSync(join(EXT_DIR, "out", "extension.js"))) {
    throw new Error("Build ide-bridge/vscode first: node ide-bridge/vscode/build.mjs --vsix");
  }

  const root = await mkdtemp(join(tmpdir(), "astra-unreal-red-build-e2e-"));
  const projDir = join(root, "ResonantTest");
  const outsideDir = join(root, "outside");
  const backupsDir = join(root, "backups");
  const userDataDir = join(root, "user-data");
  const extensionsDir = join(root, "extensions");
  const stateFile = join(root, "ide-bridge.json");
  const readyFile = join(root, "ready.json");
  const doneFile = join(root, "done.signal");
  const hostScriptPath = join(root, "unreal-e2e-host.cjs");
  const rulesFile = join(root, "proactive-rules.json");
  const attnPrefsFile = join(root, "shared-attention.json");

  let bridge: IdeBridgeServer | null = null;
  let watcher: UnrealBuildWatcher | null = null;
  let codeProc: ChildProcess | null = null;
  let codeStdout = "";
  let codeStderr = "";

  try {
    // 1. Create realistic temporary Unreal Engine project + source files + red build log
    const srcDir = join(projDir, "Source", "ResonantTest");
    const logsDir = join(projDir, "Saved", "Logs");
    await mkdir(srcDir, { recursive: true });
    await mkdir(logsDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(backupsDir, { recursive: true });
    await mkdir(join(userDataDir, "User"), { recursive: true });
    await mkdir(extensionsDir, { recursive: true });

    const uprojectPath = join(projDir, "ResonantTest.uproject");
    await writeFile(
      uprojectPath,
      JSON.stringify(
        {
          FileVersion: 3,
          EngineAssociation: "5.5",
          Category: "",
          Description: "ResonantTest live red-build E2E fixture",
          Modules: [{ Name: "ResonantTest", Type: "Runtime", LoadingPhase: "Default" }],
        },
        null,
        2,
      ),
      "utf8",
    );

    const mainMenuCpp = join(srcDir, "MainMenu.cpp");
    await writeFile(
      mainMenuCpp,
      [
        "#include <iostream>",
        "",
        "void ShowMainMenu() {",
        '  std::cout << "ResonantTest Menu" << std::endl;',
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const playerHealthCpp = join(srcDir, "PlayerHealth.cpp");
    // Line 14 column 9 intentionally references undeclared identifier `MaxShield`.
    const playerHealthSource = [
      "// ResonantTest Player Health Component",
      "#include <algorithm>",
      "",
      "struct FPlayerHealthComponent {",
      "  float Health = 100.0f;",
      "  float MaxHealth = 100.0f;",
      "  float Shield = 50.0f;",
      "",
      "  void ApplyDamage(float Damage) {",
      "    Health = std::max(0.0f, Health - Damage);",
      "  }",
      "",
      "  void RechargeShield(float Amount) {",
      "    if (MaxShield > 0.0f) {",
      "      Shield = std::min(MaxShield, Shield + Amount);",
      "    }",
      "  }",
      "};",
      "",
    ].join("\n");
    await writeFile(playerHealthCpp, playerHealthSource, "utf8");

    const outsideSecret = join(outsideDir, "secret.txt");
    await writeFile(outsideSecret, "DO_NOT_OPEN_OUTSIDE_WORKSPACE\n", "utf8");

    const buildLogPath = join(logsDir, "ResonantTest.log");
    await writeFile(
      buildLogPath,
      [
        "Running UnrealBuildTool: dotnet Engine/Binaries/DotNET/UnrealBuildTool/UnrealBuildTool.dll ResonantTestEditor Linux Development -Project=ResonantTest.uproject",
        "Building ResonantTestEditor...",
        "Using Clang 18.1.0 toolchain",
        "[1/3] Compile [x64] MainMenu.cpp",
        "[2/3] Compile [x64] PlayerHealth.cpp",
        `${playerHealthCpp}:14:9: error: use of undeclared identifier 'MaxShield'`,
        `${playerHealthCpp}:15:25: error: use of undeclared identifier 'MaxShield'`,
        "2 errors generated.",
        "ERROR: Failed to produce item: Binaries/Linux/libUnrealEditor-ResonantTest.so",
        "Result: Failed (OtherCompilationError)",
        "Total execution time: 3.42 seconds",
        "BUILD FAILED",
        "",
      ].join("\n"),
      "utf8",
    );

    // Seed an overdue backup archive (30 hours old vs 24h schedule)
    const oldBackup = join(backupsDir, "resonant-2026-12-05.tar.gz");
    await writeFile(oldBackup, "backup-archive-bytes", "utf8");
    const thirtyHoursAgo = new Date(Date.now() - 30 * 60 * 60 * 1000);
    await utimes(oldBackup, thirtyHoursAgo, thirtyHoursAgo);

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
          "astraIdeBridge.reconnectIntervalMs": 400,
        },
        null,
        2,
      ),
      "utf8",
    );

    // Minimal extension host driver: activates extension, opens MainMenu.cpp at line 1, waits for doneFile
    await writeFile(
      hostScriptPath,
      `/* eslint-disable */
"use strict";
const { existsSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const vscode = require("vscode");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
exports.run = async function run() {
  const wsDir = process.env.ASTRA_LIVE_WORKSPACE;
  const readyFile = process.env.ASTRA_LIVE_READY_FILE;
  const doneFile = process.env.ASTRA_LIVE_DONE_FILE;
  const ext = vscode.extensions.getExtension("astra-navi.astra-navi-ide-bridge");
  if (!ext) throw new Error("Extension astra-navi.astra-navi-ide-bridge not loaded.");
  const api = await ext.activate();

  // Start on MainMenu.cpp:1:1 so jumping to PlayerHealth.cpp:14:9 proves real editor navigation!
  const initialDoc = await vscode.workspace.openTextDocument(
    vscode.Uri.file(join(wsDir, "Source", "ResonantTest", "MainMenu.cpp")),
  );
  const editor = await vscode.window.showTextDocument(initialDoc, { preview: false });
  editor.selection = new vscode.Selection(new vscode.Position(0, 0), new vscode.Position(0, 0));

  const deadline = Date.now() + 45_000;
  let connected = false;
  while (Date.now() < deadline) {
    connected = Boolean(api && typeof api.getConnectionState === "function" && api.getConnectionState() === "connected");
    if (connected) break;
    await sleep(250);
  }

  writeFileSync(
    readyFile,
    JSON.stringify({
      connected,
      vscodeVersion: vscode.version,
      initialFile: editor.document.uri.fsPath,
      initialLine: editor.selection.active.line + 1,
    }),
    "utf8",
  );

  const waitDeadline = Date.now() + 60_000;
  while (Date.now() < waitDeadline) {
    if (existsSync(doneFile)) break;
    await sleep(150);
  }
};
`,
      "utf8",
    );

    // 2. Start live IdeBridgeServer (strictly workspace-contained to projDir) and launch REAL VS Code
    bridge = new IdeBridgeServer({
      port: 0,
      stateFilePath: stateFile,
      allowedWorkspaces: [projDir],
    });
    const bridgeState = await bridge.start();
    console.log(
      `[unreal-e2e] Started IdeBridgeServer on 127.0.0.1:${bridgeState.port} (allowedWorkspace=${projDir})`,
    );

    const codeArgs = [
      projDir,
      "--new-window",
      "--wait",
      `--user-data-dir=${userDataDir}`,
      `--extensions-dir=${extensionsDir}`,
      `--extensionDevelopmentPath=${EXT_DIR}`,
      `--extensionTestsPath=${hostScriptPath}`,
      "--disable-updates",
      "--skip-welcome",
      "--skip-release-notes",
      "--disable-workspace-trust",
      "--disable-telemetry",
    ];
    if (process.env["WAYLAND_DISPLAY"] && !process.env["DISPLAY"]) {
      codeArgs.push("--ozone-platform=wayland");
    }

    console.log(`[unreal-e2e] Launching REAL VS Code: ${CODE_BIN}`);
    codeProc = spawn(CODE_BIN, codeArgs, {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        ASTRA_IDE_BRIDGE_STATE: stateFile,
        ASTRA_LIVE_WORKSPACE: projDir,
        ASTRA_LIVE_READY_FILE: readyFile,
        ASTRA_LIVE_DONE_FILE: doneFile,
      },
    });
    codeProc.stdout?.on("data", (d: Buffer) => {
      codeStdout += d.toString("utf8");
    });
    codeProc.stderr?.on("data", (d: Buffer) => {
      codeStderr += d.toString("utf8");
    });

    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolveExit) => {
        codeProc?.once("close", (code, signal) => resolveExit({ code, signal }));
      },
    );

    const ready = await Promise.race([
      waitForJsonFile(readyFile, 50_000),
      exitPromise.then((exitInfo) => {
        throw new Error(`VS Code exited before ready: ${JSON.stringify(exitInfo)}`);
      }),
    ]);
    console.log("[unreal-e2e] REAL VS Code ready:", JSON.stringify(ready));
    assert.equal(ready["connected"], true, "VS Code extension did not connect to IdeBridgeServer");

    const clients = bridge.listClients();
    assert.ok(clients.length >= 1, "No registered VS Code session");
    assert.ok(
      clients[0]?.capabilities.includes("openLocation"),
      `Expected openLocation capability, got: ${JSON.stringify(clients[0]?.capabilities)}`,
    );

    // Confirm initial live cursor is on MainMenu.cpp:1
    const beforeCursor = await bridge.getCursorContext({
      workspace: projDir,
      includeHover: false,
      includeDefinitions: false,
    });
    console.log("[unreal-e2e] Initial live VS Code cursor:", JSON.stringify(beforeCursor.cursor));
    assert.equal(beforeCursor.ok, true);
    assert.equal(beforeCursor.cursor?.file, mainMenuCpp);
    assert.equal(beforeCursor.cursor?.line, 1);

    // 3. Configure SharedAttention (NO broad screen capture — structured window metadata only)
    const sharedAttention = new SharedAttention({
      allowedWorkspaces: [projDir],
      stateFilePath: attnPrefsFile,
    });
    sharedAttention.observeActiveWindow({
      app: "UnrealEditor",
      title: "ResonantTest - Unreal Editor",
      windowId: "ue-win-1",
    });

    const emitted: ProactiveEmission[] = [];
    const phoneAlerts: ProactiveEmission[] = [];
    const watchedEvents: UnrealWatchedBuildEvent[] = [];

    const proactive = new ProactiveTuningEngine({
      rulesFilePath: rulesFile,
      onEmit: (e) => emitted.push(e),
      onPhoneAlert: (e) => phoneAlerts.push(e),
    });

    // Invoke flagship "what failed?" workflow!
    const diagnosis = await diagnoseRedBuild({
      utterance: "what failed?",
      sharedAttention,
      ideBridge: bridge,
      proactiveEngine: proactive,
      allowedWorkspaces: [projDir],
      watchNext: true,
      pollIntervalMs: 120,
      onNextBuild: (ev) => watchedEvents.push(ev),
    });
    watcher = diagnosis.watcher ?? null;

    console.log("[unreal-e2e] 1. DIAGNOSE RED BUILD:", JSON.stringify({
      ok: diagnosis.ok,
      status: diagnosis.status,
      project: diagnosis.project?.projectPath,
      firstError: diagnosis.firstError,
      navigation: diagnosis.navigation,
      attentionSummary: diagnosis.attentionSummary,
      summary: diagnosis.summary,
      watcherActive: watcher?.active,
    }, null, 2));

    assert.equal(diagnosis.ok, true);
    assert.equal(diagnosis.status, "red");
    assert.equal(diagnosis.project?.projectPath, uprojectPath);
    assert.equal(diagnosis.firstError?.file, playerHealthCpp);
    assert.equal(diagnosis.firstError?.relativeFile, "Source/ResonantTest/PlayerHealth.cpp");
    assert.equal(diagnosis.firstError?.line, 14);
    assert.equal(diagnosis.firstError?.column, 9);
    assert.match(diagnosis.firstError?.message ?? "", /MaxShield/);
    assert.equal(diagnosis.navigation?.ok, true);
    assert.equal(diagnosis.navigation?.file, playerHealthCpp);
    assert.equal(diagnosis.navigation?.line, 14);
    assert.equal(diagnosis.navigation?.column, 9);
    assert.equal(watcher?.active, true);

    // Physically verify REAL VS Code moved cursor to PlayerHealth.cpp line 14 col 9!
    const afterCursor = await bridge.getCursorContext({
      workspace: projDir,
      includeHover: false,
      includeDefinitions: false,
    });
    console.log("[unreal-e2e] 2. LIVE VS CODE CURSOR AFTER JUMP:", JSON.stringify(afterCursor.cursor, null, 2));
    assert.equal(afterCursor.ok, true);
    assert.equal(afterCursor.cursor?.file, playerHealthCpp);
    assert.equal(afterCursor.cursor?.line, 14);
    assert.equal(afterCursor.cursor?.column, 9);
    assert.match(afterCursor.cursor?.lineText ?? "", /MaxShield/);

    // Verify workspace containment security live (outside file refused!)
    const activeBridge = bridge;
    await assert.rejects(
      () => activeBridge.openLocation({ workspace: projDir, file: outsideSecret, line: 1 }),
      /Refused opening file outside/i,
    );

    // Verify SharedAttention pinning & conversational correction before acting!
    const pinRes = sharedAttention.resolveDeicticThis("pin this");
    assert.equal(pinRes.pinned, true);
    assert.equal(pinRes.target?.projectPath, uprojectPath);
    // Simulate alt-tab to browser -> pinned Unreal target stays locked!
    sharedAttention.observeBrowserTab({
      title: "Unreal Docs",
      url: "https://dev.epicgames.com/docs",
      app: "Firefox",
    });
    const pinnedAfterTab = sharedAttention.resolveDeicticThis("fix this error");
    assert.equal(pinnedAfterTab.pinned, true);
    assert.equal(pinnedAfterTab.target?.projectPath, uprojectPath);
    // Correct focus explicitly to PlayerHealth.cpp
    const corrected = sharedAttention.resolveDeicticThis("no, look at PlayerHealth.cpp");
    assert.equal(corrected.resolved, true);
    assert.equal(corrected.intent, "correct");
    assert.equal(corrected.target?.file, playerHealthCpp);
    sharedAttention.resolveDeicticThis("unpin");
    assert.equal(sharedAttention.getState().pinnedTarget, null);
    console.log("[unreal-e2e] 3. SHARED ATTENTION PIN/ALT-TAB/CORRECT/UNPIN: PASS");

    // 4. Live Conversational Proactivity Tuning on watched Unreal builds + missed backup + game recap
    const tuneTwice = proactive.tuneProactivityFromSpeech("only when it happens twice", "build_result");
    assert.equal(tuneTwice.matched, true);
    assert.equal(tuneTwice.rules.build_result.minConsecutiveCount, 2);

    // Append 1st new red build -> MUST be suppressed (streak 1/2)
    await appendFile(
      buildLogPath,
      [
        "Building ResonantTestEditor...",
        "[1/1] Compile [x64] PlayerHealth.cpp",
        `${playerHealthCpp}:14:9: error: use of undeclared identifier 'MaxShield'`,
        "ERROR: Failed to produce item: Binaries/Linux/libUnrealEditor-ResonantTest.so",
        "Result: Failed (OtherCompilationError)",
        "",
      ].join("\n"),
      "utf8",
    );
    await waitForCondition("1st watched red build detected", () => watchedEvents.length >= 1);
    assert.equal(watchedEvents[0]?.parseResult.status, "red");
    assert.equal(watchedEvents[0]?.evaluation?.action, "suppress_streak");
    assert.equal(emitted.length, 0, "1st consecutive red build should be suppressed");
    console.log("[unreal-e2e] 4a. 1ST RED BUILD SUPPRESSED:", watchedEvents[0]?.evaluation?.reason);

    // Append 2nd consecutive red build -> MUST fire with explicit reason!
    await appendFile(
      buildLogPath,
      [
        "Building ResonantTestEditor...",
        "[1/1] Compile [x64] PlayerHealth.cpp",
        `${playerHealthCpp}:14:9: error: use of undeclared identifier 'MaxShield'`,
        "ERROR: Failed to produce item: Binaries/Linux/libUnrealEditor-ResonantTest.so",
        "Result: Failed (OtherCompilationError)",
        "",
      ].join("\n"),
      "utf8",
    );
    await waitForCondition("2nd watched red build emitted", () => emitted.length >= 1);
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0]?.category, "build_result");
    assert.match(emitted[0]?.reason ?? "", /2nd time in a row/i);
    assert.match(emitted[0]?.reason ?? "", /only when it happens twice/i);
    console.log("[unreal-e2e] 4b. 2ND RED BUILD EMITTED:", JSON.stringify(emitted[0], null, 2));

    // Tune "hold those until I'm done" + "tell me on my phone"
    const tuneHold = proactive.tuneProactivityFromSpeech("hold those until I'm done");
    const tunePhone = proactive.tuneProactivityFromSpeech("tell me on my phone");
    assert.equal(tuneHold.rules.build_result.holdUntilFree, true);
    assert.equal(tuneHold.rules.missed_backup.holdUntilFree, true);
    assert.equal(tunePhone.rules.build_result.delivery, "phone");
    assert.equal(tunePhone.rules.post_activity_recap.delivery, "phone");

    // Enter simulated game match via CompanionSenses
    const senses = new CompanionSenses({ lockDryRun: true });
    senses.setDndState({ gameActive: true, gameName: "Resonant Horizon" });
    proactive.syncFromCompanionSenses(senses);
    assert.equal(proactive.isBusy(), true);

    // Append green build + check overdue backup while in game match -> BOTH held!
    const countBeforeGame = watchedEvents.length;
    await appendFile(
      buildLogPath,
      [
        "Building ResonantTestEditor...",
        "[1/2] Compile [x64] PlayerHealth.cpp",
        "[2/2] Link [x64] libUnrealEditor-ResonantTest.so",
        "Result: Succeeded",
        "Total execution time: 2.09 seconds",
        "",
      ].join("\n"),
      "utf8",
    );
    await waitForCondition(
      "green build detected during game",
      () => watchedEvents.length > countBeforeGame,
    );
    const greenEv = watchedEvents.at(-1);
    assert.equal(greenEv?.parseResult.status, "green");
    assert.equal(greenEv?.evaluation?.action, "hold_busy");

    const backupCheck = proactive.checkBackupFreshness({
      name: "ResonantTest Nightly Backup",
      directory: backupsDir,
      maxAgeMs: 24 * 60 * 60 * 1000,
      pattern: ".tar.gz",
    });
    assert.equal(backupCheck.overdue, true);
    assert.equal(backupCheck.evaluation?.action, "hold_busy");
    assert.equal(emitted.length, 1, "No interruptions should fire during active game match");
    assert.equal(proactive.getHeldItems().length, 2, "Expected 2 held items during game match");
    console.log("[unreal-e2e] 4c. HELD DURING GAME MATCH:", proactive.getHeldItems().map((i) => i.title));

    // End game match -> single post-game recap fires routed to phone with explicit reason!
    senses.setDndState({ gameActive: false });
    const recap = proactive.syncFromCompanionSenses(senses);
    assert.ok(recap, "Expected post-game recap emission");
    assert.equal(recap.category, "post_activity_recap");
    assert.equal(recap.delivery, "phone");
    assert.equal(recap.items?.length, 2);
    assert.match(recap.reason, /Held 2 items while you were in a game match/i);
    assert.match(recap.reason, /Resonant Horizon/);
    assert.match(recap.reason, /recap now that the match ended/i);
    assert.equal(phoneAlerts.length, 1);
    assert.equal(phoneAlerts[0]?.id, recap.id);
    console.log("[unreal-e2e] 4d. POST-GAME PHONE RECAP:", JSON.stringify(recap, null, 2));

    // Confirm durable rule persistence via writeFileDurably
    await proactive.save();
    const reloadedProactive = new ProactiveTuningEngine({ rulesFilePath: rulesFile });
    await reloadedProactive.load();
    assert.equal(reloadedProactive.getRule("build_result").delivery, "phone");
    assert.equal(reloadedProactive.getRule("build_result").holdUntilFree, true);
    assert.equal(reloadedProactive.getRule("build_result").minConsecutiveCount, 2);

    // Cleanly close VS Code
    await writeFile(doneFile, "done\n", "utf8");
    const exitInfo = await Promise.race([
      exitPromise,
      sleep(15_000).then(() => ({ code: -999, signal: null as NodeJS.Signals | null })),
    ]);
    console.log("[unreal-e2e] VS Code exited:", JSON.stringify(exitInfo));
    if (exitInfo.code === -999) {
      codeProc.kill("SIGTERM");
    }

    console.log("\n[unreal-e2e] FLAGSHIP UNREAL RED-BUILD LIVE VS CODE E2E PASSED!");
  } catch (err) {
    if (codeStdout) console.error("[unreal-e2e] VS Code stdout:\n" + codeStdout.slice(-2000));
    if (codeStderr) console.error("[unreal-e2e] VS Code stderr:\n" + codeStderr.slice(-2000));
    throw err;
  } finally {
    watcher?.stop();
    await writeFile(doneFile, "done\n", "utf8").catch(() => undefined);
    if (codeProc && codeProc.exitCode === null) {
      codeProc.kill("SIGTERM");
    }
    await bridge?.stop().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

await main();
