import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolHost } from "../src/core/agentTools.ts";
import {
  BuildFixCowRegistry,
  resolveBuildFixBwrapBinary,
  resolveCowCommandExecutionPlan,
} from "../src/core/buildFixCowSandbox.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { IsolatedWorkspaceManager } from "../src/core/isolatedWorkspace.ts";
import {
  checkCommandAgainstConstraints,
  checkFileMutationAgainstConstraints,
  extractMissionConstraints,
} from "../src/core/missionConstraints.ts";
import { MissionBoard, planMission, type DurableMission } from "../src/core/missionPlan.ts";
import { MissionControl } from "../src/core/missions.ts";
import { ReminderStore } from "../src/core/reminders.ts";
import { SealedDocument } from "../src/core/sealedFile.ts";
import { checkEdits } from "../src/core/selfRepair/codeFix/fences.ts";
import { loadTypeScript } from "../src/core/selfRepair/codeFix/tsParser.ts";
import { createShipTools } from "../src/core/shipTools.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { testLimit } from "./helpers/testLimit.ts";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(repoDir: string, files: Record<string, string>): void {
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir, stdio: "ignore" });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(repoDir, rel);
    execFileSync(process.execPath, [
      "-e",
      `const fs=require("node:fs"),p=require("node:path");fs.mkdirSync(p.dirname(${JSON.stringify(abs)}),{recursive:true});fs.writeFileSync(${JSON.stringify(abs)},${JSON.stringify(content)},"utf8");`,
    ]);
  }
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
}

