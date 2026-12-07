import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentQueueManager } from "../src/core/agentQueue.ts";
import { DurableExecutionStore } from "../src/core/durableCheckpoints.ts";
import { AttachedDaemonClient } from "../src/daemon/attachedClient.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

describe("Beta P1 & Daily-Driver unified cross-stream integration", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn().catch(() => undefined);
    }
  });

  it("composes Unreal red-build watch, Proactive Tuning, Mission Inbox, Character State, Attached IPC, and Durable Queue cleanly inside AstraDaemon", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-beta-integrated-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));

    const dataDir = join(root, "data");
    const workspaceDir = join(root, "workspace");
    const socketPath = join(root, "daemon.sock");
    const tokenFile = join(root, "daemon.token");
    const projectDir = join(workspaceDir, "ResonantBeta");
    const sourceDir = join(projectDir, "Source", "ResonantBeta");
    const logsDir = join(projectDir, "Saved", "Logs");
    await mkdir(sourceDir, { recursive: true });
    await mkdir(logsDir, { recursive: true });

    const projectPath = join(projectDir, "ResonantBeta.uproject");
    const cppPath = join(sourceDir, "PlayerShield.cpp");
    const logPath = join(logsDir, "ResonantBeta.log");

    await writeFile(projectPath, JSON.stringify({ FileVersion: 3, EngineAssociation: "5.9" }), "utf8");
    await writeFile(
      cppPath,
      [
        "#include \"PlayerShield.h\"",
        "void UPlayerShield::Recharge(float Delta) {",
        "  CurrentShield += Delta * MissingMultiplier;",
        "}",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      logPath,
      [
        "Running UnrealBuildTool: dotnet UnrealBuildTool.dll ResonantBetaEditor Linux Development",
        `${cppPath}:3:28: error: use of undeclared identifier 'MissingMultiplier'`,
        "ERROR: Build failed.",
      ].join("\n"),
      "utf8",
    );

    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: workspaceDir,
      socketPath,
      tokenFile,
      startIpcServer: true,
      skipBackgroundTimers: true,
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();

    // 1. Outcome-honesty turn hook is wired onto the daemon's engine & character state machine.
    expect(daemon.getEngine()?.hooks()?.list()).toContain("outcome-honesty");

    // 2. Attach over authenticated IPC (p1-infra) and verify live state RPCs.
    const attached = new AttachedDaemonClient({ socketPath, tokenFile });
    cleanups.push(() => attached.detach());
    const health = await attached.connectAndVerify();
    expect(health.ok).toBe(true);

    // 3. Tune proactivity conversationally over daemon RPC: hold during games, notify on phone.
    const tuned = await attached.call<{ matched: boolean }>("proactive.tune", {
      utterance: "hold build alerts while I'm in a game and text my phone when it's done",
    });
    expect(tuned.matched).toBe(true);
    expect(daemon.getProactiveTuning()?.getRule("build_result").holdUntilFree).toBe(true);

    // 4. Run flagship Unreal red-build diagnosis through AstraDaemon with stub IDE navigation.
    const opened: Array<{ file: string; line: number; column?: number }> = [];
    const watchedEvents: Array<{ status: string; action?: string }> = [];
    const diagnosis = await daemon.diagnoseUnrealRedBuild({
      utterance: "what failed?",
      projectPath,
      pollIntervalMs: 50,
      onNextBuild: (ev) => {
        watchedEvents.push({ status: ev.parseResult.status, action: ev.evaluation?.action });
      },
      ideBridge: {
        listWorkspaces: () => [projectDir],
        openLocation: async (req) => {
          opened.push({ file: req.file, line: req.line, column: req.column });
          return {
            ok: true,
            file: req.file,
            line: req.line,
            column: req.column ?? 1,
            source: "ide",
            clientId: "mock-vscode",
          };
        },
      },
    });
    expect(diagnosis.ok).toBe(true);
    expect(diagnosis.status).toBe("red");
    expect(opened).toEqual([{ file: cppPath, line: 3, column: 28 }]);

    // Verify Shared Attention, Character State (synced to MoodStateChannel), and Mission Inbox all converged.
    expect(daemon.getSharedAttention()?.getState().current?.projectPath).toBe(projectPath);
    expect(daemon.getCharacterStateMachine().snapshot().state).toBe("error_alert");
    expect(daemon.getMoodChannel().snapshot().characterState?.state).toBe("error_alert");

    const inboxBefore = await attached.getMissionInbox();
    expect(inboxBefore.ok).toBe(true);
    expect(inboxBefore.inbox?.activeObjective?.taskId).toBe("unreal-build:ResonantBeta");
    expect(inboxBefore.inbox?.verifiedOutcomes.some((v) => v.label.includes("Jumped VS Code"))).toBe(
      true,
    );

    // 5. Simulate entering a game -> next build succeeds while gaming (held) -> game ends -> recap flushes.
    daemon.getProactiveTuning()?.beginGameMatch("EldenRing.exe");
    await appendFile(
      logPath,
      "\nRunning UnrealBuildTool: dotnet UnrealBuildTool.dll ResonantBetaEditor Linux Development\nBUILD SUCCESSFUL\nTotal execution time: 4.12 seconds\n",
      "utf8",
    );
    await diagnosis.watcher?.checkNow();
    await vi.waitFor(() => expect(watchedEvents.length).toBe(1), { timeout: 2_000 });
    expect(watchedEvents[0]?.status).toBe("green");
    expect(watchedEvents[0]?.action).toBe("hold_busy");

    const recap = daemon.getProactiveTuning()?.endGameMatch();
    expect(recap?.category).toBe("post_activity_recap");
    expect(daemon.getCharacterStateMachine().snapshot().state).toBe("recap");
    expect(daemon.getMoodChannel().snapshot().characterState?.state).toBe("recap");

    // Wait for async Mission Inbox verified outcome chained from recap emission.
    await vi.waitFor(
      async () => {
        await daemon.getMissionInbox()?.flush();
        const whereViaAttached = await attached.actMissionInbox({ action: "where_were_we" });
        expect(whereViaAttached.ok).toBe(true);
        expect(whereViaAttached.whereWereWe?.objective?.taskId).toBe("unreal-build:ResonantBeta");
        expect(
          whereViaAttached.whereWereWe?.verified.some((v) => v.label.includes("build succeeded")),
        ).toBe(true);
      },
      { timeout: 2_000 },
    );

    // 6. Fast voice zero-LLM "Where were we?" returns the exact same Mission Inbox task.
    const fast = await daemon.handleFastVoiceUtterance("where were we", { source: "voice" });
    expect(fast.matched).toBe(true);
    if (!fast.matched) throw new Error("Expected fast voice command match.");
    expect(fast.ok).toBe(true);
    expect(fast.reply).toContain("ResonantBeta");

    // 7. Durable AgentQueueManager seals state cleanly in the daemon's EncryptedStore dataDir.
    const encryptedStore = daemon.getEncryptedStore();
    if (!encryptedStore) throw new Error("Expected daemon EncryptedStore to be initialized.");
    const durableStore = new DurableExecutionStore({
      statePath: join(dataDir, "durable-execution.json"),
      encryptedStore,
    });
    const queue = new AgentQueueManager({ durableStore });
    await queue.enqueue({ title: "Verify post-merge durable checkpoint", idempotent: true });
    await durableStore.flush();
    expect(existsSync(join(dataDir, "durable-execution.enc"))).toBe(true);
    expect(existsSync(join(dataDir, "mission-inbox.enc"))).toBe(true);
  });
});
