import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  buildSnapshotCapturedEvent,
  type SnapshotCapturedEvent,
} from "../shared/snapshotUndoEvents.ts";
import { resolveNarrowCustomNodeMount } from "./buildFixCowSandbox.ts";
import { withGitSafetySettings } from "./gitRepoSafety.ts";
import type { VerifiedOutcome } from "./durableCheckpoints.ts";
import type { IsolatedWorkspaceManager } from "./isolatedWorkspace.ts";
import type { MissionExecutorLeaseManager } from "./missionLease.ts";
import {
  createCleanSubWorkerTaint,
  mergeSubWorkerTaint,
  MissionSubWorkerPool,
  type SubWorkerAbortReport,
  type SubWorkerInferenceRoute,
  type SubWorkerPoolMetrics,
  type SubWorkerResult,
  type SubWorkerTaintPropagationEvent,
  type SubWorkerTaintState,
  type SubWorkerTask,
  type SubWorkerToolHandler,
} from "./missionSubWorkers.ts";
import type {
  IssuePcOnlyMergeApprovalOptions,
  PcOnlyMergeApprovalToken,
  WorktreeCleanupOptions,
  WorktreeCleanupResult,
  WorktreeDiffPreview,
  WorktreeMergeRequest,
  WorktreeMergeResult,
} from "./missionWorktree.ts";
import type { ResourceGovernor, VramBudgetTierId } from "./resourceGovernor.ts";
import type { VerifiedToolReceipt } from "./runtimeTruth.ts";
import { isReadOnlyCommand, runCommand, type CommandResult } from "./shell.ts";
import { analyzeCommandSnapshotTargets } from "./shellSnapshotTargets.ts";
import type { ObservedStep, ObservedTrajectory } from "./skillCompiler.ts";
import type {
  DistillObservationResult,
  PostMissionSkillDistiller,
} from "./skillEvolution.ts";
import type { SnapshotUndoManager } from "./snapshotUndo.ts";
import {
  buildMissionVerifiedToolReceipt,
  verifySurfaceActionClaimsSync,
} from "./unifiedActionVerification.ts";
import type { WorkerState } from "./worktreeWorkers.ts";

export interface MissionWorktreeSummary {
  worktreePath: string;
  branch: string;
  baseBranch: string;
  baseCommit: string;
  merged: boolean;
  cleaned: boolean;
}

export interface Mission {
  id: string;
  title: string;
  command: string;
  startedAt: string;
  state: "running" | "succeeded" | "failed" | "stopped";
  finishedAt: string | null;
  /** The end of what the command printed, kept for the report. */
  output: string;
  /** How this mission was isolated/protected before shell execution (`SA-7a`). */
  isolationMode?: "worktree" | "snapshot_undo" | "direct";
  /** True when worktree command executed inside Linux `bwrap --unshare-net` confinement. */
  bubblewrapUsed?: boolean;
  /** Isolated git worktree metadata when executed inside a git worktree (`SA-7a`). */
  worktree?: MissionWorktreeSummary;
  /** Pre-shell SnapshotUndo snapshot ID when captured before mutating shell execution (`SA-7a`). */
  snapshotId?: string;
  /** Upward-propagated taint latched by read-only sub-workers attached to this mission (`SA-7b`). */
  subWorkerTaint?: SubWorkerTaintState;
  /** True when execution was skipped because the Multi-PC outbox ledger already recorded terminal completion. */
  deduplicated?: boolean;
  /** Optional refusal code when blocked by the execution-time Multi-PC lease guard. */
  leaseBlockCode?: string;
  /** Real SHA-256-sealed execution receipts captured for unified mission action verification. */
  verifiedReceipts?: VerifiedToolReceipt[];
  /** Unified action-verification summary (never emits unreceipted completion claims). */
  verifiedSummary?: string;
  /** Unified action-verification verdict across Chat, Voice, and Autonomous Missions. */
  actionVerification?: {
    verified: boolean;
    guarded: boolean;
    reason: string | null;
  };
}

export interface MissionSafetyState {
  handsOff?: boolean;
  away?: boolean;
  remote?: boolean;
  locked?: boolean;
  tainted?: boolean;
  readOutsideText?: boolean;
  audioTaint?: boolean;
  visualTaint?: boolean;
  contextPulseTaint?: boolean;
  vaultRagTaint?: boolean;
  grantBlocked?: boolean;
  cloudEgressBlocked?: boolean;
  dreamingExcluded?: boolean;
}

/** Structural subset of `AgentQueueManager` used to restore and update persisted isolated worker worktrees. */
export interface IsolatedWorkerOutcomeQueue {
  listVerifiedOutcomes(missionId?: string): VerifiedOutcome[];
  getDurableStore?(): {
    recordJobVerifiedOutcome(
      jobId: string,
      input: Omit<VerifiedOutcome, "outcomeId" | "verifiedAt"> & {
        outcomeId?: string;
        verifiedAt?: string;
      },
    ): Promise<VerifiedOutcome>;
  } | null;
}

export interface MissionControlOptions {
  /** Optional IsolatedWorkspaceManager for SA-7a git worktree isolation. */
  isolatedWorkspace?: IsolatedWorkspaceManager;
  /** Optional AgentQueueManager (or lazy getter) whose sealed durable store persists isolated worker worktrees across restarts. */
  isolatedWorkerQueue?: IsolatedWorkerOutcomeQueue | (() => IsolatedWorkerOutcomeQueue | null) | null;
  /** When true, graceful `stopAll()` leaves unmerged isolated worktrees intact for restart recovery. The app always sets it. */
  preserveUnmergedWorktreesOnStop?: boolean;
  /** Optional SnapshotUndoManager for SA-7a pre-shell rollback capture. */
  snapshotUndo?: SnapshotUndoManager;
  /** Event sink receiving Phase 4's `snapshot-captured` event right after pre-shell capture. */
  onSnapshotCaptured?: (event: SnapshotCapturedEvent) => void;
  /** Optional live safety-state provider consulted on start, merge, and hands-off gates. */
  getSafetyState?: () => MissionSafetyState;
  /** Optional workspace root passed to `SnapshotUndoManager.capturePreChange`. */
  workspaceDir?: string;
  /** Optional pre-configured SA-7b bounded read-only sub-worker pool. */
  subWorkerPool?: MissionSubWorkerPool;
  /** Optional ResourceGovernor consulted for SA-7b VRAM-tier local GPU decode serialization. */
  resourceGovernor?: Pick<ResourceGovernor, "getTierProfile">;
  /** Optional explicit VRAM tier override for SA-7b local GPU decode serialization. */
  vramTier?: VramBudgetTierId;
  /** Optional inference route for SA-7b sub-workers (default `"local-gpu"`). */
  subWorkerInferenceRoute?: SubWorkerInferenceRoute;
  /** Explicitly permits 2 concurrent decode slots on >= 24 GB / LAN / cloud (ignored on <= 16 GB). */
  allowDualSubWorkerDecodeSlots?: boolean;
  /** Default read-only tools exposed to SA-7b sub-workers (write tools are structurally stripped). */
  subWorkerTools?: Readonly<Record<string, SubWorkerToolHandler>>;
  /** Callback notified immediately whenever a sub-worker propagates untrusted taint upward. */
  onSubWorkerTaint?: (event: SubWorkerTaintPropagationEvent) => void;
  /** Optional Multi-PC Ed25519 executor lease guard enforced right before mission steps & worktree merges. */
  leaseGuard?: MissionExecutorLeaseManager | (() => MissionExecutorLeaseManager | null) | null;
  /** When true, every guarded mission step & merge requires an active local lease (`no-active-lease` fails closed). */
  multiPcRequireLease?: boolean | (() => boolean);
  /** Optional offline H2.1a post-mission WASI 0.3 skill distiller (`SkillWeaver`/`Alita`). */
  skillDistiller?: PostMissionSkillDistiller | (() => PostMissionSkillDistiller | null) | null;
  /** Optional callback invoked when post-mission distillation produces a candidate or block verdict. */
  onSkillDistilled?: (result: DistillObservationResult, mission: Mission) => void;
}