function buildMission(req: Parameters<typeof planMission>[0]): DurableMission {
  const res = planMission(req, [], new Date());
  if ("problem" in res) throw new Error(res.problem);
  return res.mission;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe("Audit 2 Wave 2 — Missions, Constraints, Build-Fix CoW Sandbox & Self-Repair Fences", () => {
  it("2.2: setHandsOff(true) synchronously aborts a running 10s MissionBoard step and marks mission blocked", async () => {
    const dataDir = await makeTemp("astra-w2-22-data-");
    const wsDir = await makeTemp("astra-w2-22-ws-");
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: wsDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const board = daemon.getMissionBoard();
    expect(board).not.toBeNull();
    if (!board) throw new Error("Expected daemon.getMissionBoard()");

    let childExited = false;
    let startedRunning: (() => void) | null = null;
    const runningPromise = new Promise<void>((res) => {
      startedRunning = res;
    });

    // Replace step execution via direct MissionBoard bound to a real 10s node child process.
    const missionFile = join(dataDir, "w2-board.json");
    const localBoard = new MissionBoard({
      file: missionFile,
      judge: async () => ({ decision: "allow" }),
      fingerprint: (s) => `${s.where}:${s.command}`,
      ask: async () => ({ allowed: true, by: { from: "pc" } }),
      tell: () => undefined,
      run: (step, signal) =>
        new Promise((resolveRun) => {
          const child = spawn(process.execPath, ["-e", step.command], { stdio: "ignore" });
          startedRunning?.();
          const onAbort = (): void => {
            child.kill("SIGKILL");
          };
          signal.addEventListener("abort", onAbort, { once: true });
          child.once("close", (code) => {
            signal.removeEventListener("abort", onAbort);
            childExited = true;
            resolveRun({ ok: code === 0, output: code === 0 ? "finished" : "aborted" });
          });
        }),
    });
    cleanups.push(async () => {
      await localBoard.whenSaved();
      await localBoard.dispose();
    });
    // Also verify AstraDaemon.setHandsOff(true) calls pauseAll on daemon.getMissionBoard().
    const daemonBoardPauseSpy = vi.spyOn(board, "pauseAll");
    const daemonBoardAbortSpy = vi.spyOn(board, "abortActiveSync");

    const mission = buildMission({
      title: "Long sleep",
      goal: "Wait 10 seconds",
      steps: [{ title: "Sleep 10s", command: "setTimeout(() => {}, 10000)" }],
    });
    await localBoard.add(mission);
    await runningPromise;

    const t0 = Date.now();
    await localBoard.pauseAll('Paused because "Hands off the controls" was enabled.');
    const elapsedMs = Date.now() - t0;
    await new Promise((r) => setTimeout(r, 150));

    expect(elapsedMs).toBeLessThan(3_000);
    expect(childExited).toBe(true);
    const after = localBoard.get(mission.id);
    expect(after?.state).toBe("blocked");
    expect(after?.steps[0]?.state).toBe("interrupted");
    expect(after?.note).toMatch(/Hands off/i);

    await daemon.setHandsOff(true);
    expect(daemonBoardAbortSpy).toHaveBeenCalled();
    expect(daemonBoardPauseSpy).toHaveBeenCalled();
  }, testLimit(30_000));

  it("2.5: start_mission runs in place on git repos and isolateWorktree preserves requested subfolder", async () => {
    const repoDir = await makeTemp("astra-w2-25-repo-");
    const runtimeDir = await makeTemp("astra-w2-25-rt-");
    initGitRepo(repoDir, {
      "README.md": "# demo\n",
      "packages/sub/keep.txt": "ok\n",
    });

    const isolatedWorkspace = new IsolatedWorkspaceManager({
      runtimeDir,
      workspaceDir: repoDir,
    });
    cleanups.push(() => isolatedWorkspace.dispose());

    const missions = new MissionControl(repoDir, () => undefined, {
      isolatedWorkspace,
      workspaceDir: repoDir,
    });
    cleanups.push(() => missions.stopAll());

    const host: ToolHost = {
      policy: () => ({ workspace: repoDir }),
      memory: undefined as never,
      learnAddresses: () => undefined,
      noteOutsideText: () => undefined,
      noteChange: () => undefined,
      ask: async () => true,
      activity: () => undefined,
      ran: () => undefined,
      step: () => 0,
      signal: () => new AbortController().signal,
    };
    const reminders = new ReminderStore(join(runtimeDir, "reminders.json"), () => undefined);
    const tools = createShipTools(host, {
      reminders,
      missions,
      deckLogFile: join(runtimeDir, "deck.log"),
    });

    const startRes = await tools["start_mission"]?.handler?.({
      title: "Create report in place",
      command: `node -e "require('node:fs').writeFileSync('report.txt','IN_PLACE_OK')"`,
    } as never);
    expect(String(startRes)).toMatch(/running in the background/i);
    const idMatch = /\[([^\]]+)\]/.exec(String(startRes));
    expect(idMatch?.[1]).toBeTruthy();
    const done = await missions.waitForMission(idMatch?.[1] ?? "");
    expect(done?.state).toBe("succeeded");
    expect(done?.isolationMode).toBe("direct");
    expect(existsSync(join(repoDir, "report.txt"))).toBe(true);
    expect(await readFile(join(repoDir, "report.txt"), "utf8")).toBe("IN_PLACE_OK");

    // Surviving hands-off worktree cleanup.
    await isolatedWorkspace.cleanupAllWorktrees("handsOff");
    expect(existsSync(join(repoDir, "report.txt"))).toBe(true);

    // Explicit isolateWorktree from a subfolder preserves packages/sub inside the worktree.
    const subDir = join(repoDir, "packages", "sub");
    const subMission = missions.start(
      "Subfolder isolated job",
      `node -e "require('node:fs').writeFileSync('out.txt',process.cwd())"`,
      { isolateWorktree: true, mutating: true, cwd: subDir },
    );
    const subDone = await missions.waitForMission(subMission.id);
    expect(subDone?.state).toBe("succeeded");
    expect(subDone?.isolationMode).toBe("worktree");
    const wtRoot = subDone?.worktree?.worktreePath ?? "";
    expect(existsSync(join(wtRoot, "packages", "sub", "out.txt"))).toBe(true);
    expect(existsSync(join(wtRoot, "out.txt"))).toBe(false);
    expect(existsSync(join(subDir, "out.txt"))).toBe(false);
  }, testLimit(30_000));

  it("3.1: handles folders, dotfiles, wide deletes, npm install offline, read-only false positives, double-negative reminders, and unparsed clauses", async () => {
    // Folders
    const folderC = extractMissionConstraints("Don't touch the config folder");
    expect(checkFileMutationAgainstConstraints("config/app.json", "write", folderC).allowed).toBe(false);
    expect(checkCommandAgainstConstraints("rm -rf config", folderC).allowed).toBe(false);
    expect(checkFileMutationAgainstConstraints("src/index.ts", "write", folderC).allowed).toBe(true);

    // Dotfiles
    const dotC = extractMissionConstraints("Leave my .env alone");
    expect(checkFileMutationAgainstConstraints(".env", "write", dotC).allowed).toBe(false);
    expect(checkCommandAgainstConstraints("echo FOO=bar > .env", dotC).allowed).toBe(false);

    // Wide deletes when a single file is protected
    const backupC = extractMissionConstraints("Do not delete backup.txt");
    expect(checkCommandAgainstConstraints("rm -rf ./*", backupC).allowed).toBe(false);
    expect(checkCommandAgainstConstraints("rm -rf *.txt", backupC).allowed).toBe(false);
    expect(checkCommandAgainstConstraints("git clean -fd", backupC).allowed).toBe(false);
    expect(checkCommandAgainstConstraints("rm -rf backup.txt", backupC).allowed).toBe(false);
    expect(checkCommandAgainstConstraints("rm -f temp.log", backupC).allowed).toBe(true);

    // Network ban includes package installs and git fetch
    const netC = extractMissionConstraints("No network access while fixing the bug");
    expect(netC.forbidNetwork).toBe(true);
    expect(checkCommandAgainstConstraints("npm install lodash", netC).allowed).toBe(false);
    expect(checkCommandAgainstConstraints("pnpm add zod", netC).allowed).toBe(false);
    expect(checkCommandAgainstConstraints("pip install requests", netC).allowed).toBe(false);
    expect(checkCommandAgainstConstraints("git fetch origin", netC).allowed).toBe(false);
    expect(checkCommandAgainstConstraints("curl https://example.com", netC).allowed).toBe(false);

    // Read-only product feature goal is NOT treated as read-only mission execution
    const roFeature = extractMissionConstraints("Add a read-only mode to the viewer");
    expect(roFeature.readOnly).toBe(false);
    expect(roFeature.forbidAllWrites).toBe(false);
    expect(checkFileMutationAgainstConstraints("src/viewer.ts", "edit", roFeature).allowed).toBe(true);

    // Double-negative reminder does NOT forbid updating CHANGELOG.md
    const reminderC = extractMissionConstraints("Fix the bug. Do not forget to update CHANGELOG.md.");
    expect(reminderC.forbiddenWritePaths).not.toContain("CHANGELOG.md");
    expect(checkFileMutationAgainstConstraints("CHANGELOG.md", "edit", reminderC).allowed).toBe(true);

    // Unparsed negative clause asks owner before executing on MissionBoard
    const unparsedGoal = "Update src/app.ts. Do not break backwards compatibility.";
    const unparsedC = extractMissionConstraints(unparsedGoal);
    expect(unparsedC.unparsedNegativeClauses.length).toBeGreaterThanOrEqual(1);

    const dir = await makeTemp("astra-w2-31-");
    let asked = 0;
    let ran = 0;
    const board = new MissionBoard({
      file: join(dir, "missions.json"),
      judge: async () => ({ decision: "allow" }),
      fingerprint: (s) => `${s.where}:${s.command}`,
      ask: async () => {
        asked += 1;
        return { allowed: false, by: { from: "pc" } };
      },
      tell: () => undefined,
      run: async () => {
        ran += 1;
        return { ok: true, output: "ran" };
      },
    });
    cleanups.push(async () => {
      await board.whenSaved();
      await board.dispose();
    });
    const mission = buildMission({
      title: "Compat change",
      goal: unparsedGoal,
      steps: [{ title: "Echo", command: "echo hi" }],
    });
    await board.add(mission);
    await vi.waitFor(
      () => {
        expect(asked).toBe(1);
        expect(board.get(mission.id)?.state).toBe("blocked");
      },
      { timeout: 5_000 },
    );
    expect(ran).toBe(0);
  });

  it("3.8: transient save failure blocks mission and notifies owner instead of staying 'running' forever", async () => {
    const dir = await makeTemp("astra-w2-38-");
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    const tells: string[] = [];
    let runs = 0;

    const board = new MissionBoard({
      file: join(dir, "missions.json"),
      encryptedStore: enc,
      judge: async () => ({ decision: "allow" }),
      fingerprint: (s) => `${s.where}:${s.command}`,
      ask: async () => ({ allowed: true, by: { from: "pc" } }),
      tell: (_m, msg) => {
        tells.push(msg);
      },
      run: async () => {
        runs += 1;
        return { ok: true, output: "ok" };
      },
    });
    cleanups.push(async () => {
      await board.whenSaved();
      await board.dispose();
    });

    const mission = buildMission({
      title: "Save failure recovery",
      goal: "Run one step",
      steps: [{ title: "Step 1", command: "echo ok" }],
    });

    const origWrite = SealedDocument.prototype.write;
    let callCount = 0;
    vi.spyOn(SealedDocument.prototype, "write").mockImplementation(function (
      this: SealedDocument,
      text: string,
    ) {
      callCount += 1;
      // Call 1 = board.add(); Call 2 = workLoop() setting step state -> running.
      if (callCount === 2) {
        return Promise.reject(new Error("EACCES: transient disk lock"));
      }
      return origWrite.call(this, text);
    });

    const waitForState = async (
      predicate: () => boolean,
      label: string,
      timeoutMs = 10_000,
    ): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      if (!predicate()) {
        throw new Error(`Timed out waiting for mission condition: ${label}`);
      }
    };

    await board.add(mission);
    await waitForState(() => board.get(mission.id)?.state === "blocked", "blocked after save failure");

    const blocked = board.get(mission.id);
    expect(blocked?.state).toBe("blocked");
    expect(blocked?.steps[0]?.state).toBe("interrupted");
    expect(runs).toBe(0);
    expect(tells.some((t) => /saving mission state failed/i.test(t))).toBe(true);

    // Once storage recovers, resume() completes cleanly.
    const resumed = await board.resume(mission.id);
    expect(resumed).toBe(true);
    await waitForState(() => board.get(mission.id)?.state === "completed", "completed after resume");
    const finished: DurableMission | null = board.get(mission.id);
    expect(finished?.state).toBe("completed");
    expect(runs).toBe(1);
  });

  it("3.9: resolveCowCommandExecutionPlan fails closed without OS sandbox and reports honest receipts on fallback", () => {
    // Windows fails closed by default
    expect(() =>
      resolveCowCommandExecutionPlan({
        platform: "win32",
        worktreePath: "C:\\Temp\\wt",
        hostRepoPath: "C:\\Users\\Dev\\repo",
        command: "node",
        args: ["-v"],
        bwrapBinaryPath: null,
      }),
    ).toThrow(/unavailable on Windows/i);
    expect(() =>
      resolveCowCommandExecutionPlan({
        platform: "win32",
        worktreePath: "C:\\Temp\\wt",
        hostRepoPath: "C:\\Users\\Dev\\repo",
        command: "node",
        args: ["-v"],
        bwrapBinaryPath: null,
      }),
    ).not.toThrow(/allowUnsandboxedFallback/i);

    // Windows explicit fallback reports unsandboxed honestly
    const winFallback = resolveCowCommandExecutionPlan({
      platform: "win32",
      worktreePath: "C:\\Temp\\wt",
      hostRepoPath: "C:\\Users\\Dev\\repo",
      command: "node",
      args: ["-v"],
      bwrapBinaryPath: null,
      allowUnsandboxedFallback: true,
    });
    expect(winFallback.sandboxBackend).toBe("unsandboxed-direct");
    expect(winFallback.networkDisabled).toBe(false);
    expect(winFallback.sandboxEnforced).toBe(false);

    // macOS with sandbox-exec uses Seatbelt
    const macSandboxed = resolveCowCommandExecutionPlan({
      platform: "darwin",
      worktreePath: "/tmp/wt",
      hostRepoPath: "/Users/dev/repo",
      command: "node",
      args: ["-v"],
      bwrapBinaryPath: null,
      sandboxExecBinaryPath: "/usr/bin/sandbox-exec",
    });
    expect(macSandboxed.sandboxBackend).toBe("macos-seatbelt-sandbox-exec");
    expect(macSandboxed.networkDisabled).toBe(true);
    expect(macSandboxed.sandboxEnforced).toBe(true);
    expect(macSandboxed.spawnBin).toBe("/usr/bin/sandbox-exec");
    expect(macSandboxed.spawnArgs[0]).toBe("-p");

    // macOS without sandbox-exec fails closed by default, truthful when opted in
    const macMissingFallback = resolveCowCommandExecutionPlan({
      platform: "darwin",
      worktreePath: "/tmp/wt",
      hostRepoPath: "/Users/dev/repo",
      command: "node",
      args: ["-v"],
      bwrapBinaryPath: null,
      sandboxExecBinaryPath: null,
      allowUnsandboxedFallback: true,
    });
    expect(macMissingFallback.sandboxBackend).toBe("unsandboxed-direct");
    expect(macMissingFallback.networkDisabled).toBe(false);
    expect(macMissingFallback.sandboxEnforced).toBe(false);
  });

  it("3.10: CoW build_fix patch preserves binary PNG bytes, 0-byte empty files, and +x executable bits", async () => {
    const bwrap = resolveBuildFixBwrapBinary();
    if (!bwrap) return;
    const repoDir = await makeTemp("astra-w2-310-repo-");
    initGitRepo(repoDir, { "README.md": "# cow binary test\n" });

    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x80, 0x00, 0xde, 0xad, 0xbe,
      0xef,
    ]);
    const genScript = [
      'const fs = require("node:fs");',
      'fs.mkdirSync("scripts", { recursive: true });',
      `fs.writeFileSync("icon.png", Buffer.from(${JSON.stringify(pngBytes.toString("base64"))}, "base64"));`,
      'fs.writeFileSync("empty.txt", Buffer.alloc(0));',
      'fs.writeFileSync("scripts/run.sh", "#!/bin/sh\\necho ok\\n");',
      'fs.chmodSync("scripts/run.sh", 0o755);',
    ].join("\n");

    const registry = new BuildFixCowRegistry();
    cleanups.push(async () => {
      await registry.discardAllPending();
    });

    const proposal = await registry.runBuildFix({
      workerId: "w2-310",
      title: "Add binary, empty file, and executable script",
      repoDir,
      command: { command: process.execPath, args: ["-e", genScript] },
      requireLinuxBwrap: true,
    });
    expect(proposal.securityViolations).toEqual([]);
    expect(proposal.testReceipt.passed).toBe(true);
    expect(proposal.testReceipt.networkDisabled).toBe(true);
    expect(proposal.changedFiles).toEqual(["empty.txt", "icon.png", "scripts/run.sh"]);

    const applied = await registry.approveAndApply(proposal.proposalId, {
      ownerConfirmed: true,
      expectedDiffDigest: proposal.diffDigest,
    });
    expect(applied.ok).toBe(true);
    expect(applied.applied).toBe(true);

    const hostPng = await readFile(join(repoDir, "icon.png"));
    expect(hostPng.equals(pngBytes)).toBe(true);

    const hostEmpty = await readFile(join(repoDir, "empty.txt"));
    expect(hostEmpty.byteLength).toBe(0);

    const scriptStat = await stat(join(repoDir, "scripts", "run.sh"));
    if (process.platform !== "win32") {
      expect(scriptStat.mode & 0o111).not.toBe(0);
    }
  }, testLimit(30_000));

  it("3.11: self-repair fences reject edits to exclusion, desktop privacy, IFC, mission, erasure, and CoW sandbox files", async () => {
    const repoRoot = resolve(import.meta.dirname, "..");
    const ts = loadTypeScript(repoRoot);
    expect(ts).not.toBeNull();
    if (!ts) throw new Error("TypeScript unavailable");

    const wt = await makeTemp("astra-w2-311-");
    const targets = [
      "src/core/exclusionPolicy.ts",
      "src/core/desktopTools.ts",
      "src/core/desktop.ts",
      "src/core/shadowIfc.ts",
      "src/core/missionConstraints.ts",
      "src/core/erasureCascade.ts",
      "src/core/buildFixCowSandbox.ts",
    ];
    for (const rel of targets) {
      const abs = join(wt, rel);
      await mkdir(join(abs, ".."), { recursive: true });
      await writeFile(abs, "export const x = 1;\n", "utf8");
      const reasons = checkEdits(
        [{ path: rel, search: "x = 1", replace: "x = 2" }],
        () => "export const x = 1;\n",
        wt,
        ts,
      );
      expect(reasons.length, `Expected fence refusal for ${rel}`).toBeGreaterThan(0);
      expect(reasons.join(" ")).toMatch(/never change/i);
    }
  });
});
