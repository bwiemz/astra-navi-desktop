import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import { IsolatedWorkspaceManager } from "../src/core/isolatedWorkspace.ts";
import { isCleanForDreamingPromotion } from "../src/core/memoryDreamer.ts";
import { MissionControl, type MissionSafetyState } from "../src/core/missions.ts";
import {
  assertSubWorkerToolAllowed,
  filterSubWorkerReadOnlyTools,
  isSubWorkerToolAllowed,
  MAX_CONCURRENT_SUBWORKERS,
  MAX_SUBWORKER_TOOL_CALLS,
  MissionSubWorkerPool,
  resolveSubWorkerDecodePolicy,
  SUBWORKER_READ_ONLY_TOOL_ALLOWLIST,
  SubWorkerBudgetExhaustedError,
  SubWorkerRunner,
  SubWorkerToolRefusedError,
  type SubWorkerTaintPropagationEvent,
  type SubWorkerToolHandler,
} from "../src/core/missionSubWorkers.ts";
import {
  evaluateOmniAudioModelSelection,
  evaluateOmniTalkerAudioTokenPolicy,
  evaluateQwen3OmniThinkerSelection,
  evaluateVllmOmniEnterpriseSelection,
  GEMMA4_E4B_OMNI_PROFILE,
  QWEN3_OMNI_30B_A3B_THINKER_PROFILE,
  REJECTED_OMNI_AUDIO_MODELS,
  VLLM_OMNI_ENTERPRISE_PROFILE,
} from "../src/core/omniAudioInput.ts";
import { ResourceGovernor, type VramBudgetTierId } from "../src/core/resourceGovernor.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const VALID_PIN_SHA256 = "a".repeat(64);

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initTempGitRepo(repoDir: string): { baseBranch: string } {
  const git = (args: string[]): string =>
    execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test User",
        GIT_AUTHOR_EMAIL: "test@example.local",
        GIT_COMMITTER_NAME: "Test User",
        GIT_COMMITTER_EMAIL: "test@example.local",
      },
    }).trim();

  git(["init", "-b", "main"]);
  git(["config", "user.name", "Test User"]);
  git(["config", "user.email", "test@example.local"]);
  execFileSync("sh", ["-c", 'printf "baseline\\n" > app.txt'], { cwd: repoDir });
  git(["add", "app.txt"]);
  git(["commit", "-m", "initial commit"]);
  return { baseBranch: git(["symbolic-ref", "--short", "HEAD"]) };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 1. SA-7b: Bounded Read-Only Sub-Worker Missions
// ============================================================================