export interface MissionStartOptions {
  /** Optional explicit mission ID (allows pre-acquiring a Multi-PC lease before starting). */
  missionId?: string;
  /** Optional explicit step ID recorded in the Multi-PC idempotent outbox ledger (default `"execute"`). */
  stepId?: string;
  /** Optional Multi-PC fencing epoch asserted right before execution. */
  leaseEpoch?: number;
  /** Working directory override for this mission (defaults to `MissionControl` `cwd`). */
  cwd?: string;
  /**
   * When true, requires isolated git worktree execution (fails closed if not a git repo).
   * When false, skips git worktree creation and falls back to pre-shell `SnapshotUndo`.
   * Defaults to auto (uses worktree when `isolatedWorkspace` is attached and `cwd` is a git repo).
   */
  isolateWorktree?: boolean;
  /** Optional git base ref for worktree creation (defaults to repo HEAD branch). */
  baseRef?: string;
  /** Explicit override for whether the command is mutating (defaults to `!isReadOnlyCommand`). */
  mutating?: boolean;
  /** Explicit file/directory targets for pre-shell `SnapshotUndo`. */
  snapshotPaths?: readonly string[];
  /** Also capture a pre-shell `SnapshotUndo` point even when running inside an isolated worktree. */
  captureSnapshotWithWorktree?: boolean;
  /** Optional command timeout override in milliseconds. */
  timeoutMs?: number;
  /** Optional stable task key grouping repeated verified multi-step missions for WASI 0.3 skill distillation. */
  taskKey?: string;
  /** Optional verified multi-step trajectory captured for this mission (distilled offline strictly when zero-taint). */
  recordedSteps?: readonly ObservedStep[];
  /** Explicit owner confirmation flag for verified direct trajectories. */
  ownerConfirmed?: boolean;
  /** When true on Linux with a verified `bwrapBinaryPath`, confines worktree execution in `bwrap --unshare-net`. */
  useBubblewrap?: boolean;
  /** Verified absolute path to Linux `bwrap` binary (used only when `useBubblewrap === true`). */
  bwrapBinaryPath?: string;
}

/** A job may run this long before it is taken to be stuck. */
const MISSION_LIMIT_MS = 6 * 60 * 60 * 1000;
const MAX_RUNNING = 3;
const KEPT_FINISHED = 20;
/** Shown to the owner by every way to merge. */
export const WORKER_RUNNING_REASON =
  "The worker is still running, so nothing was merged. Wait until it has finished, or stop it, and look at its changes again.";
/** A stopped job is killed outright after two seconds; past this it is not going to end. */
const DISCARD_STOP_WAIT_MS = 6_000;
const NO_SAFE_UNDO_COPY_CODES = new Set(["ESNAPSHOTUNSEALED", "ESNAPSHOTKEYMISSING"]);

function isNonGitRepoError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /not a valid git repository|not inside a git working tree/i.test(msg);
}

function buildMinimalBubblewrapEnv(execCwd: string): NodeJS.ProcessEnv {
  return withGitSafetySettings({
    PATH: "/usr/local/bin:/usr/bin:/bin",
    LANG: process.env["LANG"] ?? "C.UTF-8",
    LC_ALL: process.env["LC_ALL"] ?? "C.UTF-8",
    TERM: "dumb",
    HOME: "/tmp",
    TMPDIR: "/tmp",
    TEMP: "/tmp",
    TMP: "/tmp",
    PWD: execCwd,
  });
}

function buildWorktreeBwrapArgs(
  command: string,
  execCwd: string,
  mountRoot?: string,
): string[] {
  const resolvedExecCwd = resolve(execCwd);
  let effectiveMountRoot = mountRoot ? resolve(mountRoot) : resolvedExecCwd;
  const relSub = relative(effectiveMountRoot, resolvedExecCwd);
  if (relSub.startsWith("..") || isAbsolute(relSub)) {
    effectiveMountRoot = resolvedExecCwd;
  }
  const bwrapArgs: string[] = [
    "--unshare-net",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--unshare-user-try",
    "--cap-drop",
    "ALL",
    "--new-session",
    "--die-with-parent",
    "--clearenv",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
    "--tmpfs",
    "/run",
    "--tmpfs",
    "/var/tmp",
    "--tmpfs",
    "/home",
  ];
  const roDirs = ["/usr", "/lib", "/lib64", "/bin", "/sbin"];
  for (const dir of roDirs) {
    if (existsSync(dir)) {
      bwrapArgs.push("--ro-bind", dir, dir);
    }
  }
  const roEtc = [
    "/etc/ld.so.cache",
    "/etc/ld.so.conf",
    "/etc/ld.so.conf.d",
    "/etc/alternatives",
    "/etc/localtime",
    "/etc/passwd",
    "/etc/group",
  ];
  for (const file of roEtc) {
    if (existsSync(file)) {
      bwrapArgs.push("--ro-bind", file, file);
    }
  }
  const pathDirs = ["/usr/local/bin", "/usr/bin", "/bin"];
  const customNodeMount = resolveNarrowCustomNodeMount(process.execPath, homedir());
  if (customNodeMount) {
    pathDirs.unshift("/opt/astra-node/bin");
    if (customNodeMount.isFile) {
      bwrapArgs.push("--dir", "/opt/astra-node", "--dir", "/opt/astra-node/bin");
    }
    bwrapArgs.push("--ro-bind", customNodeMount.hostPath, customNodeMount.mountPath);
  }
  bwrapArgs.push(
    "--setenv",
    "PATH",
    pathDirs.join(":"),
    "--setenv",
    "LANG",
    process.env["LANG"] ?? "C.UTF-8",
    "--setenv",
    "LC_ALL",
    process.env["LC_ALL"] ?? "C.UTF-8",
    "--setenv",
    "TERM",
    "dumb",
    "--setenv",
    "HOME",
    "/tmp",
    "--setenv",
    "TMPDIR",
    "/tmp",
    "--setenv",
    "TEMP",
    "/tmp",
    "--setenv",
    "TMP",
    "/tmp",
    "--setenv",
    "PWD",
    resolvedExecCwd,
    "--bind",
    effectiveMountRoot,
    effectiveMountRoot,
  );
  const worktreeGitPath = join(effectiveMountRoot, ".git");
  if (existsSync(worktreeGitPath)) {
    bwrapArgs.push("--ro-bind", "/dev/null", worktreeGitPath);
  }
  bwrapArgs.push("--chdir", resolvedExecCwd, "--", "/bin/sh", "-c", command);
  return bwrapArgs;
}

