import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";
import { resolveBuildFixBwrapBinary } from "../../core/buildFixCowSandbox.ts";
import type { ConfigStore } from "../../core/config.ts";
import { executeConfinedWorkspaceResearch } from "../../core/durableHtnWorkers.ts";
import type { ExclusionPolicy } from "../../core/exclusionPolicy.ts";
import { isNetworkPath } from "../../core/pathIdentity.ts";
import { isPrivatePath, isSensitivePath } from "../../core/riskRules.ts";
import {
  buildParentOrchestratorPolicyIr,
  CONSTRAINED_VRAM_MAX_LOCAL_DECODE_SLOTS,
  MissionSubWorkerPool,
  runConfinedBuildFixWorker,
  runConfinedResearchWorker,
  runConfinedUiVerifyWorker,
  SUBWORKER_BUILD_FIX_COMPARTMENT,
  SUBWORKER_RESEARCH_COMPARTMENT,
  SUBWORKER_UI_VERIFY_COMPARTMENT,
  type BuildFixCowProposal,
} from "../../core/missionSubWorkers.ts";
import { WORKER_RUNNING_REASON, type MissionControl } from "../../core/missions.ts";
import type { ResourceGovernor } from "../../core/resourceGovernor.ts";
import { withoutSecrets } from "../../core/secrets.ts";
import { evaluateWasi03RuntimeCapability } from "../../core/wasi03Streams.ts";
import {
  locatorResultToWasmtimeProbeStatus,
  WasiCodeActRunner,
  type WasiCodeActRunResult,
} from "../../core/wasiCodeAct.ts";
import { locateWasmtime } from "../../core/wasmtimeLocator.ts";
import type {
  BuildFixProposalView,
  CodeActRunAuditView,
  IsolatedWorkerWorktreeView,
  SubWorkerCowAcceptProgramsRequest,
  SubWorkerCowActionResult,
  SubWorkerCowApproveApplyRequest,
  SubWorkerCowCodeActRequest,
  SubWorkerCowDispatchRequest,
  SubWorkerCowMergeWorktreeRequest,
  SubWorkerCowSnapshot,
} from "../../shared/v72SubWorkerCowIpc.ts";
import { asGitPrograms } from "../../shared/v72SubWorkerCowIpc.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/**
 * Phase v7.2 Track 2 Daemon RPC Controller (`src/daemon/handlers/subWorkerCowHandlers.ts`).
 *
 * Strictly zero `"electron"` imports (pure Node daemon layer).
 * Hosts the live monotonically confined `MissionSubWorkerPool` (`research` / CoW `build_fix` /
 * staging `ui_verify`), staged `BuildFixCowRegistry`, and WASI-0.3 `WasiCodeActRunner` with:
 * - `CONSTRAINED_VRAM_MAX_LOCAL_DECODE_SLOTS = 1` on `<= 16 GB` GPUs
 * - Vault-lock & `handsOff` gating on every mutating RPC
 * - Always-reachable `< 100 ms` fail-safe `abortAll` killing active child process groups & WASI runs
 */

export interface SubWorkerCowHandlerDeps {
  readonly config: ConfigStore;
  readonly isLocked: () => boolean;
  readonly getWorkspaceDir: () => string;
  readonly getMissions?: () => MissionControl | null;
  readonly getResourceGovernor?: () => ResourceGovernor | null;
  readonly getExclusionPolicy?: () => ExclusionPolicy | undefined;
}

/** Each look at a worker's copy runs several git commands at a time. */
const COPIES_READ_AT_ONCE = 3;

