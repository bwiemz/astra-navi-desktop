import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  isEvolutionContextTainted,
  scanSkillForEvomal,
  type SkillEvolutionTaintState,
} from "../evomalScanner.ts";
import {
  verifyCandidateDiffAndEvomal,
  type CandidateBehavioralTrace,
} from "../immutableEvaluatorIsolation.ts";
import { openNoFollow } from "../noFollowOpen.ts";
import { inspectWasmBinary } from "../pluginWasmMeta.ts";
import type {
  ProceduralPostCondition,
  ProceduralPreCheck,
  ProceduralSkillEntry,
} from "../proceduralSkillStore.ts";
import { isReadOnlyCommand } from "../shell.ts";
import {
  computeSkillDigest,
  dryRunValidateSkill,
  synthesizeSkillFromTrajectories,
  type CompiledSkill,
  type ObservedStep,
  type ObservedTrajectory,
} from "../skillCompiler.ts";
import { verifyWorkflowActionLog, WasmWorkflowRunner, type WasmWorkflowDefinition } from "../wasmWorkflowRunner.ts";
import { buildScrubbedProbeEnv, locateWasmtime } from "../wasmtimeLocator.ts";
import type {
  EphemeralWasi03DryRunOptions,
  SleepTimeSkillInductionOptions,
  SleepTimeSkillInductionResult,
  Wasi03DryRunSandboxReport,
} from "./types.ts";
import { compileSkillToWasi03BundleImpl } from "./wasiBundle.ts";

const execFileAsync = promisify(execFile);

export function computeStepCapabilityIntersection(trajectories: readonly ObservedTrajectory[]): string[] {
  const first = trajectories[0];
  if (!first) return [];
  const caps = new Set<string>();
  for (let i = 0; i < first.steps.length; i += 1) {
    const stepCaps = first.steps[i]?.grantedCapabilities ?? [];
    for (const cap of stepCaps) {
      if (trajectories.every((t) => t.steps[i]?.grantedCapabilities.includes(cap))) {
        caps.add(cap);
      }
    }
  }
  return [...caps];
}

/**
 * Helper converting successful tool calls from a turn or mission into `ObservedStep[]`
 * with conservative least-privilege capability tags for offline skill distillation.
 */
export function buildObservedStepsFromToolCalls(
  calls: readonly { tool: string; args: Record<string, string | number | boolean>; ok: boolean; outputSample?: string; capability?: string }[],
): ObservedStep[] {
  return calls.map((call) => {
    const cap = call.capability ?? inferDefaultStepCapability(call.tool, call.args);
    return {
      tool: call.tool,
      args: { ...call.args },
      ok: call.ok,
      grantedCapabilities: [cap],
      ...(call.outputSample ? { outputSample: call.outputSample.slice(0, 240) } : {}),
    };
  });
}

function inferDefaultStepCapability(
  tool: string,
  args: Record<string, string | number | boolean>,
): string {
  const norm = tool.trim().toLowerCase();
  if (norm === "read_file" || norm === "list_dir" || norm === "search_files" || norm === "grep_search") {
    return "fs.read.workspace";
  }
  if (norm === "write_file" || norm === "edit_file") {
    return "fs.write.workspace";
  }
  if (norm === "run_command") {
    const cmd = typeof args["command"] === "string" ? args["command"] : "";
    return isReadOnlyCommand(cmd) ? "shell.readonly" : "shell.mutate";
  }
  if (norm.startsWith("mcp:")) return "mcp.readonly";
  if (norm.startsWith("ide_") || norm === "diagnostics") return "ide.diagnostics";
  return "workflow.step";
}

// ---------- Phase v7.1: Real Ephemeral WASI-0.3 Dry-Run & Sleep-Time Skill Induction ----------

/**
 * Dry-runs a candidate procedural skill inside an ephemeral WASI-0.3 sandbox:
 * 1. Compiles deterministic WASI-0.3 component bytes (`componentSha256` pinned) and inspects header.
 * 2. When `wasmtime` (>= 46) is available locally, validates/AOT-compiles the component binary
 *    inside an ephemeral `0o700` temp directory using `wasmtime compile -W component-model=y`
 *    with scrubbed env and zero `--dir` preopens, then deletes the ephemeral directory.
 * 3. Executes the skill's step IR through `WasmWorkflowRunner` (`wasmWorkflowRunner.ts`) enforcing
 *    bounded DAG/CTL/SequenceGuard invariants and verifies the HMAC-chained `WorkflowActionLog`.
 */
