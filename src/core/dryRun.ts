import { cp, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PolicyContext } from "./permissions.ts";
import { extractWindowsDriveLetter } from "./platform/winSandbox.ts";
import type { ActionPreview } from "./riskRules.ts";
import { runCommand } from "./shell.ts";
import {
  analyzeCommandSnapshotTargets,
  extractShellCommandCandidates,
  type CommandSnapshotTargetPlan,
  type ParsedShellCandidates,
  type ParsedShellSegment,
} from "./shellSnapshotTargets.ts";
import {
  ActionTrajectoryLogStore,
  buildScrubbedTrajectoryRecord,
  computePreA11yDigest,
  DeterministicCoWWorldModelAdapter,
  type ActionAstSummary,
  type ActionTrajectoryRecord,
  type PredictiveWorldModelAdapter,
  type Tier1CoWAuthorityVerdict,
  type WorldModelPrediction,
} from "./worldModelSeam.ts";
import {
  buildTier1CoWVerdictFromDryRun,
  mergeTier1AndTier2Verdicts,
  StructuredSideEffectPredictor,
  TwoTierCounterfactualSimulator,
  type Tier2CounterfactualPrediction,
  type Tier2PredictionRequest,
  type TwoTierCounterfactualVerdict,
} from "./counterfactualWorldModel.ts";
import { assessDryRunCommandSafetyImpl } from "./dryRun/commandSafety.ts";
import {
  assertSafeTargetDir,
  buildCowCleanupArgs,
  buildCowCreateArgs,
  buildDryRunBwrapArgs,
  buildHeadlessKwinDryRunPlan,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_FILES,
  DEFAULT_TIMEOUT_MS,
  defaultExec,
  defaultProbeBwrapIsolation,
  defaultRunBwrapShell,
  detectCowBackend,
  diffDirectories,
  evaluatePostConditions,
  renderDryRunSummary,
  verifyConsensusBeforeDryRun,
} from "./dryRun/sandboxAndDiff.ts";
import {
  computeDirectoryTreeManifestImpl,
  computeDryRunWritePreview,
  createTransactionalCowCheckpointImpl,
  disposeTransactionalCowCheckpoint,
  enrichActionPreviewWithCounterfactualImpl,
  rollbackTransactionalCowCheckpointImpl,
} from "./dryRun/writePreviewAndCheckpoint.ts";
import type {
  CausalDryRunResult,
  CausalDryRunnerDeps,
  CowBackend,
  CowBackendDetection,
  DirectoryTreeManifest,
  DryRunFileDiff,
  DryRunPostCondition,
  DryRunPostConditionResult,
  DryRunStepOutcome,
  ExecFn,
  ExecResult,
  FixedCommandSpec,
  GuiDryRunRequest,
  GuiDryRunStep,
  HeadlessKwinDryRunPlan,
  ShellDryRunRequest,
  ShellDryRunStep,
  TransactionalCowBackend,
  TransactionalCowCheckpoint,
  TransactionalCowRollbackReceipt,
} from "./dryRun/types.ts";

export {
  ActionTrajectoryLogStore,
  analyzeCommandSnapshotTargets,
  buildCowCleanupArgs,
  buildCowCreateArgs,
  buildDryRunBwrapArgs,
  buildHeadlessKwinDryRunPlan,
  buildTier1CoWVerdictFromDryRun,
  computeDryRunWritePreview,
  defaultProbeBwrapIsolation,
  defaultRunBwrapShell,
  detectCowBackend,
  DeterministicCoWWorldModelAdapter,
  diffDirectories,
  disposeTransactionalCowCheckpoint,
  extractShellCommandCandidates,
  mergeTier1AndTier2Verdicts,
  renderDryRunSummary,
  StructuredSideEffectPredictor,
  TwoTierCounterfactualSimulator,
  verifyConsensusBeforeDryRun,
  type ActionTrajectoryRecord,
  type CausalDryRunResult,
  type CausalDryRunnerDeps,
  type CommandSnapshotTargetPlan,
  type CowBackend,
  type CowBackendDetection,
  type DirectoryTreeManifest,
  type DryRunFileDiff,
  type DryRunPostCondition,
  type DryRunPostConditionResult,
  type DryRunStepOutcome,
  type ExecFn,
  type ExecResult,
  type FixedCommandSpec,
  type GuiDryRunRequest,
  type GuiDryRunStep,
  type HeadlessKwinDryRunPlan,
  type ParsedShellCandidates,
  type ParsedShellSegment,
  type PredictiveWorldModelAdapter,
  type ShellDryRunRequest,
  type ShellDryRunStep,
  type Tier1CoWAuthorityVerdict,
  type Tier2CounterfactualPrediction,
  type Tier2PredictionRequest,
  type TransactionalCowBackend,
  type TransactionalCowCheckpoint,
  type TransactionalCowRollbackReceipt,
  type TwoTierCounterfactualVerdict,
  type WorldModelPrediction,
};