export interface SubWorkerCowController {
  getPool(): MissionSubWorkerPool;
  getCodeActRunner(): WasiCodeActRunner;
  getSnapshot(): Promise<SubWorkerCowSnapshot>;
  dispatch(request: SubWorkerCowDispatchRequest): Promise<SubWorkerCowActionResult>;
  approveApply(request: SubWorkerCowApproveApplyRequest): Promise<SubWorkerCowActionResult>;
  discardWorktree(proposalId: string): Promise<SubWorkerCowActionResult>;
  mergeIsolatedWorktree(
    request: SubWorkerCowMergeWorktreeRequest,
  ): Promise<SubWorkerCowActionResult>;
  cleanupIsolatedWorktree(missionId: string): Promise<SubWorkerCowActionResult>;
  acceptProjectPrograms(
    request: SubWorkerCowAcceptProgramsRequest,
  ): Promise<SubWorkerCowActionResult>;
  runCodeAct(request: SubWorkerCowCodeActRequest): Promise<SubWorkerCowActionResult>;
  abortAll(reason?: string): SubWorkerCowActionResult;
  dispose(): Promise<void>;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

/**
 * Strictly confines an optional IPC/RPC caller-supplied directory (`repoDir` or `workspaceDir`)
 * inside the daemon's configured `workspaceRoot`. Refuses NUL bytes, UNC/network paths, symlinks
 * escaping the workspace, sensitive/private paths, `ExclusionPolicy` matches, and ANY directory
 * whose canonical `realpath` escapes `realpath(workspaceRoot)` fail-closed.
 */
async function resolveConfinedWorkspaceSubdir(
  rawRequested: string | undefined,
  configuredWorkspaceRoot: string,
  exclusionPolicy: ExclusionPolicy | undefined,
  label: string,
): Promise<{ readonly ok: true; readonly dir: string; readonly rootReal: string } | { readonly ok: false; readonly reason: string }> {
  const rootResolved = resolve(configuredWorkspaceRoot);
  const rootReal = await realpath(rootResolved).catch(() => rootResolved);
  const trimmed = rawRequested?.trim();
  if (!trimmed) {
    return { ok: true, dir: rootReal, rootReal };
  }
  if (trimmed.includes("\0")) {
    return { ok: false, reason: `Refused ${label}: path contains NUL byte.` };
  }
  if (isNetworkPath(trimmed) || isNetworkPath(trimmed, "win32")) {
    return { ok: false, reason: `Refused ${label}: network/UNC paths are forbidden.` };
  }
  const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(rootReal, trimmed);
  const lexicalRel = relative(rootReal, candidate);
  if (lexicalRel.startsWith("..") || isAbsolute(lexicalRel)) {
    return {
      ok: false,
      reason: `Refused ${label}: target escapes configured workspace root.`,
    };
  }
  if (exclusionPolicy?.isExcluded({ path: candidate })) {
    return { ok: false, reason: `Refused ${label}: path is excluded by ExclusionPolicy.` };
  }
  const policyCtx = { workspace: rootReal };
  if (isSensitivePath(candidate) || isPrivatePath(candidate, policyCtx)) {
    return { ok: false, reason: `Refused ${label}: private or sensitive path is forbidden.` };
  }
  const st = await lstat(candidate).catch(() => null);
  if (!st) {
    return { ok: false, reason: `Refused ${label}: target directory does not exist inside workspace.` };
  }
  if (st.isSymbolicLink()) {
    return { ok: false, reason: `Refused ${label}: symbolic link targets are forbidden.` };
  }
  if (!st.isDirectory()) {
    return { ok: false, reason: `Refused ${label}: target must be a directory inside workspace.` };
  }
  const candidateReal = await realpath(candidate);
  const realRel = relative(rootReal, candidateReal);
  if (realRel.startsWith("..") || isAbsolute(realRel)) {
    return {
      ok: false,
      reason: `Refused ${label}: canonical realpath escapes configured workspace root.`,
    };
  }
  if (
    exclusionPolicy?.isExcluded({ path: candidateReal }) ||
    isSensitivePath(candidateReal) ||
    isPrivatePath(candidateReal, policyCtx)
  ) {
    return { ok: false, reason: `Refused ${label}: canonical path is sensitive or excluded.` };
  }
  return { ok: true, dir: candidateReal, rootReal };
}

function toProposalView(p: BuildFixCowProposal): BuildFixProposalView {
  return {
    proposalId: p.proposalId,
    workerId: p.workerId,
    title: p.title,
    repoRoot: p.repoRoot,
    baseCommit: p.baseCommit,
    sandboxBackend: p.sandboxBackend,
    changedFiles: [...p.changedFiles],
    unifiedDiff: p.unifiedDiff,
    diffDigest: p.diffDigest,
    truncated: p.truncated,
    ...(p.securityViolations.length > 0 ? { securityViolations: [...p.securityViolations] } : {}),
    testReceipt: { ...p.testReceipt, args: [...p.testReceipt.args] },
    hostMutated: false,
    status: p.status,
    createdAt: p.createdAt,
    ...(p.appliedAt ? { appliedAt: p.appliedAt } : {}),
    ...(p.discardedAt ? { discardedAt: p.discardedAt } : {}),
  };
}

function toCodeActView(r: WasiCodeActRunResult): CodeActRunAuditView {
  let resultPreview: string;
  try {
    resultPreview = withoutSecrets(JSON.stringify(r.result ?? null)).slice(0, 600);
  } catch {
    resultPreview = String(r.result);
  }
  return {
    runId: r.runId,
    ok: r.ok,
    status: r.status,
    reasonCode: r.reasonCode,
    ...(r.error ? { error: r.error } : {}),
    resultPreview,
    resultIntegrity: r.resultLabel.integrity,
    resultConfidentiality: r.resultLabel.confidentiality,
    wasmtimeVersion: r.runtime.detectedVersion,
    executionMode: r.runtime.executionMode,
    fuelBudget: r.fuelBudget,
    memoryBytesCap: r.memoryBytesCap,
    opsExecuted: r.opsExecuted,
    hostcallsMade: r.hostcallsMade,
    ifcBlockedCount: r.ifcBlockedCount,
    auditLog: r.auditLog.map((e) => ({
      callId: e.callId,
      stub: e.stub,
      sinkClass: e.sinkClass,
      decision: e.decision,
      code: e.code,
      reason: e.reason,
      integrity: e.effectiveLabel.integrity,
      confidentiality: e.effectiveLabel.confidentiality,
      sideEffectExecuted: e.sideEffectExecuted,
      durationMs: e.durationMs,
      timestampMs: e.timestampMs,
    })),
    elapsedMs: r.elapsedMs,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
  };
}

const DEFAULT_RESEARCH_SCHEMA = z
  .object({
    query: z.string().min(1).max(256),
    status: z.enum(["ok", "empty"]),
    findingCount: z.number().int().min(0).max(100),
    highlights: z.array(z.string().max(256)).max(16),
  })
  .strict();

export function createSubWorkerCowHandlers(deps: SubWorkerCowHandlerDeps): SubWorkerCowController {
  const pool = new MissionSubWorkerPool({
    resourceGovernor: deps.getResourceGovernor?.() ?? undefined,
    getSafetyState: () => ({
      handsOff: deps.config.value.handsOff === true,
      locked: deps.isLocked(),
    }),
  });
  const codeActRunner = new WasiCodeActRunner(32);

  // Wire global WASI CodeAct kill hook into pool.abortAll() so a single emergency stop kills both!
  pool.registerAbortHook("wasi-codeact-runner", (reason) => {
    codeActRunner.killAll(reason);
  });

  let cachedWasiProbe: { supported: boolean; version: string | null; checkedAtMs: number } | null =
    null;

  const probeWasi03 = async (): Promise<{ supported: boolean; version: string | null }> => {
    const now = Date.now();
    if (cachedWasiProbe && now - cachedWasiProbe.checkedAtMs < 30_000) {
      return { supported: cachedWasiProbe.supported, version: cachedWasiProbe.version };
    }
    const probe = await locateWasmtime().catch(() => null);
    const cap = evaluateWasi03RuntimeCapability(locatorResultToWasmtimeProbeStatus(probe));
    cachedWasiProbe = {
      supported: cap.supported,
      version: cap.detectedVersion,
      checkedAtMs: now,
    };
    return { supported: cap.supported, version: cap.detectedVersion };
  };

  const checkMutatingGates = (actionLabel: string): SubWorkerCowActionResult | null => {
    if (deps.isLocked()) {
      return {
        ok: false,
        code: "VAULT_LOCKED",
        message: `Encrypted data is locked; unlock before ${actionLabel}.`,
      };
    }
    if (deps.config.value.handsOff === true) {
      return {
        ok: false,
        code: "HANDS_OFF",
        message: `"Hands off the controls" is enabled; refused ${actionLabel}.`,
      };
    }
    return null;
  };

  const getSnapshot = async (): Promise<SubWorkerCowSnapshot> => {
    const metrics = pool.getMetrics();
    const wasi = await probeWasi03();
    const locked = deps.isLocked();
    const lastAbort = pool.getLastAbortReport();
    // Vault-lock privacy invariant: NEVER return plaintext diffs, excerpts, paths, CodeAct
    // outputs, or worker history while the encrypted vault is locked!
    if (locked) {
      return {
        handsOff: deps.config.value.handsOff === true,
        vaultLocked: true,
        vramTier: metrics.vramTier,
        maxLocalDecodeSlots: metrics.maxDecodeSlots,
        decodeSerialized: metrics.decodeSerialized,
        constrainedVramMaxDecodeSlots: CONSTRAINED_VRAM_MAX_LOCAL_DECODE_SLOTS,
        activeWorkers: metrics.activeCount,
        activeChildProcesses: metrics.activeChildProcesses,
        pendingCowProposals: 0,
        linuxBwrapAvailable: resolveBuildFixBwrapBinary() !== null,
        wasi03Available: wasi.supported,
        wasmtimeVersion: wasi.version,
        workers: [],
        cowProposals: [],
        isolatedWorktrees: [],
        codeActRuns: [],
        lastAbort: lastAbort
          ? {
              reason: "vault-locked",
              abortedActiveCount: lastAbort.abortedActiveCount,
              cancelledQueuedCount: lastAbort.cancelledQueuedCount,
              killedProcessCount: lastAbort.killedProcessCount,
              abortHooksInvoked: lastAbort.abortHooksInvoked,
              elapsedMs: lastAbort.elapsedMs,
            }
          : null,
        lastUpdatedAtMs: Date.now(),
      };
    }
    const isolatedWorktrees: IsolatedWorkerWorktreeView[] = [];
    const missions = deps.getMissions?.() ?? null;
    if (missions) {
      const activeWts = await missions.listActiveWorktrees().catch(() => []);
      const viewOf = async (
        wt: (typeof activeWts)[number],
      ): Promise<IsolatedWorkerWorktreeView | null> => {
        let problem = "";
        const diff = await missions.inspectWorktreeDiff(wt.missionId).catch((error: unknown) => {
          problem = error instanceof Error ? error.message : String(error);
          return null;
        });
        // Merged, discarded or dropped as empty while it was being looked at.
        if (!diff && !missions.getIsolatedWorkspace()?.getWorktree(wt.missionId)) return null;
        const worker = await missions.workerState(wt.missionId);
        const programs =
          diff?.laterPrograms ??
          (await missions
            .getIsolatedWorkspace()
            ?.programsInQuestion?.(wt.missionId)
            .catch(() => [])) ??
          [];
        return {
          missionId: wt.missionId,
          branch: wt.branch,
          baseBranch: wt.baseBranch,
          repoRoot: wt.repoRoot,
          createdAt: wt.createdAt,
          hasChanges: diff?.hasChanges ?? false,
          changedFiles: diff ? [...diff.changedFiles] : [],
          stat: diff?.stat ?? "",
          unifiedDiff: diff?.unifiedDiff ?? "",
          truncated: diff?.truncated ?? false,
          diffDigest: diff?.diffDigest ?? "",
          worktreePath: wt.worktreePath,
          running: worker === "running",
          ...(worker === "background" ? { backgroundRunning: true } : {}),
          ...(worker === "unknown" ? { workerUnknown: true } : {}),
          laterPrograms: programs.map(({ name, value }) => ({ name, value })),
          ...(diff
            ? {
                onOwnBranch: diff.onOwnBranch,
                actualBranch: diff.actualBranch,
                worktreeHead: diff.worktreeHead,
                unshownCommits: diff.unshownCommits,
                looseCommits: [...diff.looseCommits],
                cutFiles: [...diff.cutFiles],
                unreadableFiles: [...diff.unreadableFiles],
                ignoredPaths: [...diff.ignoredPaths],
                ignoredCount: diff.ignoredCount,
              }
            : { problem }),
        };
      };
      for (let i = 0; i < activeWts.length; i += COPIES_READ_AT_ONCE) {
        const batch = activeWts.slice(i, i + COPIES_READ_AT_ONCE);
        const views = await Promise.all(batch.map(viewOf));
        isolatedWorktrees.push(...views.filter((view) => view !== null));
      }
    }
    return {
      handsOff: deps.config.value.handsOff === true,
      vaultLocked: false,
      vramTier: metrics.vramTier,
      maxLocalDecodeSlots: metrics.maxDecodeSlots,
      decodeSerialized: metrics.decodeSerialized,
      constrainedVramMaxDecodeSlots: CONSTRAINED_VRAM_MAX_LOCAL_DECODE_SLOTS,
      activeWorkers: metrics.activeCount,
      activeChildProcesses: metrics.activeChildProcesses,
      pendingCowProposals: metrics.pendingCowProposals,
      linuxBwrapAvailable: resolveBuildFixBwrapBinary() !== null,
      wasi03Available: wasi.supported,
      wasmtimeVersion: wasi.version,
      workers: pool.getWorkerLedger(32),
      cowProposals: pool.getCowRegistry().listProposals().map(toProposalView),
      isolatedWorktrees,
      codeActRuns: codeActRunner.listRuns(16).map(toCodeActView),
      lastAbort: lastAbort
        ? {
            reason: lastAbort.reason,
            abortedActiveCount: lastAbort.abortedActiveCount,
            cancelledQueuedCount: lastAbort.cancelledQueuedCount,
            killedProcessCount: lastAbort.killedProcessCount,
            abortHooksInvoked: lastAbort.abortHooksInvoked,
            elapsedMs: lastAbort.elapsedMs,
          }
        : null,
      lastUpdatedAtMs: Date.now(),
    };
  };

  const dispatch = async (
    request: SubWorkerCowDispatchRequest,
  ): Promise<SubWorkerCowActionResult> => {
    const blocked = checkMutatingGates(`dispatching ${request.role} sub-worker`);
    if (blocked) return blocked;

    const configuredWorkspace = deps.getWorkspaceDir();
    const confinedRepo = await resolveConfinedWorkspaceSubdir(
      request.repoDir,
      configuredWorkspace,
      deps.getExclusionPolicy?.(),
      "build_fix repoDir",
    );
    if (!confinedRepo.ok) {
      return {
        ok: false,
        code: "WORKSPACE_ESCAPE_BLOCKED",
        message: confinedRepo.reason,
      };
    }
    const workspaceRoot = confinedRepo.rootReal;
    const targetRepo = confinedRepo.dir;
    const parentPolicy = buildParentOrchestratorPolicyIr({
      policyId: "daemon-orchestrator",
      workspaceRoots: [workspaceRoot],
      allowedHosts: ["127.0.0.1", "[::1]", "localhost"],
      allowNetworkEgress: false,
      maxSteps: 16,
      maxFuel: 500_000_000,
      maxTimeoutMs: 30_000,
      maxMemoryMb: 512,
    });

    if (request.role === "research") {
      const query = request.researchQuery?.trim() || request.title.trim() || "status";
      const res = await runConfinedResearchWorker(pool, {
        title: request.title || `Research: ${query}`,
        parentPolicy,
        childPolicy: {
          policyId: "subworker-research",
          allowedCapabilities: ["web_research"],
          allowedPathPrefixes: [workspaceRoot],
          allowedHosts: [],
          allowNetworkEgress: false,
          allowDestructiveOps: false,
          maxSteps: 8,
          allowedTools: ["read_file", "list_files", "search_files", "grep"],
          maxFuel: 100_000_000,
          maxTimeoutMs: 15_000,
          maxMemoryMb: 256,
          allowedCompartments: [SUBWORKER_RESEARCH_COMPARTMENT],
        },
        outputSchema: DEFAULT_RESEARCH_SCHEMA,
        execute: async (wCtx) => {
          const inspected = await executeConfinedWorkspaceResearch({
            workspaceRoot,
            targetDir: targetRepo,
            query,
            exclusionPolicy: deps.getExclusionPolicy?.(),
            signal: wCtx.signal,
          });
          return {
            query: inspected.query.slice(0, 200),
            status: "ok" as const,
            findingCount: inspected.matches.length,
            highlights: [...inspected.highlights].slice(0, 5),
          };
        },
      });
      return {
        ok: res.ok,
        code: res.ok ? "OK" : res.smugglingBlocked ? "SMUGGLING_BLOCKED" : "RESEARCH_FAILED",
        message: res.ok
          ? `Quarantined research worker ${res.workerId} completed (${res.confinementCheckMs} ms monotonic check).`
          : (res.error ?? "Research sub-worker failed."),
        workerId: res.workerId,
      };
    }

    if (request.role === "build_fix") {
      const res = await runConfinedBuildFixWorker(pool, {
        title: request.title || "CoW build_fix worker",
        repoDir: targetRepo,
        allowedRootPrefix: workspaceRoot,
        parentPolicy,
        childPolicy: {
          policyId: "subworker-build-fix",
          allowedCapabilities: ["cow_build_fix"],
          allowedPathPrefixes: [targetRepo],
          allowedHosts: [],
          allowNetworkEgress: false,
          allowDestructiveOps: false,
          maxSteps: 8,
          allowedTools: ["cow_read_file", "cow_write_file", "cow_run_test"],
          maxFuel: 250_000_000,
          maxTimeoutMs: 25_000,
          maxMemoryMb: 512,
          allowedCompartments: [SUBWORKER_BUILD_FIX_COMPARTMENT],
        },
        edits: request.edits,
        command: request.command,
        testCommand: request.testCommand,
      });
      return {
        ok: res.ok,
        code: res.ok ? "OK" : "BUILD_FIX_FAILED",
        message: res.ok && res.proposal
          ? `Staged CoW proposal ${res.proposal.proposalId} (${res.proposal.changedFiles.length} file(s), test ${res.proposal.testReceipt.passed ? "PASS" : "FAIL"}).`
          : (res.error ?? "CoW build_fix worker failed."),
        workerId: res.workerId,
        ...(res.proposal ? { proposalId: res.proposal.proposalId } : {}),
      };
    }

    if (request.role === "ui_verify") {
      const stagingOrigin = request.stagingOrigin?.trim() || "http://127.0.0.1:0";
      const res = await runConfinedUiVerifyWorker(pool, {
        title: request.title || "Staging ui_verify worker",
        parentPolicy,
        childPolicy: {
          policyId: "subworker-ui-verify",
          allowedCapabilities: ["ui_verify_staging"],
          allowedPathPrefixes: [],
          allowedHosts: ["127.0.0.1", "[::1]", "localhost"],
          allowNetworkEgress: false,
          allowDestructiveOps: false,
          maxSteps: 6,
          allowedTools: ["a11y_query", "dom_inspect", "screenshot_inspect", "loopback_probe"],
          maxFuel: 100_000_000,
          maxTimeoutMs: 10_000,
          maxMemoryMb: 256,
          allowedCompartments: [SUBWORKER_UI_VERIFY_COMPARTMENT],
        },
        stagingTarget: {
          allowedOrigin: stagingOrigin,
          ...(request.stagingWindowPid !== undefined ? { windowPid: request.stagingWindowPid } : {}),
          allowScopedClicks: false,
        },
        execute: async (ctx) => {
          const effectiveProbePath =
            request.probePath ??
            (!stagingOrigin.endsWith(":0") ? "/" : undefined);
          if (effectiveProbePath) {
            const probe = await ctx.loopbackProbe(effectiveProbePath, "GET");
            if (probe.status < 200 || probe.status >= 400) {
              throw new Error(`Staging UI probe ${effectiveProbePath} returned HTTP ${probe.status}.`);
            }
            return { probed: true, status: probe.status, bytes: probe.byteLength };
          }
          return { verifiedOrigin: ctx.stagingOrigin, pinnedPid: ctx.pinnedWindowPid ?? null };
        },
      });
      return {
        ok: res.ok,
        code: res.ok ? "OK" : "UI_VERIFY_FAILED",
        message: res.ok
          ? `Staging ui_verify worker ${res.workerId} verified ${res.stagingOrigin}.`
          : (res.error ?? "ui_verify worker failed."),
        workerId: res.workerId,
      };
    }

    return {
      ok: false,
      code: "INVALID_ROLE",
      message: `Unsupported sub-worker role "${String(request.role)}".`,
    };
  };

  const approveApply = async (
    request: SubWorkerCowApproveApplyRequest,
  ): Promise<SubWorkerCowActionResult> => {
    const blocked = checkMutatingGates("applying a CoW build_fix diff");
    if (blocked) return blocked;
    const res = await pool.getCowRegistry().approveAndApply(request.proposalId, {
      ownerConfirmed: request.ownerConfirmed === true,
      expectedDiffDigest: request.expectedDiffDigest,
    });
    return {
      ok: res.ok,
      code: res.code ?? (res.ok ? "OK" : "APPLY_FAILED"),
      message: res.message,
      proposalId: res.proposalId,
    };
  };

  const discardWorktree = async (proposalId: string): Promise<SubWorkerCowActionResult> => {
    const blocked = checkMutatingGates("discarding a CoW build_fix worktree");
    if (blocked) return blocked;
    const res = await pool.getCowRegistry().discard(proposalId);
    return {
      ok: res.ok,
      code: res.ok ? "OK" : "DISCARD_FAILED",
      message: res.message,
      proposalId: res.proposalId,
    };
  };

  const runCodeAct = async (
    request: SubWorkerCowCodeActRequest,
  ): Promise<SubWorkerCowActionResult> => {
    const blocked = checkMutatingGates("running a WASI-0.3 CodeAct script");
    if (blocked) return blocked;

    const confinedWs = await resolveConfinedWorkspaceSubdir(
      request.workspaceDir,
      deps.getWorkspaceDir(),
      deps.getExclusionPolicy?.(),
      "CodeAct workspaceDir",
    );
    if (!confinedWs.ok) {
      return {
        ok: false,
        code: "WORKSPACE_ESCAPE_BLOCKED",
        message: confinedWs.reason,
      };
    }
    const workspaceDir = confinedWs.dir;
    const res = await codeActRunner.run({
      script: request.script,
      params: request.params,
      workspaceDir,
      exclusionPolicy: deps.getExclusionPolicy?.(),
      fuelBudget: request.fuelBudget,
      memoryMb: request.memoryMb,
      timeoutMs: request.timeoutMs,
      allowedLoopbackOrigins: request.allowedLoopbackOrigins,
      onProcessSpawn: (child, detached) =>
        pool.registerChildProcess("wasi-codeact", child, detached),
    });

    return {
      ok: res.ok,
      code: res.reasonCode,
      message: res.ok
        ? `WASI-0.3 CodeAct ${res.runId} completed (${res.hostcallsMade} stub call(s), ${res.opsExecuted} ops, ${res.elapsedMs} ms).`
        : (res.error ?? `WASI-0.3 CodeAct failed (${res.reasonCode}).`),
      runId: res.runId,
    };
  };

  // Fail-safe emergency stop: ALWAYS reachable even when vault is locked or handsOff is active!
  const abortAll = (reason = "workbench-emergency-abort"): SubWorkerCowActionResult => {
    const report = pool.abortAll(reason);
    return {
      ok: true,
      code: "ABORTED",
      message: `Aborted ${report.abortedActiveCount} active worker(s), ${report.cancelledQueuedCount} queued, ${report.killedProcessCount} child process(es) in ${report.elapsedMs} ms.`,
      abortReport: {
        reason: report.reason,
        abortedActiveCount: report.abortedActiveCount,
        cancelledQueuedCount: report.cancelledQueuedCount,
        killedProcessCount: report.killedProcessCount,
        abortHooksInvoked: report.abortHooksInvoked,
        elapsedMs: report.elapsedMs,
      },
    };
  };

  const dispose = async (): Promise<void> => {
    pool.abortAll("daemon-shutdown");
    await pool.getCowRegistry().discardAllPending();
  };

  const buildRpcHandlers = (): Record<string, DaemonRpcHandler> => ({
    "subWorkerCow.snapshot": () => getSnapshot(),
    "subWorkerCow.dispatch": (params) => {
      if (!isPlainRecord(params)) {
        return { ok: false, code: "INVALID_REQUEST", message: "Invalid dispatch payload." };
      }
      const role = params["role"];
      if (role !== "research" && role !== "build_fix" && role !== "ui_verify") {
        return { ok: false, code: "INVALID_ROLE", message: "Invalid sub-worker role." };
      }
      return dispatch({
        role,
        title: typeof params["title"] === "string" ? params["title"] : "",
        ...(typeof params["repoDir"] === "string" ? { repoDir: params["repoDir"] } : {}),
        ...(Array.isArray(params["edits"])
          ? { edits: params["edits"] as SubWorkerCowDispatchRequest["edits"] }
          : {}),
        ...(isPlainRecord(params["command"])
          ? { command: params["command"] as unknown as SubWorkerCowDispatchRequest["command"] }
          : {}),
        ...(isPlainRecord(params["testCommand"])
          ? { testCommand: params["testCommand"] as unknown as SubWorkerCowDispatchRequest["testCommand"] }
          : {}),
        ...(typeof params["stagingOrigin"] === "string"
          ? { stagingOrigin: params["stagingOrigin"] }
          : {}),
        ...(typeof params["stagingWindowPid"] === "number"
          ? { stagingWindowPid: params["stagingWindowPid"] }
          : {}),
        ...(typeof params["probePath"] === "string" ? { probePath: params["probePath"] } : {}),
        ...(typeof params["researchQuery"] === "string"
          ? { researchQuery: params["researchQuery"] }
          : {}),
      });
    },
    "subWorkerCow.approveApply": (params) => {
      if (!isPlainRecord(params)) {
        return { ok: false, code: "INVALID_REQUEST", message: "Invalid approveApply payload." };
      }
      return approveApply({
        proposalId: typeof params["proposalId"] === "string" ? params["proposalId"] : "",
        expectedDiffDigest:
          typeof params["expectedDiffDigest"] === "string" ? params["expectedDiffDigest"] : "",
        ownerConfirmed: params["ownerConfirmed"] === true,
      });
    },
    "subWorkerCow.discardWorktree": (params) =>
      discardWorktree(typeof params["proposalId"] === "string" ? params["proposalId"] : ""),
    "subWorkerCow.mergeIsolatedWorktree": (params) => {
      if (!isPlainRecord(params)) {
        return {
          ok: false,
          code: "INVALID_REQUEST",
          message: "Invalid mergeIsolatedWorktree payload.",
        };
      }
      return mergeIsolatedWorktree({
        missionId: typeof params["missionId"] === "string" ? params["missionId"] : "",
        expectedDiffDigest:
          typeof params["expectedDiffDigest"] === "string" ? params["expectedDiffDigest"] : "",
        ownerConfirmed: params["ownerConfirmed"] === true,
        ...(params["mergeInspectedCommit"] === true ? { mergeInspectedCommit: true } : {}),
        ...(params["mergeNotShownInFull"] === true ? { mergeNotShownInFull: true } : {}),
        ...(typeof params["commitMessage"] === "string"
          ? { commitMessage: params["commitMessage"] }
          : {}),
      });
    },
    "subWorkerCow.cleanupIsolatedWorktree": (params) =>
      cleanupIsolatedWorktree(typeof params["missionId"] === "string" ? params["missionId"] : ""),
    "subWorkerCow.acceptProjectPrograms": (params) =>
      acceptProjectPrograms({
        missionId: typeof params["missionId"] === "string" ? params["missionId"] : "",
        programs: asGitPrograms(params["programs"]) ?? [],
        ownerConfirmed: params["ownerConfirmed"] === true,
      }),
    "subWorkerCow.runCodeAct": (params) => {
      if (!isPlainRecord(params)) {
        return { ok: false, code: "INVALID_REQUEST", message: "Invalid CodeAct payload." };
      }
      return runCodeAct({
        script: typeof params["script"] === "string" ? params["script"] : "",
        ...(isPlainRecord(params["params"]) ? { params: params["params"] } : {}),
        ...(typeof params["workspaceDir"] === "string"
          ? { workspaceDir: params["workspaceDir"] }
          : {}),
        ...(typeof params["fuelBudget"] === "number" ? { fuelBudget: params["fuelBudget"] } : {}),
        ...(typeof params["memoryMb"] === "number" ? { memoryMb: params["memoryMb"] } : {}),
        ...(typeof params["timeoutMs"] === "number" ? { timeoutMs: params["timeoutMs"] } : {}),
        ...(Array.isArray(params["allowedLoopbackOrigins"])
          ? {
              allowedLoopbackOrigins: params["allowedLoopbackOrigins"].filter(
                (x): x is string => typeof x === "string",
              ),
            }
          : {}),
      });
    },
    "subWorkerCow.abortAll": (params) =>
      abortAll(typeof params["reason"] === "string" ? params["reason"] : "rpc-abort-all"),
  });

  const mergeIsolatedWorktree = async (
    request: SubWorkerCowMergeWorktreeRequest,
  ): Promise<SubWorkerCowActionResult> => {
    const blocked = checkMutatingGates("merging an isolated worker worktree");
    if (blocked) return blocked;
    const missions = deps.getMissions?.() ?? null;
    if (!missions) {
      return {
        ok: false,
        code: "MISSIONS_UNAVAILABLE",
        message: "MissionControl is not initialized.",
      };
    }
    const missionId = request.missionId.trim();
    const expectedDiffDigest = request.expectedDiffDigest.trim().toLowerCase();
    if (!missionId) {
      return { ok: false, code: "INVALID_REQUEST", message: "Missing missionId to merge." };
    }
    if (request.ownerConfirmed !== true) {
      return {
        ok: false,
        code: "OWNER_CONFIRMATION_REQUIRED",
        message: "Explicit local PC owner confirmation is required to merge an isolated worktree.",
      };
    }
    if (!/^[0-9a-f]{64}$/.test(expectedDiffDigest)) {
      return {
        ok: false,
        code: "INVALID_REQUEST",
        message: "Missing valid 64-hex expectedDiffDigest for isolated worktree merge.",
      };
    }
    if ((await missions.workerState(missionId)) === "running") {
      return { ok: false, code: "WORKER_RUNNING", message: WORKER_RUNNING_REASON };
    }
    await missions.restorePersistedWorktrees(missionId);
    let liveDiff;
    try {
      liveDiff = await missions.inspectWorktreeDiff(missionId);
    } catch (error) {
      return {
        ok: false,
        code: "UNKNOWN_WORKTREE",
        message: error instanceof Error ? error.message : String(error),
      };
    }
    const diffChanged: SubWorkerCowActionResult = {
      ok: false,
      code: "DIFF_CHANGED",
      message: "Worktree changed after diff inspection; refresh and review before merging.",
    };
    if (liveDiff.diffDigest.toLowerCase() !== expectedDiffDigest) return diffChanged;
    let approvalToken;
    try {
      approvalToken = await missions.issueMergeApproval(missionId, {
        channel: "pc_local_console",
        away: false,
        remote: false,
        handsOff: false,
      });
    } catch (error) {
      return {
        ok: false,
        code: "MERGE_BLOCKED",
        message: error instanceof Error ? error.message : String(error),
      };
    }
    // The approval looked at the copy once more. It counts only for what the owner saw.
    if (approvalToken.diffDigest !== expectedDiffDigest) return diffChanged;
    const merged = await missions.mergeWorktree(missionId, {
      approvalToken,
      channel: "pc_local_console",
      ...(request.mergeInspectedCommit === true ? { mergeInspectedCommit: true } : {}),
      ...(request.mergeNotShownInFull === true ? { mergeNotShownInFull: true } : {}),
      ...(request.commitMessage ? { commitMessage: request.commitMessage } : {}),
    });
    return {
      ok: merged.ok && merged.merged,
      code: merged.merged ? "MERGED" : (merged.blockedBy ?? "MERGE_FAILED").toUpperCase(),
      message: merged.merged
        ? `Merged isolated worktree ${missionId} into ${merged.baseBranch ?? "base"}${merged.mergeCommit ? ` (${merged.mergeCommit.slice(0, 8)})` : ""}.${merged.keptReason ? ` ${merged.keptReason}` : ""}`
        : (merged.reason ?? `Could not merge isolated worktree ${missionId}.`),
    };
  };

  const cleanupIsolatedWorktree = async (
    rawMissionId: string,
  ): Promise<SubWorkerCowActionResult> => {
    const blocked = checkMutatingGates("discarding an isolated worker worktree");
    if (blocked) return blocked;
    const missions = deps.getMissions?.() ?? null;
    if (!missions) {
      return {
        ok: false,
        code: "MISSIONS_UNAVAILABLE",
        message: "MissionControl is not initialized.",
      };
    }
    const missionId = rawMissionId.trim();
    if (!missionId) {
      return { ok: false, code: "INVALID_REQUEST", message: "Missing missionId to discard." };
    }
    await missions.restorePersistedWorktrees(missionId);
    const cleaned = await missions.cleanupWorktree(missionId, { reason: "workbench-discard" });
    return {
      ok: cleaned.ok,
      code: cleaned.ok ? "CLEANED" : "CLEANUP_FAILED",
      message: cleaned.ok
        ? `Discarded isolated worktree ${missionId}${cleaned.deletedBranch ? " and deleted temporary branch" : ""}.`
        : (cleaned.reason ?? `Could not discard isolated worktree ${missionId}.`),
    };
  };

  const acceptProjectPrograms = async (
    request: SubWorkerCowAcceptProgramsRequest,
  ): Promise<SubWorkerCowActionResult> => {
    const blocked = checkMutatingGates("accepting the programs of a project's git settings");
    if (blocked) return blocked;
    const missions = deps.getMissions?.() ?? null;
    const workspace = missions?.getIsolatedWorkspace();
    if (!missions || !workspace) {
      return {
        ok: false,
        code: "MISSIONS_UNAVAILABLE",
        message: "MissionControl is not initialized.",
      };
    }
    const missionId = request.missionId.trim();
    if (!missionId || request.programs.length === 0) {
      return { ok: false, code: "INVALID_REQUEST", message: "Missing missionId or programs." };
    }
    if (request.ownerConfirmed !== true) {
      return {
        ok: false,
        code: "OWNER_CONFIRMATION_REQUIRED",
        message: "Only you can say on this PC that these programs are yours.",
      };
    }
    await missions.restorePersistedWorktrees(missionId);
    const ok = await workspace.acceptProjectPrograms(missionId, request.programs);
    return ok
      ? { ok, code: "ACCEPTED", message: "Noted. Astra uses these programs again in this project." }
      : {
          ok,
          code: "PROGRAMS_CHANGED",
          message: "Your project's git settings have changed since. Look at them again.",
        };
  };

  return {
    getPool: () => pool,
    getCodeActRunner: () => codeActRunner,
    getSnapshot,
    dispatch,
    approveApply,
    discardWorktree,
    mergeIsolatedWorktree,
    cleanupIsolatedWorktree,
    acceptProjectPrograms,
    runCodeAct,
    abortAll,
    dispose,
    buildRpcHandlers,
  };
}