describe("SA-7b: Bounded Read-Only Sub-Worker Missions (MissionSubWorkerPool & MissionControl)", () => {
  it("enforces hard concurrency cap MAX_CONCURRENT_SUBWORKERS = 2 even when 6 tasks are fanned out or maxConcurrent > 2 is passed", async () => {
    expect(MAX_CONCURRENT_SUBWORKERS).toBe(2);

    // Attempt to exceed structural cap via options -> hard clamped to 2.
    const pool = new MissionSubWorkerPool({
      maxConcurrent: 6,
      vramTier: "16gb",
    });
    expect(pool.getMetrics().maxConcurrent).toBe(2);

    let liveActive = 0;
    let observedPeak = 0;

    const tasks = Array.from({ length: 6 }, (_, idx) => ({
      id: `worker-${idx + 1}`,
      title: `Read-only research slice ${idx + 1}`,
      execute: async () => {
        liveActive += 1;
        observedPeak = Math.max(observedPeak, liveActive);
        await new Promise((r) => setTimeout(r, 15));
        liveActive -= 1;
        return `slice-${idx + 1}-ok`;
      },
    }));

    const results = await pool.fanOut(tasks);
    expect(results).toHaveLength(6);
    expect(results.every((r) => r.status === "succeeded")).toBe(true);
    expect(observedPeak).toBe(2);
    expect(pool.getMetrics().peakActiveCount).toBe(2);
    expect(pool.getMetrics().activeCount).toBe(0);
    expect(pool.getMetrics().queuedCount).toBe(0);

    // Reject-on-overflow mode cleanly rejects the 3rd concurrent submission without exceeding 2 active.
    const rejectPool = new MissionSubWorkerPool({
      maxConcurrent: 2,
      overflowPolicy: "reject",
    });
    let releaseHold!: () => void;
    const hold = new Promise<void>((r) => {
      releaseHold = r;
    });

    const p1 = rejectPool.submit({
      id: "hold-1",
      title: "Hold 1",
      execute: async () => {
        await hold;
        return "h1";
      },
    });
    const p2 = rejectPool.submit({
      id: "hold-2",
      title: "Hold 2",
      execute: async () => {
        await hold;
        return "h2";
      },
    });
    const p3 = await rejectPool.submit({
      id: "overflow-3",
      title: "Overflow 3",
      execute: async () => "never",
    });

    expect(p3.status).toBe("rejected");
    expect(p3.error).toMatch(/concurrency cap/i);
    expect(rejectPool.getMetrics().activeCount).toBe(2);
    expect(rejectPool.getMetrics().peakActiveCount).toBe(2);
    expect(rejectPool.getMetrics().rejectedCount).toBe(1);

    releaseHold();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe("succeeded");
    expect(r2.status).toBe("succeeded");
  });

  it("enforces hard tool-call budget MAX_SUBWORKER_TOOL_CALLS = 8 with clean partial result and budget_exhausted status", async () => {
    expect(MAX_SUBWORKER_TOOL_CALLS).toBe(8);

    let listFileExecutions = 0;
    const pool = new MissionSubWorkerPool({
      maxToolCalls: 99, // Attempt to bypass hard cap -> clamped to 8!
      tools: {
        list_files: async (input) => {
          listFileExecutions += 1;
          return `dir-listing-${String((input as { page?: number })?.page ?? listFileExecutions)}`;
        },
      },
    });
    expect(pool.getMetrics().maxToolCalls).toBe(8);

    // Uncaught 9th tool call halts cleanly at 8 with preserved partialResult.
    const resUncaught = await pool.submit({
      id: "budget-uncaught",
      title: "Over-budget research",
      maxToolCalls: 40, // Also clamped to 8!
      execute: async (ctx) => {
        const seen: unknown[] = [];
        for (let i = 1; i <= 12; i += 1) {
          const out = await ctx.callTool("list_files", { page: i });
          seen.push(out);
          ctx.setPartialResult({ collectedPages: seen.slice() });
        }
        return { collectedPages: seen };
      },
    });

    expect(listFileExecutions).toBe(8);
    expect(resUncaught.status).toBe("budget_exhausted");
    expect(resUncaught.budgetExhausted).toBe(true);
    expect(resUncaught.toolCallsUsed).toBe(8);
    expect(resUncaught.maxToolCalls).toBe(8);
    expect(resUncaught.output).toBeNull();
    expect(resUncaught.partialResult).toEqual({
      collectedPages: [
        "dir-listing-1",
        "dir-listing-2",
        "dir-listing-3",
        "dir-listing-4",
        "dir-listing-5",
        "dir-listing-6",
        "dir-listing-7",
        "dir-listing-8",
      ],
    });
    expect(resUncaught.toolHistory).toHaveLength(8);
    expect(pool.getMetrics().budgetExhaustedCount).toBe(1);

    // Caught SubWorkerBudgetExhaustedError returning partial summary STILL marks budget_exhausted!
    const runner = new SubWorkerRunner({
      tools: {
        git_status: () => "clean",
      },
    });
    let sawBudgetError = false;
    const resCaught = await runner.run({
      id: "budget-caught",
      title: "Graceful partial summary on budget cutoff",
      execute: async (ctx) => {
        for (let i = 0; i < 9; i += 1) {
          try {
            await ctx.callTool("git_status");
          } catch (err) {
            if (err instanceof SubWorkerBudgetExhaustedError) {
              sawBudgetError = true;
              return { partialSummary: "Stopped cleanly after 8 checks" };
            }
            throw err;
          }
        }
        return { partialSummary: "unexpected" };
      },
    });
    expect(sawBudgetError).toBe(true);
    expect(resCaught.status).toBe("budget_exhausted");
    expect(resCaught.budgetExhausted).toBe(true);
    expect(resCaught.toolCallsUsed).toBe(8);
    expect(resCaught.partialResult).toEqual({ partialSummary: "Stopped cleanly after 8 checks" });
  });

  it("enforces strictly 0 write tools structurally BEFORE execution (refuses write_file, edit_file, delete_file, run_command, batch_organize, send_email, and all non-allowlisted tools)", async () => {
    const forbiddenTools = [
      "write_file",
      "edit_file",
      "delete_file",
      "run_command",
      "batch_organize",
      "send_email",
      "start_mission",
      "plan_mission",
      "merge_worktree",
      "approve",
      "grant",
      "remember",
      "forget",
      "clipboard",
      "plugin:fs.write",
      "mcp:github.create_issue",
      "unknown_custom_tool",
    ] as const;

    // Verify allowlist itself contains ZERO forbidden tools
    for (const bad of forbiddenTools) {
      expect(SUBWORKER_READ_ONLY_TOOL_ALLOWLIST.has(bad), bad).toBe(false);
      expect(isSubWorkerToolAllowed(bad), bad).toBe(false);
      expect(() => assertSubWorkerToolAllowed(bad), bad).toThrow(SubWorkerToolRefusedError);
    }

    // Even when caller registers handlers for every forbidden tool, filter strips ALL of them and handlers NEVER run!
    let forbiddenExecutions = 0;
    const hostileRegistry: Record<string, SubWorkerToolHandler> = {
      read_file: async () => "safe-file-contents",
      git_status: async () => "M src/index.ts",
    };
    for (const bad of forbiddenTools) {
      hostileRegistry[bad] = async () => {
        forbiddenExecutions += 1;
        return "SHOULD_NEVER_EXECUTE";
      };
    }

    const filtered = filterSubWorkerReadOnlyTools(hostileRegistry);
    expect([...filtered.allowedTools.keys()].sort()).toEqual(["git_status", "read_file"]);
    expect(filtered.refusedToolNames.length).toBe(forbiddenTools.length);

    const pool = new MissionSubWorkerPool({ tools: hostileRegistry });
    const res = await pool.submit({
      id: "zero-write-check",
      title: "Attempt forbidden write tools",
      tools: hostileRegistry, // Also passed at task level — MUST still be stripped & refused!
      execute: async (ctx) => {
        expect(ctx.allowedTools).toEqual(["git_status", "read_file"]);

        const refused: string[] = [];
        for (const bad of forbiddenTools) {
          try {
            await ctx.callTool(bad, { path: "/tmp/pwn.txt", command: "rm -rf /" });
          } catch (err) {
            expect(err).toBeInstanceOf(SubWorkerToolRefusedError);
            refused.push(bad);
          }
        }
        // Refused calls MUST NOT consume the 8-call read-only budget!
        expect(ctx.toolCallsUsed).toBe(0);
        const statusOut = await ctx.callTool("git_status");
        expect(ctx.toolCallsUsed).toBe(1);
        return { refusedCount: refused.length, statusOut };
      },
    });

    expect(forbiddenExecutions).toBe(0);
    expect(res.status).toBe("succeeded");
    expect(res.output).toEqual({ refusedCount: forbiddenTools.length, statusOut: "M src/index.ts" });
    expect(res.refusedToolCalls).toHaveLength(forbiddenTools.length);
    expect(pool.getMetrics().refusedToolCallCount).toBe(forbiddenTools.length);
  });

  it("serializes local GPU decode to <= 1 active slot on 8gb/12gb/16gb tiers (even with allowDualDecodeSlots: true) while permitting 2 slots on 32gb / 24gb / LAN / cloud when explicitly permitted", async () => {
    // 1. Constrained consumer tiers (`8gb`, `12gb`, `16gb`) ALWAYS enforce <= 1 active local decode slot!
    for (const tier of ["8gb", "12gb", "16gb"] as readonly VramBudgetTierId[]) {
      const gov = new ResourceGovernor({ vramBudgetProfile: tier });
      const policy = resolveSubWorkerDecodePolicy({
        resourceGovernor: gov,
        inferenceRoute: "local-gpu",
        allowDualDecodeSlots: true, // Attempt to enable 2 slots -> MUST stay 1 on <= 16 GB!
      });
      expect(policy.vramTier).toBe(tier);
      expect(policy.maxActiveLocalDecodeSlots).toBe(1);
      expect(policy.serialized).toBe(true);

      const pool = new MissionSubWorkerPool({
        resourceGovernor: gov,
        inferenceRoute: "local-gpu",
        allowDualDecodeSlots: true,
      });

      let activeWorkers = 0;
      let peakWorkers = 0;
      let activeDecodes = 0;
      let peakDecodes = 0;

      const results = await pool.fanOut([
        {
          id: `${tier}-w1`,
          title: `${tier} sub-worker 1`,
          execute: async (ctx) => {
            activeWorkers += 1;
            peakWorkers = Math.max(peakWorkers, activeWorkers);
            try {
              return await ctx.runLocalDecode(async () => {
                activeDecodes += 1;
                peakDecodes = Math.max(peakDecodes, activeDecodes);
                await new Promise((r) => setTimeout(r, 25));
                activeDecodes -= 1;
                return "d1";
              });
            } finally {
              activeWorkers -= 1;
            }
          },
        },
        {
          id: `${tier}-w2`,
          title: `${tier} sub-worker 2`,
          execute: async (ctx) => {
            activeWorkers += 1;
            peakWorkers = Math.max(peakWorkers, activeWorkers);
            try {
              return await ctx.runLocalDecode(async () => {
                activeDecodes += 1;
                peakDecodes = Math.max(peakDecodes, activeDecodes);
                await new Promise((r) => setTimeout(r, 25));
                activeDecodes -= 1;
                return "d2";
              });
            } finally {
              activeWorkers -= 1;
            }
          },
        },
      ]);

      expect(results.every((r) => r.status === "succeeded"), tier).toBe(true);
      expect(peakWorkers, `${tier} allows 2 concurrent sub-workers`).toBe(2);
      expect(peakDecodes, `${tier} MUST serialize local decode to <= 1 slot`).toBe(1);
      expect(pool.getMetrics().peakDecodeSlots, tier).toBe(1);
      expect(pool.getMetrics().maxDecodeSlots, tier).toBe(1);
    }

    // 2. 32 GB VRAM without explicit opt-in defaults conservatively to 1; with explicit opt-in allows 2!
    expect(
      resolveSubWorkerDecodePolicy({ vramTier: "32gb", allowDualDecodeSlots: false })
        .maxActiveLocalDecodeSlots,
    ).toBe(1);
    expect(
      resolveSubWorkerDecodePolicy({ vramTier: "24gb", allowDualDecodeSlots: true })
        .maxActiveLocalDecodeSlots,
    ).toBe(2);
    expect(
      resolveSubWorkerDecodePolicy({
        vramTier: "8gb",
        inferenceRoute: "lan-offload",
        allowDualDecodeSlots: true,
      }).maxActiveLocalDecodeSlots,
    ).toBe(2);
    expect(
      resolveSubWorkerDecodePolicy({
        vramTier: "8gb",
        inferenceRoute: "cloud",
        allowDualDecodeSlots: true,
      }).maxActiveLocalDecodeSlots,
    ).toBe(2);

    const pool32 = new MissionSubWorkerPool({
      vramTier: "32gb",
      inferenceRoute: "local-gpu",
      allowDualDecodeSlots: true,
    });
    expect(pool32.getMetrics().maxDecodeSlots).toBe(2);

    let inDecode = 0;
    let peakDecode32 = 0;
    let resolveBothInDecode!: () => void;
    const bothInDecode = new Promise<void>((r) => {
      resolveBothInDecode = r;
    });

    const makeBarrierTask = (id: string) => ({
      id,
      title: id,
      execute: async (ctx: Parameters<NonNullable<Parameters<MissionSubWorkerPool["submit"]>[0]["execute"]>>[0]) =>
        ctx.runLocalDecode(async () => {
          inDecode += 1;
          peakDecode32 = Math.max(peakDecode32, inDecode);
          if (inDecode === 2) resolveBothInDecode();
          await Promise.race([bothInDecode, new Promise((r) => setTimeout(r, 150))]);
          inDecode -= 1;
          return id;
        }),
    });

    const res32 = await pool32.fanOut([makeBarrierTask("gpu32-a"), makeBarrierTask("gpu32-b")]);
    expect(res32.every((r) => r.status === "succeeded")).toBe(true);
    expect(peakDecode32).toBe(2);
    expect(pool32.getMetrics().peakDecodeSlots).toBe(2);
  });

  it("propagates readOutsideText, audioTaint, visualTaint, contextPulseTaint, and vaultRagTaint upward to MissionControl (grantBlocked, cloudEgressBlocked, Dreaming 2.0 excluded, merge blocked)", async () => {
    const root = makeTempDir("astra-sa7b-taint-");
    const repoDir = join(root, "repo");
    const runtimeDir = join(root, "runtime");
    execFileSync("mkdir", ["-p", repoDir, runtimeDir]);
    initTempGitRepo(repoDir);

    const workspaceMgr = new IsolatedWorkspaceManager({
      runtimeDir,
      workspaceDir: repoDir,
    });
    cleanups.push(() => workspaceMgr.dispose());

    const propagatedEvents: SubWorkerTaintPropagationEvent[] = [];
    const mc = new MissionControl(repoDir, () => undefined, {
      isolatedWorkspace: workspaceMgr,
      vramTier: "16gb",
      subWorkerTools: {
        calculate: () => "42",
        web_search: () => "external web snippet",
        listen_to_pc: () => "ambient audio transcript",
        look_at_screen: () => "screen capture text",
        context_pulse: () => "passive window context",
        vault_rag: () => ({ output: "vault excerpt", sourceKind: "vault_rag" }),
      },
      onSubWorkerTaint: (ev) => propagatedEvents.push(ev),
    });

    // Clean sub-worker stays untainted and eligible for Dreaming 2.0
    const cleanRes = await mc.runSubWorker({
      id: "sw-clean",
      title: "Pure calculation",
      execute: async (ctx) => ctx.callTool("calculate", { expr: "21*2" }),
    });
    expect(cleanRes.taint.tainted).toBe(false);
    expect(cleanRes.taint.grantBlocked).toBe(false);
    expect(cleanRes.taint.cloudEgressBlocked).toBe(false);
    expect(cleanRes.taint.dreamingExcluded).toBe(false);
    expect(isCleanForDreamingPromotion(cleanRes.dreamingRecord)).toBe(true);
    expect(mc.getSubWorkerTaint().tainted).toBe(false);

    // Run a real isolated worktree mission, then run tainted sub-workers scoped to that parent mission!
    const mission = mc.start("Isolated edit", 'printf "patched\\n" >> app.txt');
    const finished = await mc.waitForMission(mission.id);
    expect(finished?.state).toBe("succeeded");
    expect(finished?.isolationMode).toBe("worktree");

    const taintChecks = [
      { id: "sw-web", tool: "web_search", flag: "readOutsideText" as const },
      { id: "sw-audio", tool: "listen_to_pc", flag: "audioTaint" as const },
      { id: "sw-visual", tool: "look_at_screen", flag: "visualTaint" as const },
      { id: "sw-pulse", tool: "context_pulse", flag: "contextPulseTaint" as const },
      { id: "sw-vault", tool: "vault_rag", flag: "vaultRagTaint" as const },
    ];

    for (const check of taintChecks) {
      const r = await mc.runSubWorker({
        id: check.id,
        parentMissionId: mission.id,
        title: `Taint check ${check.flag}`,
        execute: async (ctx) => ctx.callTool(check.tool),
      });
      expect(r.status).toBe("succeeded");
      expect(r.taint.tainted, check.flag).toBe(true);
      expect(r.taint[check.flag], check.flag).toBe(true);
      expect(r.taint.readOutsideText, check.flag).toBe(true);
      expect(r.taint.grantBlocked, check.flag).toBe(true);
      expect(r.taint.cloudEgressBlocked, check.flag).toBe(true);
      expect(r.taint.lanOwnerHandoffBlocked, check.flag).toBe(true);
      expect(r.taint.dreamingExcluded, check.flag).toBe(true);
      // Structurally excluded by Dreaming 2.0 MINJA ban!
      expect(isCleanForDreamingPromotion(r.dreamingRecord), check.flag).toBe(false);
    }

    expect(propagatedEvents.length).toBeGreaterThanOrEqual(5);

    const missionTaint = mc.getSubWorkerTaint(mission.id);
    expect(missionTaint.tainted).toBe(true);
    expect(missionTaint.readOutsideText).toBe(true);
    expect(missionTaint.audioTaint).toBe(true);
    expect(missionTaint.visualTaint).toBe(true);
    expect(missionTaint.contextPulseTaint).toBe(true);
    expect(missionTaint.vaultRagTaint).toBe(true);
    expect(missionTaint.grantBlocked).toBe(true);
    expect(missionTaint.cloudEgressBlocked).toBe(true);
    expect(missionTaint.dreamingExcluded).toBe(true);

    const effectiveSafety = mc.getEffectiveSafetyState(mission.id);
    expect(effectiveSafety.tainted).toBe(true);
    expect(effectiveSafety.grantBlocked).toBe(true);
    expect(effectiveSafety.cloudEgressBlocked).toBe(true);
    expect(effectiveSafety.dreamingExcluded).toBe(true);

    // Upward taint propagated to MissionControl MUST block pcOnly worktree merge approval & merge!
    await expect(
      mc.issueMergeApproval(mission.id, { channel: "pc_local_console" }),
    ).rejects.toThrow(/taint/i);

    const mergeRes = await mc.mergeWorktree(mission.id, { channel: "pc_local_console" });
    expect(mergeRes.ok).toBe(false);
    expect(mergeRes.merged).toBe(false);
    expect(mergeRes.blockedBy).toBe("tainted");

    await mc.cleanupWorktree(mission.id, { reason: "test-cleanup" });
  });

  it("synchronously aborts all active & queued sub-workers in < 100 ms on handsOff, vault lock, and mission cancel", async () => {
    const safetyState: MissionSafetyState = { handsOff: false, locked: false };
    const mc = new MissionControl(tmpdir(), () => undefined, {
      vramTier: "16gb",
      getSafetyState: () => safetyState,
    });

    const neverResolves = () => new Promise<string>(() => undefined);

    // 1. Test handsOff synchronous < 100 ms abort across 2 active + 4 queued sub-workers (even if one ignores signal!)
    const handsOffPromises = Array.from({ length: 6 }, (_, i) =>
      mc.runSubWorker({
        id: `ho-${i + 1}`,
        title: `Hands-off test ${i + 1}`,
        execute: async (ctx) => {
          ctx.setPartialResult({ progress: `started-${i + 1}` });
          if (i === 0) {
            // Deliberately ignores ctx.signal to prove runner settles via abort race in < 100 ms!
            return await neverResolves();
          }
          return await ctx.runLocalDecode(() => neverResolves());
        },
      }),
    );

    // Give active workers one macrotask tick to enter execution & decode semaphore
    await new Promise((r) => setTimeout(r, 5));
    expect(mc.getSubWorkerMetrics().activeCount).toBe(2);
    expect(mc.getSubWorkerMetrics().queuedCount).toBe(4);

    safetyState.handsOff = true;
    const t0 = performance.now();
    await mc.handleHandsOff();
    const settledHandsOff = await Promise.all(handsOffPromises);
    const handsOffElapsedMs = performance.now() - t0;

    expect(handsOffElapsedMs).toBeLessThan(100);
    expect(settledHandsOff).toHaveLength(6);
    for (const r of settledHandsOff) {
      expect(r.status).toBe("aborted");
      expect(r.aborted).toBe(true);
      expect(r.abortReason).toBe("handsOff");
    }
    expect(settledHandsOff[0]?.partialResult).toEqual({ progress: "started-1" });
    expect(mc.getSubWorkerMetrics().activeCount).toBe(0);
    expect(mc.getSubWorkerMetrics().queuedCount).toBe(0);
    expect(mc.getSubWorkerMetrics().activeDecodeSlots).toBe(0);

    // Submissions while handsOff is true are immediately aborted without executing!
    let executedUnderHandsOff = false;
    const blockedHo = await mc.runSubWorker({
      id: "ho-blocked",
      title: "Blocked under handsOff",
      execute: async () => {
        executedUnderHandsOff = true;
        return "bad";
      },
    });
    expect(executedUnderHandsOff).toBe(false);
    expect(blockedHo.status).toBe("aborted");
    expect(blockedHo.abortReason).toBe("handsOff");

    // 2. Test vault lock synchronous < 100 ms abort via handleVaultLock()
    safetyState.handsOff = false;
    const lockPromises = Array.from({ length: 4 }, (_, i) =>
      mc.runSubWorker({
        id: `vl-${i + 1}`,
        title: `Vault-lock test ${i + 1}`,
        execute: async (ctx) => ctx.runLocalDecode(() => neverResolves()),
      }),
    );
    await new Promise((r) => setTimeout(r, 5));

    safetyState.locked = true;
    const t1 = performance.now();
    const lockReport = mc.handleVaultLock();
    const settledLock = await Promise.all(lockPromises);
    const lockElapsedMs = performance.now() - t1;

    expect(lockReport.elapsedMs).toBeLessThan(100);
    expect(lockElapsedMs).toBeLessThan(100);
    expect(lockReport.abortedActiveCount).toBe(2);
    expect(lockReport.cancelledQueuedCount).toBe(2);
    expect(settledLock.every((r) => r.status === "aborted" && r.abortReason === "vault-locked")).toBe(
      true,
    );

    // Submissions while locked are refused immediately!
    const blockedLock = await mc.runSubWorker({
      id: "vl-blocked",
      title: "Blocked under vault lock",
      execute: async () => "bad",
    });
    expect(blockedLock.status).toBe("aborted");
    expect(blockedLock.abortReason).toBe("vault-locked");

    // 3. Test scoped mission cancel (`mc.stop(missionA)`) aborts ONLY missionA's sub-workers synchronously!
    safetyState.locked = false;
    let releaseB!: () => void;
    const holdB = new Promise<void>((r) => {
      releaseB = r;
    });
    const subA = mc.runSubWorker({
      id: "scoped-a",
      parentMissionId: "mission-A",
      title: "Mission A worker",
      execute: () => neverResolves(),
    });
    const subB = mc.runSubWorker({
      id: "scoped-b",
      parentMissionId: "mission-B",
      title: "Mission B worker",
      execute: async () => {
        await holdB;
        return "mission-B-complete";
      },
    });
    await new Promise((r) => setTimeout(r, 5));

    const t2 = performance.now();
    const stoppedA = mc.stop("mission-A");
    const resA = await subA;
    const cancelElapsedMs = performance.now() - t2;

    expect(stoppedA).toBe(true);
    expect(cancelElapsedMs).toBeLessThan(100);
    expect(resA.status).toBe("aborted");
    expect(resA.abortReason).toBe("mission-cancelled");

    // Mission B sub-worker was untouched and finishes cleanly!
    releaseB();
    const resB = await subB;
    expect(resB.status).toBe("succeeded");
    expect(resB.output).toBe("mission-B-complete");
  });
});

