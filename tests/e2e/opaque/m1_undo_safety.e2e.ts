import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ChatSessionModelFunctions } from "node-llama-cpp";
import { afterEach, describe, expect, it } from "vitest";
import { ActionLog } from "../../../src/core/actionLog.ts";
import { Brain } from "../../../src/core/brain.ts";
import { ConfigStore } from "../../../src/core/config.ts";
import type { LocalEngine } from "../../../src/core/engine.ts";
import type { EnvironmentFacts } from "../../../src/core/environment.ts";
import { MemoryStore } from "../../../src/core/memory.ts";
import { TOOLS } from "../../../src/core/permissions.ts";
import { canonical } from "../../../src/core/riskRules.ts";
import { SnapshotUndoManager } from "../../../src/core/snapshotUndo.ts";
import { HerStore } from "../../../src/core/store.ts";
import type { BrainEvent } from "../../../src/shared/ipc.ts";
import { startIsolatedDaemon } from "./helpers/daemonDriver.ts";
import { createIsolatedE2eEnv, type IsolatedE2eEnv } from "./helpers/envIsolation.ts";

const activeEnvs: IsolatedE2eEnv[] = [];

async function makeIsolatedEnv(name: string): Promise<IsolatedE2eEnv> {
  const env = await createIsolatedE2eEnv(name);
  activeEnvs.push(env);
  return env;
}

async function runBrainWithScriptedTool(
  env: IsolatedE2eEnv,
  manager: SnapshotUndoManager,
  actionLog: ActionLog,
  toolName: string,
  toolInput: Record<string, unknown>,
): Promise<{ toolResult: string; events: BrainEvent[] }> {
  const config = new ConfigStore(join(env.dataDir, "config.json"));
  await config.load();
  const memory = new MemoryStore(join(env.dataDir, "memory.json"));
  await memory.load();

  let capturedResult = "";
  const events: BrainEvent[] = [];
  const savedHistory: unknown[] = [];
  let brainRef: Brain | null = null;

  const mockEngine = {
    getHistory: () => [...savedHistory],
    setHistory: (items: unknown[]) => {
      savedHistory.length = 0;
      savedHistory.push(...items);
    },
    renew: () => undefined,
    modelChoice: () => "auto",
    modelLabel: () => "mock-local",
    isLoaded: () => true,
    load: async () => undefined,
    unload: async () => undefined,
    dispose: async () => undefined,
    countTokens: () => 16,
    brainInfo: async () => ({ label: "mock-local" }),
    routeSummary: () => ({ activeTaskId: "default", binding: null, offline: null }),
    meter: () => ({
      held: 16,
      used: 16,
      budget: 8192,
      kind: "local",
      provider: "local-llama",
      offline: null,
    }),
    session: async () => ({
      prompt: async (
        _text: string,
        opts: {
          functions?: ChatSessionModelFunctions;
          onTextChunk?: (delta: string) => void;
        },
      ) => {
        const fnMap = (opts.functions ?? {}) as Record<
          string,
          { handler?: (input: Record<string, unknown>) => Promise<string> }
        >;
        const targetFn = fnMap[toolName];
        if (!targetFn?.handler) {
          throw new Error(`Expected tool "${toolName}" to be offered to Brain session.`);
        }
        capturedResult = await targetFn.handler(toolInput);
        opts.onTextChunk?.("Done.");
        return "Done.";
      },
      decide: async () => ({ claimed: { value: 0 } }),
    }),
    anchor: async () => undefined,
    wordBias: () => null,
    refresh: () => undefined,
    restingNow: () => undefined,
    hooks: () => null,
  } as unknown as LocalEngine;

  const envFacts: EnvironmentFacts = {
    userName: "e2e-user",
    home: env.homeDir,
    workspace: env.workspaceDir,
    osName: "Linux",
    desktop: "none",
    commands: new Set(),
  };

  const brain = new Brain({
    config,
    memory,
    environment: envFacts,
    engine: mockEngine,
    historyFile: join(env.dataDir, "history.json"),
    actions: actionLog,
    snapshotUndo: manager,
    privateDirs: [env.dataDir],
    emit: (ev) => {
      events.push(ev);
      if (ev.type === "permission" && brainRef) {
        queueMicrotask(() => brainRef?.answerPermission(ev.request.id, "allow"));
      }
    },
  });
  brainRef = brain;

  await env.scopedProcessEnv(async () => {
    brain.send(`Run ${toolName}`);
    await brain.whenIdle();
  });
  await brain.dispose();

  return { toolResult: capturedResult, events };
}