export function buildWorktreeBubblewrapArgsForTest(
  command: string,
  execCwd: string,
  mountRoot?: string,
): string[] {
  return buildWorktreeBwrapArgs(command, execCwd, mountRoot);
}

function runCommandInWorktreeBubblewrap(
  bwrapBinary: string,
  command: string,
  execCwd: string,
  timeoutMs: number,
  signal: AbortSignal,
  mountRoot?: string,
): Promise<CommandResult> {
  if (!isAbsolute(bwrapBinary) || bwrapBinary.includes("\0")) {
    return Promise.reject(new Error("Invalid non-absolute bwrap binary path."));
  }
  const bwrapArgs = buildWorktreeBwrapArgs(command, execCwd, mountRoot);
  return new Promise<CommandResult>((resolvePromise) => {
    execFile(
      bwrapBinary,
      bwrapArgs,
      {
        cwd: execCwd,
        env: buildMinimalBubblewrapEnv(execCwd),
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        encoding: "utf8",
        windowsHide: true,
        signal,
      },
      (error, stdout, stderr) => {
        const combined = [stdout, stderr].filter(Boolean).join(stdout && stderr ? "\n" : "");
        const trimmed = combined.length > 6000 ? combined.slice(-6000) : combined;
        if (!error) {
          resolvePromise({ exitCode: 0, output: trimmed, timedOut: false });
          return;
        }
        const errRec = error as NodeJS.ErrnoException & {
          killed?: boolean;
          code?: number | string;
        };
        const timedOut = Boolean(errRec.killed && !signal.aborted);
        const exitCode = typeof errRec.code === "number" ? errRec.code : 1;
        resolvePromise({
          exitCode,
          output: trimmed || error.message,
          timedOut,
        });
      },
    );
  });
}

function resolveSnapshotPaths(
  command: string,
  cwd: string,
  explicitPaths?: readonly string[],
): string[] {
  const rawList: string[] = [];
  if (explicitPaths && explicitPaths.length > 0) {
    for (const p of explicitPaths) {
      if (typeof p === "string" && p.trim()) {
        rawList.push(isAbsolute(p) ? resolve(p) : resolve(cwd, p));
      }
    }
  } else {
    const analyzed = analyzeCommandSnapshotTargets(command);
    if (analyzed.determinable && analyzed.candidates.length > 0) {
      for (const candidate of analyzed.candidates) {
        if (candidate.path.trim()) {
          rawList.push(
            isAbsolute(candidate.path) ? resolve(candidate.path) : resolve(cwd, candidate.path),
          );
        }
      }
    }
  }
  if (rawList.length === 0) {
    rawList.push(resolve(cwd));
  }
  return [...new Set(rawList)];
}

/**
 * Long jobs that run in the background while the conversation goes on: a render, a big
 * download, an install, or an isolated Missions 2.0 coding/maintenance job.
 *
 * SA-7a Missions 2.0 guarantees:
 * - Mutating shell missions run inside an isolated git worktree (`IsolatedWorkspaceManager`)
 *   whenever targeting a git repository, OR capture a pre-shell `SnapshotUndo` point
 *   (emitting Phase 4's `snapshot-captured` event) before executing.
 * - Worktree merges NEVER auto-merge and strictly require an explicit `pcOnly` local-console
 *   owner approval token (unconditionally blocked when `away`, `remote`, `handsOff`, or `tainted`).
 * - "Hands off", an abort and closing the app stop the jobs, but work in a worktree stays until
 *   the owner merges or discards it (`cleanupWorktree`).
 */
export class MissionControl {
  private readonly cwd: string;
  private readonly onFinished: (mission: Mission) => void;
  private readonly options: MissionControlOptions;
  private readonly missions = new Map<string, Mission>();
  private readonly stoppers = new Map<string, AbortController>();
  private readonly completions = new Map<string, Promise<Mission>>();
  private readonly subWorkerPool: MissionSubWorkerPool;
  private readonly missionSubWorkerTaints = new Map<string, SubWorkerTaintState>();
  private readonly settledPersistedWorktreeIds = new Set<string>();
  private runSubWorkerTaint: SubWorkerTaintState = createCleanSubWorkerTaint();

  constructor(
    cwd: string,
    onFinished: (mission: Mission) => void,
    options: MissionControlOptions = {},
  ) {
    this.cwd = cwd;
    this.onFinished = onFinished;
    this.options = { ...options };
    this.subWorkerPool =
      options.subWorkerPool ??
      new MissionSubWorkerPool({
        resourceGovernor: options.resourceGovernor,
        vramTier: options.vramTier,
        inferenceRoute: options.subWorkerInferenceRoute,
        allowDualDecodeSlots: options.allowDualSubWorkerDecodeSlots,
        tools: options.subWorkerTools,
        getSafetyState: options.getSafetyState,
      });
    this.subWorkerPool.addTaintListener((event) => {
      this.latchSubWorkerTaint(event);
    });
  }

  /** Attaches or clears the isolated git worktree manager (`SA-7a` / `H1.3`). */
  setIsolatedWorkspace(wm: IsolatedWorkspaceManager | null): void {
    if (wm) {
      this.options.isolatedWorkspace = wm;
    } else {
      delete this.options.isolatedWorkspace;
    }
  }

  getIsolatedWorkspace(): IsolatedWorkspaceManager | null {
    return this.options.isolatedWorkspace ?? null;
  }

  /** Attaches or clears the durable isolated-worker queue used for automatic restart recovery. */
  setIsolatedWorkerQueue(
    queue: IsolatedWorkerOutcomeQueue | (() => IsolatedWorkerOutcomeQueue | null) | null,
  ): void {
    this.options.isolatedWorkerQueue = queue;
  }

  private resolveIsolatedWorkerQueue(): IsolatedWorkerOutcomeQueue | null {
    const src = this.options.isolatedWorkerQueue;
    if (!src) return null;
    return typeof src === "function" ? src() : src;
  }