/**
 * Copy-on-Write Causal Dry-Run Engine (Tier 10 §5.1).
 *
 * Runs speculative multi-step shell, file, or GUI sequences inside an isolated
 * copy-on-write clone (Btrfs/ZFS on Linux, Windows ReFS/Dev Drive zero-copy
 * block cloning via `FSCTL_DUPLICATE_EXTENTS_TO_FILE` / `COPYFILE_CLONE`, or
 * transparent temp-copy fallback on NTFS/ext4/APFS) or headless KWin virtual
 * session before anything touches live state.
 */
export async function assessDryRunCommandSafety(
  command: string,
  targetDir: string,
  home = homedir(),
  options?: { privateDirs?: readonly string[]; windows?: boolean },
): Promise<{ safe: boolean; reason?: string }> {
  return assessDryRunCommandSafetyImpl(command, targetDir, home, options);
}

export class CausalDryRunner {
  private readonly deps: CausalDryRunnerDeps;
  private readonly worldModelAdapter: PredictiveWorldModelAdapter;
  private readonly trajectoryLog: ActionTrajectoryLogStore | null;
  private readonly recentTrajectories: ActionTrajectoryRecord[] = [];
  private bwrapSupportPromise: Promise<boolean> | null = null;

  constructor(deps: CausalDryRunnerDeps = {}) {
    this.deps = deps;
    this.worldModelAdapter = deps.worldModelAdapter ?? new DeterministicCoWWorldModelAdapter();
    this.trajectoryLog =
      deps.trajectoryLog ??
      (deps.trajectoryLogPath?.trim()
        ? new ActionTrajectoryLogStore({ filePath: deps.trajectoryLogPath.trim() })
        : null);
  }

  /** H3 Seam 1: Returns the active predictive world-model adapter (`DeterministicCoWWorldModelAdapter` by default). */
  getWorldModelAdapter(): PredictiveWorldModelAdapter {
    return this.worldModelAdapter;
  }

  /** H3 Seam 1: Returns recent secret-scrubbed transition trajectory records observed during dry-runs. */
  getRecentTrajectories(): readonly ActionTrajectoryRecord[] {
    return [...this.recentTrajectories];
  }

  private recordTrajectory(record: ActionTrajectoryRecord): void {
    this.recentTrajectories.push(record);
    if (this.recentTrajectories.length > 100) {
      this.recentTrajectories.splice(0, this.recentTrajectories.length - 100);
    }
  }

  private nowIso(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }

  private canUseBwrap(): Promise<boolean> {
    if (!this.bwrapSupportPromise) {
      const probe = this.deps.probeBwrap ?? defaultProbeBwrapIsolation;
      this.bwrapSupportPromise = probe().catch(() => false);
    }
    return this.bwrapSupportPromise;
  }