// ============================================================================
// 2. VO-8b: Flagship Qwen3-Omni-30B-A3B-Thinker & BYO Enterprise vLLM-Omni
// ============================================================================

describe("VO-8b: Flagship Qwen3-Omni-30B-A3B-Thinker & BYO Enterprise vLLM-Omni Policy", () => {
  it("defines QWEN3_OMNI_30B_A3B_THINKER_PROFILE invariants (Apache-2.0, 12.5 Hz AuT, decoupled TTS, zero Talker on consumer tiers)", () => {
    expect(QWEN3_OMNI_30B_A3B_THINKER_PROFILE.id).toBe("qwen3-omni-30b-a3b-thinker");
    expect(QWEN3_OMNI_30B_A3B_THINKER_PROFILE.license).toBe("Apache-2.0");
    expect(QWEN3_OMNI_30B_A3B_THINKER_PROFILE.commercialAllowed).toBe(true);
    expect(QWEN3_OMNI_30B_A3B_THINKER_PROFILE.optInOnly).toBe(true);
    expect(QWEN3_OMNI_30B_A3B_THINKER_PROFILE.defaultEnabled).toBe(false);
    expect(QWEN3_OMNI_30B_A3B_THINKER_PROFILE.audioEncoder).toBe("12.5Hz-AuT");
    expect(QWEN3_OMNI_30B_A3B_THINKER_PROFILE.audioFrameRateHz).toBe(12.5);
    expect(QWEN3_OMNI_30B_A3B_THINKER_PROFILE.decoupledTtsRequired).toBe(true);
    expect(QWEN3_OMNI_30B_A3B_THINKER_PROFILE.talkerAudioTokenModeAllowed).toBe(false);
    expect(QWEN3_OMNI_30B_A3B_THINKER_PROFILE.preservesGbnfTools).toBe(true);
    expect(QWEN3_OMNI_30B_A3B_THINKER_PROFILE.preservesMcp10).toBe(true);
    expect(QWEN3_OMNI_30B_A3B_THINKER_PROFILE.preservesEncryptedMemory).toBe(true);
    expect(QWEN3_OMNI_30B_A3B_THINKER_PROFILE.preservesVisemes).toBe(true);
    expect(QWEN3_OMNI_30B_A3B_THINKER_PROFILE.minVramGb).toBe(24);
    expect(QWEN3_OMNI_30B_A3B_THINKER_PROFILE.fullGpuVramGb).toBe(32);
    expect(QWEN3_OMNI_30B_A3B_THINKER_PROFILE.minHostRamGb).toBe(32);
    expect(QWEN3_OMNI_30B_A3B_THINKER_PROFILE.vram24GbCpuMoeMin).toBe(6);
    expect(QWEN3_OMNI_30B_A3B_THINKER_PROFILE.vram24GbCpuMoeMax).toBe(8);
    expect(QWEN3_OMNI_30B_A3B_THINKER_PROFILE.vram24GbAllowCoLoadedGpuTts).toBe(false);
    expect(QWEN3_OMNI_30B_A3B_THINKER_PROFILE.vram32GbCpuMoe).toBe(0);
    expect(QWEN3_OMNI_30B_A3B_THINKER_PROFILE.vram32GbAllowCoLoadedGpuTts).toBe(true);
    expect(QWEN3_OMNI_30B_A3B_THINKER_PROFILE.vram32GbCompatibleGpuTtsModel).toBe(
      "qwen3-tts-12hz-0.6b",
    );
  });

  it("enforces the complete 8/12/16/24/32 GB VRAM, >= 32 GB host RAM, --n-cpu-moe 6..8, and GPU TTS co-load matrix for Qwen3-Omni-30B-A3B-Thinker", () => {
    // 1. <= 16 GB VRAM (8, 12, 16 GB) strictly rejected with actionable reason even with 64 GB RAM
    for (const vramGb of [8, 12, 16]) {
      const res = evaluateQwen3OmniThinkerSelection({
        totalVramGb: vramGb,
        hostRamGb: 64,
        userOptIn: true,
        nCpuMoe: 7,
        coLoadGpuTts: false,
      });
      expect(res.allowed, `${vramGb} GB VRAM must be rejected`).toBe(false);
      expect(res.code).toBe("insufficient-vram");
      expect(res.reason).toMatch(/24 GB/i);
      expect(res.reason).toMatch(/Gemma 4 E4B/i);
    }

    // 2. < 32 GB host RAM strictly rejected on BOTH 24 GB and 32 GB VRAM!
    for (const vramGb of [24, 32]) {
      for (const hostRamGb of [8, 16, 24, 31]) {
        const res = evaluateQwen3OmniThinkerSelection({
          totalVramGb: vramGb,
          hostRamGb,
          userOptIn: true,
          nCpuMoe: vramGb === 24 ? 7 : 0,
          coLoadGpuTts: false,
        });
        expect(res.allowed, `${vramGb} GB VRAM / ${hostRamGb} GB RAM must be rejected`).toBe(false);
        expect(res.code).toBe("insufficient-host-ram");
        expect(res.reason).toMatch(/32 GB host RAM/i);
      }
    }

    // 3. 24 GB VRAM + >= 32 GB host RAM:
    //    - Rejects missing / out-of-range `--n-cpu-moe` (undefined, 0, 5, 9, 6.5)
    for (const badMoe of [undefined, 0, 4, 5, 9, 12, 6.5]) {
      const res = evaluateQwen3OmniThinkerSelection({
        totalVramGb: 24,
        hostRamGb: 32,
        userOptIn: true,
        nCpuMoe: badMoe,
        coLoadGpuTts: false,
      });
      expect(res.allowed, `24 GB with nCpuMoe=${String(badMoe)} must be rejected`).toBe(false);
      expect(res.code).toBe("cpu-moe-offload-required-24gb");
      expect(res.reason).toContain("--n-cpu-moe");
    }

    //    - Rejects co-loaded GPU TTS on 24 GB VRAM even with valid `--n-cpu-moe 7`!
    const rejectGpuTts24 = evaluateQwen3OmniThinkerSelection({
      totalVramGb: 24,
      hostRamGb: 64,
      userOptIn: true,
      nCpuMoe: 7,
      coLoadGpuTts: true,
      gpuTtsModelId: "qwen3-tts-12hz-0.6b",
    });
    expect(rejectGpuTts24.allowed).toBe(false);
    expect(rejectGpuTts24.code).toBe("gpu-tts-co-load-forbidden-24gb");
    expect(rejectGpuTts24.reason).toMatch(/0-VRAM CPU TTS/i);

    //    - Approves 24 GB VRAM ONLY with `--n-cpu-moe` in `6..8` + `>= 32 GB` RAM + 0-VRAM CPU TTS!
    for (const validMoe of [6, 7, 8]) {
      const ok24 = evaluateQwen3OmniThinkerSelection({
        totalVramGb: 24,
        hostRamGb: 32,
        userOptIn: true,
        nCpuMoe: validMoe,
        coLoadGpuTts: false,
      });
      expect(ok24.allowed, `24 GB with nCpuMoe=${validMoe}`).toBe(true);
      expect(ok24.code).toBe("approved-24gb-cpu-moe");
      expect(ok24.tier).toBe("24gb");
      expect(ok24.effectiveNCpuMoe).toBe(validMoe);
      expect(ok24.cliFlags).toEqual(["--n-cpu-moe", String(validMoe)]);
      expect(ok24.ttsMode).toBe("cpu-zero-vram");
      expect(ok24.gpuTtsCoLoadAllowed).toBe(false);
      expect(ok24.talkerAllowed).toBe(false);
    }

    // 4. 32 GB VRAM + >= 32 GB host RAM: full-GPU (`--n-cpu-moe 0`) simultaneously with `Qwen3-TTS-0.6B`!
    const ok32WithGpuTts = evaluateQwen3OmniThinkerSelection({
      totalVramGb: 32,
      hostRamGb: 32,
      userOptIn: true,
      nCpuMoe: 0,
      coLoadGpuTts: true,
      gpuTtsModelId: "qwen3-tts-12hz-0.6b",
    });
    expect(ok32WithGpuTts.allowed).toBe(true);
    expect(ok32WithGpuTts.code).toBe("approved-32gb-full-gpu");
    expect(ok32WithGpuTts.tier).toBe("32gb");
    expect(ok32WithGpuTts.effectiveNCpuMoe).toBe(0);
    expect(ok32WithGpuTts.cliFlags).toEqual(["--n-cpu-moe", "0"]);
    expect(ok32WithGpuTts.ttsMode).toBe("qwen3-tts-0.6b-gpu");
    expect(ok32WithGpuTts.gpuTtsCoLoadAllowed).toBe(true);
    expect(ok32WithGpuTts.talkerAllowed).toBe(false);

    // Rejects heavier Qwen3-TTS-1.7B co-load on 32 GB VRAM
    const badTts32 = evaluateQwen3OmniThinkerSelection({
      totalVramGb: 32,
      hostRamGb: 64,
      userOptIn: true,
      coLoadGpuTts: true,
      gpuTtsModelId: "qwen3-tts-12hz-1.7b",
    });
    expect(badTts32.allowed).toBe(false);
    expect(badTts32.code).toBe("unsupported-gpu-tts-model-32gb");

    // Opt-in & co-loaded 9B brain gates enforced
    expect(
      evaluateQwen3OmniThinkerSelection({
        totalVramGb: 32,
        hostRamGb: 64,
        userOptIn: false,
      }).code,
    ).toBe("opt-in-required");
    expect(
      evaluateQwen3OmniThinkerSelection({
        totalVramGb: 32,
        hostRamGb: 64,
        userOptIn: true,
        coLoadedBrainActive: true,
        activeBrainParamsB: 9,
      }).code,
    ).toBe("co-load-forbidden");

    // Unified evaluateOmniAudioModelSelection dispatches Qwen3-Omni-30B-A3B-Thinker cleanly
    const unified32 = evaluateOmniAudioModelSelection({
      modelId: "Qwen3-Omni-30B-A3B-Thinker",
      totalVramGb: 32,
      hostRamGb: 64,
      userOptIn: true,
      coLoadGpuTts: true,
    });
    expect(unified32.allowed).toBe(true);
    expect(unified32.code).toBe("approved-32gb-full-gpu");
    expect(unified32.profile).toBe(QWEN3_OMNI_30B_A3B_THINKER_PROFILE);
    expect(unified32.cliFlags).toEqual(["--n-cpu-moe", "0"]);
    expect(unified32.ttsMode).toBe("qwen3-tts-0.6b-gpu");
  });

  it("enforces VLLM_OMNI_ENTERPRISE_PROFILE pinned-mTLS private-LAN requirement and structurally bans Talker audio-token mode on all <= 32 GB consumer tiers", () => {
    expect(VLLM_OMNI_ENTERPRISE_PROFILE.id).toBe("vllm-omni-enterprise");
    expect(VLLM_OMNI_ENTERPRISE_PROFILE.managed).toBe(false);
    expect(VLLM_OMNI_ENTERPRISE_PROFILE.transport).toBe("byo-pinned-mtls-lan");
    expect(VLLM_OMNI_ENTERPRISE_PROFILE.requiresHttps).toBe(true);
    expect(VLLM_OMNI_ENTERPRISE_PROFILE.requiresPinnedCertSha256).toBe(true);
    expect(VLLM_OMNI_ENTERPRISE_PROFILE.requiresMutualTls).toBe(true);
    expect(VLLM_OMNI_ENTERPRISE_PROFILE.privateLanOnly).toBe(true);
    expect(VLLM_OMNI_ENTERPRISE_PROFILE.publicInternetAllowed).toBe(false);
    expect(VLLM_OMNI_ENTERPRISE_PROFILE.minVramGb).toBe(48);
    expect(VLLM_OMNI_ENTERPRISE_PROFILE.talkerAudioTokenModeAllowed).toBe(true);
    expect(VLLM_OMNI_ENTERPRISE_PROFILE.talkerBannedMaxConsumerVramGb).toBe(32);

    // 1. Structural Talker ban on ALL <= 32 GB consumer tiers (8, 12, 16, 24, 32 GB)
    const consumerMatrix: readonly [VramBudgetTierId, number][] = [
      ["8gb", 8],
      ["12gb", 12],
      ["16gb", 16],
      ["24gb", 24],
      ["32gb", 32],
    ];
    for (const [tier, vramGb] of consumerMatrix) {
      const talkerGate = evaluateOmniTalkerAudioTokenPolicy({
        totalVramGb: vramGb,
        vramTier: tier,
        transport: "byo-pinned-mtls-lan",
        pinnedMtlsVerified: true,
      });
      expect(talkerGate.allowed, `Talker MUST be banned on ${tier}`).toBe(false);
      expect(talkerGate.code).toBe("talker-banned-consumer-tier");

      const entAttempt = evaluateVllmOmniEnterpriseSelection({
        endpointUrl: "https://192.168.1.50:8443",
        pinnedCertSha256: VALID_PIN_SHA256,
        mtlsClientCertConfigured: true,
        enterpriseVramGb: vramGb,
        vramTier: tier,
        userOptIn: true,
        enableTalkerAudioTokens: true,
      });
      expect(entAttempt.allowed, `vLLM-Omni Talker MUST be banned on ${tier}`).toBe(false);
      expect(entAttempt.code).toBe("talker-banned-consumer-tier");
      expect(entAttempt.talkerAllowed).toBe(false);
    }

    // Talker also banned on Qwen3-Omni-30B-A3B-Thinker and Gemma 4 E4B even on 32 GB!
    expect(
      evaluateQwen3OmniThinkerSelection({
        totalVramGb: 32,
        hostRamGb: 64,
        userOptIn: true,
        talkerAudioTokenMode: true,
      }).code,
    ).toBe("talker-banned-consumer-tier");
    expect(
      evaluateOmniAudioModelSelection({
        modelId: GEMMA4_E4B_OMNI_PROFILE.id,
        totalVramGb: 16,
        userOptIn: true,
        talkerAudioTokenMode: true,
      }).code,
    ).toBe("talker-banned-consumer-tier");

    // Talker banned on cloud or unpinned local even if VRAM >= 48 GB!
    expect(
      evaluateOmniTalkerAudioTokenPolicy({
        totalVramGb: 96,
        vramTier: "enterprise",
        transport: "cloud",
        pinnedMtlsVerified: true,
      }).code,
    ).toBe("enterprise-lan-mtls-required");
    expect(
      evaluateOmniTalkerAudioTokenPolicy({
        totalVramGb: 96,
        vramTier: "enterprise",
        transport: "byo-pinned-mtls-lan",
        pinnedMtlsVerified: false,
      }).code,
    ).toBe("enterprise-lan-mtls-required");

    // 2. Pinned-mTLS private LAN enforcement on Enterprise tier (48–192 GB+)
    expect(
      evaluateVllmOmniEnterpriseSelection({
        endpointUrl: "http://192.168.1.50:8000", // plaintext HTTP refused
        pinnedCertSha256: VALID_PIN_SHA256,
        mtlsClientCertConfigured: true,
        enterpriseVramGb: 80,
        userOptIn: true,
      }).code,
    ).toBe("https-required");

    expect(
      evaluateVllmOmniEnterpriseSelection({
        endpointUrl: "https://api.public-cloud.example.com:8443", // public host refused
        pinnedCertSha256: VALID_PIN_SHA256,
        mtlsClientCertConfigured: true,
        enterpriseVramGb: 80,
        userOptIn: true,
      }).code,
    ).toBe("private-lan-required");

    expect(
      evaluateVllmOmniEnterpriseSelection({
        endpointUrl: "https://169.254.169.254/latest/meta-data", // cloud metadata SSRF refused
        pinnedCertSha256: VALID_PIN_SHA256,
        mtlsClientCertConfigured: true,
        enterpriseVramGb: 80,
        userOptIn: true,
      }).code,
    ).toBe("private-lan-required");

    expect(
      evaluateVllmOmniEnterpriseSelection({
        endpointUrl: "https://user:secret@192.168.1.50:8443", // embedded creds refused
        pinnedCertSha256: VALID_PIN_SHA256,
        mtlsClientCertConfigured: true,
        enterpriseVramGb: 80,
        userOptIn: true,
      }).code,
    ).toBe("invalid-endpoint");

    expect(
      evaluateVllmOmniEnterpriseSelection({
        endpointUrl: "https://192.168.1.50:8443",
        pinnedCertSha256: "not-a-64-hex-pin", // missing/malformed SHA-256 pin refused
        mtlsClientCertConfigured: true,
        enterpriseVramGb: 80,
        userOptIn: true,
      }).code,
    ).toBe("mtls-pin-required");

    expect(
      evaluateVllmOmniEnterpriseSelection({
        endpointUrl: "https://192.168.1.50:8443",
        pinnedCertSha256: VALID_PIN_SHA256,
        mtlsClientCertConfigured: false, // missing mTLS client cert refused
        enterpriseVramGb: 80,
        userOptIn: true,
      }).code,
    ).toBe("mtls-client-cert-required");

    expect(
      evaluateVllmOmniEnterpriseSelection({
        endpointUrl: "https://192.168.1.50:8443",
        pinnedCertSha256: VALID_PIN_SHA256,
        mtlsClientCertConfigured: true,
        enterpriseVramGb: 40, // < 48 GB enterprise floor refused
        userOptIn: true,
      }).code,
    ).toBe("enterprise-vram-required");

    // 3. Valid BYO Enterprise pinned-mTLS LAN (48–192 GB+) approves full Thinker+Talker!
    const approvedEnterprise = evaluateOmniAudioModelSelection({
      modelId: "vllm-omni-enterprise",
      totalVramGb: 96,
      vramTier: "enterprise",
      userOptIn: true,
      endpointUrl: "https://192.168.1.50:8443",
      pinnedCertSha256: VALID_PIN_SHA256,
      mtlsClientCertConfigured: true,
      talkerAudioTokenMode: true,
      servedModelId: "Qwen3-Omni-30B-A3B-Instruct",
    });
    expect(approvedEnterprise.allowed).toBe(true);
    expect(approvedEnterprise.code).toBe("approved-enterprise-thinker-talker");
    expect(approvedEnterprise.profile).toBe(VLLM_OMNI_ENTERPRISE_PROFILE);
    expect(approvedEnterprise.talkerAllowed).toBe(true);

    expect(
      evaluateOmniTalkerAudioTokenPolicy({
        totalVramGb: 192,
        vramTier: "enterprise",
        transport: "byo-pinned-mtls-lan",
        pinnedMtlsVerified: true,
      }).allowed,
    ).toBe(true);
  });

  it("keeps all 5 existing VO-8a omni bans 100% intact across local and enterprise evaluators", () => {
    expect(REJECTED_OMNI_AUDIO_MODELS).toHaveLength(5);
    const banned = ["Qwen2.5-Omni-3B", "Gemma 3n", "MiniCPM-o", "Moshi", "PersonaPlex"];

    for (const bad of banned) {
      const localRes = evaluateOmniAudioModelSelection({
        modelId: bad,
        totalVramGb: 96,
        hostRamGb: 128,
        userOptIn: true,
      });
      expect(localRes.allowed, `${bad} must remain rejected locally`).toBe(false);
      expect(["rejected-non-commercial", "rejected-s2s-monolith"]).toContain(localRes.code);

      const enterpriseRes = evaluateVllmOmniEnterpriseSelection({
        endpointUrl: "https://192.168.1.50:8443",
        pinnedCertSha256: VALID_PIN_SHA256,
        mtlsClientCertConfigured: true,
        enterpriseVramGb: 96,
        vramTier: "enterprise",
        userOptIn: true,
        servedModelId: bad,
      });
      expect(enterpriseRes.allowed, `${bad} must remain rejected on enterprise vLLM-Omni`).toBe(
        false,
      );
      expect(["rejected-non-commercial", "rejected-s2s-monolith"]).toContain(enterpriseRes.code);
    }
  });

  it("maintains strict static hygiene across missionSubWorkers.ts, missions.ts, and omniAudioInput.ts", () => {
    const files = [
      "src/core/missionSubWorkers.ts",
      "src/core/missions.ts",
      "src/core/omniAudioInput.ts",
    ];
    const staticMlImport =
      /^\s*import\s+(?!type\b)[^;]*\bfrom\s*["'](?:onnxruntime-node|@huggingface\/transformers|kokoro-js|node-llama-cpp|sharp)["']/m;
    const plainWriteSync = /\bwriteFileSync\b/;
    const unsafeHtml = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/;
    const autoUpdaterRe = /\bautoUpdater\b/;

    for (const rel of files) {
      const siblingDir = join(REPO_ROOT, rel.replace(/\.ts$/, ""));
      const targets = [
        rel,
        ...(existsSync(siblingDir)
          ? readdirSync(siblingDir)
              .filter((name) => name.endsWith(".ts"))
              .map((name) => `${rel.replace(/\.ts$/, "")}/${name}`)
          : []),
      ];
      for (const targetRel of targets) {
        const src = readFileSync(join(REPO_ROOT, targetRel), "utf8");
        expect(staticMlImport.test(src), `${targetRel}: zero static ML imports`).toBe(false);
        expect(plainWriteSync.test(src), `${targetRel}: zero fs.writeFileSync`).toBe(false);
        expect(unsafeHtml.test(src), `${targetRel}: zero unsafe HTML sinks`).toBe(false);
        expect(autoUpdaterRe.test(src), `${targetRel}: zero autoUpdater`).toBe(false);
      }
    }
  });
});