  private readLatestPersistedWorktrees(missionId?: string): Array<{
    missionId: string;
    jobId: string | null;
    title: string;
    status: VerifiedOutcome["status"];
    diffDigest: string | null;
    bubblewrapUsed: boolean;
    recordedAt: string;
    worktree: {
      missionId: string;
      repoRoot: string;
      worktreePath: string;
      branch: string;
      baseBranch: string;
      baseCommit: string;
      createdAt: string;
      state: "active" | "merged" | "cleaned";
    };
  }> {
    const queue = this.resolveIsolatedWorkerQueue();
    if (!queue) return [];
    const byMission = new Map<
      string,
      {
        missionId: string;
        jobId: string | null;
        title: string;
        status: VerifiedOutcome["status"];
        diffDigest: string | null;
        bubblewrapUsed: boolean;
        recordedAt: string;
        worktree: {
          missionId: string;
          repoRoot: string;
          worktreePath: string;
          branch: string;
          baseBranch: string;
          baseCommit: string;
          createdAt: string;
          state: "active" | "merged" | "cleaned";
        };
      }
    >();
    for (const outcome of queue.listVerifiedOutcomes(missionId)) {
      if (outcome.kind !== "isolated_worktree_worker") continue;
      const rec = outcome.receipt;
      if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
      const r = rec as Record<string, unknown>;
      const wtRaw = r["worktree"];
      if (!wtRaw || typeof wtRaw !== "object" || Array.isArray(wtRaw)) continue;
      const wt = wtRaw as Record<string, unknown>;
      const id = typeof wt["missionId"] === "string" ? wt["missionId"] : "";
      if (missionId !== undefined && id !== missionId) continue;
      const repoRoot = typeof wt["repoRoot"] === "string" ? wt["repoRoot"] : "";
      const worktreePath = typeof wt["worktreePath"] === "string" ? wt["worktreePath"] : "";
      const branch = typeof wt["branch"] === "string" ? wt["branch"] : "";
      const baseBranch = typeof wt["baseBranch"] === "string" ? wt["baseBranch"] : "";
      const createdAt = typeof wt["createdAt"] === "string" ? wt["createdAt"] : outcome.verifiedAt;
      const state =
        wt["state"] === "active" || wt["state"] === "merged" || wt["state"] === "cleaned"
          ? wt["state"]
          : "active";
      if (!id || !repoRoot || !worktreePath || !branch || !baseBranch) continue;
      byMission.set(id, {
        missionId: id,
        jobId: typeof r["jobId"] === "string" ? r["jobId"] : null,
        title: typeof r["title"] === "string" ? r["title"] : outcome.summary,
        status: outcome.status,
        diffDigest:
          typeof r["diffDigest"] === "string" && r["diffDigest"] !== "[hidden]"
            ? r["diffDigest"]
            : null,
        bubblewrapUsed: r["bubblewrapUsed"] === true,
        recordedAt: outcome.verifiedAt,
        worktree: {
          missionId: id,
          repoRoot,
          worktreePath,
          branch,
          baseBranch,
          baseCommit:
            typeof wt["baseCommit"] === "string" && /^[0-9a-f]{40}$/i.test(wt["baseCommit"])
              ? wt["baseCommit"]
              : "",
          createdAt,
          state,
        },
      });
    }
    return [...byMission.values()];
  }

  /**
   * Restores active persisted isolated worker worktrees into `isolatedWorkspace` and discovers
   * any crash-orphaned `astra/mission-*` worktrees still present on disk (idempotent).
   */
  async restorePersistedWorktrees(missionId?: string): Promise<string[]> {
    const ws = this.options.isolatedWorkspace;
    if (!ws) return [];
    const restored: string[] = [];
    for (const record of this.readLatestPersistedWorktrees(missionId)) {
      if (record.worktree.state !== "active") continue;
      if (this.settledPersistedWorktreeIds.has(record.missionId)) continue;
      const ok = await ws.restoreWorktree(record.worktree).catch(() => false);
      if (ok) restored.push(record.missionId);
    }
    const discovered =
      typeof ws.discoverOrphanedWorktrees === "function"
        ? await ws.discoverOrphanedWorktrees().catch(() => [])
        : [];
    for (const orphan of discovered) {
      if (missionId !== undefined && orphan.missionId !== missionId) continue;
      if (this.settledPersistedWorktreeIds.has(orphan.missionId)) continue;
      if (!restored.includes(orphan.missionId)) {
        restored.push(orphan.missionId);
      }
    }
    return restored;
  }

  /** Lists active isolated mission worktrees, restoring persisted & crash-orphaned ones first. */
  async listActiveWorktrees(): Promise<
    ReturnType<IsolatedWorkspaceManager["listWorktrees"]>
  > {
    if (!this.options.isolatedWorkspace) return [];
    await this.restorePersistedWorktrees();
    return this.options.isolatedWorkspace.listWorktrees();
  }

  private async persistWorktreeState(
    missionId: string,
    nextState: "merged" | "cleaned",
    summary: string,
  ): Promise<void> {
    this.settledPersistedWorktreeIds.add(missionId);
    const queue = this.resolveIsolatedWorkerQueue();
    const store = queue?.getDurableStore?.() ?? null;
    if (!store) return;
    const prev = this.readLatestPersistedWorktrees(missionId)[0];
    if (!prev || !prev.jobId) return;
    if (nextState === "cleaned" && prev.worktree.state === "merged") return;
    const prevMs = Date.parse(prev.recordedAt);
    const verifiedAt = new Date(
      Math.max(Date.now(), (Number.isFinite(prevMs) ? prevMs : 0) + 1),
    ).toISOString();
    await store
      .recordJobVerifiedOutcome(prev.jobId, {
        kind: "isolated_worktree_worker",
        status: prev.status,
        summary,
        missionId,
        verifiedAt,
        receipt: {
          missionId,
          jobId: prev.jobId,
          title: prev.title,
          branch: prev.worktree.branch,
          baseBranch: prev.worktree.baseBranch,
          diffDigest: prev.diffDigest,
          bubblewrapUsed: prev.bubblewrapUsed,
          worktree: {
            ...prev.worktree,
            state: nextState,
          },
        },
      })
      .catch(() => undefined);
  }

  /** Exposes the bounded read-only sub-worker pool (`SA-7b`) owned by this `MissionControl`. */
  get subWorkers(): MissionSubWorkerPool {
    return this.subWorkerPool;
  }

  /** Runs a single bounded read-only sub-worker task (`<= 2` concurrent, `<= 8` tool calls, `0` write tools). */
  runSubWorker<TResult = unknown>(
    task: SubWorkerTask<TResult>,
  ): Promise<SubWorkerResult<TResult>> {
    return this.subWorkerPool.submit(task);
  }

  /** Fans out bounded read-only research/triage sub-workers safely without touching user files. */
  fanOutSubWorkers<TResult = unknown>(
    tasks: readonly SubWorkerTask<TResult>[],
  ): Promise<SubWorkerResult<TResult>[]> {
    return this.subWorkerPool.fanOut(tasks);
  }

  /** Returns live telemetry and structural cap metrics for the sub-worker pool. */
  getSubWorkerMetrics(): SubWorkerPoolMetrics {
    return this.subWorkerPool.getMetrics();
  }

  /**
   * Returns upward-propagated sub-worker taint (`grantBlocked`, `cloudEgressBlocked`,
   * `dreamingExcluded`, and all granular taint flags) for a specific mission or the whole run.
   */
  getSubWorkerTaint(parentMissionId?: string): SubWorkerTaintState {
    const poolLevel = this.subWorkerPool.getPropagatedTaint(parentMissionId);
    if (parentMissionId) {
      const recorded = this.missionSubWorkerTaints.get(parentMissionId) ?? createCleanSubWorkerTaint();
      return mergeSubWorkerTaint(recorded, poolLevel);
    }
    return mergeSubWorkerTaint(this.runSubWorkerTaint, poolLevel);
  }

