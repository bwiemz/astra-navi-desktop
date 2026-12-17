import type * as NodeFs from "node:fs";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// The build watchers here look only when a test calls `checkNow`. Left on, the folder watch on
// Saved/Logs looks by itself as soon as a log is written: before the test has set the log's time,
// so the ledger keeps the real clock's time, and perhaps before `checkNow`, which then finds
// nothing new. A watcher that cannot watch a folder goes on with its poll, set to 60 s below.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  const watch = (...args: Parameters<typeof NodeFs.watch>): NodeFs.FSWatcher => {
    if (String(args[0]).endsWith(join("Saved", "Logs"))) {
      throw new Error("the folder watch is off in this test file");
    }
    return actual.watch(...args);
  };
  return { ...actual, watch };
});

import { UniversalBuildWatcher } from "../src/core/buildWatcher.ts";
import { attachCalmProactivityFabric } from "../src/core/calmProactivityFabric.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { Initiative } from "../src/core/initiative.ts";
import { exportProfileBackup, importProfileBackup } from "../src/core/profileBackup.ts";
import {
  canonicalizeProjectPath,
  deriveProjectId,
  PROJECT_WATCH_LEDGER_SEALED_FILE,
  ProjectWatchLedger,
  readGitHeadContextSync,
  resolveBuildLogBranchProvenance,
  type ProjectWatchGameSummary,
  type ProjectWatchListSnapshot,
  type ProjectWatchRecordBuildResult,
  type ProjectWatchRetireAlertResult,
  type ProjectWatchSelectResult,
  type ProjectWatchUpdateMemoryResult,
} from "../src/core/projectWatchLedger.ts";
import {
  AsyncLongBuildTracker,
  diagnoseRedBuild,
  extractUnrealBuildTarget,
  parseUnrealBuildLog,
  watchNextBuild,
} from "../src/core/unrealBuildWatch.ts";
import {
  auditDataDir,
  dataKeysOf,
  describeFinding,
  makeRig,
  newDaemon,
  PROBE,
  rpc,
  textNeedles,
} from "./helpers/zpDataDir.ts";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(
        () => undefined,
      );
    }
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("ProjectWatchLedger & Multi-Project/Per-Target Unreal Build Mastery (PR 3)", () => {
  it("disambiguates two same-named projects (/ws-a/OrionGame vs /ws-b/OrionGame) with zero cross-project bleed and fail-closed ambiguity", async () => {
    const root = await makeTempDir("astra-sky-same-name-");
    const wsA = join(root, "ws-a", "OrionGame");
    const wsB = join(root, "ws-b", "OrionGame");
    await mkdir(wsA, { recursive: true });
    await mkdir(wsB, { recursive: true });
    await writeFile(join(wsA, "OrionGame.uproject"), '{"FileVersion":3}', "utf8");
    await writeFile(join(wsB, "OrionGame.uproject"), '{"FileVersion":3}', "utf8");

    const enc = new EncryptedStore({
      dataDir: join(root, "data"),
      passphrase: "same-name-passphrase",
    });
    const ledger = new ProjectWatchLedger(join(root, "data", "project-watch-ledger.json"), {
      encryptedStore: enc,
    });
    await ledger.load();

    // Passing the .uproject file path or the project directory resolves to the same canonical identity.
    const selA = await ledger.selectProject({
      canonicalPath: join(wsA, "OrionGame.uproject"),
      branch: "main",
      commitSha: "aaaa1111",
      selectedTarget: "Server",
    });
    const selB = await ledger.selectProject({
      canonicalPath: wsB,
      branch: "release/2.0",
      commitSha: "bbbb2222",
      selectedTarget: "Editor",
    });

    expect(selA.ok).toBe(true);
    expect(selB.ok).toBe(true);
    const projA = selA.project;
    const projB = selB.project;
    if (!projA || !projB) throw new Error("Expected both same-named projects to be selected.");
    expect(projA.displayName).toBe("OrionGame");
    expect(projB.displayName).toBe("OrionGame");
    expect(projA.projectId).not.toBe(projB.projectId);
    expect(projA.canonicalPath).not.toBe(projB.canonicalPath);
    expect(canonicalizeProjectPath(join(wsA, "OrionGame.uproject")).canonicalPath).toBe(
      canonicalizeProjectPath(wsA).canonicalPath,
    );
    expect(deriveProjectId(projA.canonicalPath, "OrionGame")).toBe(projA.projectId);

    // Record a Server failure ONLY in ws-a/OrionGame.
    const failA = await ledger.recordBuild({
      canonicalPath: wsA,
      targetName: "Server",
      status: "failed",
      buildRevision: 10,
      logTimestampMs: 1_700_000_010_000,
      branch: "main",
      firstError: {
        file: "Source/OrionGame/Net/ReplicationGraph.cpp",
        line: 218,
        column: 12,
        code: "C2065",
        message: "'MaxReplicators': undeclared identifier",
      },
    });
    expect(failA.accepted).toBe(true);

    // Zero cross-project bleed into ws-b/OrionGame!
    const snapA = ledger.getProject(projA.projectId);
    const snapB = ledger.getProject(projB.projectId);
    expect(snapA?.targets["Server"]?.status).toBe("failed");
    expect(snapA?.targets["Server"]?.firstError?.file).toBe(
      "Source/OrionGame/Net/ReplicationGraph.cpp",
    );
    expect(snapA?.targets["Server"]?.firstError?.line).toBe(218);
    expect(Object.keys(snapB?.targets ?? {})).toEqual([]);

    // Display-name-only lookup when two same-named projects exist MUST fail closed with both candidates.
    const ambigSelect = await ledger.selectProject({ displayName: "OrionGame" });
    expect(ambigSelect.ok).toBe(false);
    expect(ambigSelect.reason).toBe("ambiguous_project");
    expect(ambigSelect.candidates).toHaveLength(2);

    const ambigBuild = await ledger.recordBuild({
      displayName: "OrionGame",
      targetName: "Server",
      status: "succeeded",
      buildRevision: 11,
      logTimestampMs: 1_700_000_020_000,
    });
    expect(ambigBuild.accepted).toBe(false);
    expect(ambigBuild.reason).toBe("ambiguous_project");
    expect(ledger.getProject(projA.projectId)?.targets["Server"]?.status).toBe("failed");

    // Cross-wired projectId + wrong canonicalPath MUST fail closed (`project_path_mismatch`).
    const mismatch = await ledger.recordBuild({
      projectId: projA.projectId,
      canonicalPath: wsB,
      targetName: "Server",
      status: "succeeded",
      buildRevision: 12,
      logTimestampMs: 1_700_000_030_000,
    });
    expect(mismatch.accepted).toBe(false);
    expect(mismatch.reason).toBe("project_path_mismatch");
    expect(ledger.getProject(projA.projectId)?.targets["Server"]?.status).toBe("failed");
  });

  it("rejects old-branch build logs after a branch switch even with higher revision or newer timestamp", async () => {
    const root = await makeTempDir("astra-sky-branch-");
    const projDir = join(root, "OrionGame");
    await mkdir(projDir, { recursive: true });
    const enc = new EncryptedStore({
      dataDir: join(root, "data"),
      passphrase: "branch-switch-passphrase",
    });
    const ledger = new ProjectWatchLedger(join(root, "data", "project-watch-ledger.json"), {
      encryptedStore: enc,
    });

    const selected = await ledger.selectProject({
      canonicalPath: projDir,
      branch: "main",
      commitSha: "1111aaaa",
      selectedTarget: "Server",
    });
    expect(selected.ok).toBe(true);
    const projectId = selected.project?.projectId ?? "";
    expect(projectId).toBeTruthy();

    const mainFail = await ledger.recordBuild({
      projectId,
      targetName: "Server",
      status: "failed",
      buildRevision: 5,
      logTimestampMs: 1_700_000_100_000,
      branch: "main",
      firstError: {
        file: "Source/OrionGame/Server/Auth.cpp",
        line: 42,
        message: "old main branch compile error",
      },
    });
    expect(mainFail.accepted).toBe(true);

    // User switches branch to feature/netcode-v2.
    const switched = await ledger.updateMemory({
      projectId,
      branch: "feature/netcode-v2",
      commitSha: "2222bbbb",
    });
    expect(switched.ok).toBe(true);
    expect(switched.branchSwitched).toBe(true);
    expect(switched.previousBranch).toBe("main");

    // Late log from old branch "main" with HIGHER buildRevision and NEWER timestamp MUST be rejected.
    const oldBranchLog = await ledger.recordBuild({
      projectId,
      targetName: "Server",
      status: "failed",
      buildRevision: 99,
      logTimestampMs: 1_700_000_999_000,
      branch: "main",
      firstError: {
        file: "Source/OrionGame/Server/StaleOldBranch.cpp",
        line: 777,
        message: "should never overwrite active branch",
      },
    });
    expect(oldBranchLog.accepted).toBe(false);
    expect(oldBranchLog.reason).toBe("branch_mismatch");
    expect(oldBranchLog.announcementAction).toBe("silent");

    const afterReject = ledger.getProject(projectId);
    expect(afterReject?.branch).toBe("feature/netcode-v2");
    expect(afterReject?.targets["Server"]?.buildRevision).toBe(5);
    expect(afterReject?.targets["Server"]?.firstError?.file).toBe("Source/OrionGame/Server/Auth.cpp");

    // Active branch log is accepted cleanly and retires the alert once.
    const activeBranchPass = await ledger.recordBuild({
      projectId,
      targetName: "Server",
      status: "succeeded",
      buildRevision: 6,
      logTimestampMs: 1_700_000_200_000,
      branch: "feature/netcode-v2",
      commitSha: "3333cccc",
    });
    expect(activeBranchPass.accepted).toBe(true);
    expect(activeBranchPass.retiredNow).toBe(true);
    expect(activeBranchPass.retiredAlertId).toBe(mainFail.alertId);
  });

  it("rejects late-arriving old logs (older revision or timestamp) and never resurrects a retired alert", async () => {
    const root = await makeTempDir("astra-sky-late-log-");
    const projDir = join(root, "OrionGame");
    await mkdir(projDir, { recursive: true });
    const enc = new EncryptedStore({
      dataDir: join(root, "data"),
      passphrase: "late-log-passphrase",
    });
    const ledger = new ProjectWatchLedger(join(root, "data", "project-watch-ledger.json"), {
      encryptedStore: enc,
    });

    const { project } = await ledger.selectProject({
      canonicalPath: projDir,
      branch: "main",
      selectedTarget: "Server",
    });
    const projectId = project?.projectId ?? "";
    expect(projectId).toBeTruthy();

    // 1. Failing build rev 10 opens alert.
    const fail10 = await ledger.recordBuild({
      projectId,
      targetName: "Server",
      status: "failed",
      buildRevision: 10,
      logTimestampMs: 1_700_001_000_000,
      branch: "main",
      firstError: {
        file: "Source/OrionGame/Server/PacketQueue.cpp",
        line: 88,
        message: "expected ';' before '}' token",
      },
    });
    expect(fail10.accepted).toBe(true);
    expect(fail10.alertId).toBeTruthy();

    // 2. Clean retry rev 11 retires the alert strictly once.
    const pass11 = await ledger.recordBuild({
      projectId,
      targetName: "Server",
      status: "succeeded",
      buildRevision: 11,
      logTimestampMs: 1_700_002_000_000,
      branch: "main",
    });
    expect(pass11.accepted).toBe(true);
    expect(pass11.retiredNow).toBe(true);
    expect(pass11.retiredAlertId).toBe(fail10.alertId);
    expect(pass11.duplicateOperations).toBe(0);

    // 3a. Late failing log with lower buildRevision (10 < 11) -> rejected.
    const lateOldRev = await ledger.recordBuild({
      projectId,
      targetName: "Server",
      status: "failed",
      buildRevision: 10,
      logTimestampMs: 1_700_003_000_000,
      branch: "main",
      firstError: {
        file: "Source/OrionGame/Server/PacketQueue.cpp",
        line: 88,
        message: "late old rev failure",
      },
    });
    expect(lateOldRev.accepted).toBe(false);
    expect(lateOldRev.reason).toBe("stale_build_revision");

    // 3b. Late failing log with lower logTimestampMs -> rejected.
    const lateOldTs = await ledger.recordBuild({
      projectId,
      targetName: "Server",
      status: "failed",
      buildRevision: 12,
      logTimestampMs: 1_700_001_500_000,
      branch: "main",
      firstError: {
        file: "Source/OrionGame/Server/PacketQueue.cpp",
        line: 88,
        message: "late old timestamp failure",
      },
    });
    expect(lateOldTs.accepted).toBe(false);
    expect(lateOldTs.reason).toBe("stale_log_timestamp");

    // 3c. Late failing log reusing the retired alertId -> blocked from resurrection!
    const resurrectSameAlert = await ledger.recordBuild({
      projectId,
      targetName: "Server",
      status: "failed",
      buildRevision: 13,
      logTimestampMs: 1_700_004_000_000,
      branch: "main",
      alertId: fail10.alertId ?? "",
      firstError: {
        file: "Source/OrionGame/Server/PacketQueue.cpp",
        line: 88,
        message: "attempted alert resurrection",
      },
    });
    expect(resurrectSameAlert.accepted).toBe(false);
    expect(resurrectSameAlert.reason).toBe("retired_alert_resurrection_blocked");

    // 3d. Late failing log at the same revision as retirement (11) -> blocked.
    const sameRevFail = await ledger.recordBuild({
      projectId,
      targetName: "Server",
      status: "failed",
      buildRevision: 11,
      logTimestampMs: 1_700_005_000_000,
      branch: "main",
      firstError: {
        file: "Source/OrionGame/Server/PacketQueue.cpp",
        line: 88,
        message: "same rev regression",
      },
    });
    expect(sameRevFail.accepted).toBe(false);
    expect(sameRevFail.reason).toBe("retired_alert_resurrection_blocked");

    // Verify target remains cleanly succeeded & retired with zero regressions.
    const serverState = ledger.getProject(projectId)?.targets["Server"];
    expect(serverState?.status).toBe("succeeded");
    expect(serverState?.alertRetired).toBe(true);
    expect(serverState?.firstError).toBeNull();
    expect(serverState?.buildRevision).toBe(11);
  });

  it("keeps Editor success from masking Server failure during Game Mode and summarizes ONLY unresolved Server failure with exact file:line when the game ends", async () => {
    const rig = await makeRig("astra-sky-game-mode-", tempDirs);
    const projectDir = join(rig.workspace, "OrionGame");
    await mkdir(projectDir, { recursive: true });

    const daemon = newDaemon(rig);
    cleanups.push(() => daemon.stop());
    await daemon.start();

    // Select project with quietDuringGame enabled.
    const selected = (await rpc(daemon, "projectWatch.select", {
      canonicalPath: projectDir,
      branch: "main",
      commitSha: "deadbeef01",
      selectedTarget: "Server",
      quietDuringGame: true,
    })) as ProjectWatchSelectResult;
    expect(selected.ok).toBe(true);
    const projectId = selected.project?.projectId ?? "";
    expect(projectId).toBeTruthy();

    // Enter protected Game Mode via daemon ambientContinuity transition (zero game-surface touch).
    await daemon.getAmbientContinuity().onGameTransition(true);
    expect(daemon.getProjectWatchLedger()?.isGameModeActive()).toBe(true);

    // Server fails during game -> recorded silently, held during game!
    const serverFail = (await rpc(daemon, "projectWatch.recordBuild", {
      projectId,
      targetName: "Server",
      status: "failed",
      buildRevision: 20,
      logTimestampMs: 1_700_010_000_000,
      branch: "main",
      firstError: {
        file: "Source/OrionGame/Server/NetReplication.cpp",
        line: 314,
        column: 7,
        code: "C2039",
        message: "'SyncTick' is not a member of 'UNetDriver'",
      },
    })) as ProjectWatchRecordBuildResult;
    expect(serverFail.accepted).toBe(true);
    expect(serverFail.announcementAction).toBe("held_quiet_in_game");
    expect(serverFail.heldDuringGame).toBe(true);

    // Editor succeeds during game -> MUST NOT mask Server failure!
    const editorPass = (await rpc(daemon, "projectWatch.recordBuild", {
      projectId,
      targetName: "Editor",
      status: "succeeded",
      buildRevision: 21,
      logTimestampMs: 1_700_010_005_000,
      branch: "main",
      outcome: "Editor target built cleanly",
    })) as ProjectWatchRecordBuildResult;
    expect(editorPass.accepted).toBe(true);
    expect(editorPass.announcementAction).toBe("held_quiet_in_game");

    // Verify MissionInbox stayed silent during Game Mode (zero non-urgent interruptions while gaming).
    const inboxDuringGame = daemon.getMissionInbox()?.snapshot().items ?? [];
    expect(inboxDuringGame.filter((i) => i.taskId.startsWith("project-watch:"))).toEqual([]);

    // End Game Mode -> post-game summary MUST report ONLY unresolved Server failure + exact file:line!
    const summary = (await rpc(daemon, "projectWatch.gameSummary", {
      gameActive: false,
    })) as ProjectWatchGameSummary;
    expect(summary.gameModeActive).toBe(false);
    expect(summary.unresolvedCount).toBe(1);
    expect(summary.unresolvedFailures).toHaveLength(1);
    expect(summary.unresolvedFailures[0]?.targetName).toBe("Server");
    expect(summary.unresolvedFailures[0]?.fileLine).toBe(
      "Source/OrionGame/Server/NetReplication.cpp:314:7",
    );
    expect(summary.suppressedSucceededTargets.map((t) => t.targetName)).toEqual(["Editor"]);
    expect(summary.summaryText).toContain("Server");
    expect(summary.summaryText).toContain("Source/OrionGame/Server/NetReplication.cpp:314:7");
    expect(summary.summaryText).not.toContain("Editor");
  }, 60_000);

  it("persists zero-plaintext sealed ledger across real AstraDaemon restarts (CLM-60 cold-boot silence + single verified alert retirement across replays & restarts)", async () => {
    const rig = await makeRig("astra-sky-restart-", tempDirs);
    const projectDir = join(rig.workspace, "CanaryOrionProject");
    await mkdir(projectDir, { recursive: true });
    const branchCanary = "feature/canary-sky-branch-91";
    const noteCanary = "CanarySkyNoteWatchServerNetcode";
    const fileCanary = "Source/OrionGame/Server/CanaryMatchSession.cpp";

    // 1. Cold boot Daemon 1 -> verify CLM-60 zero cold-boot writes before any project is tracked!
    const d1 = newDaemon(rig);
    cleanups.push(() => d1.stop());
    await d1.start();
    expect(existsSync(join(rig.dataDir, PROJECT_WATCH_LEDGER_SEALED_FILE))).toBe(false);
    expect(existsSync(join(rig.dataDir, "project-watch-ledger.json"))).toBe(false);

    const listEmpty = (await rpc(d1, "projectWatch.list", {})) as ProjectWatchListSnapshot;
    expect(listEmpty.projects).toEqual([]);
    expect(existsSync(join(rig.dataDir, PROJECT_WATCH_LEDGER_SEALED_FILE))).toBe(false);

    // 2. Track project, record failing Server + passing Editor, edit notes, and stop Daemon 1.
    const sel = (await rpc(d1, "projectWatch.select", {
      canonicalPath: projectDir,
      branch: branchCanary,
      commitSha: "9f8e7d6c5b",
      selectedTarget: "Server",
      userNotes: noteCanary,
    })) as ProjectWatchSelectResult;
    expect(sel.ok).toBe(true);
    const projectId = sel.project?.projectId ?? "";
    expect(projectId).toBeTruthy();

    const failServer = (await rpc(d1, "projectWatch.recordBuild", {
      projectId,
      targetName: "Server",
      status: "failed",
      buildRevision: 40,
      logTimestampMs: 1_700_020_000_000,
      branch: branchCanary,
      firstError: {
        file: fileCanary,
        line: 94,
        column: 5,
        code: "C2065",
        message: "undeclared identifier 'SessionGuard'",
      },
    })) as ProjectWatchRecordBuildResult;
    expect(failServer.accepted).toBe(true);
    const alertId = failServer.alertId ?? "";
    expect(alertId).toBeTruthy();

    await rpc(d1, "projectWatch.recordBuild", {
      projectId,
      targetName: "Editor",
      status: "succeeded",
      buildRevision: 41,
      logTimestampMs: 1_700_020_005_000,
      branch: branchCanary,
    });

    await d1.stop();

    // 3. Audit dataDir: sealed `.enc` exists, zero plaintext file, zero canaries, zero zpDataDir findings!
    expect(existsSync(join(rig.dataDir, PROJECT_WATCH_LEDGER_SEALED_FILE))).toBe(true);
    expect(existsSync(join(rig.dataDir, "project-watch-ledger.json"))).toBe(false);
    const rawEnc = readFileSync(join(rig.dataDir, PROJECT_WATCH_LEDGER_SEALED_FILE), "utf8");
    expect(rawEnc).not.toContain(branchCanary);
    expect(rawEnc).not.toContain(noteCanary);
    expect(rawEnc).not.toContain(fileCanary);

    const zpFindings = await auditDataDir(rig.dataDir, {
      dataKeys: dataKeysOf(rig),
      needles: textNeedles([branchCanary, noteCanary, fileCanary, "CanaryOrionProject"]),
    });
    expect(zpFindings.map(describeFinding)).toEqual([]);

    // Profile backup round-trip carries `project-watch-ledger.enc` cleanly.
    const backupFile = join(rig.root, "project-watch-backup.anprof");
    const encForBackup = new EncryptedStore({
      dataDir: rig.dataDir,
      keyring: rig.keyring,
      secretBackend: PROBE,
    });
    const backupSummary = await exportProfileBackup(rig.dataDir, backupFile, {
      passphrase: "backup-passphrase-pr3",
      encryptedStore: encForBackup,
    });
    expect(backupSummary.files.map((f) => f.name)).toContain(PROJECT_WATCH_LEDGER_SEALED_FILE);

    const restoredDir = join(rig.root, "restored-data");
    await mkdir(restoredDir, { recursive: true });
    const restoredEnc = new EncryptedStore({
      dataDir: restoredDir,
      passphrase: "restored-store-passphrase",
    });
    const restoreRes = await importProfileBackup(backupFile, restoredDir, {
      passphrase: "backup-passphrase-pr3",
      targetEncryptedStore: restoredEnc,
    });
    expect(restoreRes.restoredFiles).toContain(PROJECT_WATCH_LEDGER_SEALED_FILE);

    // 4. Restart Daemon 2 on same dataDir -> remembers selected project, branch, commit & unresolved Server target!
    const d2 = newDaemon(rig);
    cleanups.push(() => d2.stop());
    await d2.start();

    const restoredList = (await rpc(d2, "projectWatch.list", {})) as ProjectWatchListSnapshot;
    expect(restoredList.selectedProjectId).toBe(projectId);
    const restoredProj = restoredList.projects.find((p) => p.projectId === projectId);
    expect(restoredProj?.branch).toBe(branchCanary);
    expect(restoredProj?.commitSha).toBe("9f8e7d6c5b");
    expect(restoredProj?.selectedTarget).toBe("Server");
    expect(restoredProj?.userNotes).toBe(noteCanary);
    expect(restoredProj?.targets["Editor"]?.status).toBe("succeeded");
    expect(restoredProj?.targets["Server"]?.status).toBe("failed");
    expect(restoredProj?.targets["Server"]?.firstError?.file).toBe(fileCanary);
    expect(restoredProj?.targets["Server"]?.firstError?.line).toBe(94);
    expect(restoredProj?.targets["Server"]?.alertId).toBe(alertId);
    expect(restoredProj?.targets["Server"]?.alertRetired).toBe(false);

    // Observe MissionInbox verified outcome broadcasts (which directly feed paired Phone SSE).
    let sseRetiredBroadcastCount = 0;
    const unsubInbox = d2.getMissionInbox()?.subscribe((snap) => {
      sseRetiredBroadcastCount = snap.verifiedOutcomes.filter(
        (o) => o.id === `pw-retired:${alertId}`,
      ).length;
    });
    cleanups.push(() => unsubInbox?.());

    // 5. Clean retry passes on Server -> retires alert EXACTLY ONCE!
    const cleanRetry = (await rpc(d2, "projectWatch.recordBuild", {
      projectId,
      targetName: "Server",
      status: "succeeded",
      buildRevision: 42,
      logTimestampMs: 1_700_020_020_000,
      branch: branchCanary,
    })) as ProjectWatchRecordBuildResult;
    expect(cleanRetry.accepted).toBe(true);
    expect(cleanRetry.retiredNow).toBe(true);
    expect(cleanRetry.retiredAlertId).toBe(alertId);
    expect(cleanRetry.duplicateOperations).toBe(0);

    // Replays: same retry event, newer green pass, AND explicit retireAlert -> ZERO duplicate retirements!
    const replaySame = (await rpc(d2, "projectWatch.recordBuild", {
      projectId,
      targetName: "Server",
      status: "succeeded",
      buildRevision: 42,
      logTimestampMs: 1_700_020_020_000,
      branch: branchCanary,
    })) as ProjectWatchRecordBuildResult;
    expect(replaySame.retiredNow).toBe(false);
    expect(replaySame.duplicateOperations).toBe(0);

    const replayNewGreen = (await rpc(d2, "projectWatch.recordBuild", {
      projectId,
      targetName: "Server",
      status: "succeeded",
      buildRevision: 43,
      logTimestampMs: 1_700_020_030_000,
      branch: branchCanary,
    })) as ProjectWatchRecordBuildResult;
    expect(replayNewGreen.retiredNow).toBe(false);
    expect(replayNewGreen.alreadyRetired).toBe(true);
    expect(replayNewGreen.duplicateRetirementSuppressed).toBe(true);
    expect(replayNewGreen.duplicateOperations).toBe(0);

    const replayExplicitRetire = (await rpc(d2, "projectWatch.retireAlert", {
      projectId,
      targetName: "Server",
      alertId,
    })) as ProjectWatchRetireAlertResult;
    expect(replayExplicitRetire.ok).toBe(true);
    expect(replayExplicitRetire.retiredNow).toBe(false);
    expect(replayExplicitRetire.alreadyRetired).toBe(true);
    expect(replayExplicitRetire.duplicateOperations).toBe(0);

    expect(sseRetiredBroadcastCount).toBe(1);
    const verifiedIds = (d2.getMissionInbox()?.snapshot().verifiedOutcomes ?? []).filter(
      (o) => o.id === `pw-retired:${alertId}`,
    );
    expect(verifiedIds).toHaveLength(1);

    await d2.stop();

    // 6. Restart Daemon 3 -> late failing rev 40 log & replay retireAlert STILL blocked/idempotent!
    const d3 = newDaemon(rig);
    cleanups.push(() => d3.stop());
    await d3.start();

    const lateAfterRestart = (await rpc(d3, "projectWatch.recordBuild", {
      projectId,
      targetName: "Server",
      status: "failed",
      buildRevision: 40,
      logTimestampMs: 1_700_020_000_000,
      branch: branchCanary,
      alertId,
      firstError: { file: fileCanary, line: 94, message: "late stale failure after restart" },
    })) as ProjectWatchRecordBuildResult;
    expect(lateAfterRestart.accepted).toBe(false);
    expect(lateAfterRestart.reason).toBe("retired_alert_resurrection_blocked");

    const retireAfterRestart = (await rpc(d3, "projectWatch.retireAlert", {
      alertId,
    })) as ProjectWatchRetireAlertResult;
    expect(retireAfterRestart.ok).toBe(true);
    expect(retireAfterRestart.retiredNow).toBe(false);
    expect(retireAfterRestart.alreadyRetired).toBe(true);
    expect(retireAfterRestart.duplicateOperations).toBe(0);

    const verifiedAfterRestart = (d3.getMissionInbox()?.snapshot().verifiedOutcomes ?? []).filter(
      (o) => o.id === `pw-retired:${alertId}`,
    );
    expect(verifiedAfterRestart).toHaveLength(1);
  }, 60_000);

  it("auto-updates ProjectWatchLedger from real UnrealBuildWatcher, diagnoseRedBuild, AsyncLongBuildTracker, and UniversalBuildWatcher", async () => {
    const root = await makeTempDir("astra-sky-watchers-");
    const projDir = join(root, "OrionGame");
    const logsDir = join(projDir, "Saved", "Logs");
    await mkdir(logsDir, { recursive: true });
    await mkdir(join(projDir, ".git", "refs", "heads"), { recursive: true });
    await writeFile(join(projDir, ".git", "HEAD"), "ref: refs/heads/dev-server\n", "utf8");
    const preBuildHeadSec = Math.floor(Date.now() / 1000) - 60;
    await utimes(join(projDir, ".git", "HEAD"), preBuildHeadSec, preBuildHeadSec);
    await writeFile(
      join(projDir, ".git", "refs", "heads", "dev-server"),
      "0123456789abcdef0123456789abcdef01234567\n",
      "utf8",
    );
    const uproject = join(projDir, "OrionGame.uproject");
    await writeFile(uproject, '{"FileVersion":3}', "utf8");

    const serverLog = join(logsDir, "UBT-Server.log");
    const failingServerText = [
      "Running UnrealBuildTool: dotnet UnrealBuildTool.dll OrionGameServer Win64 Development",
      "Building OrionGameServer...",
      `${join(projDir, "Source", "OrionGame", "Server", "CombatAuthority.cpp")}(128,9): error C2065: 'LagCompMs': undeclared identifier`,
      "ERROR: Failed to produce item: OrionGameServer.exe",
      "Result: Failed (OtherCompilationError)",
    ].join("\n");
    await writeFile(serverLog, failingServerText, "utf8");

    expect(extractUnrealBuildTarget(failingServerText)).toBe("Server");
    expect(parseUnrealBuildLog(failingServerText, { projectDir: projDir }).targetName).toBe(
      "Server",
    );

    const ledger = new ProjectWatchLedger(join(root, "data", "project-watch-ledger.json"));
    const diag = await diagnoseRedBuild({
      projectPath: uproject,
      logPath: serverLog,
      projectWatchLedger: ledger,
      watchNext: false,
    });
    expect(diag.status).toBe("red");

    const list1 = ledger.list();
    expect(list1.projects).toHaveLength(1);
    const proj = list1.projects[0];
    if (!proj) throw new Error("Expected watched project in ledger.");
    expect(proj.branch).toBe("dev-server");
    expect(proj.commitSha).toBe("0123456789abcdef0123456789abcdef01234567");
    expect(proj.targets["Server"]?.status).toBe("failed");
    expect(proj.targets["Server"]?.firstError?.file).toBe("Source/OrionGame/Server/CombatAuthority.cpp");
    expect(proj.targets["Server"]?.firstError?.line).toBe(128);

    // Watch next build: Editor succeeds while Server stays broken.
    const watcher = await watchNextBuild({
      projectPath: uproject,
      projectWatchLedger: ledger,
      pollIntervalMs: 60_000,
    });
    cleanups.push(() => watcher.dispose());

    const editorLog = join(logsDir, "UBT-Editor.log");
    await writeFile(
      editorLog,
      ["Building OrionGameEditor...", "Result: Succeeded", "Total execution time: 8.21 seconds"].join(
        "\n",
      ),
      "utf8",
    );
    const futureSec = Math.floor(Date.now() / 1000) + 10;
    await utimes(editorLog, futureSec, futureSec);
    const events = await watcher.checkNow();
    expect(events).toHaveLength(1);
    expect(events[0]?.targetName).toBe("Editor");

    const afterEditor = ledger.getProject(proj.projectId);
    expect(afterEditor?.targets["Editor"]?.status).toBe("succeeded");
    expect(afterEditor?.targets["Server"]?.status).toBe("failed");

    // AsyncLongBuildTracker & UniversalBuildWatcher sync cleanly into the same ledger.
    const longTracker = new AsyncLongBuildTracker({ projectWatchLedger: ledger });
    longTracker.startBuild({
      buildId: "cmake-client-1",
      tool: "cmake",
      projectName: "OrionGame",
      workspace: projDir,
      targetName: "Client",
      branch: "dev-server",
      buildRevision: 3,
    });
    longTracker.finishBuild("cmake-client-1", { ok: true, exitCode: 0 });
    await ledger.flush();
    expect(ledger.getProject(proj.projectId)?.targets["Client"]?.status).toBe("succeeded");

    const uniWatcher = new UniversalBuildWatcher({
      projectWatchLedger: ledger,
      allowedWorkspaces: [projDir],
    });
    uniWatcher.pinJob({
      id: "pytest-net",
      label: "OrionGame",
      kind: "pytest",
      workspaceDir: projDir,
      targetName: "PyTests",
      branch: "dev-server",
    });
    uniWatcher.recordExitResult("pytest-net", {
      exitCode: 1,
      output: "tests/test_net.py:55: AssertionError: timeout",
    });
    await ledger.flush();
    expect(ledger.getProject(proj.projectId)?.targets["PyTests"]?.status).toBe("failed");
  });

  it("supports user inspect/edit/retire/forget via daemon RPCs, Settings IPC channels (with lock guard), and Memory settings UI", async () => {
    const root = await makeTempDir("astra-sky-settings-ui-");
    const wsA = join(root, "ws-a", "OrionGame");
    const wsB = join(root, "ws-b", "OrionGame");
    await mkdir(wsA, { recursive: true });
    await mkdir(wsB, { recursive: true });

    const enc = new EncryptedStore({
      dataDir: join(root, "data"),
      passphrase: "settings-ui-passphrase",
    });
    let locked = false;
    const ledger = new ProjectWatchLedger(join(root, "data", "project-watch-ledger.json"), {
      encryptedStore: enc,
      isLocked: () => locked,
    });

    // Exercise inspect/edit/retire/forget directly + verify lock guard fail-closed.
    const a = await ledger.selectProject({
      canonicalPath: wsA,
      branch: "main",
      commitSha: "aaa111",
      selectedTarget: "Server",
    });
    const b = await ledger.selectProject({
      canonicalPath: wsB,
      branch: "staging",
      commitSha: "bbb222",
      selectedTarget: "Editor",
    });
    expect(a.ok && b.ok).toBe(true);
    const projAId = a.project?.projectId ?? "";
    const projBId = b.project?.projectId ?? "";
    expect(projAId && projBId).toBeTruthy();

    const edited: ProjectWatchUpdateMemoryResult = await ledger.updateMemory({
      projectId: projAId,
      branch: "release/3.0",
      commitSha: "ccc333",
      userNotes: "Track Server replication build first",
      quietDuringGame: false,
    });
    expect(edited.ok).toBe(true);
    expect(edited.project?.branch).toBe("release/3.0");
    expect(edited.project?.commitSha).toBe("ccc333");
    expect(edited.project?.userNotes).toBe("Track Server replication build first");
    expect(edited.project?.quietDuringGame).toBe(false);

    // Fail closed while encrypted vault is locked.
    locked = true;
    const lockedUpdate = await ledger.updateMemory({
      projectId: projAId,
      userNotes: "must fail while locked",
    });
    expect(lockedUpdate.ok).toBe(false);
    expect(lockedUpdate.reason).toBe("vault_locked");
    const lockedForget = await ledger.forget({ projectId: projBId });
    expect(lockedForget.ok).toBe(false);
    expect(lockedForget.reason).toBe("vault_locked");

    // Unlock and forget ws-b cleanly.
    locked = false;
    const forgotten = await ledger.forget({ projectId: projBId });
    expect(forgotten.ok).toBe(true);
    expect(forgotten.removed).toBe(true);
    expect(ledger.list().projects.map((p) => p.projectId)).toEqual([projAId]);

    // Exercise live daemon RPCs for raw Unreal logText ingestion, user memory edit, and forget.
    const rig = await makeRig("astra-sky-rpc-edit-", tempDirs);
    const wsRpc = join(rig.workspace, "OrionGame");
    await mkdir(wsRpc, { recursive: true });
    const daemon = newDaemon(rig);
    cleanups.push(() => daemon.stop());
    await daemon.start();

    const parsedViaRpc = (await rpc(daemon, "projectWatch.recordBuild", {
      canonicalPath: wsRpc,
      displayName: "OrionGame",
      branch: "main",
      commitSha: "f00ba701",
      buildRevision: 1,
      logTimestampMs: 1_700_030_000_000,
      logText: [
        "Building OrionGameServer...",
        `${join(wsRpc, "Source", "OrionGame", "Server", "ActorChannel.cpp")}(77,4): error C2065: 'MaxChannels': undeclared identifier`,
        "Result: Failed (OtherCompilationError)",
      ].join("\n"),
    })) as ProjectWatchRecordBuildResult;
    expect(parsedViaRpc.accepted).toBe(true);
    expect(parsedViaRpc.targetName).toBe("Server");
    expect(parsedViaRpc.target?.firstError?.file).toBe("Source/OrionGame/Server/ActorChannel.cpp");
    expect(parsedViaRpc.target?.firstError?.line).toBe(77);

    const rpcProjectId = parsedViaRpc.project?.projectId ?? "";
    expect(rpcProjectId).toBeTruthy();

    const editedViaRpc = (await rpc(daemon, "projectWatch.updateMemory", {
      projectId: rpcProjectId,
      branch: "release/hotfix",
      commitSha: "f00ba702",
      userNotes: "Investigating ActorChannel limit",
      targetName: "Server",
      targetPatch: { outcome: "Pinned for server hotfix" },
    })) as ProjectWatchUpdateMemoryResult;
    expect(editedViaRpc.ok).toBe(true);
    expect(editedViaRpc.project?.branch).toBe("release/hotfix");
    expect(editedViaRpc.project?.targets["Server"]?.outcome).toBe("Pinned for server hotfix");

    const forgottenViaRpc = (await rpc(daemon, "projectWatch.forget", {
      projectId: rpcProjectId,
    })) as { ok: boolean; removed: boolean };
    expect(forgottenViaRpc.ok).toBe(true);
    expect(forgottenViaRpc.removed).toBe(true);
    expect(((await rpc(daemon, "projectWatch.list", {})) as ProjectWatchListSnapshot).projects).toEqual(
      [],
    );

    // Verify preload & settings IPC expose all 6 `settings:project-watch-*` channels and guard windows & locks.
    // The handlers live in their own module, which settingsIpc registers.
    const preloadSrc = readFileSync(join(process.cwd(), "src/preload/settings.ts"), "utf8");
    const settingsIpcSrc = readFileSync(join(process.cwd(), "src/main/settingsIpc.ts"), "utf8");
    const projectWatchIpcSrc = readFileSync(
      join(process.cwd(), "src/main/settingsHandlers/projectWatchIpc.ts"),
      "utf8",
    );
    expect(settingsIpcSrc).toContain("registerProjectWatchIpc(");
    const memoryUiSrc = readFileSync(
      join(process.cwd(), "src/renderer/src/settings/memory.ts"),
      "utf8",
    );
    for (const channel of [
      "settings:project-watch-list",
      "settings:project-watch-select",
      "settings:project-watch-update-memory",
      "settings:project-watch-retire-alert",
      "settings:project-watch-game-summary",
      "settings:project-watch-forget",
    ]) {
      expect(preloadSrc).toContain(channel);
      expect(projectWatchIpcSrc).toContain(channel);
    }
    expect(memoryUiSrc).toContain("project-watch-section");
    expect(memoryUiSrc).toContain("renderProjectWatchSection");
    expect(memoryUiSrc).toContain("refreshProjectWatch");
    expect(memoryUiSrc).toContain("bridge.projectWatch");
  }, 60_000);

  it("enforces fail-closed vault-lock reads, locked-boot unlock lazy load, prototype-key targetName defense, and UniversalBuildWatcher stale suppression", async () => {
    const root = await makeTempDir("astra-sky-security-audit-");
    const projDir = join(root, "OrionGame");
    await mkdir(projDir, { recursive: true });
    const dataDir = join(root, "data");
    const enc = new EncryptedStore({
      dataDir,
      passphrase: "security-audit-passphrase",
    });

    // 1. Seed a tracked failing Server target while unlocked, then test locked read & locked-boot -> unlock lazy load.
    let locked = false;
    const writer = new ProjectWatchLedger(join(dataDir, "project-watch-ledger.json"), {
      encryptedStore: enc,
      isLocked: () => locked,
    });
    const sel = await writer.selectProject({
      canonicalPath: projDir,
      branch: "feature/netcode",
      commitSha: "abcdef1234567",
      selectedTarget: "Server",
      userNotes: "SecretBranchNotesCanary",
    });
    expect(sel.ok).toBe(true);
    const projectId = sel.project?.projectId ?? "";
    expect(projectId).toBeTruthy();

    const fail = await writer.recordBuild({
      projectId,
      targetName: "Server",
      status: "failed",
      buildRevision: 10,
      logTimestampMs: 1_700_050_000_000,
      branch: "feature/netcode",
      firstError: {
        file: "Source/OrionGame/Server/SecretVault.cpp",
        line: 51,
        message: "undeclared identifier 'VaultKey'",
      },
    });
    expect(fail.accepted).toBe(true);

    // Lock vault -> list(), getProject(), getSelectedProject(), and buildPostGameSummary() MUST leak nothing!
    locked = true;
    const lockedList = writer.list();
    expect(lockedList.projects).toEqual([]);
    expect(lockedList.selectedProjectId).toBeNull();
    expect(lockedList.stats.totalProjects).toBe(0);
    expect(writer.getProject(projectId)).toBeNull();
    expect(writer.getSelectedProject()).toBeNull();
    const lockedSummary = await writer.buildPostGameSummary();
    expect(lockedSummary.unresolvedCount).toBe(0);
    expect(lockedSummary.unresolvedFailures).toEqual([]);
    expect(lockedSummary.summaryText).not.toContain("SecretVault.cpp");

    // 2. Locked-boot -> unlock lazy load: fresh ledger booted locked skips load(), then unlocks and reads cleanly.
    let readerLocked = true;
    const reader = new ProjectWatchLedger(join(dataDir, "project-watch-ledger.json"), {
      encryptedStore: enc,
      isLocked: () => readerLocked,
    });
    await reader.load(); // skipped while locked
    expect(reader.list().projects).toEqual([]);
    readerLocked = false;
    await reader.ensureLoaded();
    expect(reader.list().projects).toHaveLength(1);
    expect(reader.list().projects[0]?.branch).toBe("feature/netcode");
    const unlockedSummary = await reader.buildPostGameSummary();
    expect(unlockedSummary.unresolvedCount).toBe(1);
    expect(unlockedSummary.unresolvedFailures[0]?.targetName).toBe("Server");

    // 3. Prototype-key (`__proto__`, `toString`, `constructor`, `hasOwnProperty`) targetName defense.
    for (const badTarget of ["__proto__", "toString", "constructor", "prototype", "valueOf", "hasOwnProperty"]) {
      const rejectedBuild = await reader.recordBuild({
        projectId,
        targetName: badTarget,
        status: "failed",
        buildRevision: 20,
        logTimestampMs: 1_700_060_000_000,
        branch: "feature/netcode",
      });
      expect(rejectedBuild.accepted).toBe(false);
      expect(rejectedBuild.reason).toBe("invalid_target");

      const rejectedEdit = await reader.updateMemory({
        projectId,
        targetName: badTarget,
        targetPatch: { status: "succeeded" },
      });
      expect(rejectedEdit.ok).toBe(false);
      expect(rejectedEdit.reason).toBe("invalid_target");
    }
    expect(Object.keys(reader.getProject(projectId)?.targets ?? {})).toEqual(["Server"]);

    // 4. UniversalBuildWatcher awaits ledger & suppresses stale/out-of-branch alerts (both pollPinnedLog & recordExitResult).
    const raisedEvents: string[] = [];
    const uni = new UniversalBuildWatcher({
      projectWatchLedger: reader,
      allowedWorkspaces: [projDir],
      onEvent: (ev) => raisedEvents.push(`${ev.job.id}:${ev.status}`),
    });

    // Out-of-branch pinned log ("main" vs active "feature/netcode") -> suppressed with 0 events!
    const oldBranchLog = join(projDir, "old-branch.log");
    await writeFile(oldBranchLog, "Source/OrionGame/Server/Fail.cpp(12): error C2065: bad\n", "utf8");
    const futureSec = Math.floor(Date.now() / 1000) + 120;
    await utimes(oldBranchLog, futureSec, futureSec);
    uni.pinJob({
      id: "old-branch-server",
      label: "OrionGame",
      kind: "unreal",
      logFile: oldBranchLog,
      workspaceDir: projDir,
      targetName: "Server",
      branch: "main",
    });
    const pollOldBranch = await uni.pollPinnedLog("old-branch-server");
    expect(pollOldBranch.ignored).toBe(true);
    expect(pollOldBranch.reason).toBe("branch_mismatch");
    expect(raisedEvents).toEqual([]);

    // Stale mtimeMs pinned log (< existing 1_700_050_000_000) -> suppressed with 0 events!
    const staleMtimeLog = join(projDir, "stale-time.log");
    await writeFile(staleMtimeLog, "Source/OrionGame/Server/Old.cpp(9): error C2065: old\n", "utf8");
    await utimes(staleMtimeLog, 1_699_000_000, 1_699_000_000);
    uni.pinJob({
      id: "stale-mtime-server",
      label: "OrionGame",
      kind: "unreal",
      logFile: staleMtimeLog,
      workspaceDir: projDir,
      targetName: "Server",
      branch: "feature/netcode",
    });
    const pollStaleMtime = await uni.pollPinnedLog("stale-mtime-server");
    expect(pollStaleMtime.ignored).toBe(true);
    expect(pollStaleMtime.reason).toBe("stale_log_timestamp");
    expect(raisedEvents).toEqual([]);

    // Synchronous recordExitResult on out-of-branch job -> suppressed with 0 events!
    const syncRes = uni.recordExitResult("old-branch-server", {
      exitCode: 1,
      output: "Source/OrionGame/Server/Fail.cpp(12): error C2065: bad",
      logTimestampMs: 1_700_090_000_000,
    });
    expect(syncRes.ignored).toBe(true);
    expect(syncRes.reason).toBe("branch_mismatch");
    expect(raisedEvents).toEqual([]);

    // 5. Daemon RPC lock gate (refuses gameActive mutation while screenLocked), oversized logText tail-cap, & updateMemory retirement sync.
    const rig = await makeRig("astra-sky-daemon-lock-", tempDirs);
    const wsDaemon = join(rig.workspace, "OrionGame");
    await mkdir(wsDaemon, { recursive: true });
    const daemon = newDaemon(rig);
    cleanups.push(() => daemon.stop());
    await daemon.start();

    // Oversized > 256 KB logText is safely tail-capped before parsing.
    const padding = "LogCompile: Display: compiling shader chunk\n".repeat(7_000); // > 300 KB
    const tailLog = [
      "Building OrionGameServer...",
      `${join(wsDaemon, "Source", "OrionGame", "Server", "BigLog.cpp")}(404,2): error C2065: 'TailErr': undeclared`,
      "Result: Failed (OtherCompilationError)",
    ].join("\n");
    const bigRes = (await rpc(daemon, "projectWatch.recordBuild", {
      canonicalPath: wsDaemon,
      displayName: "OrionGame",
      branch: "main",
      buildRevision: 1,
      logTimestampMs: 1_700_080_000_000,
      logText: `${padding}${tailLog}`,
    })) as ProjectWatchRecordBuildResult;
    expect(bigRes.accepted).toBe(true);
    expect(bigRes.targetName).toBe("Server");
    expect(bigRes.target?.firstError?.line).toBe(404);
    const daemonProjId = bigRes.project?.projectId ?? "";
    const daemonAlertId = bigRes.alertId ?? "";
    expect(daemonProjId && daemonAlertId).toBeTruthy();

    // Lock screen -> projectWatch.list & projectWatch.gameSummary leak nothing and refuse gameActive toggle!
    await rpc(daemon, "screenLock.set", { locked: true });
    const daemonLockedList = (await rpc(daemon, "projectWatch.list", {})) as ProjectWatchListSnapshot;
    expect(daemonLockedList.projects).toEqual([]);
    const daemonLockedSummary = (await rpc(daemon, "projectWatch.gameSummary", {
      gameActive: true,
    })) as ProjectWatchGameSummary;
    expect(daemonLockedSummary.unresolvedCount).toBe(0);
    expect(daemonLockedSummary.gameModeActive).toBe(false);

    // Unlock screen -> updateMemory retiring Server alert syncs verified outcome once to MissionInboxStore.
    await rpc(daemon, "screenLock.set", { locked: false });
    const retiredByEdit = (await rpc(daemon, "projectWatch.updateMemory", {
      projectId: daemonProjId,
      targetName: "Server",
      targetPatch: { status: "succeeded", outcome: "Fixed manually by user" },
    })) as ProjectWatchUpdateMemoryResult;
    expect(retiredByEdit.ok).toBe(true);
    expect(retiredByEdit.retiredNow).toBe(true);
    const inboxOutcomes = (daemon.getMissionInbox()?.snapshot().verifiedOutcomes ?? []).filter(
      (o) => o.id === `pw-retired:${daemonAlertId}`,
    );
    expect(inboxOutcomes).toHaveLength(1);
  }, 60_000);

  it("automatically records Server failure and Editor success in ProjectWatchLedger via ordinary daemon diagnosis and watch flows (zero manual ledger arg, persists across restart)", async () => {
    const rig = await makeRig("astra-sky-ordinary-daemon-", tempDirs);
    const projectDir = join(rig.workspace, "OrionGame");
    const srcServerDir = join(projectDir, "Source", "OrionGame", "Server");
    const logsDir = join(projectDir, "Saved", "Logs");
    await mkdir(srcServerDir, { recursive: true });
    await mkdir(logsDir, { recursive: true });
    await mkdir(join(projectDir, ".git", "refs", "heads"), { recursive: true });
    await writeFile(join(projectDir, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    const preBuildHeadSec = Math.floor(Date.now() / 1000) - 60;
    await utimes(join(projectDir, ".git", "HEAD"), preBuildHeadSec, preBuildHeadSec);
    await writeFile(
      join(projectDir, ".git", "refs", "heads", "main"),
      "abcdef0123456789abcdef0123456789abcdef01\n",
      "utf8",
    );

    const uprojectPath = join(projectDir, "OrionGame.uproject");
    const serverCpp = join(srcServerDir, "CombatAuthority.cpp");
    await writeFile(uprojectPath, '{"FileVersion":3,"EngineAssociation":"5.5"}', "utf8");
    await writeFile(
      serverCpp,
      Array.from({ length: 140 }, (_, i) => `// line ${i + 1}`).join("\n") + "\n",
      "utf8",
    );

    const serverLog = join(logsDir, "UBT-Server.log");
    await writeFile(
      serverLog,
      [
        "Running UnrealBuildTool: dotnet UnrealBuildTool.dll OrionGameServer Linux Development",
        "Building OrionGameServer...",
        "Building 4 actions with 16 processes...",
        `${serverCpp}:128:9: error: use of undeclared identifier 'LagCompMs'`,
        "ERROR: Failed to produce item: Binaries/Linux/OrionGameServer",
        "Result: Failed (OtherCompilationError)",
        "Total execution time: 3.12 seconds",
        "",
      ].join("\n"),
      "utf8",
    );

    // 1. Boot ordinary Daemon 1 and select the Unreal project via RPC.
    const d1 = newDaemon(rig);
    cleanups.push(() => d1.stop());
    await d1.start();

    const selected = (await rpc(d1, "projectWatch.select", {
      canonicalPath: uprojectPath,
      branch: "main",
      commitSha: "abcdef0123456789abcdef0123456789abcdef01",
      selectedTarget: "Server",
    })) as ProjectWatchSelectResult;
    expect(selected.ok).toBe(true);
    const projectId = selected.project?.projectId ?? "";
    expect(projectId).toBeTruthy();

    // 2. Diagnose Server build failure through ordinary daemon call (NO manual projectWatchLedger or projectPath arg!).
    const diag = await d1.diagnoseUnrealRedBuild({
      utterance: "what failed?",
      watchNext: true,
      pollIntervalMs: 60_000,
    });
    expect(diag.ok).toBe(true);
    expect(diag.status).toBe("red");
    expect(diag.targetName).toBe("Server");
    expect(diag.firstError?.line).toBe(128);
    expect(diag.ledgerResult?.accepted).toBe(true);
    expect(diag.watcher?.active).toBe(true);

    // Verify Server failure was AUTOMATICALLY recorded in projectWatch.list!
    const afterDiag = (await rpc(d1, "projectWatch.list", {})) as ProjectWatchListSnapshot;
    const projAfterDiag = afterDiag.projects.find((p) => p.projectId === projectId);
    expect(projAfterDiag?.targets["Server"]?.status).toBe("failed");
    expect(projAfterDiag?.targets["Server"]?.firstError?.file).toBe(
      "Source/OrionGame/Server/CombatAuthority.cpp",
    );
    expect(projAfterDiag?.targets["Server"]?.firstError?.line).toBe(128);
    expect(projAfterDiag?.targets["Server"]?.alertRetired).toBe(false);

    // 3. Observe a subsequent Editor build success via ordinary daemon buildWatch.checkNow RPC.
    const editorLog = join(logsDir, "UBT-Editor.log");
    await writeFile(
      editorLog,
      [
        "Running UnrealBuildTool: dotnet UnrealBuildTool.dll OrionGameEditor Linux Development",
        "Building OrionGameEditor...",
        "Building 2 actions with 16 processes...",
        "Result: Succeeded",
        "Total execution time: 2.04 seconds",
        "",
      ].join("\n"),
      "utf8",
    );
    const futureSec1 = Math.floor(Date.now() / 1000) + 15;
    await utimes(editorLog, futureSec1, futureSec1);

    const checkEditor = (await rpc(d1, "buildWatch.checkNow", {})) as {
      ok: boolean;
      checkedWatchers: number;
      events: Array<{ targetName: string | null; status: string }>;
    };
    expect(checkEditor.ok).toBe(true);
    expect(checkEditor.checkedWatchers).toBe(1);
    expect(checkEditor.events).toHaveLength(1);
    expect(checkEditor.events[0]).toMatchObject({ targetName: "Editor", status: "green" });

    // 4. Query projectWatch.list -> BOTH Server [failed + file:line] AND Editor [succeeded] are recorded!
    const afterEditor = (await rpc(d1, "projectWatch.list", {})) as ProjectWatchListSnapshot;
    const projAfterEditor = afterEditor.projects.find((p) => p.projectId === projectId);
    expect(projAfterEditor?.targets["Server"]?.status).toBe("failed");
    expect(projAfterEditor?.targets["Server"]?.firstError?.file).toBe(
      "Source/OrionGame/Server/CombatAuthority.cpp",
    );
    expect(projAfterEditor?.targets["Server"]?.firstError?.line).toBe(128);
    expect(projAfterEditor?.targets["Server"]?.alertRetired).toBe(false);
    expect(projAfterEditor?.targets["Editor"]?.status).toBe("succeeded");
    expect(projAfterEditor?.targets["Editor"]?.firstError).toBeNull();

    // Also verify ordinary `unreal.diagnose` RPC updates the ledger automatically.
    const rpcDiag = (await rpc(d1, "unreal.diagnose", {
      logPath: serverLog,
      watchNext: false,
    })) as { ok: boolean; status: string; targetName: string };
    expect(rpcDiag.ok).toBe(true);
    expect(rpcDiag.status).toBe("red");
    expect(rpcDiag.targetName).toBe("Server");

    // 5. Stop Daemon 1 and start Daemon 2 on the same dataDir -> BOTH targets survive real restart!
    await d1.stop();
    const d2 = newDaemon(rig);
    cleanups.push(() => d2.stop());
    await d2.start();

    const afterRestart = (await rpc(d2, "projectWatch.list", {})) as ProjectWatchListSnapshot;
    const projAfterRestart = afterRestart.projects.find((p) => p.projectId === projectId);
    expect(afterRestart.selectedProjectId).toBe(projectId);
    expect(projAfterRestart?.targets["Server"]?.status).toBe("failed");
    expect(projAfterRestart?.targets["Server"]?.firstError?.file).toBe(
      "Source/OrionGame/Server/CombatAuthority.cpp",
    );
    expect(projAfterRestart?.targets["Server"]?.firstError?.line).toBe(128);
    expect(projAfterRestart?.targets["Editor"]?.status).toBe("succeeded");

    // 6. Start watcher via ordinary `buildWatch.diagnose` RPC, then observe a clean Server retry -> retires alert!
    const rpcWatch = (await rpc(d2, "buildWatch.diagnose", {
      logPath: serverLog,
      watchNext: true,
      pollIntervalMs: 60_000,
    })) as { ok: boolean; watcherActive: boolean };
    expect(rpcWatch.ok).toBe(true);
    expect(rpcWatch.watcherActive).toBe(true);

    await writeFile(
      serverLog,
      [
        "Building OrionGameServer...",
        "Building 1 actions with 16 processes...",
        "Result: Succeeded",
        "Total execution time: 1.42 seconds",
        "",
      ].join("\n"),
      "utf8",
    );
    const futureSec2 = Math.floor(Date.now() / 1000) + 30;
    await utimes(serverLog, futureSec2, futureSec2);

    const checkRetry = (await rpc(d2, "buildWatch.checkNow", {})) as {
      ok: boolean;
      checkedWatchers: number;
      events: Array<{ targetName: string | null; status: string }>;
    };
    expect(checkRetry.ok).toBe(true);
    expect(checkRetry.checkedWatchers).toBe(1);
    expect(checkRetry.events).toHaveLength(1);
    expect(checkRetry.events[0]).toMatchObject({ targetName: "Server", status: "green" });

    const afterCleanRetry = (await rpc(d2, "projectWatch.list", {})) as ProjectWatchListSnapshot;
    const projFinal = afterCleanRetry.projects.find((p) => p.projectId === projectId);
    expect(projFinal?.targets["Server"]?.status).toBe("succeeded");
    expect(projFinal?.targets["Server"]?.alertRetired).toBe(true);
    expect(projFinal?.targets["Server"]?.firstError).toBeNull();
    expect(projFinal?.targets["Editor"]?.status).toBe("succeeded");

    // Hands-Off prevents starting new watchers on `buildWatch.diagnose`.
    await d2.setHandsOff(true);
    const handsOffDiag = (await rpc(d2, "buildWatch.diagnose", {
      watchNext: true,
    })) as { ok: boolean; watcherActive: boolean };
    expect(handsOffDiag.watcherActive).toBe(false);
  }, 60_000);

  it("enforces all 4 P1-3 build-monitoring consistency guarantees via ordinary daemon diagnosis (no false all-clear on Editor green, no stale failure reopen, honest offline branch attribution, honest rejected/suppressed notification delivery)", async () => {
    const rig = await makeRig("astra-p1-3-build-consistency-", tempDirs);
    const projectDir = join(rig.workspace, "OrionGame");
    const srcServerDir = join(projectDir, "Source", "OrionGame", "Server");
    const logsDir = join(projectDir, "Saved", "Logs");
    await mkdir(srcServerDir, { recursive: true });
    await mkdir(logsDir, { recursive: true });
    await mkdir(join(projectDir, ".git", "refs", "heads"), { recursive: true });
    await mkdir(join(projectDir, ".git", "logs"), { recursive: true });

    const headShaMain = "1111111111111111111111111111111111111111";
    const headShaFeat = "2222222222222222222222222222222222222222";
    await writeFile(join(projectDir, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    await writeFile(join(projectDir, ".git", "refs", "heads", "main"), `${headShaMain}\n`, "utf8");
    await writeFile(
      join(projectDir, ".git", "refs", "heads", "feature-broken"),
      `${headShaFeat}\n`,
      "utf8",
    );

    const nowSec = Math.floor(Date.now() / 1000);
    // Reflog: initially on feature-broken, switched to main at (nowSec - 30).
    await writeFile(
      join(projectDir, ".git", "logs", "HEAD"),
      [
        `${"0".repeat(40)} ${headShaFeat} Dev <dev@local> ${nowSec - 300} +0000\tcommit (initial): init`,
        `${headShaFeat} ${headShaMain} Dev <dev@local> ${nowSec - 30} +0000\tcheckout: moving from feature-broken to main`,
        "",
      ].join("\n"),
      "utf8",
    );
    await utimes(join(projectDir, ".git", "HEAD"), nowSec - 30, nowSec - 30);

    const uprojectPath = join(projectDir, "OrionGame.uproject");
    const serverCpp = join(srcServerDir, "CombatAuthority.cpp");
    await writeFile(uprojectPath, '{"FileVersion":3,"EngineAssociation":"5.5"}', "utf8");
    await writeFile(
      serverCpp,
      Array.from({ length: 140 }, (_, i) => `// line ${i + 1}`).join("\n") + "\n",
      "utf8",
    );

    const daemon = newDaemon(rig);
    cleanups.push(() => daemon.stop());
    await daemon.start();

    const selected = (await rpc(daemon, "projectWatch.select", {
      canonicalPath: uprojectPath,
      branch: "main",
      commitSha: headShaMain,
      selectedTarget: "Server",
    })) as ProjectWatchSelectResult;
    expect(selected.ok).toBe(true);
    const projectId = selected.project?.projectId ?? "";
    expect(projectId).toBeTruthy();

    // --- 3. Offline build failure written on `feature-broken` BEFORE checkout to `main` MUST NEVER be attributed to `main`! ---
    const offlinePreSwitchLog = join(logsDir, "UBT-Server-Offline.log");
    await writeFile(
      offlinePreSwitchLog,
      [
        "Building OrionGameServer...",
        `${serverCpp}:88:4: error: use of undeclared identifier 'OldBranchSymbol'`,
        "Result: Failed (OtherCompilationError)",
        "",
      ].join("\n"),
      "utf8",
    );
    await utimes(offlinePreSwitchLog, nowSec - 120, nowSec - 120);

    const offlineDiag = (await rpc(daemon, "unreal.diagnose", {
      logPath: offlinePreSwitchLog,
      watchNext: false,
    })) as {
      ok: boolean;
      status: string;
      branch: string | null;
      currentHeadBranch: string | null;
      branchAttribution: string;
      branchMismatched: boolean;
      reason?: string;
      summary: string;
      notificationDeliveryStatus: string;
      delivered: boolean;
      ledgerResult: ProjectWatchRecordBuildResult | null;
    };
    expect(offlineDiag.ok).toBe(false);
    expect(offlineDiag.status).toBe("unknown");
    expect(offlineDiag.branch).toBe("feature-broken");
    expect(offlineDiag.currentHeadBranch).toBe("main");
    expect(offlineDiag.branchAttribution).toBe("git_reflog");
    expect(offlineDiag.branchMismatched).toBe(true);
    expect(offlineDiag.reason).toBe("historical_branch_mismatch");
    expect(offlineDiag.summary).toContain("feature-broken");
    expect(offlineDiag.summary).toMatch(/not attributed to current branch "main"/i);
    expect(offlineDiag.ledgerResult?.accepted).toBe(false);
    expect(offlineDiag.ledgerResult?.reason).toBe("branch_mismatch");
    expect(offlineDiag.notificationDeliveryStatus).toBe("suppressed");
    expect(offlineDiag.delivered).toBe(false);

    // Verify `main` target state in ProjectWatchLedger was NOT polluted by the offline `feature-broken` failure!
    const afterOffline = (await rpc(daemon, "projectWatch.list", {})) as ProjectWatchListSnapshot;
    expect(afterOffline.projects.find((p) => p.projectId === projectId)?.targets["Server"]).toBeUndefined();

    // Also verify log-header metadata (`Branch: release/old-netcode`) overrides HEAD and refuses misattribution!
    const metaLog = join(logsDir, "UBT-Server-Meta.log");
    await writeFile(
      metaLog,
      [
        "Git Branch: release/old-netcode",
        "Building OrionGameServer...",
        `${serverCpp}:72:2: error: use of undeclared identifier 'ReleaseFlag'`,
        "Result: Failed (OtherCompilationError)",
        "",
      ].join("\n"),
      "utf8",
    );
    await utimes(metaLog, nowSec - 5, nowSec - 5);
    const metaDiag = (await rpc(daemon, "unreal.diagnose", {
      logPath: metaLog,
      watchNext: false,
    })) as {
      ok: boolean;
      branch: string | null;
      branchAttribution: string;
      branchMismatched: boolean;
      reason?: string;
    };
    expect(metaDiag.ok).toBe(false);
    expect(metaDiag.branch).toBe("release/old-netcode");
    expect(metaDiag.branchAttribution).toBe("log_metadata");
    expect(metaDiag.branchMismatched).toBe(true);
    expect(metaDiag.reason).toBe("historical_branch_mismatch");

    // --- 1. Editor success NEVER announces all-clear while Server remains broken! ---
    const serverFailLog = join(logsDir, "UBT-Server.log");
    await writeFile(
      serverFailLog,
      [
        "Building OrionGameServer...",
        `${serverCpp}:128:9: error: use of undeclared identifier 'LagCompMs'`,
        "Result: Failed (OtherCompilationError)",
        "",
      ].join("\n"),
      "utf8",
    );
    await utimes(serverFailLog, nowSec + 10, nowSec + 10);

    const serverRedDiag = await daemon.diagnoseUnrealRedBuild({
      logPath: serverFailLog,
      buildRevision: 10,
      watchNext: true,
      pollIntervalMs: 60_000,
    });
    expect(serverRedDiag.ok).toBe(true);
    expect(serverRedDiag.status).toBe("red");
    expect(serverRedDiag.branch).toBe("main");
    expect(serverRedDiag.branchAttribution).toBe("current_head");

    // Editor succeeds while Server is still failed -> BOTH watcher AND direct `unreal.diagnose` MUST suppress all-clear!
    const editorGreenLog = join(logsDir, "UBT-Editor.log");
    await writeFile(
      editorGreenLog,
      [
        "Building OrionGameEditor...",
        "Building 2 actions with 16 processes...",
        "Result: Succeeded",
        "Total execution time: 1.50 seconds",
        "",
      ].join("\n"),
      "utf8",
    );
    await utimes(editorGreenLog, nowSec + 20, nowSec + 20);

    const checkEditor = (await rpc(daemon, "buildWatch.checkNow", {})) as {
      ok: boolean;
      events: Array<{
        targetName: string | null;
        status: string;
        allClearSuppressed: boolean;
        summary: string | null;
        unresolvedSiblingFailures: Array<{ targetName: string; fileLine: string | null }>;
      }>;
    };
    expect(checkEditor.events).toHaveLength(1);
    expect(checkEditor.events[0]?.targetName).toBe("Editor");
    expect(checkEditor.events[0]?.allClearSuppressed).toBe(true);
    expect(checkEditor.events[0]?.summary).toMatch(/Editor succeeded; Server still failing at .*CombatAuthority\.cpp:128/i);
    expect(checkEditor.events[0]?.summary).not.toMatch(/succeeded cleanly|all clear/i);
    expect(checkEditor.events[0]?.unresolvedSiblingFailures[0]?.targetName).toBe("Server");
    expect(checkEditor.events[0]?.unresolvedSiblingFailures[0]?.fileLine).toContain("CombatAuthority.cpp:128");

    const editorDirectDiag = (await rpc(daemon, "unreal.diagnose", {
      logPath: editorGreenLog,
      watchNext: false,
    })) as {
      ok: boolean;
      status: string;
      allClearSuppressed: boolean;
      summary: string;
      unresolvedSiblingFailures: Array<{ targetName: string; fileLine: string | null }>;
    };
    expect(editorDirectDiag.allClearSuppressed).toBe(true);
    expect(editorDirectDiag.summary).toMatch(/Editor succeeded; Server still failing at .*CombatAuthority\.cpp:128/i);
    expect(editorDirectDiag.summary).not.toMatch(/succeeded cleanly/i);
    // MissionInbox MUST NOT claim the project build is completed/green while Server is broken!
    const inboxTask = daemon
      .getMissionInbox()
      ?.snapshot()
      .items.find((i) => i.taskId === "unreal-build:OrionGame");
    expect(inboxTask?.status).toBe("failed");
    expect(inboxTask?.progress).toMatch(/Editor succeeded; Server still failing/i);

    // Nor may it keep a verified "build succeeded", which nothing takes back later.
    const buildSucceeded = (): string[] =>
      (daemon.getMissionInbox()?.snapshot().verifiedOutcomes ?? [])
        .filter((o) => o.taskId === "unreal-build:OrionGame")
        .map((o) => o.label);
    expect(buildSucceeded()).toEqual([]);
    expect(daemon.getCharacterStateMachine().state).not.toBe("verified_complete");

    // The same green Editor log, now dated before the one on record, is turned away as old. That
    // answer does not name Server, so it must not read as a clean build either.
    await utimes(editorGreenLog, nowSec + 15, nowSec + 15);
    const editorOlderDiag = (await rpc(daemon, "unreal.diagnose", {
      logPath: editorGreenLog,
      watchNext: false,
    })) as { ok: boolean; status: string; staleRejected: boolean; summary: string };
    expect(editorOlderDiag.ok).toBe(false);
    expect(editorOlderDiag.status).toBe("unknown");
    expect(editorOlderDiag.staleRejected).toBe(true);
    expect(editorOlderDiag.summary).toMatch(/^Ignored older /);
    const inboxAfterOlder = daemon
      .getMissionInbox()
      ?.snapshot()
      .items.find((i) => i.taskId === "unreal-build:OrionGame");
    expect(inboxAfterOlder?.status).toBe("failed");

    // --- 2. Older failure NEVER reopens a newer successful build! ---
    const serverGreenLog = join(logsDir, "UBT-Server-Green.log");
    await writeFile(
      serverGreenLog,
      [
        "Building OrionGameServer...",
        "Result: Succeeded",
        "Total execution time: 1.10 seconds",
        "",
      ].join("\n"),
      "utf8",
    );
    await utimes(serverGreenLog, nowSec + 40, nowSec + 40);

    const serverGreenDiag = (await rpc(daemon, "unreal.diagnose", {
      logPath: serverGreenLog,
      buildRevision: 20,
      watchNext: false,
    })) as { ok: boolean; status: string; allClearSuppressed: boolean };
    expect(serverGreenDiag.ok).toBe(true);
    expect(serverGreenDiag.status).toBe("green");
    expect(serverGreenDiag.allClearSuppressed).toBe(false);
    // Every target passes now, so this one is a verified success.
    expect(buildSucceeded()).toEqual(["OrionGame build succeeded"]);
    expect(daemon.getCharacterStateMachine().state).toBe("verified_complete");

    // Late/older failed Server log (older mtime nowSec+10 < nowSec+40) via ordinary daemon diagnosis MUST be rejected!
    const lateOldTsDiag = (await rpc(daemon, "unreal.diagnose", {
      logPath: serverFailLog,
      watchNext: false,
    })) as {
      ok: boolean;
      status: string;
      staleRejected: boolean;
      reason?: string;
      ledgerResult: ProjectWatchRecordBuildResult | null;
    };
    expect(lateOldTsDiag.ok).toBe(false);
    expect(lateOldTsDiag.status).toBe("unknown");
    expect(lateOldTsDiag.staleRejected).toBe(true);
    expect(lateOldTsDiag.reason).toBe("stale_log_timestamp");
    expect(lateOldTsDiag.ledgerResult?.accepted).toBe(false);

    // Same-timestamp failed Server log (no higher revision) MUST ALSO be rejected and never reopen succeeded!
    const sameTsFailLog = join(logsDir, "UBT-Server-SameTsFail.log");
    await writeFile(
      sameTsFailLog,
      [
        "Building OrionGameServer...",
        `${serverCpp}:128:9: error: use of undeclared identifier 'SameTsRace'`,
        "Result: Failed (OtherCompilationError)",
        "",
      ].join("\n"),
      "utf8",
    );
    await utimes(sameTsFailLog, nowSec + 40, nowSec + 40);
    const sameTsDiag = (await rpc(daemon, "unreal.diagnose", {
      logPath: sameTsFailLog,
      watchNext: false,
    })) as { ok: boolean; status: string; staleRejected: boolean; reason?: string };
    expect(sameTsDiag.ok).toBe(false);
    expect(sameTsDiag.status).toBe("unknown");
    expect(sameTsDiag.staleRejected).toBe(true);
    expect(sameTsDiag.reason).toBe("stale_log_timestamp");

    // Lower buildRevision (19 < 20) even with newer mtime MUST ALSO be rejected!
    await utimes(sameTsFailLog, nowSec + 60, nowSec + 60);
    const lowerRevDiag = (await rpc(daemon, "unreal.diagnose", {
      logPath: sameTsFailLog,
      buildRevision: 19,
      watchNext: false,
    })) as { ok: boolean; status: string; staleRejected: boolean; reason?: string };
    expect(lowerRevDiag.ok).toBe(false);
    expect(lowerRevDiag.staleRejected).toBe(true);
    expect(lowerRevDiag.reason).toBe("stale_build_revision");

    // Server target MUST still be cleanly succeeded!
    const listAfterStale = (await rpc(daemon, "projectWatch.list", {})) as ProjectWatchListSnapshot;
    const serverAfterStale = listAfterStale.projects.find((p) => p.projectId === projectId)?.targets["Server"];
    expect(serverAfterStale?.status).toBe("succeeded");
    expect(serverAfterStale?.firstError).toBeNull();

    // --- 4. Rejected / suppressed notifications NEVER recorded as delivered! ---
    const newerFailLog = join(logsDir, "UBT-Server-NewFail.log");
    await writeFile(
      newerFailLog,
      [
        "Building OrionGameServer...",
        `${serverCpp}:131:4: error: use of undeclared identifier 'NewRegression'`,
        "Result: Failed (OtherCompilationError)",
        "",
      ].join("\n"),
      "utf8",
    );
    await utimes(newerFailLog, nowSec + 80, nowSec + 80);

    // 4a. Notifier callback returning `false` -> recorded as `"rejected"`, `delivered: false`!
    const rejectedBoolDiag = await daemon.diagnoseUnrealRedBuild({
      logPath: newerFailLog,
      buildRevision: 25,
      watchNext: false,
      notify: async () => false,
    });
    expect(rejectedBoolDiag.notificationDeliveryStatus).toBe("rejected");
    expect(rejectedBoolDiag.delivered).toBe(false);
    const afterRejectedBool = (await rpc(daemon, "projectWatch.list", {})) as ProjectWatchListSnapshot;
    const srvAfterRejectedBool = afterRejectedBool.projects.find((p) => p.projectId === projectId)?.targets["Server"];
    expect(srvAfterRejectedBool?.notificationDeliveryStatus).toBe("rejected");
    expect(srvAfterRejectedBool?.notificationDelivered).toBe(false);

    // 4b. Notifier throwing permission error -> `"rejected"`, `delivered: false`!
    const rejectedThrowDiag = await daemon.diagnoseUnrealRedBuild({
      logPath: newerFailLog,
      buildRevision: 25,
      watchNext: false,
      notify: async () => {
        throw new Error("Notification permission refused by OS");
      },
    });
    expect(rejectedThrowDiag.notificationDeliveryStatus).toBe("rejected");
    expect(rejectedThrowDiag.delivered).toBe(false);
    expect(rejectedThrowDiag.notificationDeliveryReason).toMatch(/permission refused/i);

    // 4c. DND active -> `"suppressed"`, `delivered: false` (notifier NOT even called)!
    let dndNotifyCalled = false;
    await daemon.getConfigStore().update({ doNotDisturb: true });
    const dndDiag = await daemon.diagnoseUnrealRedBuild({
      logPath: newerFailLog,
      buildRevision: 25,
      watchNext: false,
      notify: async () => {
        dndNotifyCalled = true;
        return true;
      },
    });
    expect(dndNotifyCalled).toBe(false);
    expect(dndDiag.notificationDeliveryStatus).toBe("suppressed");
    expect(dndDiag.delivered).toBe(false);
    await daemon.getConfigStore().update({ doNotDisturb: false });

    // 4d. Hands-Off active -> `"suppressed"`, `delivered: false`!
    await daemon.setHandsOff(true);
    const handsOffNotifyDiag = await daemon.diagnoseUnrealRedBuild({
      logPath: newerFailLog,
      buildRevision: 25,
      watchNext: false,
      notify: async () => true,
    });
    expect(handsOffNotifyDiag.notificationDeliveryStatus).toBe("suppressed");
    expect(handsOffNotifyDiag.delivered).toBe(false);
    await daemon.setHandsOff(false);

    // 4e. Game Mode active -> `"suppressed"`, `delivered: false`!
    await daemon.getAmbientContinuity().onGameTransition(true);
    const gameModeDiag = await daemon.diagnoseUnrealRedBuild({
      logPath: newerFailLog,
      buildRevision: 25,
      watchNext: false,
      notify: async () => true,
    });
    expect(gameModeDiag.notificationDeliveryStatus).toBe("suppressed");
    expect(gameModeDiag.delivered).toBe(false);
    await daemon.getAmbientContinuity().onGameTransition(false);

    // 4f. Contradictory RPC attempt to record `status: "delivered"` with `delivered: false` coerces to `"rejected"`!
    const coerced = (await rpc(daemon, "projectWatch.recordNotificationDelivery", {
      projectId,
      targetName: "Server",
      status: "delivered",
      delivered: false,
      reason: "user dismissed permission prompt",
    })) as { ok: boolean; notificationDeliveryStatus: string; delivered: boolean };
    expect(coerced.ok).toBe(true);
    expect(coerced.notificationDeliveryStatus).toBe("rejected");
    expect(coerced.delivered).toBe(false);

    // 4g. Accepted delivery -> `"delivered"`, `delivered: true`!
    const acceptedDiag = await daemon.diagnoseUnrealRedBuild({
      logPath: newerFailLog,
      buildRevision: 25,
      watchNext: false,
      notify: async () => ({ delivered: true, status: "delivered" }),
    });
    expect(acceptedDiag.notificationDeliveryStatus).toBe("delivered");
    expect(acceptedDiag.delivered).toBe(true);
  }, 60_000);

  it("keeps a waiting 'Server failed' thought, and a failing build state, when only Editor passes", async () => {
    const root = await makeTempDir("astra-sky-fabric-");
    const projDir = join(root, "OrionGame");
    await mkdir(projDir, { recursive: true });
    const ledger = new ProjectWatchLedger(join(root, "data", "project-watch-ledger.json"));
    await ledger.load();
    const fabric = attachCalmProactivityFabric({
      initiative: new Initiative({
        deliver: () => undefined,
        whenFree: async () => undefined,
        doNotDisturb: () => false,
      }),
      allowedBuildWorkspaces: [projDir],
    });
    cleanups.push(() => fabric.dispose());
    fabric.buildWatcher.attachProjectWatchLedger(ledger);
    for (const targetName of ["Server", "Editor"]) {
      fabric.buildWatcher.pinJob({
        id: `orion-${targetName}`,
        label: "OrionGame",
        kind: "unreal",
        workspaceDir: projDir,
        targetName,
        notifyOnInitialGreen: true,
      });
    }
    const finish = async (targetName: string, passed: boolean, at: number) => {
      const res = fabric.buildWatcher.recordExitResult(`orion-${targetName}`, {
        exitCode: passed ? 0 : 1,
        output: passed ? "Result: Succeeded" : "Net.cpp(10): error C2065: 'X': undeclared",
        logTimestampMs: at,
      });
      await ledger.flush();
      return res.event;
    };

    expect((await finish("Server", false, 1_700_000_000_000))?.status).toBe("red");
    // He is typing, so her thought about it waits for a pause.
    fabric.observeToM({ activeApp: "code", typingVelocityCpm: 160, idleSeconds: 0 });
    const { thought } = fabric.recordThought({
      category: "build_result",
      observation: "OrionGame Server failed at Net.cpp:10.",
      urgency: "timely",
      salience: 0.7,
    });
    const waiting = () => fabric.listInnerThoughts(10).find((t) => t.id === thought.id)?.status;
    expect(waiting()).toBe("queued_breakpoint");

    const editor = await finish("Editor", true, 1_700_000_010_000);
    expect(editor?.status).toBe("green");
    expect(editor?.allClearSuppressed).toBe(true);
    expect(fabric.innerThoughts.getToM().buildState).toBe("failing");
    expect(waiting()).toBe("queued_breakpoint");
    // Editor passing is not one more failed try: three of those read as him being stuck.
    expect(fabric.innerThoughts.getToM().undoErrorLoopCount).toBe(1);

    const server = await finish("Server", true, 1_700_000_020_000);
    expect(server?.allClearSuppressed).not.toBe(true);
    expect(fabric.innerThoughts.getToM().buildState).toBe("passing");
    expect(fabric.innerThoughts.getToM().undoErrorLoopCount).toBe(0);
    expect(waiting()).toBe("suppressed");
  });

  it("Audit #4b: never attributes an old build failure to a new branch when checkout and log have identical timestamps (with or without reflog), while attributing genuine post-checkout or explicitly proven builds", async () => {
    const rig = await makeRig("astra-audit4b-same-ts-", tempDirs);
    const projectDir = join(rig.workspace, "OrionGame");
    const srcServerDir = join(projectDir, "Source", "OrionGame", "Server");
    const logsDir = join(projectDir, "Saved", "Logs");
    await mkdir(srcServerDir, { recursive: true });
    await mkdir(logsDir, { recursive: true });
    await mkdir(join(projectDir, ".git", "refs", "heads"), { recursive: true });
    await mkdir(join(projectDir, ".git", "logs"), { recursive: true });

    const mainSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const featSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    await writeFile(join(projectDir, ".git", "HEAD"), "ref: refs/heads/feat/new-branch\n", "utf8");
    await writeFile(join(projectDir, ".git", "refs", "heads", "main"), `${mainSha}\n`, "utf8");
    await mkdir(join(projectDir, ".git", "refs", "heads", "feat"), { recursive: true });
    await writeFile(join(projectDir, ".git", "refs", "heads", "feat", "new-branch"), `${featSha}\n`, "utf8");

    const checkoutSec = Math.floor(Date.now() / 1000) - 20;
    const checkoutMs = checkoutSec * 1000;
    await writeFile(
      join(projectDir, ".git", "logs", "HEAD"),
      [
        `${"0".repeat(40)} ${mainSha} Dev <dev@local> ${checkoutSec - 300} +0000\tcommit (initial): init`,
        `${mainSha} ${featSha} Dev <dev@local> ${checkoutSec} +0000\tcheckout: moving from main to feat/new-branch`,
        "",
      ].join("\n"),
      "utf8",
    );
    await utimes(join(projectDir, ".git", "HEAD"), checkoutSec, checkoutSec);

    const headCtx = readGitHeadContextSync(projectDir);
    expect(headCtx.branch).toBe("feat/new-branch");
    expect(headCtx.commitSha).toBe(featSha);
    expect(headCtx.checkoutTimestampMs).toBe(checkoutMs);
    expect(headCtx.previousBranch).toBe("main");
    expect(headCtx.previousCommitSha).toBe(mainSha);

    const uprojectPath = join(projectDir, "OrionGame.uproject");
    const serverCpp = join(srcServerDir, "CombatAuthority.cpp");
    await writeFile(uprojectPath, '{"FileVersion":3,"EngineAssociation":"5.5"}', "utf8");
    await writeFile(
      serverCpp,
      Array.from({ length: 140 }, (_, i) => `// line ${i + 1}`).join("\n") + "\n",
      "utf8",
    );

    const daemon = newDaemon(rig);
    cleanups.push(() => daemon.stop());
    await daemon.start();

    const selected = (await rpc(daemon, "projectWatch.select", {
      canonicalPath: uprojectPath,
      branch: "feat/new-branch",
      commitSha: featSha,
      selectedTarget: "Server",
    })) as ProjectWatchSelectResult;
    expect(selected.ok).toBe(true);
    const projectId = selected.project?.projectId ?? "";

    // 1. Old build failure from `main` with the EXACT SAME timestamp (`logMtimeMs === checkoutMs`)
    //    as checkout to `feat/new-branch` -> MUST NEVER be attributed to `feat/new-branch`!
    const tieLog = join(logsDir, "UBT-Server-ExactTie.log");
    await writeFile(
      tieLog,
      [
        "Building OrionGameServer...",
        `${serverCpp}:88:4: error: use of undeclared identifier 'OldMainError'`,
        "Result: Failed (OtherCompilationError)",
        "",
      ].join("\n"),
      "utf8",
    );
    await utimes(tieLog, checkoutSec, checkoutSec);

    const tieProv = resolveBuildLogBranchProvenance({
      projectDir,
      logTimestampMs: checkoutMs,
    });
    expect(tieProv.branch).toBe("main");
    expect(tieProv.currentHeadBranch).toBe("feat/new-branch");
    expect(tieProv.branchAttribution).toBe("git_reflog");
    expect(tieProv.mismatchedWithHead).toBe(true);
    expect(tieProv.checkoutTimestampMs).toBe(checkoutMs);

    // Ordinary daemon diagnosis rejects the exact-tie log cleanly without polluting `feat/new-branch`!
    const tieDiag = (await rpc(daemon, "unreal.diagnose", {
      logPath: tieLog,
      watchNext: false,
    })) as {
      ok: boolean;
      status: string;
      branch: string | null;
      currentHeadBranch: string | null;
      branchAttribution: string;
      branchMismatched: boolean;
      reason?: string;
      ledgerResult: ProjectWatchRecordBuildResult | null;
    };
    expect(tieDiag.ok).toBe(false);
    expect(tieDiag.status).toBe("unknown");
    expect(tieDiag.branch).toBe("main");
    expect(tieDiag.currentHeadBranch).toBe("feat/new-branch");
    expect(tieDiag.branchAttribution).toBe("git_reflog");
    expect(tieDiag.branchMismatched).toBe(true);
    expect(tieDiag.reason).toBe("historical_branch_mismatch");
    expect(tieDiag.ledgerResult?.accepted).toBe(false);
    expect(tieDiag.ledgerResult?.reason).toBe("branch_mismatch");

    const afterTie = (await rpc(daemon, "projectWatch.list", {})) as ProjectWatchListSnapshot;
    expect(afterTie.projects.find((p) => p.projectId === projectId)?.targets["Server"]).toBeUndefined();

    // 1b. Standard `projectId`-only RPC `projectWatch.recordBuild` (omitting `canonicalPath` AND `branch`)
    //     with exact-tie `logTimestampMs === checkoutMs` MUST ALSO reject fail-closed!
    const rpcIdOnlyTie = (await rpc(daemon, "projectWatch.recordBuild", {
      projectId,
      targetName: "Editor",
      status: "failed",
      logTimestampMs: checkoutMs,
      logText: [
        "Building OrionGameEditor...",
        `${serverCpp}:88:4: error: use of undeclared identifier 'OldMainEditorErr'`,
        "Result: Failed (OtherCompilationError)",
        "",
      ].join("\n"),
    })) as ProjectWatchRecordBuildResult;
    expect(rpcIdOnlyTie.accepted).toBe(false);
    expect(rpcIdOnlyTie.reason).toBe("branch_mismatch");
    expect(rpcIdOnlyTie.announcementAction).toBe("silent");

    // 1c. Direct `ProjectWatchLedger.recordBuild` AND `checkBuildAcceptanceSync` by `projectId`
    //     immediately after initial `selectProject` on a freshly checked-out git repo MUST ALSO
    //     reject exact-tie `logTimestampMs === checkoutMs` without explicit branch proof!
    const directLedger = new ProjectWatchLedger(join(rig.root, "direct-tie-ledger.json"));
    const directSel = await directLedger.selectProject({
      canonicalPath: projectDir,
      branch: "feat/new-branch",
    });
    const directProjId = directSel.project?.projectId ?? "";
    expect(directProjId).toBeTruthy();
    expect(directSel.project?.branchSwitchedAtMs).toBe(checkoutMs);
    expect(
      directLedger.checkBuildAcceptanceSync({
        projectId: directProjId,
        targetName: "Server",
        status: "failed",
        logTimestampMs: checkoutMs,
      }),
    ).toMatchObject({ accepted: false, reason: "branch_mismatch" });
    const directTieRec = await directLedger.recordBuild({
      projectId: directProjId,
      targetName: "Server",
      status: "failed",
      logTimestampMs: checkoutMs,
    });
    expect(directTieRec.accepted).toBe(false);
    expect(directTieRec.reason).toBe("branch_mismatch");
    expect(directLedger.getProject(directProjId)?.targets["Server"]).toBeUndefined();

    // Same-ms `projectWatch.recordBuild` by `projectId` WITH explicit `Git Branch: feat/new-branch`
    // header IS accepted cleanly!
    const rpcIdOnlyProven = (await rpc(daemon, "projectWatch.recordBuild", {
      projectId,
      targetName: "Editor",
      status: "succeeded",
      logTimestampMs: checkoutMs,
      logText: "Git Branch: feat/new-branch\nBuilding OrionGameEditor...\nResult: Succeeded\n",
    })) as ProjectWatchRecordBuildResult;
    expect(rpcIdOnlyProven.accepted).toBe(true);
    expect(rpcIdOnlyProven.target?.branchAttribution).toBe("log_metadata");

    // Strictly post-checkout `directLedger.recordBuild` by `projectId` (`checkoutMs + 1000`) IS accepted!
    const directPostRec = await directLedger.recordBuild({
      projectId: directProjId,
      targetName: "Server",
      status: "failed",
      logTimestampMs: checkoutMs + 1_000,
    });
    expect(directPostRec.accepted).toBe(true);

    // UniversalBuildWatcher.pollPinnedLog also refuses the exact-tie failure log!
    const uni = new UniversalBuildWatcher({
      projectWatchLedger: daemon.getProjectWatchLedger() ?? undefined,
      allowedWorkspaces: [projectDir],
    });
    uni.pinJob({
      id: "uni-tie-server",
      label: "OrionGame",
      kind: "unreal",
      logFile: tieLog,
      workspaceDir: projectDir,
      targetName: "Server",
    });
    const uniTieRes = await uni.pollPinnedLog("uni-tie-server");
    expect(uniTieRes.ignored).toBe(true);
    expect(uniTieRes.reason).toBe("branch_mismatch");

    // 2. Same-ms tie WITHOUT `.git/logs/HEAD` reflog (only `.git/HEAD` mtime === logMtimeMs):
    //    MUST fail closed (`branch: null`, `historical_mismatch`, `mismatchedWithHead: true`)!
    const noReflogDir = await makeTempDir("astra-audit4b-noreflog-");
    await mkdir(join(noReflogDir, ".git", "refs", "heads", "feat"), { recursive: true });
    await writeFile(
      join(noReflogDir, ".git", "HEAD"),
      "ref: refs/heads/feat/new-branch\n",
      "utf8",
    );
    await writeFile(
      join(noReflogDir, ".git", "refs", "heads", "feat", "new-branch"),
      `${featSha}\n`,
      "utf8",
    );
    await utimes(join(noReflogDir, ".git", "HEAD"), checkoutSec, checkoutSec);

    const noReflogTie = resolveBuildLogBranchProvenance({
      projectDir: noReflogDir,
      logTimestampMs: checkoutMs,
    });
    expect(noReflogTie.branch).toBeNull();
    expect(noReflogTie.currentHeadBranch).toBe("feat/new-branch");
    expect(noReflogTie.branchAttribution).toBe("historical_mismatch");
    expect(noReflogTie.mismatchedWithHead).toBe(true);

    // 3. Sub-second identical timestamp tie (`logMtimeMs === headMtimeMs` at `checkoutSec + 0.45s`)
    //    rejects tie, while `checkoutMs + 150` in the SAME second IS attributed properly!
    const subSecDate = new Date(checkoutMs + 450);
    await utimes(join(projectDir, ".git", "HEAD"), subSecDate, subSecDate);
    const subSecActualMs = readGitHeadContextSync(projectDir).checkoutTimestampMs ?? checkoutMs + 450;
    const subSecTie = resolveBuildLogBranchProvenance({
      projectDir,
      logTimestampMs: subSecActualMs,
    });
    expect(subSecTie.branch).toBe("main");
    expect(subSecTie.mismatchedWithHead).toBe(true);

    const subSecAfter = resolveBuildLogBranchProvenance({
      projectDir,
      logTimestampMs: subSecActualMs + 150,
    });
    expect(subSecAfter.branch).toBe("feat/new-branch");
    expect(subSecAfter.branchAttribution).toBe("current_head");
    expect(subSecAfter.mismatchedWithHead).toBe(false);

    // Restore integer-second HEAD mtime for remaining assertions
    await utimes(join(projectDir, ".git", "HEAD"), checkoutSec, checkoutSec);

    // 4. Same-ms log explicitly carrying `Branch: feat/new-branch` OR unique `GitCommit: <featSha>`
    //    proves it belongs to the new branch and IS attributed properly!
    const sameMsBranchHeader = resolveBuildLogBranchProvenance({
      projectDir,
      logText: "Git Branch: feat/new-branch\nBuilding OrionGameServer...\nResult: Failed\n",
      logTimestampMs: checkoutMs,
    });
    expect(sameMsBranchHeader.branch).toBe("feat/new-branch");
    expect(sameMsBranchHeader.branchAttribution).toBe("log_metadata");
    expect(sameMsBranchHeader.mismatchedWithHead).toBe(false);

    const sameMsUniqueSha = resolveBuildLogBranchProvenance({
      projectDir,
      logText: `GitCommit: ${featSha}\nBuilding OrionGameServer...\nResult: Failed\n`,
      logTimestampMs: checkoutMs,
    });
    expect(sameMsUniqueSha.branch).toBe("feat/new-branch");
    expect(sameMsUniqueSha.commitSha).toBe(featSha);
    expect(sameMsUniqueSha.branchAttribution).toBe("log_metadata");
    expect(sameMsUniqueSha.mismatchedWithHead).toBe(false);

    // Log carrying OLD commit SHA (`mainSha`) even with NEWER mtime is rejected as `main`!
    const newerOldSha = resolveBuildLogBranchProvenance({
      projectDir,
      logText: `GitCommit: ${mainSha}\nBuilding OrionGameServer...\nResult: Failed\n`,
      logTimestampMs: checkoutMs + 10_000,
    });
    expect(newerOldSha.branch).toBe("main");
    expect(newerOldSha.mismatchedWithHead).toBe(true);

    // 5. Same-commit `git checkout -b` (`oldSha === newSha === mainSha`): carrying the shared SHA
    //    without a `Branch:` header MUST NOT bypass the identical-timestamp tie guard!
    const sameCommitDir = await makeTempDir("astra-audit4b-same-sha-");
    await mkdir(join(sameCommitDir, ".git", "refs", "heads", "feat"), { recursive: true });
    await mkdir(join(sameCommitDir, ".git", "logs"), { recursive: true });
    await writeFile(join(sameCommitDir, ".git", "HEAD"), "ref: refs/heads/feat/same-sha\n", "utf8");
    await writeFile(join(sameCommitDir, ".git", "refs", "heads", "main"), `${mainSha}\n`, "utf8");
    await writeFile(
      join(sameCommitDir, ".git", "refs", "heads", "feat", "same-sha"),
      `${mainSha}\n`,
      "utf8",
    );
    await writeFile(
      join(sameCommitDir, ".git", "logs", "HEAD"),
      `${mainSha} ${mainSha} Dev <dev@local> ${checkoutSec} +0000\tcheckout: moving from main to feat/same-sha\n`,
      "utf8",
    );
    await utimes(join(sameCommitDir, ".git", "HEAD"), checkoutSec, checkoutSec);
    const sharedShaTie = resolveBuildLogBranchProvenance({
      projectDir: sameCommitDir,
      logText: `GitCommit: ${mainSha}\nBuilding OrionGameServer...\nResult: Failed\n`,
      logTimestampMs: checkoutMs,
    });
    expect(sharedShaTie.branch).toBe("main");
    expect(sharedShaTie.mismatchedWithHead).toBe(true);

    // 6. Ledger-recorded `branchSwitchedAtMs` rejects exact-tie (`logTimestampMs === branchSwitchedAtMs`)
    //    unattributed/current_head builds even without `.git/`!
    const noGitDir = await makeTempDir("astra-audit4b-ledger-switch-");
    const switchLedger = new ProjectWatchLedger(join(noGitDir, "ledger.json"));
    const selSwitch = await switchLedger.selectProject({
      canonicalPath: noGitDir,
      branch: "main",
    });
    const switchProjectId = selSwitch.project?.projectId ?? "";
    expect(switchProjectId).toBeTruthy();
    const switchTs = 1_700_090_000_000;
    await switchLedger.updateMemory({
      projectId: switchProjectId,
      branch: "feat/new-branch",
      branchSwitchedAtMs: switchTs,
    });
    const ledgerTieReject = await switchLedger.recordBuild({
      projectId: switchProjectId,
      targetName: "Server",
      status: "failed",
      logTimestampMs: switchTs,
      branch: "feat/new-branch",
      branchAttribution: "current_head",
    });
    expect(ledgerTieReject.accepted).toBe(false);
    expect(ledgerTieReject.reason).toBe("branch_mismatch");

    // Strictly newer post-checkout build (`logMtimeMs > checkoutMs`) IS attributed cleanly!
    const postCheckoutLog = join(logsDir, "UBT-Server-PostCheckout.log");
    await writeFile(
      postCheckoutLog,
      [
        "Building OrionGameServer...",
        `${serverCpp}:112:3: error: use of undeclared identifier 'NewBranchError'`,
        "Result: Failed (OtherCompilationError)",
        "",
      ].join("\n"),
      "utf8",
    );
    await utimes(postCheckoutLog, checkoutSec + 5, checkoutSec + 5);
    const postDiag = (await rpc(daemon, "unreal.diagnose", {
      logPath: postCheckoutLog,
      watchNext: false,
    })) as {
      ok: boolean;
      status: string;
      branch: string | null;
      branchAttribution: string;
      branchMismatched: boolean;
    };
    expect(postDiag.ok).toBe(true);
    expect(postDiag.status).toBe("red");
    expect(postDiag.branch).toBe("feat/new-branch");
    expect(postDiag.branchAttribution).toBe("current_head");
    expect(postDiag.branchMismatched).toBe(false);
  }, 60_000);
});
