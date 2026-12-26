import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildStandingPolicyHelper } from "../src/core/brain/brainPromptAssembly.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import {
  checkCommandAgainstConstraints,
  extractMissionConstraints,
} from "../src/core/missionConstraints.ts";
import { MissionBoard, planMission, type DurableMission, type MissionStep } from "../src/core/missionPlan.ts";
import { judgeStep } from "../src/core/missionRules.ts";
import { MissionWorktreeManager } from "../src/core/missionWorktree.ts";
import { ExclusionBlockedError, toolVerdict, type PolicyContext } from "../src/core/permissions.ts";
import { ReminderStore } from "../src/core/reminders.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { setDaemonHandsOff } from "../src/daemon/runtime/operations.ts";
import type { DaemonRuntimeHost } from "../src/daemon/runtime/types.ts";
import { registerWorkspaceWorkflowSubsystem } from "../src/core/workflowRunner.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { waitFor } from "./helpers/waitFor.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(repoDir: string): string {
  mkdirSync(repoDir, { recursive: true });
  const git = (args: string[]): string =>
    execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@local",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@local",
      },
    }).trim();
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Test"]);
  git(["config", "user.email", "test@local"]);
  writeFileSync(join(repoDir, "README.md"), "hello\n", "utf8");
  git(["add", "README.md"]);
  git(["commit", "-m", "initial"]);
  return git(["rev-parse", "HEAD"]);
}

afterEach(async () => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(
      () => undefined,
    );
  }
});