  /** Returns effective safety state merging live provider flags with upward-propagated sub-worker taint. */
  getEffectiveSafetyState(parentMissionId?: string): MissionSafetyState {
    const live = this.options.getSafetyState?.() ?? {};
    const swTaint = parentMissionId
      ? mergeSubWorkerTaint(this.getSubWorkerTaint(), this.getSubWorkerTaint(parentMissionId))
      : this.getSubWorkerTaint();
    const anyTaint =
      live.tainted === true ||
      live.readOutsideText === true ||
      live.audioTaint === true ||
      live.visualTaint === true ||
      live.contextPulseTaint === true ||
      live.vaultRagTaint === true ||
      swTaint.tainted;
    return {
      ...live,
      tainted: anyTaint,
      readOutsideText: live.readOutsideText === true || swTaint.readOutsideText,
      audioTaint: live.audioTaint === true || swTaint.audioTaint,
      visualTaint: live.visualTaint === true || swTaint.visualTaint,
      contextPulseTaint: live.contextPulseTaint === true || swTaint.contextPulseTaint,
      vaultRagTaint: live.vaultRagTaint === true || swTaint.vaultRagTaint,
      grantBlocked: live.grantBlocked === true || swTaint.grantBlocked || anyTaint,
      cloudEgressBlocked: live.cloudEgressBlocked === true || swTaint.cloudEgressBlocked || anyTaint,
      dreamingExcluded: live.dreamingExcluded === true || swTaint.dreamingExcluded || anyTaint,
    };
  }

  /** Synchronously aborts every active and queued sub-worker (`< 100 ms`). */
  abortAllSubWorkers(reason = "aborted"): SubWorkerAbortReport {
    return this.subWorkerPool.abortAll(reason);
  }

  /** Synchronously aborts all sub-workers when the encrypted vault locks (`< 100 ms`). */
  handleVaultLock(): SubWorkerAbortReport {
    return this.subWorkerPool.abortAll("vault-locked");
  }

  private latchSubWorkerTaint(event: SubWorkerTaintPropagationEvent): void {
    this.runSubWorkerTaint = mergeSubWorkerTaint(this.runSubWorkerTaint, event.taint, event.source);
    if (event.parentMissionId) {
      const prev =
        this.missionSubWorkerTaints.get(event.parentMissionId) ?? createCleanSubWorkerTaint();
      const merged = mergeSubWorkerTaint(prev, event.taint, event.source);
      this.missionSubWorkerTaints.set(event.parentMissionId, merged);
      const mission = this.missions.get(event.parentMissionId);
      if (mission) {
        mission.subWorkerTaint = merged;
      }
    }
    try {
      this.options.onSubWorkerTaint?.(event);
    } catch {
      // Telemetry/observer errors must never disrupt upward taint latching.
    }
  }