afterEach(async () => {
  while (activeEnvs.length > 0) {
    const env = activeEnvs.pop();
    if (env) {
      await env.dispose();
    }
  }
});

describe("E2E-M1 F02: Workspace Undo Safety & Regression", () => {
  it("[Tier 1][F02] snapshots only targeted paths for run_command without copying unrelated workspace files", async () => {
    const env = await makeIsolatedEnv("f02-t1-targeted-only");
    const essayPath = join(env.workspaceDir, "essay.md");
    const notesPath = join(env.workspaceDir, "notes.txt");
    const targetPath = join(env.workspaceDir, "target.txt");
    await writeFile(essayPath, "Important essay v1\n", "utf8");
    await writeFile(notesPath, "Unrelated notes\n", "utf8");

    const store = new HerStore(":memory:");
    const actionLog = new ActionLog(join(env.dataDir, "actions.jsonl"), 100, store);
    await actionLog.load();
    const manager = new SnapshotUndoManager({
      unsealedForTestsOnly: true,
      snapshotRoot: join(env.dataDir, "snapshots"),
      actionLog,
      home: env.homeDir,
    });

    await runBrainWithScriptedTool(env, manager, actionLog, TOOLS.runCommand, {
      command: "echo hello > target.txt",
      why: "Write only target.txt",
    });

    // On Windows cmd.exe's echo writes the space before `>` as well, and ends the line with CR LF.
    expect(await readFile(targetPath, "utf8")).toBe(
      process.platform === "win32" ? "hello \r\n" : "hello\n",
    );
    const snapId = actionLog.recent(5).find((e) => e.snapshotId)?.snapshotId ?? "";
    expect(snapId).toMatch(/^snap-/);

    const record = await manager.getSnapshot(snapId);
    expect(record).not.toBeNull();
    const wsCanon = await canonical(env.workspaceDir);
    const essayCanon = await canonical(essayPath);
    const notesCanon = await canonical(notesPath);
    const targetCanon = await canonical(targetPath);

    const targetPaths = (record?.targets ?? []).map((t) => t.path);
    expect(targetPaths).not.toContain(wsCanon);
    expect(targetPaths).not.toContain(env.workspaceDir);
    expect(targetPaths).not.toContain(essayCanon);
    expect(targetPaths).not.toContain(notesCanon);
    expect(targetPaths.some((p) => p === targetPath || p === targetCanon)).toBe(true);

    store.close();
  });

  it("[Tier 1][F02] restores overwritten and newly created files cleanly via undo() and daemon safety.undo RPC", async () => {
    const env = await makeIsolatedEnv("f02-t1-clean-restore");
    const existingFile = join(env.workspaceDir, "draft.txt");
    const createdFile = join(env.workspaceDir, "created.txt");
    await writeFile(existingFile, "original draft\n", { encoding: "utf8", mode: 0o640 });
    await chmod(existingFile, 0o640);

    const store = new HerStore(":memory:");
    const actionLog = new ActionLog(join(env.dataDir, "actions.jsonl"), 100, store);
    await actionLog.load();
    const manager = new SnapshotUndoManager({
      unsealedForTestsOnly: true,
      snapshotRoot: join(env.dataDir, "snapshots"),
      actionLog,
      home: env.homeDir,
    });

    await runBrainWithScriptedTool(env, manager, actionLog, TOOLS.writeFile, {
      path: existingFile,
      content: "rewritten draft\n",
    });
    expect(await readFile(existingFile, "utf8")).toBe("rewritten draft\n");

    await runBrainWithScriptedTool(env, manager, actionLog, TOOLS.writeFile, {
      path: createdFile,
      content: "brand new\n",
    });
    expect(existsSync(createdFile)).toBe(true);

    const recent = actionLog.recent(10);
    const createSnapId = recent[0]?.snapshotId ?? "";
    const overwriteSnapId = recent[1]?.snapshotId ?? "";

    const daemon = await startIsolatedDaemon(env, { mode: "in-process" });
    const undoCreate = await daemon.rpc<{ ok: boolean; removedPaths: string[] }>("safety.undo", {
      snapshotId: createSnapId,
    });
    expect(undoCreate.ok).toBe(true);
    expect(existsSync(createdFile)).toBe(false);

    const undoOverwrite = await daemon.rpc<{ ok: boolean; restoredPaths: string[] }>("safety.undo", {
      snapshotId: overwriteSnapId,
    });
    expect(undoOverwrite.ok).toBe(true);
    expect(await readFile(existingFile, "utf8")).toBe("original draft\n");
    // Windows has no POSIX modes (a file reads 0o666, or 0o444 when read-only).
    if (process.platform !== "win32") {
      expect((await stat(existingFile)).mode & 0o777).toBe(0o640);
    }
    expect(actionLog.verifyChain().ok).toBe(true);

    await daemon.stop();
    store.close();
  });

  it("[Tier 1][F02] creates a pre-undo snapshot of live state before restoring", async () => {
    const env = await makeIsolatedEnv("f02-t1-pre-undo-snapshot");
    const targetFile = join(env.workspaceDir, "config.txt");
    await writeFile(targetFile, "v1-before\n", "utf8");

    const actionLog = new ActionLog(join(env.dataDir, "actions.jsonl"));
    const manager = new SnapshotUndoManager({
      unsealedForTestsOnly: true,
      snapshotRoot: join(env.dataDir, "snapshots"),
      actionLog,
      home: env.homeDir,
    });

    await runBrainWithScriptedTool(env, manager, actionLog, TOOLS.writeFile, {
      path: targetFile,
      content: "v2-after-action\n",
    });

    const beforeUndoList = await manager.listSnapshots(50);
    expect(beforeUndoList).toHaveLength(1);
    const snapId = beforeUndoList[0]?.snapshotId ?? "";

    const undoRes = await manager.undo(snapId);
    expect(undoRes.ok).toBe(true);
    expect(await readFile(targetFile, "utf8")).toBe("v1-before\n");

    const afterUndoList = await manager.listSnapshots(50);
    expect(afterUndoList.length).toBeGreaterThan(1);
    const preUndoSnap = afterUndoList.find((s) => s.snapshotId !== snapId);
    expect(preUndoSnap).toBeDefined();
    expect(preUndoSnap?.targets.some((t) => t.path === targetFile || t.path.endsWith("/config.txt"))).toBe(true);
  });

  it("[Tier 1][F02] passes the essay.md / new-chapter.md regression without overwriting externally modified essay.md", async () => {
    const env = await makeIsolatedEnv("f02-t1-essay-new-chapter-regression");
    const essayFile = join(env.workspaceDir, "essay.md");
    const newChapterFile = join(env.workspaceDir, "new-chapter.md");
    await writeFile(essayFile, "Chapter 1: Initial draft.\n", "utf8");

    const actionLog = new ActionLog(join(env.dataDir, "actions.jsonl"));
    const manager = new SnapshotUndoManager({
      unsealedForTestsOnly: true,
      snapshotRoot: join(env.dataDir, "snapshots"),
      actionLog,
      home: env.homeDir,
    });

    // Step 1: Agent creates new-chapter.md via run_command
    await runBrainWithScriptedTool(env, manager, actionLog, TOOLS.runCommand, {
      command: 'echo "# Chapter 2" > new-chapter.md',
      why: "Create new-chapter.md",
    });
    expect(existsSync(newChapterFile)).toBe(true);

    // Step 2: User edits essay.md externally
    const userUpdatedEssay = "Chapter 1: Initial draft.\nParagraph written manually by user.\n";
    await writeFile(essayFile, userUpdatedEssay, "utf8");

    // Step 3: Undo the new-chapter.md action -> new-chapter.md removed, essay.md untouched
    const snapId = actionLog.recent(5).find((e) => e.snapshotId)?.snapshotId ?? "";
    expect(snapId).toMatch(/^snap-/);
    const undoRes = await manager.undo(snapId);
    expect(undoRes.ok).toBe(true);
    expect(existsSync(newChapterFile)).toBe(false);
    expect(await readFile(essayFile, "utf8")).toBe(userUpdatedEssay);
  });

  it("[Tier 1][F02] logs accurate undo audit metadata without claiming asked:true by:her when unprompted", async () => {
    const env = await makeIsolatedEnv("f02-t1-audit-metadata");
    const targetFile = join(env.workspaceDir, "audit-check.txt");
    await writeFile(targetFile, "initial\n", "utf8");

    const store = new HerStore(":memory:");
    const actionLog = new ActionLog(join(env.dataDir, "actions.jsonl"), 100, store);
    await actionLog.load();
    const manager = new SnapshotUndoManager({
      unsealedForTestsOnly: true,
      snapshotRoot: join(env.dataDir, "snapshots"),
      actionLog,
      home: env.homeDir,
    });

    await runBrainWithScriptedTool(env, manager, actionLog, TOOLS.writeFile, {
      path: targetFile,
      content: "changed\n",
    });
    const snapId = actionLog.recent(5).find((e) => e.snapshotId)?.snapshotId ?? "";

    const undoRes = await manager.undo(snapId);
    expect(undoRes.ok).toBe(true);

    const undoEntry = actionLog.recent(10).find((e) => e.tool === "snapshot_undo");
    expect(undoEntry).toBeDefined();
    expect(undoEntry?.asked).toBe(false);
    expect(undoEntry?.by).not.toBe("her");
    expect(actionLog.verifyChain().ok).toBe(true);
    store.close();
  });

  it("[Tier 2][F02] warns undo is unavailable and skips full-workspace snapshot when run_command targets are unknown", async () => {
    const env = await makeIsolatedEnv("f02-t2-unknown-targets-warn");
    const preciousFile = join(env.workspaceDir, "precious.md");
    await writeFile(preciousFile, "Do not snapshot entire workspace\n", "utf8");

    const actionLog = new ActionLog(join(env.dataDir, "actions.jsonl"));
    const manager = new SnapshotUndoManager({
      unsealedForTestsOnly: true,
      snapshotRoot: join(env.dataDir, "snapshots"),
      actionLog,
      home: env.homeDir,
    });

    const { toolResult } = await runBrainWithScriptedTool(env, manager, actionLog, TOOLS.runCommand, {
      command: 'OUT=dynamic.txt; echo hi > "$OUT"',
      why: "Write dynamic filename",
    });

    expect(toolResult).toMatch(/undo\s+(?:is\s+)?unavailable|cannot\s+undo|no\s+undo/i);
    const snapshots = await manager.listSnapshots(50);
    expect(snapshots).toHaveLength(0);
  });

  it("[Tier 2][F02] hash-checks live target before restoring, skips externally modified file, and reports conflict", async () => {
    const env = await makeIsolatedEnv("f02-t2-hash-conflict");
    const reportFile = join(env.workspaceDir, "report.txt");
    await writeFile(reportFile, "v1-original\n", "utf8");

    const actionLog = new ActionLog(join(env.dataDir, "actions.jsonl"));
    const manager = new SnapshotUndoManager({
      unsealedForTestsOnly: true,
      snapshotRoot: join(env.dataDir, "snapshots"),
      actionLog,
      home: env.homeDir,
    });

    await runBrainWithScriptedTool(env, manager, actionLog, TOOLS.writeFile, {
      path: reportFile,
      content: "v2-agent-write\n",
    });
    expect(await readFile(reportFile, "utf8")).toBe("v2-agent-write\n");

    // External modification after the action completed
    await writeFile(reportFile, "v3-user-external-edit\n", "utf8");

    const snapId = actionLog.recent(5).find((e) => e.snapshotId)?.snapshotId ?? "";
    const undoRes = await manager.undo(snapId);

    expect(undoRes.ok).toBe(false);
    expect(undoRes.skippedPaths.length).toBeGreaterThanOrEqual(1);
    expect(undoRes.skippedPaths.some((s) => /conflict|modified|changed|hash/i.test(s.reason))).toBe(true);
    expect(await readFile(reportFile, "utf8")).toBe("v3-user-external-edit\n");
  });

  it("[Tier 2][F02] reports partial directory captures as failures rather than ok:true", async () => {
    const env = await makeIsolatedEnv("f02-t2-partial-capture-fails");
    const partialDir = join(env.workspaceDir, "partial-dir");
    await mkdir(partialDir, { recursive: true });
    for (let i = 1; i <= 5; i += 1) {
      await writeFile(join(partialDir, `file-${i}.txt`), `payload-${i}\n`, "utf8");
    }

    const manager = new SnapshotUndoManager({
      unsealedForTestsOnly: true,
      snapshotRoot: join(env.dataDir, "snapshots"),
      home: env.homeDir,
      enableNativeSnapshots: false,
      maxFilesPerDir: 2,
    });

    let captureFailed = false;
    let capturedId = "";
    try {
      const rec = await manager.capturePreChange({
        tool: TOOLS.runCommand,
        paths: [partialDir],
        workspace: env.workspaceDir,
        reason: "partial-capture-test",
      });
      capturedId = rec.snapshotId;
    } catch {
      captureFailed = true;
    }

    if (!captureFailed) {
      const undoRes = await manager.undo(capturedId);
      expect(undoRes.ok).toBe(false);
    } else {
      expect(captureFailed).toBe(true);
    }
  });

  it("[Tier 2][F02] enforces total snapshot storage cap and prunes oldest snapshots", async () => {
    const env = await makeIsolatedEnv("f02-t2-storage-cap-prune");
    const bigFile = join(env.workspaceDir, "big.bin");
    const payload = Buffer.alloc(9 * 1024 * 1024, 0x41); // 9 MiB per snapshot -> 60 * 9 MiB = 540 MiB

    let currentMs = Date.now() - 45 * 24 * 60 * 60 * 1000;
    const manager = new SnapshotUndoManager({
      unsealedForTestsOnly: true,
      snapshotRoot: join(env.dataDir, "snapshots"),
      home: env.homeDir,
      enableNativeSnapshots: false,
      now: () => new Date(currentMs),
    });

    let newestSnapId = "";
    for (let i = 0; i < 60; i += 1) {
      payload[0] = i & 0xff;
      await writeFile(bigFile, payload);
      currentMs += 18 * 60 * 60 * 1000; // advance ~18h each iteration
      const rec = await manager.capturePreChange({
        tool: TOOLS.writeFile,
        paths: [bigFile],
        workspace: env.workspaceDir,
        reason: `iter-${i}`,
      });
      newestSnapId = rec.snapshotId;
    }

    const retained = await manager.listSnapshots(200);
    expect(retained.length).toBeLessThan(60);
    expect(retained.some((s) => s.snapshotId === newestSnapId)).toBe(true);
  });

  it("[Tier 2][F02] bounds macOS tmutil localsnapshot creation across repeated directory captures", async () => {
    const env = await makeIsolatedEnv("f02-t2-bounded-tmutil");
    const targetDir = join(env.workspaceDir, "mac-dir");
    await mkdir(targetDir, { recursive: true });
    await writeFile(join(targetDir, "item.txt"), "hello", "utf8");

    let currentMs = 1_700_000_000_000;
    let tmutilCreateCalls = 0;

    const macManager = new SnapshotUndoManager({
      unsealedForTestsOnly: true,
      snapshotRoot: join(env.dataDir, "snapshots"),
      home: env.homeDir,
      platform: "darwin",
      enableNativeSnapshots: true,
      now: () => new Date(currentMs),
      exec: async (program, args) => {
        if (program === "tmutil" && args[0] === "localsnapshot") {
          tmutilCreateCalls += 1;
          return { stdout: `Created local snapshot: 2026-12-02-00000${tmutilCreateCalls}`, stderr: "" };
        }
        if (program === "tmutil" && args[0] === "listlocalsnapshots") {
          return { stdout: "", stderr: "" };
        }
        if (program === "cp" && args[0] === "-c") {
          throw new Error("apfs clone unavailable in linux test");
        }
        return { stdout: "", stderr: "" };
      },
    });

    for (let i = 0; i < 6; i += 1) {
      currentMs += 5_000;
      await macManager.capturePreChange({
        tool: TOOLS.runCommand,
        paths: [targetDir],
        workspace: env.workspaceDir,
        reason: `mac-capture-${i}`,
      });
    }

    expect(tmutilCreateCalls).toBeLessThanOrEqual(1);
  });
});