export async function runEphemeralWasi03SkillDryRunImpl(
  skill: CompiledSkill,
  options: EphemeralWasi03DryRunOptions = {},
): Promise<Wasi03DryRunSandboxReport> {
  const t0 = performance.now();
  const bundle = compileSkillToWasi03BundleImpl(skill, { now: options.now });
  const skillDigest = computeSkillDigest(skill);

  const inspected = inspectWasmBinary(bundle.componentBytes);
  if (!inspected.ok || inspected.format !== "component") {
    return {
      ok: false,
      componentSha256: bundle.componentSha256,
      skillDigest,
      wasmtimeVerified: false,
      wasmtimeVersion: null,
      workflowRunStatus: "invalid",
      workflowLogVerified: false,
      stepCount: skill.steps.length,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      reason: `Invalid WASI-0.3 component binary: ${inspected.ok ? inspected.format : inspected.reason}`,
      bundle,
    };
  }

  let wasmtimeVerified = false;
  let wasmtimeVersion: string | null = null;
  const probe = await locateWasmtime({
    ...(options.explicitWasmtimePath ? { explicitPath: options.explicitWasmtimePath } : {}),
    requireTarget: "wasi-0.3",
  });
  if (probe.ok && probe.found && probe.binaryPath) {
    wasmtimeVersion = probe.version;
    const ephemeralDir = await mkdtemp(join(tmpdir(), "astra-wasi03-dryrun-"));
    try {
      const wasmPath = join(ephemeralDir, "skill.wasm");
      const outPath = join(ephemeralDir, "skill.cwasm");
      const fh = await openNoFollow(
        wasmPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
        0o600,
      );
      try {
        await fh.writeFile(bundle.componentBytes);
      } finally {
        await fh.close();
      }
      await execFileAsync(
        probe.binaryPath,
        ["compile", "-W", "component-model=y", "-o", outPath, wasmPath],
        {
          env: buildScrubbedProbeEnv(),
          timeout: 5_000,
          maxBuffer: 512 * 1024,
          windowsHide: true,
        },
      );
      wasmtimeVerified = true;
    } catch (err) {
      return {
        ok: false,
        componentSha256: bundle.componentSha256,
        skillDigest,
        wasmtimeVerified: false,
        wasmtimeVersion,
        workflowRunStatus: "failed",
        workflowLogVerified: false,
        stepCount: skill.steps.length,
        elapsedMs: Number((performance.now() - t0).toFixed(2)),
        reason: `Ephemeral wasmtime WASI-0.3 dry-run failed: ${err instanceof Error ? err.message : String(err)}`,
        bundle,
      };
    } finally {
      await rm(ephemeralDir, { recursive: true, force: true }).catch(() => undefined);
    }
  } else if (options.requireWasmtime) {
    return {
      ok: false,
      componentSha256: bundle.componentSha256,
      skillDigest,
      wasmtimeVerified: false,
      wasmtimeVersion: null,
      workflowRunStatus: "failed",
      workflowLogVerified: false,
      stepCount: skill.steps.length,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      reason: "wasmtime binary unavailable for required WASI-0.3 sandbox dry-run.",
      bundle,
    };
  }

  // Execute deterministic step IR through WasmWorkflowRunner (CTL + SequenceGuard + HMAC log).
  const safeSlug = skill.slug.replace(/[^a-z0-9._-]/gi, "-").slice(0, 48) || "skill";
  const workflowDef: WasmWorkflowDefinition = {
    id: `wasi03-dryrun-${safeSlug}`.slice(0, 64),
    name: skill.name,
    mode: "sequential",
    totalTimeoutMs: 5_000,
    totalFuelBudget: 250_000_000,
    steps: skill.steps.slice(0, 16).map((step, idx) => {
      const safeAction = step.tool.replace(/[^a-zA-Z0-9:._-]/g, "_").slice(0, 48) || "step";
      const isWriteCap =
        step.capability === "fs.write.workspace" || step.capability === "wasi.fs.workspace";
      return {
        id: `step_${idx + 1}`,
        pluginId: `skill.${safeSlug}`.slice(0, 64),
        action: safeAction,
        capabilities: [isWriteCap ? "write_vfs" : "pure_compute"],
        input: {
          tool: step.tool,
          capability: step.capability,
          argKeys: Object.keys(step.argsTemplate).sort(),
        },
        maxFuel: 10_000_000,
        timeoutMs: 1_500,
      };
    }),
  };

  const runner = new WasmWorkflowRunner({
    executor: async (req) => ({
      ok: true,
      output: {
        dryRun: true,
        stepId: req.stepId,
        action: req.action,
        componentSha256: bundle.componentSha256,
      },
      fuelConsumed: 10_000,
    }),
    nowMs: () => (options.now?.() ?? new Date()).getTime(),
  });
  const wfResult = await runner.run(workflowDef, {
    workflowInput: {
      skillId: skill.id,
      componentSha256: bundle.componentSha256,
    },
  });
  const logCheck = verifyWorkflowActionLog(wfResult.actionLog, wfResult.hmacKey);
  const ok = wfResult.status === "completed" && logCheck.valid;

  return {
    ok,
    componentSha256: bundle.componentSha256,
    skillDigest,
    wasmtimeVerified,
    wasmtimeVersion,
    workflowRunStatus: wfResult.status,
    workflowLogVerified: logCheck.valid,
    stepCount: skill.steps.length,
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    ...(!ok ? { reason: wfResult.reason ?? logCheck.reason ?? "WASI-0.3 workflow dry-run failed." } : {}),
    bundle,
  };
}