  list(): Mission[] {
    return [...this.missions.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  get(id: string): Mission | undefined {
    const mission = this.missions.get(id);
    return mission ? this.cloneMission(mission) : undefined;
  }

  get running(): number {
    return this.list().filter((mission) => mission.state === "running").length;
  }

  private cloneMission(mission: Mission): Mission {
    return {
      ...mission,
      ...(mission.worktree ? { worktree: { ...mission.worktree } } : {}),
      ...(mission.subWorkerTaint
        ? {
            subWorkerTaint: {
              ...mission.subWorkerTaint,
              sources: [...mission.subWorkerTaint.sources],
            },
          }
        : {}),
    };
  }

  private resolveSkillDistiller(): PostMissionSkillDistiller | null {
    const raw = this.options.skillDistiller;
    if (typeof raw === "function") return raw() ?? null;
    return raw ?? null;
  }

  /**
   * Feeds a completed verified mission trajectory directly into the attached offline WASI 0.3
   * skill distiller, unconditionally enforcing SA-4 zero-taint isolation against live safety state.
   */
  async observeVerifiedMissionTrajectory(
    missionId: string,
    trajectory: ObservedTrajectory,
  ): Promise<DistillObservationResult | null> {
    const distiller = this.resolveSkillDistiller();
    if (!distiller) return null;
    const safety = this.getEffectiveSafetyState(missionId);
    const result = await distiller.observeTrajectory(trajectory, {
      tainted: safety.tainted === true,
      readOutsideText: safety.readOutsideText === true || trajectory.readOutsideText === true,
      audioTaint: safety.audioTaint === true,
      visualTaint: safety.visualTaint === true,
      contextPulseTaint: safety.contextPulseTaint === true,
      vaultRagTaint: safety.vaultRagTaint === true,
      dreamingExcluded: safety.dreamingExcluded === true,
      ownerConfirmed: trajectory.ownerConfirmed === true,
      provenanceClass: trajectory.provenanceClass ?? "owner_direct",
    });
    const mission = this.get(missionId);
    if (mission) {
      try {
        this.options.onSkillDistilled?.(result, mission);
      } catch {
        // Observer errors must never disrupt mission completion.
      }
    }
    return result;
  }

  /** Exposes the execution-time Multi-PC Ed25519 lease guard attached to this `MissionControl`, if any. */
  getLeaseGuard(): MissionExecutorLeaseManager | null {
    return this.resolveLeaseGuard();
  }

  private resolveLeaseGuard(): MissionExecutorLeaseManager | null {
    const raw = this.options.leaseGuard;
    if (typeof raw === "function") return raw() ?? null;
    return raw ?? null;
  }

  private resolveMultiPcRequireLease(): boolean {
    const raw = this.options.multiPcRequireLease;
    if (typeof raw === "function") return raw() === true;
    return raw === true;
  }

  private buildMissionActionDigest(
    missionId: string,
    stepId: string,
    command: string,
    cwd: string,
  ): string {
    return createHash("sha256")
      .update(`${missionId}\0${stepId}\0${cwd}\0${command}`, "utf8")
      .digest("hex");
  }

  /** Starts a job and returns at once. */
  start(title: string, command: string, startOptions: MissionStartOptions = {}): Mission {
    if (this.running >= MAX_RUNNING) {
      throw new Error(
        `${MAX_RUNNING} missions are already running. Wait for one to finish or stop one.`,
      );
    }
    const missionId =
      typeof startOptions.missionId === "string" && startOptions.missionId.trim()
        ? startOptions.missionId.trim()
        : randomBytes(3).toString("hex");
    if (this.missions.get(missionId)?.state === "running") {
      // A second one under the same name would take the first one's place, and nothing here
      // could stop that one any more.
      throw new Error(
        `Mission "${missionId}" is already running. Wait for it to finish or stop it.`,
      );
    }
    const mission: Mission = {
      id: missionId,
      title: title.replace(/\s+/g, " ").trim().slice(0, 120) || "Untitled mission",
      command,
      startedAt: new Date().toISOString(),
      state: "running",
      finishedAt: null,
      output: "",
    };
    const stopper = new AbortController();
    this.missions.set(mission.id, mission);
    this.stoppers.set(mission.id, stopper);

    const completion = this.executeMission(mission, command, stopper, startOptions);
    this.completions.set(mission.id, completion);
    return this.cloneMission(mission);
  }

  /** Resolves with the finished `Mission` snapshot once the mission settles. */
  async waitForMission(id: string): Promise<Mission | undefined> {
    const pending = this.completions.get(id);
    if (pending) return await pending;
    return this.get(id);
  }

  private async executeMission(
    mission: Mission,
    command: string,
    stopper: AbortController,
    startOptions: MissionStartOptions,
  ): Promise<Mission> {
    const finish = (
      state: Mission["state"],
      output: string,
      opts?: { suppressOnFinished?: boolean; executedCommand?: boolean },
    ): Mission => {
      mission.state = stopper.signal.aborted ? "stopped" : state;
      mission.finishedAt = new Date().toISOString();
      mission.output = output.slice(-1500);
      const receipts: VerifiedToolReceipt[] = [];
      if (opts?.executedCommand) {
        receipts.push(
          buildMissionVerifiedToolReceipt({
            tool: "run_command",
            input: JSON.stringify({ command, cwd: execCwd }),
            result: mission.output,
            outcome:
              mission.state === "succeeded"
                ? "done"
                : mission.state === "stopped"
                  ? "refused"
                  : "failed",
            timestamp: mission.finishedAt,
          }),
        );
      }
      const verification = verifySurfaceActionClaimsSync({
        surface: "mission",
        text: mission.output,
        receipts,
      });
      mission.verifiedReceipts = receipts;
      mission.verifiedSummary = verification.text;
      mission.actionVerification = {
        verified: verification.verified,
        guarded: verification.guarded,
        reason: verification.reason,
      };
      this.stoppers.delete(mission.id);
      this.trim();
      const snapshot = this.cloneMission(mission);
      if (!opts?.suppressOnFinished) {
        this.onFinished(snapshot);
      }
      if (
        snapshot.state === "succeeded" &&
        startOptions.recordedSteps &&
        startOptions.recordedSteps.length > 0 &&
        this.resolveSkillDistiller()
      ) {
        const trajectory: ObservedTrajectory = {
          taskKey: startOptions.taskKey?.trim() || snapshot.title,
          title: snapshot.title,
          steps: startOptions.recordedSteps,
          at: snapshot.finishedAt ?? new Date().toISOString(),
          ownerConfirmed: startOptions.ownerConfirmed === true,
          provenanceClass: "owner_direct",
        };
        void this.observeVerifiedMissionTrajectory(snapshot.id, trajectory).catch(() => undefined);
      }
      return snapshot;
    };

    const safety = this.options.getSafetyState?.();
    if (safety?.handsOff === true) {
      return finish(
        "failed",
        'Refused starting mission: "Hands off the controls" is enabled.',
      );
    }

    const baseCwd = startOptions.cwd ?? this.cwd;
    const stepId =
      typeof startOptions.stepId === "string" && startOptions.stepId.trim()
        ? startOptions.stepId.trim()
        : "execute";
    const actionDigest = this.buildMissionActionDigest(mission.id, stepId, command, baseCwd);
    const leaseGuard = this.resolveLeaseGuard();
    const requireActiveLease = this.resolveMultiPcRequireLease();
    let activeLeaseEpoch: number | null = null;
    if (leaseGuard) {
      try {
        await leaseGuard.ensureLoaded();
        const checked = leaseGuard.assertCanExecuteAction({
          missionId: mission.id,
          stepId,
          ...(startOptions.leaseEpoch !== undefined ? { epoch: startOptions.leaseEpoch } : {}),
          actionDigest,
          requireActiveLease,
          handsOff: Boolean(safety?.handsOff),
          vaultLocked: safety?.locked === true,
        });
        activeLeaseEpoch = checked.epoch;
      } catch (err) {
        const code =
          typeof (err as { code?: unknown } | null)?.code === "string"
            ? (err as { code: string }).code
            : "lease-denied";
        const message = err instanceof Error ? err.message : String(err);
        mission.leaseBlockCode = code;
        const isDuplicate =
          code === "already-completed-or-stopped" || code === "duplicate-action-digest";
        if (isDuplicate) {
          mission.deduplicated = true;
          return finish(
            "stopped",
            `Skipped duplicate mission execution (${code}): ${message}`,
            { suppressOnFinished: true },
          );
        }
        return finish("failed", `Refused starting mission (${code}): ${message}`);
      }
    }

    const isMutating =
      typeof startOptions.mutating === "boolean"
        ? startOptions.mutating
        : !isReadOnlyCommand(command);

    let execCwd = baseCwd;
    mission.isolationMode = "direct";

    // Step 1: Isolated git worktree when explicitly requested or when attached for a mutating step.
    if (startOptions.isolateWorktree === true && !this.options.isolatedWorkspace) {
      return finish(
        "failed",
        "Isolated worktree requested but IsolatedWorkspaceManager is not attached.",
      );
    }
    const wantWorktree =
      Boolean(this.options.isolatedWorkspace) &&
      (startOptions.isolateWorktree === true ||
        (isMutating && startOptions.isolateWorktree !== false));

    if (wantWorktree && this.options.isolatedWorkspace) {
      try {
        const wt = await this.options.isolatedWorkspace.createWorktree({
          missionId: mission.id,
          repoPath: baseCwd,
          ...(startOptions.baseRef ? { baseRef: startOptions.baseRef } : {}),
        });
        const realBase = await realpath(resolve(baseCwd)).catch(() => resolve(baseCwd));
        const realRepo = await realpath(wt.repoRoot).catch(() => resolve(wt.repoRoot));
        const relSub = relative(realRepo, realBase);
        if (relSub && !relSub.startsWith("..") && !isAbsolute(relSub)) {
          const subPath = join(wt.worktreePath, relSub);
          if (!existsSync(subPath)) {
            await mkdir(subPath, { recursive: true });
          }
          execCwd = subPath;
        } else {
          execCwd = wt.worktreePath;
        }
        mission.isolationMode = "worktree";
        mission.worktree = {
          worktreePath: wt.worktreePath,
          branch: wt.branch,
          baseBranch: wt.baseBranch,
          baseCommit: wt.baseCommit,
          merged: false,
          cleaned: false,
        };
      } catch (err) {
        if (startOptions.isolateWorktree === true || !isNonGitRepoError(err)) {
          return finish(
            "failed",
            `Isolated worktree setup refused: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        // Not a git repo in auto mode: fall through to pre-shell SnapshotUndo protection.
      }
    }

    // Step 2: Pre-shell SnapshotUndo capture (whenever mutating without worktree, or explicitly requested).
    const needSnapshot =
      Boolean(this.options.snapshotUndo) &&
      isMutating &&
      (mission.isolationMode !== "worktree" || startOptions.captureSnapshotWithWorktree === true);

    if (needSnapshot && this.options.snapshotUndo) {
      const targetPaths = resolveSnapshotPaths(command, execCwd, startOptions.snapshotPaths);
      try {
        const rec = await this.options.snapshotUndo.capturePreChange({
          tool: "start_mission",
          paths: targetPaths,
          workspace: this.options.workspaceDir ?? execCwd,
          reason: `Pre-shell snapshot for mission "${mission.title}"`,
        });
        if (rec) {
          mission.snapshotId = rec.snapshotId;
          if (mission.isolationMode !== "worktree") {
            mission.isolationMode = "snapshot_undo";
          }
          const event = buildSnapshotCapturedEvent(rec);
          try {
            this.options.onSnapshotCaptured?.(event);
          } catch {
            // Telemetry/UI listener errors must not abort the mission.
          }
        }
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        if (typeof code === "string" && NO_SAFE_UNDO_COPY_CODES.has(code)) {
          if (mission.worktree) {
            await this.removeWorktree(mission.id, { reason: "snapshot-unavailable" }).catch(
              () => undefined,
            );
          }
          return finish(
            "failed",
            `Refused mutating mission because no pre-shell undo snapshot could be kept: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    if (stopper.signal.aborted) {
      await this.dropUntouchedWorktree(mission);
      return finish("stopped", "Mission was stopped before execution began.");
    }

    let result: CommandResult | null = null;
    let execError: unknown = null;
    try {
      const useBwrap =
        process.platform === "linux" &&
        startOptions.useBubblewrap === true &&
        typeof startOptions.bwrapBinaryPath === "string" &&
        isAbsolute(startOptions.bwrapBinaryPath) &&
        mission.isolationMode === "worktree";
      if (useBwrap && startOptions.bwrapBinaryPath) {
        mission.bubblewrapUsed = true;
        result = await runCommandInWorktreeBubblewrap(
          startOptions.bwrapBinaryPath,
          command,
          execCwd,
          startOptions.timeoutMs ?? MISSION_LIMIT_MS,
          stopper.signal,
          mission.worktree?.worktreePath ?? execCwd,
        );
      } else {
        // What such a command starts can outlive it, and after a crash of the app so can the
        // command itself. One in bubblewrap ends with the app, and takes all of its own along.
        const workspace = mission.worktree ? this.options.isolatedWorkspace : undefined;
        try {
          result = await runCommand(command, {
            cwd: execCwd,
            timeoutMs: startOptions.timeoutMs ?? MISSION_LIMIT_MS,
            signal: stopper.signal,
            onStarted: (pid) => {
              void workspace?.noteWorker(mission.id, pid).catch(() => undefined);
            },
          });
        } finally {
          await workspace?.workerCommandEnded(mission.id).catch(() => undefined);
        }
      }
    } catch (error) {
      execError = error;
    }

    if (mission.snapshotId && this.options.snapshotUndo) {
      await this.options.snapshotUndo.recordPostChange(mission.snapshotId).catch(() => undefined);
    }

    if (stopper.signal.aborted) await this.dropUntouchedWorktree(mission);

    if (execError !== null) {
      if (leaseGuard && activeLeaseEpoch !== null) {
        await leaseGuard
          .recordStepExecution({
            missionId: mission.id,
            stepId,
            epoch: activeLeaseEpoch,
            actionDigest,
            outcome: stopper.signal.aborted ? "stopped" : "failed",
          })
          .catch(() => undefined);
      }
      return finish("failed", execError instanceof Error ? execError.message : String(execError));
    }
    const ok = result !== null && result.exitCode === 0 && !result.timedOut;
    if (leaseGuard && activeLeaseEpoch !== null) {
      await leaseGuard
        .recordStepExecution({
          missionId: mission.id,
          stepId,
          epoch: activeLeaseEpoch,
          actionDigest,
          outcome: stopper.signal.aborted ? "stopped" : ok ? "completed" : "failed",
        })
        .catch(() => undefined);
    }
    return finish(ok ? "succeeded" : "failed", result?.output ?? "", { executedCommand: true });
  }

  /**
   * Removes a stopped job's worktree when nothing at all was written in it. One with work in it
   * waits for the owner. "Hands off" removes nothing: it only stops things.
   */
  private async dropUntouchedWorktree(mission: Mission): Promise<void> {
    if (!mission.worktree || this.options.getSafetyState?.().handsOff === true) return;
    const left = await this.options.isolatedWorkspace
      ?.inspectWorktreeDiff(mission.id)
      .catch(() => null);
    if (!left || left.hasChanges || left.ignoredPaths.length > 0 || !left.onOwnBranch) return;
    if (left.looseCommits.length > 0) return;
    await this.removeWorktree(mission.id, { reason: "abort" }).catch(() => undefined);
  }

  /**
   * Whether a mission's worker may still write into its worktree. A mission that is not running
   * here proves nothing: a crash of the app may have cut its command loose, or the command may
   * have left something behind.
   */
  async workerState(missionId: string): Promise<WorkerState> {
    if (this.missions.get(missionId)?.state === "running") return "running";
    await this.restorePersistedWorktrees(missionId);
    return (await this.options.isolatedWorkspace?.leftoverWorkerState?.(missionId)) ?? "ended";
  }

  private async isWorkerRunning(missionId: string): Promise<boolean> {
    return (await this.workerState(missionId)) === "running";
  }

  /** Inspects the diffstat and unified diff of a mission's isolated worktree. */
  async inspectWorktreeDiff(missionId: string): Promise<WorktreeDiffPreview> {
    if (!this.options.isolatedWorkspace) {
      throw new Error("IsolatedWorkspaceManager is not configured on MissionControl.");
    }
    await this.restorePersistedWorktrees(missionId);
    return this.options.isolatedWorkspace.inspectWorktreeDiff(missionId);
  }

  /** Mints a single-use, diff-bound `pcOnly` local-console merge approval token for a mission worktree. */
  async issueMergeApproval(
    missionId: string,
    options: IssuePcOnlyMergeApprovalOptions,
  ): Promise<PcOnlyMergeApprovalToken> {
    if (!this.options.isolatedWorkspace) {
      throw new Error("IsolatedWorkspaceManager is not configured on MissionControl.");
    }
    if (await this.isWorkerRunning(missionId)) throw new Error(WORKER_RUNNING_REASON);
    await this.restorePersistedWorktrees(missionId);
    const live = this.getEffectiveSafetyState(missionId);
    return this.options.isolatedWorkspace.issuePcOnlyMergeApproval(missionId, {
      ...options,
      handsOff: options.handsOff === true || live.handsOff === true,
      away: options.away === true || live.away === true,
      remote: options.remote === true || live.remote === true,
      tainted: options.tainted === true || live.tainted === true || live.vaultRagTaint === true,
      readOutsideText: options.readOutsideText === true || live.readOutsideText === true,
      audioTaint: options.audioTaint === true || live.audioTaint === true,
      visualTaint: options.visualTaint === true || live.visualTaint === true,
      contextPulseTaint: options.contextPulseTaint === true || live.contextPulseTaint === true,
    });
  }

  /**
   * Merges a mission's isolated git worktree into its base branch strictly gated on a valid
   * `pcOnly` local-console approval token and zero `away`/`remote`/`handsOff`/`tainted` blocks.
   */
  async mergeWorktree(
    missionId: string,
    request: WorktreeMergeRequest = {},
  ): Promise<WorktreeMergeResult> {
    if (!this.options.isolatedWorkspace) {
      return {
        ok: false,
        merged: false,
        missionId,
        blockedBy: "unknown_worktree",
        reason: "IsolatedWorkspaceManager is not configured on MissionControl.",
      };
    }
    if (await this.isWorkerRunning(missionId)) {
      return {
        ok: false,
        merged: false,
        missionId,
        blockedBy: "worker_running",
        reason: WORKER_RUNNING_REASON,
      };
    }
    await this.restorePersistedWorktrees(missionId);
    const live = this.getEffectiveSafetyState(missionId);
    const leaseGuard = this.resolveLeaseGuard();
    const requireActiveLease = this.resolveMultiPcRequireLease();
    const mergeStepId = "worktree_merge";
    const mergeDigest = this.buildMissionActionDigest(
      missionId,
      mergeStepId,
      request.commitMessage ?? "merge",
      this.cwd,
    );
    let mergeLeaseEpoch: number | null = null;
    if (leaseGuard) {
      try {
        await leaseGuard.ensureLoaded();
        const checked = leaseGuard.assertCanExecuteAction({
          missionId,
          stepId: mergeStepId,
          ...(request.leaseEpoch !== undefined ? { epoch: request.leaseEpoch } : {}),
          actionDigest: mergeDigest,
          requireActiveLease,
          handsOff: request.handsOff === true || live.handsOff === true,
          vaultLocked: live.locked === true,
        });
        mergeLeaseEpoch = checked.epoch;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          merged: false,
          missionId,
          blockedBy: "lease_denied",
          reason: message,
        };
      }
    }
    const result = await this.options.isolatedWorkspace.mergeWorktreeIntoBase(missionId, {
      ...request,
      handsOff: request.handsOff === true || live.handsOff === true,
      away: request.away === true || live.away === true,
      remote: request.remote === true || live.remote === true,
      tainted: request.tainted === true || live.tainted === true || live.vaultRagTaint === true,
      readOutsideText: request.readOutsideText === true || live.readOutsideText === true,
      audioTaint: request.audioTaint === true || live.audioTaint === true,
      visualTaint: request.visualTaint === true || live.visualTaint === true,
      contextPulseTaint: request.contextPulseTaint === true || live.contextPulseTaint === true,
    });
    const mission = this.missions.get(missionId);
    if (result.merged) {
      if (leaseGuard && mergeLeaseEpoch !== null) {
        await leaseGuard
          .recordStepExecution({
            missionId,
            stepId: mergeStepId,
            epoch: mergeLeaseEpoch,
            actionDigest: mergeDigest,
            outcome: "completed",
          })
          .catch(() => undefined);
      }
      if (mission?.worktree) {
        mission.worktree.merged = true;
        if (result.cleanedUp) {
          mission.worktree.cleaned = true;
        }
      }
      await this.persistWorktreeState(
        missionId,
        "merged",
        `merged into ${result.baseBranch ?? mission?.worktree?.baseBranch ?? "base"}`,
      );
    }
    return result;
  }

  /**
   * Discards a mission's isolated worktree on purpose, with all the work in it, and deletes its
   * temporary branch. A worker still running in it is stopped first.
   */
  async cleanupWorktree(
    missionId: string,
    options: WorktreeCleanupOptions = {},
  ): Promise<WorktreeCleanupResult> {
    const isAtWork = async (): Promise<boolean> => {
      const state = await this.workerState(missionId);
      return state === "running" || state === "background";
    };
    if (await isAtWork()) {
      this.stop(missionId);
      const stopped = await this.options.isolatedWorkspace?.stopLeftoverWorker(missionId);
      if (stopped === "another_app") {
        return {
          ok: false,
          missionId,
          removedWorktree: false,
          deletedBranch: false,
          reason:
            "Astra is open a second time, and this worker is still at work for that one. Stop it there, or wait until it has finished, then discard the copy.",
        };
      }
      const deadline = Date.now() + DISCARD_STOP_WAIT_MS;
      while ((await isAtWork()) && Date.now() < deadline) {
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
      }
      if (await isAtWork()) {
        return {
          ok: false,
          missionId,
          removedWorktree: false,
          deletedBranch: false,
          reason: "The worker did not stop, so its copy was not discarded. Try again in a moment.",
        };
      }
    }
    return this.removeWorktree(missionId, options);
  }

  private async removeWorktree(
    missionId: string,
    options: WorktreeCleanupOptions = {},
  ): Promise<WorktreeCleanupResult> {
    if (!this.options.isolatedWorkspace) {
      return {
        ok: true,
        missionId,
        removedWorktree: false,
        deletedBranch: false,
        reason: "IsolatedWorkspaceManager is not configured.",
      };
    }
    await this.restorePersistedWorktrees(missionId);
    const result = await this.options.isolatedWorkspace.cleanupWorktree(missionId, options);
    if (result.ok) {
      const mission = this.missions.get(missionId);
      if (mission?.worktree) mission.worktree.cleaned = true;
      await this.persistWorktreeState(missionId, "cleaned", "cleaned up");
    }
    return result;
  }

  /** Stops all running missions and sub-workers on "Hands off". Work in a worktree is kept. */
  async handleHandsOff(): Promise<void> {
    this.subWorkerPool.abortAll("handsOff");
    await this.stopRunning(true);
  }

  stop(id: string): boolean {
    const subAbort = this.subWorkerPool.abortForMission(id, "mission-cancelled");
    const stopper = this.stoppers.get(id);
    if (!stopper) {
      return subAbort.abortedActiveCount > 0 || subAbort.cancelledQueuedCount > 0;
    }
    stopper.abort();
    return true;
  }

  /**
   * Stops everything still running, for when the app closes or on Hands off, and waits until the
   * jobs are really gone (a stubborn one is killed outright after two seconds).
   */
  async stopAll(waitMs = 2600): Promise<void> {
    this.subWorkerPool.abortAll("stopAll");
    await this.stopRunning(this.options.getSafetyState?.().handsOff === true, waitMs);
    if (this.options.isolatedWorkspace && this.options.preserveUnmergedWorktreesOnStop !== true) {
      await this.options.isolatedWorkspace.cleanupAllWorktrees("stopAll").catch(() => undefined);
    }
  }

  private async stopRunning(handsOff: boolean, waitMs = 2600): Promise<void> {
    for (const stopper of this.stoppers.values()) stopper.abort();
    const leftStopped = this.stopLeftoverWorkers(handsOff).catch(() => undefined);
    const deadline = Date.now() + waitMs;
    while (this.running > 0 && Date.now() < deadline) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    }
    await leftStopped;
  }

  /**
   * Stops what earlier commands left at work, which has no stopper here: workers that ran on
   * after a crash of the app, and what commands that have ended started. A worker of another run
   * of the app that is still open is no leftover; only Hands off stops that one too.
   */
  private async stopLeftoverWorkers(handsOff: boolean): Promise<void> {
    // Held on to: a closing app detaches it while this is still under way.
    const workspace = this.options.isolatedWorkspace;
    if (!workspace) return;
    await this.restorePersistedWorktrees();
    await Promise.all(
      workspace
        .listWorktrees()
        .filter((copy) => this.missions.get(copy.missionId)?.state !== "running")
        .map((copy) => workspace.stopLeftoverWorker(copy.missionId, handsOff).catch(() => undefined)),
    );
  }

  private trim(): void {
    const finished = this.list().filter((mission) => mission.state !== "running");
    for (const old of finished.slice(KEPT_FINISHED)) {
      this.missions.delete(old.id);
      this.completions.delete(old.id);
    }
  }
}