describe("Fourth look Wave 2: exclusions, workers, hands-off, reminders, phone & constraints", () => {
  it("2.1: blocks recursive shell walks and mission steps targeting custom exclusions without false-blocking benign searches", async () => {
    const ws = await makeTempDir("astra-fl4-w2-excl-");
    mkdirSync(join(ws, "taxes"), { recursive: true });
    mkdirSync(join(ws, "src"), { recursive: true });
    writeFileSync(join(ws, "taxes", "2026.txt"), "SSN: 123-45-6789\n", "utf8");
    writeFileSync(join(ws, "src", "billing.ts"), "export const taxesRate = 0.08;\n", "utf8");

    const exclusionPolicy = new ExclusionPolicy({
      home: ws,
      workspace: ws,
      paths: ["taxes/**"],
    });

    const ctx: PolicyContext = {
      workspace: ws,
      home: ws,
      exclusionPolicy,
    };

    // Recursive searches over `.` would enter excluded `taxes/**` and MUST be refused.
    await expect(
      toolVerdict("run_command", { command: "grep -r SSN ." }, ctx),
    ).rejects.toThrow(ExclusionBlockedError);
    await expect(
      toolVerdict("run_command", { command: "rg SSN" }, ctx),
    ).rejects.toThrow(ExclusionBlockedError);
    await expect(
      toolVerdict("run_command", { command: "find . -name '*.txt'" }, ctx),
    ).rejects.toThrow(ExclusionBlockedError);

    // Searching for the literal pattern `taxes` inside non-excluded `src` MUST NOT be refused.
    const benignSearch = await toolVerdict("run_command", { command: "grep -rn taxes src" }, ctx);
    expect(["allow", "ask"]).toContain(benignSearch.decision);

    // Non-recursive `ls .` touches only top-level directory names, not `taxes/**`.
    const benignLs = await toolVerdict("run_command", { command: "ls ." }, ctx);
    expect(["allow", "ask"]).toContain(benignLs.decision);

    // Mission standingPolicy carries exclusionPolicy so mission steps refuse `cat taxes/2026.txt` just like chat.
    const standing = buildStandingPolicyHelper({
      environment: { workspace: ws, home: ws },
      config: { value: { handsOff: false } },
      privateDirs: [],
      exclusionPolicy,
    } as unknown as Parameters<typeof buildStandingPolicyHelper>[0]);
    expect(standing.exclusionPolicy).toBe(exclusionPolicy);

    const step: MissionStep = {
      title: "Read tax file",
      command: "cat taxes/2026.txt",
      where: "here",
      whereName: "here",
      state: "waiting",
      retries: 1,
      tried: 0,
      output: "",
      approved: null,
      finishedAt: null,
    };
    const verdict = await judgeStep(step, standing);
    expect(verdict.decision).toBe("refuse");
    expect(verdict.decision === "refuse" ? verdict.reason : "").toMatch(/privacy exclusion/i);
  });

  it("2.2: preserves pending isolated worker worktrees across normal daemon shutdown and cleans branch+worktree cleanly", async () => {
    const root = await makeTempDir("astra-fl4-w2-worker-");
    const dataDir = join(root, "data");
    const cacheDir = join(root, "cache");
    const runtimeDir = join(root, "runtime");
    const repoDir = join(root, "repo");
    initGitRepo(repoDir);

    const createDaemon = (): AstraDaemon => {
      const daemon = new AstraDaemon({
        dataDirOverride: dataDir,
        workspaceDirOverride: repoDir,
        cacheDirOverride: cacheDir,
        runtimeDirOverride: runtimeDir,
        encryptionPassphrase: "test-passphrase-wave2",
        startIpcServer: false,
        skipBackgroundTimers: true,
      });
      registerWorkspaceWorkflowSubsystem(daemon);
      return daemon;
    };

    const daemon1 = createDaemon();
    await daemon1.start();
    let wtPath: string | undefined;
    try {
      const spawnHandler = daemon1.getRegisteredRpcHandler("mission.isolatedWorker.spawn");
      if (!spawnHandler) throw new Error("Expected mission.isolatedWorker.spawn handler");

      const spawnRes = (await spawnHandler(
        {
          missionId: "persist-quit-1",
          title: "Write report in worker",
          command: `node -e "require('node:fs').writeFileSync('worker-out.txt','kept across quit\\n')"`,
          useBubblewrap: false,
        },
        { principal: "local", emitEvent: () => undefined },
      )) as {
        ok: boolean;
        reason?: string;
        output?: string;
        missionId: string;
        worktree?: { worktreePath: string; branch: string };
      };
      expect(spawnRes, JSON.stringify(spawnRes)).toMatchObject({ ok: true });
      wtPath = spawnRes.worktree?.worktreePath;
      expect(wtPath).toBeTruthy();
      expect(existsSync(join(wtPath ?? "", "worker-out.txt"))).toBe(true);
    } finally {
      // Normal quit MUST keep the pending worktree intact on disk!
      await daemon1.stop();
    }
    if (!wtPath) throw new Error("Expected worktreePath after spawn");
    expect(existsSync(wtPath)).toBe(true);
    expect(readFileSync(join(wtPath, "worker-out.txt"), "utf8")).toBe("kept across quit\n");

    // Restart daemon, verify diff is still inspectable, then clean up and verify no leftover branch/worktree.
    const daemon2 = createDaemon();
    await daemon2.start();
    try {
      const diffHandler = daemon2.getRegisteredRpcHandler("mission.isolatedWorker.diff");
      if (!diffHandler) throw new Error("Expected mission.isolatedWorker.diff handler");
      const diffRes = (await diffHandler(
        { missionId: "persist-quit-1" },
        { principal: "local", emitEvent: () => undefined },
      )) as { ok: boolean; preview: { changedFiles: string[]; untrackedFiles: string[] } };
      expect(diffRes.ok).toBe(true);
      expect([
        ...diffRes.preview.changedFiles,
        ...diffRes.preview.untrackedFiles,
      ]).toContain("worker-out.txt");

      const cleanupHandler = daemon2.getRegisteredRpcHandler("mission.isolatedWorker.cleanup");
      if (!cleanupHandler) throw new Error("Expected mission.isolatedWorker.cleanup handler");
      const cleanupRes = (await cleanupHandler(
        { missionId: "persist-quit-1" },
        { principal: "local", emitEvent: () => undefined },
      )) as { ok: boolean; removedWorktree: boolean; deletedBranch: boolean };
      expect(cleanupRes.ok).toBe(true);
      expect(cleanupRes.removedWorktree).toBe(true);
      expect(cleanupRes.deletedBranch).toBe(true);
    } finally {
      await daemon2.stop();
    }

    const worktreeList = execFileSync("git", ["worktree", "list", "--porcelain"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    expect(worktreeList).not.toContain("persist-quit-1");
    const branches = execFileSync("git", ["branch", "--list", "astra/mission-*"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();
    expect(branches).toBe("");
  }, testLimit(30_000));

  it("2.3: merges workers started from a tag, commit SHA, or remote ref without trapping on 'Switch back to v1'", async () => {
    const root = await makeTempDir("astra-fl4-w2-baseref-");
    const repoDir = join(root, "repo");
    const wtRoot = join(root, "wt-root");
    const initialSha = initGitRepo(repoDir);
    execFileSync("git", ["tag", "v1"], { cwd: repoDir });
    execFileSync("git", ["update-ref", "refs/remotes/origin/main", initialSha], { cwd: repoDir });
    execFileSync("git", ["branch", "feature-a"], { cwd: repoDir });

    const mgr = new MissionWorktreeManager({ runtimeDir: wtRoot, homeDir: root });

    for (const [id, baseRef, fileName] of [
      ["from-tag", "v1", "from-tag.txt"],
      ["from-sha", initialSha, "from-sha.txt"],
      ["from-remote", "origin/main", "from-remote.txt"],
    ] as const) {
      const wt = await mgr.createWorktree({ missionId: id, repoPath: repoDir, baseRef });
      expect(wt.baseBranch).toBe("main");
      writeFileSync(join(wt.worktreePath, fileName), `${id}\n`, "utf8");
      const token = await mgr.issuePcOnlyMergeApproval(id, {
        channel: "pc_local_console",
        handsOff: false,
        away: false,
      });
      const merged = await mgr.mergeWorktreeIntoBase(id, {
        approvalToken: token,
        channel: "pc_local_console",
        handsOff: false,
        away: false,
      });
      expect(merged, JSON.stringify(merged)).toMatchObject({ ok: true, merged: true });
      expect(existsSync(join(repoDir, fileName))).toBe(true);
    }

    // Real local branch mismatch MUST still be refused with wrong_base_branch.
    const branchWt = await mgr.createWorktree({
      missionId: "real-branch",
      repoPath: repoDir,
      baseRef: "feature-a",
    });
    expect(branchWt.baseBranch).toBe("feature-a");
    writeFileSync(join(branchWt.worktreePath, "feat.txt"), "feat\n", "utf8");
    const branchToken = await mgr.issuePcOnlyMergeApproval("real-branch", {
      channel: "pc_local_console",
      handsOff: false,
      away: false,
    });
    const wrongBranchRes = await mgr.mergeWorktreeIntoBase("real-branch", {
      approvalToken: branchToken,
      channel: "pc_local_console",
      handsOff: false,
      away: false,
    });
    expect(wrongBranchRes.ok).toBe(false);
    expect(wrongBranchRes.blockedBy).toBe("wrong_base_branch");
    await mgr.cleanupWorktree("real-branch");

    // Legacy persisted worktree with non-branch baseBranch="v1" restores and merges cleanly too.
    const legacyWt = await mgr.createWorktree({
      missionId: "legacy-tag",
      repoPath: repoDir,
      baseRef: "v1",
    });
    writeFileSync(join(legacyWt.worktreePath, "legacy.txt"), "legacy\n", "utf8");
    const mgr2 = new MissionWorktreeManager({ runtimeDir: wtRoot, homeDir: root });
    const restored = await mgr2.restoreWorktree({
      ...legacyWt,
      baseBranch: "v1",
    });
    expect(restored).toBe(true);
    const legacyToken = await mgr2.issuePcOnlyMergeApproval("legacy-tag", {
      channel: "pc_local_console",
      handsOff: false,
      away: false,
    });
    const legacyMerged = await mgr2.mergeWorktreeIntoBase("legacy-tag", {
      approvalToken: legacyToken,
      channel: "pc_local_console",
      handsOff: false,
      away: false,
    });
    expect(legacyMerged.ok).toBe(true);
    expect(legacyMerged.merged).toBe(true);
    expect(existsSync(join(repoDir, "legacy.txt"))).toBe(true);
  });

  it("2.4 & 4.2: serializes rapid hands-off toggles, runs missions resumed during hands-off, and restores missions waiting between steps", async () => {
    const dir = await makeTempDir("astra-fl4-w2-handsoff-");
    let handsOff = false;
    const ranSteps: string[] = [];
    const buildMission = (
      req: Parameters<typeof planMission>[0],
      when = new Date(),
    ): DurableMission => {
      const res = planMission(req, [], when);
      if ("problem" in res) throw new Error(res.problem);
      return res.mission;
    };

    const board = new MissionBoard({
      file: join(dir, "missions.json"),
      handsOff: () => handsOff,
      lookAgainMs: 50,
      judge: async () => ({ decision: "allow" }),
      fingerprint: (s) => `${s.where}:${s.command}`,
      run: async (step) => {
        ranSteps.push(step.command);
        return { ok: true, output: `ran ${step.command}` };
      },
      ask: async () => ({ allowed: true, by: { from: "pc" } }),
      tell: () => undefined,
      now: () => new Date(),
    });
    await board.load();

    // 2.4a: Rapid Hands-Off on -> off while missions.stopAll is still awaiting MUST NOT leave scheduled mission paused.
    const now = new Date();
    const future = new Date(now.getTime() + 60_000).toISOString();
    const scheduled = buildMission(
      {
        title: "Scheduled build",
        goal: "Run scheduled build",
        notBefore: future,
        steps: [{ title: "echo", command: "echo scheduled" }],
      },
      now,
    );
    await board.add(scheduled);

    let releaseStopAll!: () => void;
    const stopAllEntered = new Promise<void>((resolve) => {
      releaseStopAll = resolve;
    });
    let resolveStopAll!: () => void;
    const stopAllGate = new Promise<void>((resolve) => {
      resolveStopAll = resolve;
    });

    const host = {
      handsOffEpoch: 0,
      handsOffChain: Promise.resolve(),
      safetyHandle: null,
      brain: null,
      killSyncHandsOff: (off: boolean) => {
        handsOff = off;
        if (off) board.abortActiveSync();
      },
      acousticEventLoop: null,
      reach: null,
      ipcServer: null,
      cloudCascade: { getManagedLlamaServer: () => null },
      vmcBridge: null,
      config: {
        value: { handsOff: false },
        update: async (patch: { handsOff: boolean }) => {
          host.config.value.handsOff = patch.handsOff;
        },
      },
      tacticalOfficer: null,
      takeover: { release: () => undefined },
      board,
      spatialBinder: null,
      guidedCoach: null,
      research: null,
      missions: {
        stopAll: async () => {
          releaseStopAll();
          await stopAllGate;
        },
      },
      workspaceManager: null,
      pauseActiveQueueJobs: async () => 0,
    } as unknown as DaemonRuntimeHost;

    const pOn = setDaemonHandsOff(host, true);
    await stopAllEntered;
    const pOff = setDaemonHandsOff(host, false);
    resolveStopAll();
    await Promise.all([pOn, pOff]);

    expect(host.config.value.handsOff).toBe(false);
    expect(board.get(scheduled.id)?.state).toBe("planned");

    // 2.4b: Mission resumed while Hands-Off is ON must run as soon as Hands-Off turns OFF (no restart).
    handsOff = true;
    const mResumed = buildMission(
      {
        title: "Manual resume during hands-off",
        goal: "Run resumed step",
        steps: [{ title: "step1", command: "echo resumed-during-ho" }],
      },
      now,
    );
    await board.add(mResumed);
    await board.pause(mResumed.id);
    expect(board.get(mResumed.id)?.state).toBe("blocked");
    expect(await board.resume(mResumed.id)).toBe(true);
    expect(board.get(mResumed.id)?.state).toBe("planned");
    expect(ranSteps).not.toContain("echo resumed-during-ho");

    handsOff = false;
    await board.resumeHandsOffPaused();
    await vi.waitFor(() => {
      expect(board.get(mResumed.id)?.state).toBe("completed");
    });
    expect(ranSteps).toContain("echo resumed-during-ho");

    // 4.2: Mission waiting cleanly between two steps (step 1 done, step 2 waiting, state="running")
    // MUST resume automatically after Hands-Off turns off; genuinely running step stays blocked.
    const twoStep = buildMission(
      {
        title: "Between steps",
        goal: "Two steps",
        notBefore: future,
        steps: [
          { title: "s1", command: "echo step1" },
          { title: "s2", command: "echo step2" },
        ],
      },
      now,
    );
    await board.add(twoStep);
    const internalMissions = (
      board as unknown as {
        missions: Array<{ id: string; state: string; notBefore: string | null; steps: MissionStep[] }>;
      }
    ).missions;
    const targetTwoStep = internalMissions.find((m) => m.id === twoStep.id);
    if (!targetTwoStep || !targetTwoStep.steps[0] || !targetTwoStep.steps[1]) {
      throw new Error("Expected two-step mission");
    }
    targetTwoStep.state = "running";
    targetTwoStep.notBefore = null;
    targetTwoStep.steps[0].state = "done";
    targetTwoStep.steps[1].state = "waiting";

    const midStep = buildMission(
      {
        title: "Interrupted mid step",
        goal: "Mid step",
        notBefore: future,
        steps: [{ title: "active", command: "echo mid" }],
      },
      now,
    );
    await board.add(midStep);
    const targetMid = internalMissions.find((m) => m.id === midStep.id);
    if (!targetMid || !targetMid.steps[0]) {
      throw new Error("Expected mid-step mission");
    }
    targetMid.state = "running";
    targetMid.steps[0].state = "running";

    handsOff = true;
    await board.pauseAll('Paused because "Hands off the controls" was enabled.', { byHandsOff: true });
    expect(board.get(twoStep.id)?.state).toBe("blocked");
    expect(board.get(twoStep.id)?.pausedByHandsOff).toBeTruthy();
    expect(board.get(midStep.id)?.state).toBe("blocked");
    expect(board.get(midStep.id)?.pausedByHandsOff).toBeNull();

    handsOff = false;
    await board.resumeHandsOffPaused();
    await vi.waitFor(() => {
      expect(board.get(twoStep.id)?.state).toBe("completed");
    });
    expect(ranSteps).toContain("echo step2");
    expect(board.get(midStep.id)?.state).toBe("blocked");
    await board.dispose();
  });

  it("2.5: fires reminders loaded via list/ensureLoaded before retry timer and keeps retrying past initial backoff list", async () => {
    const dir = await makeTempDir("astra-fl4-w2-rem-");
    const storeEnc = new EncryptedStore({ dataDir: dir, passphrase: "rem-passphrase-wave2" });
    const remFile = join(dir, "reminders.json");
    const baseNow = Date.now();
    let now = baseNow;

    const seed = new ReminderStore(remFile, () => undefined, {
      encryptedStore: storeEnc,
      now: () => now,
    });
    await seed.add("Take medication", new Date(baseNow + 40));
    await seed.flush();
    seed.dispose();

    // Hole 1: startup fails with EBUSY, then list/ensureLoaded succeeds BEFORE retry timer fires -> reminder MUST still ring!
    const origRead = EncryptedStore.prototype.readEncrypted;
    let locked = true;
    vi.spyOn(EncryptedStore.prototype, "readEncrypted").mockImplementation(function (
      this: EncryptedStore,
      name: string,
    ) {
      if (name === "reminders.enc" && locked) {
        const err = new Error("file busy") as NodeJS.ErrnoException;
        err.code = "EBUSY";
        return Promise.reject(err);
      }
      return origRead.call(this, name);
    });

    const fired1: string[] = [];
    const store1 = new ReminderStore(remFile, (r) => fired1.push(r.text), {
      encryptedStore: storeEnc,
      now: () => now,
      loadRetryDelaysMs: [60_000],
    });
    await store1.start();
    expect(store1.list()).toHaveLength(0);

    // Lock clears, and Astra lists reminders (`ensureLoaded` + `list`) BEFORE the 60s retry fires.
    locked = false;
    await store1.ensureLoaded();
    expect(store1.list().map((r) => r.text)).toEqual(["Take medication"]);

    now = baseNow + 100;
    await waitFor(() => {
      expect(fired1).toEqual(["Take medication"]);
    });
    // Its save of the list without that one must not land on the next one's file.
    await store1.flush();
    store1.dispose();

    // Hole 2: retries continue indefinitely at bounded cap past the length of loadRetryDelaysMs (not stopping at ~49s).
    vi.restoreAllMocks();
    now = baseNow;
    const seed2 = new ReminderStore(remFile, () => undefined, {
      encryptedStore: storeEnc,
      now: () => now,
    });
    await seed2.add("Call dentist", new Date(baseNow - 1_000));
    await seed2.flush();
    seed2.dispose();

    // SealedDocument retries ~4 attempts per read call, so fail enough consecutive calls to require
    // at least 4 outer ReminderStore retry rounds (beyond loadRetryDelaysMs.length === 2).
    let outerLockCycles = 0;
    let locked2 = true;
    vi.spyOn(EncryptedStore.prototype, "readEncrypted").mockImplementation(function (
      this: EncryptedStore,
      name: string,
    ) {
      if (name === "reminders.enc" && locked2) {
        outerLockCycles += 1;
        // Unlock after ~16 read attempts (~4 outer retry cycles, well past loadRetryDelaysMs.length === 2).
        if (outerLockCycles >= 16) {
          locked2 = false;
          return origRead.call(this, name);
        }
        const err = new Error("still busy") as NodeJS.ErrnoException;
        err.code = "EBUSY";
        return Promise.reject(err);
      }
      return origRead.call(this, name);
    });

    const fired2: string[] = [];
    const store2 = new ReminderStore(remFile, (r) => fired2.push(r.text), {
      encryptedStore: storeEnc,
      now: () => now,
      loadRetryDelaysMs: [15, 20],
    });
    await store2.start();
    await waitFor(
      () => {
        expect(fired2).toEqual(["Call dentist"]);
      },
      { timeout: 15_000 },
    );
    expect(outerLockCycles).toBeGreaterThanOrEqual(16);
    store2.dispose();
  }, testLimit(20_000));

  it("2.6: phone biometric step-up preserves original approval notification and informs the user on cancel or failure", () => {
    const receiverSrc = readFileSync(
      join(process.cwd(), "phone-app/java/app/astranavi/station/ApprovalActionReceiver.java"),
      "utf8",
    );
    const stepUpSection = receiverSrc.slice(
      receiverSrc.indexOf("private static void postBiometricStepUpNotification"),
      receiverSrc.indexOf("private static void postPcOnlyNotification"),
    );
    expect(stepUpSection).not.toContain("nm.cancel(originalNotifyId)");

    const mainSrc = readFileSync(
      join(process.cwd(), "phone-app/java/app/astranavi/station/MainActivity.java"),
      "utf8",
    );
    const mainStepUp = mainSrc.slice(
      mainSrc.indexOf("private void notifyStepUpIncomplete"),
      mainSrc.indexOf("private void showPcOnlyApprovalDialog"),
    );
    expect(mainStepUp).toContain("R.string.approval_toast_stepup_cancelled");
    expect(mainStepUp).toContain("R.string.approval_toast_stepup_failed");
    expect(mainStepUp).toContain("R.string.approval_toast_unreachable");
    expect(mainStepUp).toContain("AlertPollerService.pollNow(MainActivity.this)");

    for (const locale of ["values", "values-ja", "values-zh"]) {
      const xml = readFileSync(
        join(process.cwd(), `phone-app/res/${locale}/strings.xml`),
        "utf8",
      );
      expect(xml).toContain('name="approval_toast_stepup_cancelled"');
      expect(xml).toContain('name="approval_toast_stepup_failed"');
    }
  });

  it("2.7 & 5.2.2: fixes npm install/ci package-manager mutations, verify-no-network goals, and (npm test) subshells", () => {
    const noEditPkg = extractMissionConstraints("Do not edit package.json");
    expect(checkCommandAgainstConstraints("npm install", noEditPkg).allowed).toBe(true);
    expect(checkCommandAgainstConstraints("npm i --ignore-scripts", noEditPkg).allowed).toBe(true);
    expect(checkCommandAgainstConstraints("npm install lodash", noEditPkg).allowed).toBe(false);
    expect(checkCommandAgainstConstraints("npm add lodash", noEditPkg).allowed).toBe(false);

    const noEditLock = extractMissionConstraints("Do not edit package-lock.json");
    expect(checkCommandAgainstConstraints("npm ci", noEditLock).allowed).toBe(true);
    expect(checkCommandAgainstConstraints("npm install", noEditLock).allowed).toBe(false);

    const verifyOffline = extractMissionConstraints(
      "Verify no network access is used and run the build",
    );
    expect(checkCommandAgainstConstraints("curl https://example.com", verifyOffline).allowed).toBe(
      false,
    );
    expect(checkCommandAgainstConstraints("npm run build", verifyOffline).allowed).toBe(true);

    const noTests = extractMissionConstraints("Fix the typo, do not run npm test");
    expect(checkCommandAgainstConstraints("(npm test)", noTests).allowed).toBe(false);
    expect(checkCommandAgainstConstraints("((npm test))", noTests).allowed).toBe(false);
    expect(checkCommandAgainstConstraints("echo ok && (npm test)", noTests).allowed).toBe(false);
    expect(checkCommandAgainstConstraints("(cd sub && npm test)", noTests).allowed).toBe(false);
    expect(checkCommandAgainstConstraints("{ npm test; }", noTests).allowed).toBe(false);
    expect(checkCommandAgainstConstraints("echo $(npm test)", noTests).allowed).toBe(false);
  });
});