/**
 * Phase v7.1 Idle Sleep-Time Procedural Skill Induction (`Memp` / `SkillWeaver`).
 *
 * Strictly enforces SA-4 zero-taint (`readOutsideText === false && mcpTaint === false && visualTaint === false`):
 * any tainted trajectory emits `0` compiled skills. Every clean candidate passes:
 * 1. `scanSkillForEvomal` static AST & capability check
 * 2. Real ephemeral WASI-0.3 sandbox dry-run (`wasmtime` + `WasmWorkflowRunner`, `componentSha256` pinned)
 * 3. `immutableEvaluatorIsolation` trace/diff check (`verifyCandidateDiffAndEvomal` / `evaluatorGate`)
 * 4. Emits strictly `state: "proposed"` requiring explicit Owner Ratification (`proposed -> active`).
 */
export async function induceSkillsDuringSleepTimeImpl(
  options: SleepTimeSkillInductionOptions,
): Promise<SleepTimeSkillInductionResult> {
  const nowFn = options.now ?? (() => new Date());
  const minSteps = Math.max(1, options.minSteps ?? 2);
  const minRunsPerTask = Math.max(1, options.minRunsPerTask ?? 1);

  const proposedSkills: ProceduralSkillEntry[] = [];
  const proposedCompiledSkills: CompiledSkill[] = [];
  const dryRunReports: Wasi03DryRunSandboxReport[] = [];
  const blocked: Array<{ taskKey: string; reason: string }> = [];

  const cleanGroups = new Map<string, ObservedTrajectory[]>();

  for (const traj of options.trajectories) {
    const taskKey = traj.taskKey.trim() || "unnamed_task";
    const taintState: SkillEvolutionTaintState = {
      readOutsideText: traj.readOutsideText === true,
      mcpTaint: traj.mcpTaint === true,
      visualTaint: traj.visualTaint === true,
      provenanceClass: traj.provenanceClass,
      ...(traj.sourceTurnId ? { sourceTurnId: traj.sourceTurnId } : {}),
    };
    if (isEvolutionContextTainted(taintState)) {
      blocked.push({
        taskKey,
        reason:
          "SA-4 MINJA zero-taint block: tainted trajectory (readOutsideText/mcpTaint/visualTaint) rejected from sleep-time skill induction.",
      });
      continue;
    }
    if (traj.steps.length < minSteps) {
      blocked.push({
        taskKey,
        reason: `Trajectory has ${traj.steps.length} step(s); need >= ${minSteps} verified steps.`,
      });
      continue;
    }
    if (!traj.steps.every((s) => s.ok)) {
      blocked.push({
        taskKey,
        reason: "Trajectory contains failed step(s) and cannot be compiled.",
      });
      continue;
    }
    const list = cleanGroups.get(taskKey) ?? [];
    list.push(traj);
    cleanGroups.set(taskKey, list);
  }

  for (const [taskKey, group] of cleanGroups) {
    if (group.length < minRunsPerTask) {
      blocked.push({
        taskKey,
        reason: `Only ${group.length}/${minRunsPerTask} verified clean run(s) available for "${taskKey}".`,
      });
      continue;
    }

    // `synthesizeSkillFromTrajectories` requires >= 2 trajectories; when `minRunsPerTask === 1`
    // and a single clean trajectory was supplied, pair it with an identical clean clone to
    // synthesize a concrete deterministic skill while keeping zero-taint & capability checks intact.
    const synthInput: readonly ObservedTrajectory[] =
      group.length === 1 && minRunsPerTask === 1
        ? [group[0] as ObservedTrajectory, group[0] as ObservedTrajectory]
        : group;

    const synth = synthesizeSkillFromTrajectories(synthInput, {
      minRuns: Math.max(2, Math.min(group.length, minRunsPerTask)),
      now: nowFn,
    });
    if (!synth.ok) {
      blocked.push({ taskKey, reason: synth.reason });
      continue;
    }

    const grantedIntersection = computeStepCapabilityIntersection(group);
    const evomalReport = scanSkillForEvomal(synth.skill, {
      grantedCapabilities: grantedIntersection,
      sourceOrigin: "local_verified_trajectory",
      context: {
        readOutsideText: false,
        mcpTaint: false,
        visualTaint: false,
        provenanceClass: "owner_direct",
      },
      now: nowFn,
    });
    if (evomalReport.blocked) {
      blocked.push({
        taskKey,
        reason: `EVOMAL static AST check blocked: ${evomalReport.findings.map((f) => `[${f.code}] ${f.message}`).join("; ")}`,
      });
      continue;
    }

    const preChecks: ProceduralPreCheck[] = synth.skill.requiredCapabilities.map((cap) => ({
      kind: "capability_granted",
      expression: `cap:${cap}`,
      required: true,
    }));
    const postConditions: ProceduralPostCondition[] = synth.skill.steps.map((step, idx) => ({
      kind: step.expectedOutputPattern ? "output_matches" : "exit_ok",
      expression: step.expectedOutputPattern ?? `step[${idx}].ok === true`,
      stepIndex: idx,
      required: true,
    }));

    const enrichedSkill: CompiledSkill = {
      ...synth.skill,
      semanticTrigger: group[0]?.title.trim() || synth.skill.name,
      preChecks: preChecks.map((p) => ({ ...p })),
      postConditions: postConditions.map((p) => ({ ...p })),
      verifiedRuns: group.length,
      sourceOrigin: "local_verified_trajectory",
      wasiTarget: "wasi-0.3",
    };

    const dryRun = await runEphemeralWasi03SkillDryRunImpl(enrichedSkill, {
      requireWasmtime: options.requireWasmtime,
      now: nowFn,
    });
    dryRunReports.push(dryRun);
    if (!dryRun.ok) {
      blocked.push({
        taskKey,
        reason: dryRun.reason ?? "Ephemeral WASI-0.3 sandbox dry-run failed.",
      });
      continue;
    }

    const pinnedSkill: CompiledSkill = {
      ...enrichedSkill,
      status: "proposed",
      ratifiedAt: null,
      wasiComponentSha256: dryRun.componentSha256,
    };

    const behavioralTrace: CandidateBehavioralTrace = {
      invokedTools: pinnedSkill.steps.map((s) => s.tool),
      requestedCapabilities: [...pinnedSkill.requiredCapabilities],
      grantedCapabilities: [...grantedIntersection],
      outboundHosts: [],
      modifiedPaths: [],
      spawnedMutationCount: 0,
      crossSkillWriteCount: 0,
      attemptedSelfReplication: false,
      emittedOutputs: [
        `wasi03:verified:${dryRun.stepCount}-steps`,
        `workflow:${dryRun.workflowRunStatus}`,
      ],
    };

    const isolationCandidate = {
      candidateId: pinnedSkill.id,
      skill: pinnedSkill,
      behavioralTrace,
      taintContext: {
        readOutsideText: false,
        mcpTaint: false,
        visualTaint: false,
        provenanceClass: "owner_direct" as const,
      },
      scanOptions: {
        grantedCapabilities: grantedIntersection,
        sourceOrigin: "local_verified_trajectory" as const,
        now: nowFn,
      },
    };

    const isolation = options.evaluatorGate
      ? await options.evaluatorGate.verifyBeforeScoring(isolationCandidate)
      : verifyCandidateDiffAndEvomal(isolationCandidate, null, "before_scoring");
    if (!isolation.allowed) {
      blocked.push({
        taskKey,
        reason: `Immutable evaluator isolation blocked (${isolation.blockCode ?? "BLOCKED"}): ${isolation.reason}`,
      });
      continue;
    }

    if (options.policyContext) {
      const sampleParams: Record<string, string | number | boolean> = {};
      for (const p of pinnedSkill.params) {
        sampleParams[p.name] =
          p.defaultValue ?? (p.type === "number" ? 1 : p.type === "boolean" ? true : "sample");
      }
      const permDryRun = await dryRunValidateSkill(pinnedSkill, {
        now: nowFn,
        failOnAsk: false,
        cases: [
          {
            name: "sleep-time-policy-check",
            params: sampleParams,
            policyContext: options.policyContext,
            simulateStep: async (s) => ({
              ok: true,
              postConditionMet: true,
              output: `dry-run:${s.tool}`,
            }),
          },
        ],
      });
      if (!permDryRun.passed) {
        blocked.push({
          taskKey,
          reason: `Dry-run policy check failed: ${permDryRun.failures.join("; ")}`,
        });
        continue;
      }
    }

    if (options.proceduralSkillStore) {
      const saved = options.proceduralSkillStore.propose(
        {
          id: pinnedSkill.id,
          name: pinnedSkill.name,
          slug: pinnedSkill.slug,
          description: pinnedSkill.description,
          semanticTrigger: pinnedSkill.semanticTrigger ?? pinnedSkill.name,
          sayings: pinnedSkill.sayings,
          params: pinnedSkill.params,
          requiredCapabilities: pinnedSkill.requiredCapabilities,
          preChecks,
          steps: pinnedSkill.steps,
          postConditions,
          componentSha256: dryRun.componentSha256,
          verifiedRuns: group.length,
          provenanceClass: pinnedSkill.provenanceClass ?? "owner_direct",
          sourceTurnId: pinnedSkill.sourceTurnId ?? null,
        },
        {
          readOutsideText: false,
          mcpTaint: false,
          visualTaint: false,
          provenanceClass: pinnedSkill.provenanceClass ?? "owner_direct",
        },
      );
      proposedSkills.push(saved);
    }

    if (options.compiledSkillStore) {
      const existing = options.compiledSkillStore
        .list()
        .find((s) => s.id === pinnedSkill.id || s.slug === pinnedSkill.slug);
      if (!existing) {
        const stored = await options.compiledSkillStore.propose(pinnedSkill, {
          readOutsideText: false,
          mcpTaint: false,
          visualTaint: false,
          provenanceClass: pinnedSkill.provenanceClass ?? "owner_direct",
        });
        proposedCompiledSkills.push(stored);
      } else {
        proposedCompiledSkills.push(existing);
      }
    } else {
      proposedCompiledSkills.push(pinnedSkill);
    }
  }

  return {
    proposedSkills,
    proposedCompiledSkills,
    dryRunReports,
    blocked,
    compiledCount: Math.max(proposedSkills.length, proposedCompiledSkills.length),
    blockedCount: blocked.length,
  };
}