  /** Executes a multi-step shell pipeline in a disposable clone, computing diffs before discard. */
  async dryRunShellPipeline(request: ShellDryRunRequest): Promise<CausalDryRunResult> {
    const startedAt = this.nowIso();
    const resolvedTarget = await assertSafeTargetDir(request.targetDir, this.deps, true);
    const exec = this.deps.exec ?? defaultExec;
    const usingCustomRunShell = Boolean(this.deps.runShell);
    const bwrapOk = usingCustomRunShell ? false : await this.canUseBwrap();

    const isolatedOnly = request.isolatedOnly ?? true;
    if (isolatedOnly) {
      let unsafeReason: string | undefined;
      for (const step of request.steps) {
        const safety = await assessDryRunCommandSafety(
          step.command,
          resolvedTarget,
          this.deps.home ?? homedir(),
          { privateDirs: this.deps.privateDirs },
        );
        if (!safety.safe) {
          unsafeReason = safety.reason ?? "unsafe shell command";
          break;
        }
      }
      if (unsafeReason || (!usingCustomRunShell && !bwrapOk)) {
        const reason =
          unsafeReason ??
          "isolated bwrap sandbox unavailable on this host; refused live shell execution";
        const outcomes: DryRunStepOutcome[] = request.steps.map((step, index) => ({
          index,
          title: step.title,
          command: step.command,
          exitCode: null,
          output: `Dry-run simulated without live execution (${reason}).`,
          timedOut: false,
          ok: false,
        }));
        const postConditions = (request.postConditions ?? []).map((condition) => ({
          condition,
          passed: false,
          detail: `Skipped post-condition during non-executing dry-run (${reason}).`,
        }));
        return {
          kind: "shell",
          backend: "copy",
          targetDir: resolvedTarget,
          startedAt,
          finishedAt: this.nowIso(),
          ok: false,
          abortedReason: reason,
          steps: outcomes,
          postConditions,
          diffs: [],
          summary: `Dry-run (shell, non-executing): Failed closed — refused ${request.steps.length} step(s) in ${resolvedTarget} with zero host/network/external side effects (${reason}).`,
        };
      }
    }

    const shellRunner = this.deps.runShell ?? runCommand;
    const bwrapRunner = this.deps.runBwrap ?? defaultRunBwrapShell;
    const maxFiles = this.deps.maxFiles ?? DEFAULT_MAX_FILES;
    const maxFileBytes = this.deps.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    const platform = this.deps.platform ?? process.platform;
    const baseTmp = this.deps.tempRoot ?? tmpdir();
    const detected = await detectCowBackend(resolvedTarget, exec, { platform });
    // ReFS block cloning requires staging on the same volume as `resolvedTarget`.
    let tempBase: string;
    if (detected.backend === "refs") {
      const parentDir = dirname(resolvedTarget);
      const srcDrive = extractWindowsDriveLetter(resolvedTarget);
      const tmpDrive = extractWindowsDriveLetter(baseTmp);
      tempBase =
        srcDrive && tmpDrive && srcDrive !== tmpDrive
          ? await mkdtemp(join(parentDir, ".ai-chan-dryrun-")).catch(() =>
              mkdtemp(join(baseTmp, "ai-chan-dryrun-")),
            )
          : await mkdtemp(join(baseTmp, "ai-chan-dryrun-"));
    } else {
      tempBase = await mkdtemp(join(baseTmp, "ai-chan-dryrun-"));
    }
    const cloneDir = join(tempBase, "work");
    let usedBackend: CowBackend = "copy";
    let cowZfsSource: string | undefined;

    try {
      let cowCreated = false;
      if (
        detected.backend === "btrfs" ||
        detected.backend === "zfs" ||
        detected.backend === "refs"
      ) {
        const specs = buildCowCreateArgs(
          detected.backend,
          resolvedTarget,
          cloneDir,
          detected.source,
        );
        if (specs.length > 0) {
          try {
            for (const spec of specs) {
              await exec(spec.program, spec.args, { timeoutMs: 8000 });
            }
            const cloneInfo = await stat(cloneDir).catch(() => null);
            if (cloneInfo?.isDirectory()) {
              cowCreated = true;
              usedBackend = detected.backend;
              cowZfsSource = detected.source;
            }
          } catch {
            cowCreated = false;
          }
        }
      }
      if (!cowCreated) {
        usedBackend = "copy";
        await cp(resolvedTarget, cloneDir, { recursive: true, dereference: false });
      }

      const outcomes: DryRunStepOutcome[] = [];
      let abortedReason: string | undefined;
      for (let index = 0; index < request.steps.length; index += 1) {
        const step = request.steps[index];
        if (!step) continue;
        const timeoutMs = step.timeoutMs ?? request.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
        const result = usingCustomRunShell
          ? await shellRunner(step.command, { cwd: cloneDir, timeoutMs })
          : bwrapOk
            ? await bwrapRunner(buildDryRunBwrapArgs(cloneDir, resolvedTarget, step.command), {
                cwd: cloneDir,
                timeoutMs,
              })
            : await shellRunner(step.command, { cwd: cloneDir, timeoutMs });
        const ok = result.exitCode === 0 && !result.timedOut;
        outcomes.push({
          index,
          title: step.title,
          command: step.command,
          exitCode: result.exitCode,
          output: result.output,
          timedOut: result.timedOut,
          ok,
        });
        if (!ok && !step.allowFailure) {
          abortedReason = `Stopped at step ${index + 1} ("${step.title}").`;
          break;
        }
      }

      const postConditions = await evaluatePostConditions(
        request.postConditions ?? [],
        cloneDir,
        outcomes,
      );
      const diffs = await diffDirectories(resolvedTarget, cloneDir, { maxFiles, maxFileBytes });
      const stepsOk = outcomes.every((item, idx) => item.ok || request.steps[idx]?.allowFailure);
      const condsOk = postConditions.every((item) => item.passed);
      const ok = !abortedReason && stepsOk && condsOk;

      const finalResult: CausalDryRunResult = {
        kind: "shell",
        backend: usedBackend,
        targetDir: resolvedTarget,
        startedAt,
        finishedAt: this.nowIso(),
        ok,
        steps: outcomes,
        postConditions,
        diffs,
        summary: "",
        ...(abortedReason ? { abortedReason } : {}),
      };
      finalResult.summary = renderDryRunSummary(finalResult);
      const actionAst: ActionAstSummary = {
        kind: "shell",
        operation: request.steps.map((s) => s.command).join(" && "),
        target: resolvedTarget,
        argKeys: request.steps.map((s) => s.title),
        stepCount: request.steps.length,
      };
      const preState = {
        kind: "shell",
        targetDir: resolvedTarget,
        stepCount: request.steps.length,
        isolatedOnly,
      };
      const preA11yDigest = computePreA11yDigest(preState);
      const worldModelPrediction = await this.worldModelAdapter.predictTransition({
        preA11yDigest,
        actionAst,
        targetDir: resolvedTarget,
      });
      const trajectoryRecord = buildScrubbedTrajectoryRecord({
        preState,
        actionAst,
        postDelta: {
          ok,
          filesAdded: diffs.filter((d) => d.status === "added").length,
          filesModified: diffs.filter((d) => d.status === "modified").length,
          filesRemoved: diffs.filter((d) => d.status === "removed").length,
          affectedPaths: diffs.map((d) => d.path),
          postConditionsPassed: postConditions.filter((c) => c.passed).length,
          postConditionsTotal: postConditions.length,
          summary: finalResult.summary,
        },
        ...(worldModelPrediction
          ? { predictedOutcomeMatch: (worldModelPrediction.expectedSuccessProbability >= 0.5) === ok }
          : {}),
        now: this.deps.now,
      });
      finalResult.trajectoryRecord = trajectoryRecord;
      finalResult.worldModelPrediction = worldModelPrediction;
      this.recordTrajectory(trajectoryRecord);
      await this.worldModelAdapter.observeOutcome?.(trajectoryRecord);
      await this.trajectoryLog?.append(trajectoryRecord);
      return finalResult;
    } finally {
      if (usedBackend === "btrfs" || usedBackend === "zfs") {
        const cleanupSpecs = buildCowCleanupArgs(usedBackend, cloneDir, cowZfsSource);
        for (const spec of cleanupSpecs) {
          await exec(spec.program, spec.args, { timeoutMs: 5000 }).catch(() => undefined);
        }
      }
      await rm(tempBase, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Prepares a headless virtual KWin session against an isolated cloned profile directory
   * and evaluates GUI steps and post-conditions without touching live desktop windows.
   */
  async dryRunGuiSequence(request: GuiDryRunRequest): Promise<CausalDryRunResult> {
    const startedAt = this.nowIso();
    const resolvedProfile = request.profileDir
      ? await assertSafeTargetDir(request.profileDir, this.deps, true)
      : "";
    const tempBase = await mkdtemp(join(tmpdir(), "ai-chan-kwin-dry-"));
    const cloneProfileDir = join(tempBase, "profile");
    const waylandSocket = request.waylandSocket ?? `ai-chan-dry-${process.pid}`;
    const maxFiles = this.deps.maxFiles ?? DEFAULT_MAX_FILES;
    const maxFileBytes = this.deps.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;

    try {
      if (resolvedProfile) {
        await cp(resolvedProfile, cloneProfileDir, { recursive: true, dereference: false });
      } else {
        await mkdir(join(cloneProfileDir, "config"), { recursive: true });
        await mkdir(join(cloneProfileDir, "data"), { recursive: true });
      }

      const plan = buildHeadlessKwinDryRunPlan({
        appCommand: request.appCommand,
        cloneProfileDir,
        waylandSocket,
        width: request.width,
        height: request.height,
      });

      const outcomes: DryRunStepOutcome[] = [];
      let abortedReason: string | undefined;
      for (let index = 0; index < request.steps.length; index += 1) {
        const step = request.steps[index];
        if (!step) continue;
        const stepOut = this.deps.runGuiStep
          ? await this.deps.runGuiStep(step, { profileDir: cloneProfileDir, plan })
          : { ok: true, output: `Dry-run planned step "${step.action}" in headless KWin.` };
        outcomes.push({
          index,
          title: step.title,
          command: `${step.action}${step.target ? ` ${step.target}` : ""}`,
          exitCode: stepOut.ok ? 0 : 1,
          output: stepOut.output,
          timedOut: false,
          ok: stepOut.ok,
        });
        if (!stepOut.ok) {
          abortedReason = `Stopped at GUI step ${index + 1} ("${step.title}").`;
          break;
        }
      }

      const postConditions = await evaluatePostConditions(
        request.postConditions ?? [],
        cloneProfileDir,
        outcomes,
      );
      const diffs = resolvedProfile
        ? await diffDirectories(resolvedProfile, cloneProfileDir, { maxFiles, maxFileBytes })
        : [];
      const stepsOk = outcomes.every((item) => item.ok);
      const condsOk = postConditions.every((item) => item.passed);

      const finalResult: CausalDryRunResult = {
        kind: "gui",
        backend: "kwin-virtual",
        targetDir: resolvedProfile || cloneProfileDir,
        startedAt,
        finishedAt: this.nowIso(),
        ok: !abortedReason && stepsOk && condsOk,
        steps: outcomes,
        postConditions,
        diffs,
        summary: "",
        kwinPlan: plan,
        ...(abortedReason ? { abortedReason } : {}),
      };
      finalResult.summary = renderDryRunSummary(finalResult);
      const guiAst: ActionAstSummary = {
        kind: "gui",
        operation: request.steps.map((s) => `${s.action}:${s.target ?? ""}`).join(" -> "),
        target: request.appCommand[0] ?? "gui",
        argKeys: request.steps.map((s) => s.action),
        stepCount: request.steps.length,
      };
      const guiPreState = {
        kind: "gui",
        app: request.appCommand[0] ?? "gui",
        width: request.width ?? 1280,
        height: request.height ?? 720,
      };
      const guiPreDigest = computePreA11yDigest(guiPreState);
      const guiPrediction = await this.worldModelAdapter.predictTransition({
        preA11yDigest: guiPreDigest,
        actionAst: guiAst,
        targetDir: finalResult.targetDir,
      });
      const guiTrajectory = buildScrubbedTrajectoryRecord({
        preState: guiPreState,
        actionAst: guiAst,
        postDelta: {
          ok: finalResult.ok,
          filesAdded: diffs.filter((d) => d.status === "added").length,
          filesModified: diffs.filter((d) => d.status === "modified").length,
          filesRemoved: diffs.filter((d) => d.status === "removed").length,
          affectedPaths: diffs.map((d) => d.path),
          postConditionsPassed: postConditions.filter((c) => c.passed).length,
          postConditionsTotal: postConditions.length,
          summary: finalResult.summary,
        },
        ...(guiPrediction
          ? { predictedOutcomeMatch: (guiPrediction.expectedSuccessProbability >= 0.5) === finalResult.ok }
          : {}),
        now: this.deps.now,
      });
      finalResult.trajectoryRecord = guiTrajectory;
      finalResult.worldModelPrediction = guiPrediction;
      this.recordTrajectory(guiTrajectory);
      await this.worldModelAdapter.observeOutcome?.(guiTrajectory);
      await this.trajectoryLog?.append(guiTrajectory);
      return finalResult;
    } finally {
      await rm(tempBase, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** Computes a non-mutating write preview against disk state without creating or modifying files. */
  async dryRunWriteFilePreview(
    targetPath: string,
    content: string,
  ): Promise<{
    path: string;
    existed: boolean;
    added: number;
    removed: number;
    diff: string;
    summary: string;
  }> {
    return computeDryRunWritePreview(targetPath, content);
  }

  /** Simulates a single shell command inside an isolated CoW/temp clone without touching live files. */
  async dryRunSingleCommand(
    command: string,
    targetDir: string,
    title = "Simulated command",
    options: { isolatedOnly?: boolean } = {},
  ): Promise<CausalDryRunResult> {
    return this.dryRunShellPipeline({
      targetDir,
      steps: [{ title, command }],
      isolatedOnly: options.isolatedOnly ?? true,
    });
  }

  /**
   * Phase v5.3 Track 1: 2-Tier Counterfactual Simulator entry point on `CausalDryRunner`.
   *
   * LOCKED KILL-CRITERION INVARIANT:
   * - For local mutations (`shell`, `file`, `git`), ALWAYS executes Tier-1 deterministic CoW
   *   dry-run first and keeps Tier-1 authoritative; Tier-2 can NEVER downgrade a Tier-1 unsafe
   *   or destructive verdict to safe.
   * - For external/UI/DOM/MCP actions (`dom_action`, `a11y_action`, `mcp_tool`, `webmcp_tool`,
   *   `external_api`), augments with Tier-2 structured DOM/A11y/MCP side-effect prediction.
   */
  async evaluateTwoTierCounterfactual(input: {
    request: Tier2PredictionRequest;
    localShellRun?: ShellDryRunRequest;
    simulator?: TwoTierCounterfactualSimulator;
  }): Promise<{
    verdict: TwoTierCounterfactualVerdict;
    tier1DryRunResult: CausalDryRunResult | null;
  }> {
    const simulator =
      input.simulator ??
      (this.worldModelAdapter instanceof TwoTierCounterfactualSimulator
        ? this.worldModelAdapter
        : new TwoTierCounterfactualSimulator());

    let tier1DryRunResult: CausalDryRunResult | null = null;
    let tier1Verdict: Tier1CoWAuthorityVerdict | null = input.request.tier1Verdict ?? null;

    if (input.localShellRun) {
      tier1DryRunResult = await this.dryRunShellPipeline(input.localShellRun);
      tier1Verdict = buildTier1CoWVerdictFromDryRun(tier1DryRunResult);
    }

    const verdict = await simulator.evaluate({
      ...input.request,
      tier1Verdict,
    });
    return { verdict, tier1DryRunResult };
  }
}

/**
 * Phase v6.1 Counterfactual Dry-Run Enricher for 4-Row ActionPreview Confirmation Cards.
 */
export async function enrichActionPreviewWithCounterfactual(
  toolName: string,
  input: unknown,
  basePreview: ActionPreview,
  context?: Pick<PolicyContext, "workspace" | "home" | "privateDirs">,
): Promise<ActionPreview> {
  return enrichActionPreviewWithCounterfactualImpl(toolName, input, basePreview, context);
}

/**
 * Computes a deterministic SHA-256 content manifest over a bounded workspace directory
 * so CoW rollbacks can cryptographically prove byte-identical workspace restoration.
 */
export async function computeDirectoryTreeManifest(
  rootDir: string,
  options: { maxFiles?: number } = {},
): Promise<DirectoryTreeManifest> {
  return computeDirectoryTreeManifestImpl(rootDir, options);
}

/**
 * Creates a real local transactional CoW checkpoint before a mutating hybrid/GUI step.
 */
export async function createTransactionalCowCheckpoint(
  workspaceDir: string,
  options: {
    preferredBackend?: TransactionalCowBackend;
    tempRoot?: string;
    platform?: NodeJS.Platform;
    exec?: ExecFn;
  } = {},
): Promise<TransactionalCowCheckpoint> {
  return createTransactionalCowCheckpointImpl(workspaceDir, options);
}

/**
 * Atomically restores `checkpoint.workspaceDir` to its pre-action CoW snapshot state, removes
 * any files added during the diverged action, and verifies byte-identical SHA-256 tree parity.
 */
export async function rollbackTransactionalCowCheckpoint(
  checkpoint: TransactionalCowCheckpoint,
  options: { keepSnapshot?: boolean } = {},
): Promise<TransactionalCowRollbackReceipt> {
  return rollbackTransactionalCowCheckpointImpl(checkpoint, options);
}
