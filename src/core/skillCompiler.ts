import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { lazySchema } from "../shared/lazySchema.ts";
import { writeFileDurably } from "./durableFile.ts";
import type { Embedder } from "./embedder.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import {
  detectMemoryPoisoning,
  MemoryContractError,
  PROVENANCE_CLASSES,
  type ProvenanceClass,
} from "./memory.ts";
import { toolVerdict, type PolicyContext, type Verdict } from "./permissions.ts";
import { withoutSecrets } from "./secrets.ts";
import { compileSafeRegex, testSafeRegexSync } from "./safeRegex.ts";
import { SealedDocument } from "./sealedFile.ts";
import { diffWorkflows, type WorkflowDiffResult } from "./textDiff.ts";
import { hasUnseen } from "./unseen.ts";

/**
 * Compiled Reusable Skill Synthesis (Tier 10 §5.2) + Phase 2 Deterministic Memory Contracts
 * & Agent S4 Dry-Run Macro Validation.
 *
 * Distills recurring verified multi-step workflows into parameterized, capability-bounded
 * local skill definitions:
 * - Blocks synthesis, proposal, recalibration, and promotion whenever a turn is
 *   `readOutsideText`-tainted (unless explicit owner confirmation).
 * - Screens all macro literals and sayings against MemoryGraft / sleeper-poisoning payloads.
 * - Requires dry-run harness validation (`dryRunValidateSkill` / `promoteValidated` /
 *   `evolveMacro`) with digest pinning before promoting evolved/compiled desktop macros.
 */

export const SkillParamSchema = lazySchema(() => z.object({
  name: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/),
  type: z.enum(["string", "number", "boolean"]),
  description: z.string().min(1).max(200),
  required: z.boolean(),
  pattern: z.string().max(200).optional(),
  defaultValue: z.union([z.string(), z.number(), z.boolean()]).optional(),
}));
export type SkillParam = z.infer<typeof SkillParamSchema>;

export const SkillStepSchema = lazySchema(() => z.object({
  tool: z.string().min(1).max(80),
  argsTemplate: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  expectedOutputPattern: z.string().max(240).optional(),
  capability: z.string().min(1).max(80),
}));
export type SkillStep = z.infer<typeof SkillStepSchema>;

export const CompiledSkillStatusSchema = lazySchema(() => z.enum([
  "proposed",
  "active",
  "needs_recalibration",
  "revoked",
]));
export type CompiledSkillStatus = z.infer<typeof CompiledSkillStatusSchema>;

export const DryRunStepOutcomeSchema = lazySchema(() => z.object({
  caseName: z.string().min(1).max(120),
  stepIndex: z.number().int().min(0),
  tool: z.string(),
  capability: z.string(),
  passed: z.boolean(),
  permissionDecision: z.enum(["allow", "ask", "blocked"]),
  postConditionMatched: z.boolean(),
  outputSample: z.string().max(400).optional(),
  error: z.string().max(300).optional(),
}));
export type DryRunStepOutcome = z.infer<typeof DryRunStepOutcomeSchema>;

export const DryRunValidationReportSchema = lazySchema(() => z.object({
  passed: z.boolean(),
  validatedAt: z.string(),
  skillDigest: z.string(),
  casesRun: z.number().int().min(0),
  casesPassed: z.number().int().min(0),
  stepOutcomes: z.array(DryRunStepOutcomeSchema),
  failures: z.array(z.string()),
}));
export type DryRunValidationReport = z.infer<typeof DryRunValidationReportSchema>;

export const SkillRevisionSchema = lazySchema(() => z.object({
  version: z.number().int().min(1),
  createdAt: z.string(),
  digest: z.string(),
  reason: z.string().min(1).max(240),
  steps: z.array(SkillStepSchema).min(1),
  requiredCapabilities: z.array(z.string()),
  preChecks: z.array(z.record(z.string(), z.unknown())).optional(),
}));
export type SkillRevision = z.infer<typeof SkillRevisionSchema>;

export const CompiledSkillSchema = lazySchema(() => z.object({
  id: z.string().min(1).max(120),
  name: z.string().min(1).max(120),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/),
  description: z.string().min(1).max(400),
  params: z.array(SkillParamSchema).max(24),
  steps: z.array(SkillStepSchema).min(1).max(30),
  requiredCapabilities: z.array(z.string().min(1).max(80)).max(30),
  status: CompiledSkillStatusSchema,
  verifiedRuns: z.number().int().min(0),
  createdAt: z.string(),
  updatedAt: z.string(),
  ratifiedAt: z.string().nullable(),
  driftReason: z.string().nullable(),
  sayings: z.array(z.string().min(1).max(200)).max(16),
  semanticTrigger: z.string().min(1).max(320).optional(),
  embedding: z.array(z.number()).optional(),
  provenanceClass: z.enum(PROVENANCE_CLASSES).optional(),
  sourceTurnId: z.string().max(120).nullable().optional(),
  dryRunValidation: DryRunValidationReportSchema.nullable().optional(),
  version: z.number().int().min(1).optional(),
  preChecks: z.array(z.record(z.string(), z.unknown())).optional(),
  postConditions: z.array(z.record(z.string(), z.unknown())).optional(),
  revisions: z.array(SkillRevisionSchema).optional(),
  successCount: z.number().int().min(0).optional(),
  failCount: z.number().int().min(0).optional(),
  digestCounters: z
    .record(
      z.string(),
      z.object({
        successCount: z.number().int().min(0),
        failCount: z.number().int().min(0),
      }),
    )
    .optional(),
  wasiTarget: z.enum(["wasi-0.2", "wasi-0.3"]).optional(),
  wasiComponentSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  generation: z.number().int().min(1).optional(),
  sourceOrigin: z
    .enum(["local_verified_trajectory", "external_import", "web_scraped", "third_party_raw"])
    .optional(),
  signatureEnvelope: z
    .object({
      algorithm: z.literal("ed25519"),
      keyId: z.string().min(1).max(120),
      publicKeyFingerprintSha256: z.string().regex(/^[a-f0-9]{64}$/),
      skillId: z.string().min(1).max(120),
      version: z.number().int().min(1),
      generation: z.number().int().min(1),
      skillDigest: z.string().regex(/^[a-f0-9]{64}$/),
      wasiTarget: z.literal("wasi-0.3"),
      wasiComponentSha256: z.string().regex(/^[a-f0-9]{64}$/),
      canaryDigest: z.string().regex(/^[a-f0-9]{64}$/),
      signedAt: z.string().min(1),
      signatureBase64: z.string().min(16).max(512),
    })
    .optional(),
}));
export type CompiledSkill = z.infer<typeof CompiledSkillSchema>;

const StoreFileSchema = lazySchema(() => z.object({
  version: z.literal(1),
  skills: z.array(CompiledSkillSchema),
}));

export interface ObservedStep {
  tool: string;
  args: Record<string, string | number | boolean>;
  ok: boolean;
  grantedCapabilities: readonly string[];
  outputSample?: string;
}

export interface ObservedTrajectory {
  taskKey: string;
  title: string;
  steps: readonly ObservedStep[];
  at: string;
  /** True when external untrusted text was observed during this trajectory. */
  readOutsideText?: boolean;
  /** True when MCP tool results tainted this trajectory (SA-4 MINJA block). */
  mcpTaint?: boolean;
  /** True when visual episodic / untrusted screen pixels tainted this trajectory (SA-4 hard ban). */
  visualTaint?: boolean;
  /** Explicit human owner confirmation overriding a readOutsideText taint latch. */
  ownerConfirmed?: boolean;
  /** Out-of-band provenance class attached to the trajectory. */
  provenanceClass?: ProvenanceClass;
  /** Originating conversation turn ID. */
  sourceTurnId?: string;
}

export interface SkillWriteContext {
  readOutsideText?: boolean;
  mcpTaint?: boolean;
  visualTaint?: boolean;
  ownerConfirmed?: boolean;
  provenanceClass?: ProvenanceClass;
  sourceTurnId?: string;
}

export type SynthesisOutcome = { ok: true; skill: CompiledSkill } | { ok: false; reason: string };

export interface RenderedSkillStep {
  index: number;
  tool: string;
  args: Record<string, string | number | boolean>;
  capability: string;
  expectedOutputPattern?: string;
}

export interface StepPermissionCheck {
  stepIndex: number;
  tool: string;
  capability: string;
  verdict: Verdict | null;
  error?: string;
}

export interface SkillPermissionReport {
  steps: RenderedSkillStep[];
  verdicts: StepPermissionCheck[];
  requiresApproval: boolean;
  blocked: boolean;
}

export interface RouterSkillDescriptor {
  toolName: string;
  skillId: string;
  name: string;
  description: string;
  sayings: string[];
  embeddings?: Float32Array[];
}

export interface DryRunCase {
  name: string;
  params: Readonly<Record<string, string | number | boolean>>;
  policyContext: PolicyContext;
  simulateStep: (
    step: RenderedSkillStep,
  ) => Promise<{ ok: boolean; output?: string; postConditionMet?: boolean; error?: string }>;
}

export interface DryRunHarness {
  cases: readonly DryRunCase[];
  now?: () => Date;
  /** Defaults to true: a macro that triggers `ask` prompts on its own validation fixture cannot promote. */
  failOnAsk?: boolean;
}

function toSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || "compiled-skill";
}

function containsSecret(text: string): boolean {
  return withoutSecrets(text) !== text;
}

function valueType(value: string | number | boolean): "string" | "number" | "boolean" {
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  return "string";
}

function validateSafeLiteral(label: string, value: string | number | boolean): string | null {
  if (typeof value !== "string") return null;
  if (hasUnseen(value)) return `${label} contains hidden or control characters.`;
  if (containsSecret(value)) return `${label} contains secret-like credentials.`;
  const poison = detectMemoryPoisoning(value);
  if (poison.poisoned) {
    return `${label} failed memory-safety screening (${poison.category}): ${poison.reasons[0] ?? "blocked"}`;
  }
  return null;
}

function assertUntaintedSkillWrite(
  context: SkillWriteContext | undefined,
  skillProvenance?: ProvenanceClass,
): void {
  if (context?.visualTaint === true) {
    throw new MemoryContractError(
      "TAINTED_WRITE_BLOCKED",
      "SA-4 MINJA hard-ban: visualTaint records can never enter compiled-skill synthesis or promotion.",
    );
  }
  if (context?.mcpTaint === true && context.ownerConfirmed !== true) {
    throw new MemoryContractError(
      "TAINTED_WRITE_BLOCKED",
      "Compiled-skill write blocked: turn is mcpTaint-tainted without explicit owner confirmation.",
    );
  }
  if (context?.readOutsideText === true && context.ownerConfirmed !== true) {
    throw new MemoryContractError(
      "TAINTED_WRITE_BLOCKED",
      "Compiled-skill write blocked: turn is readOutsideText-tainted without explicit owner confirmation.",
    );
  }
  const effective = context?.provenanceClass ?? skillProvenance;
  if (effective === "outside_tainted" && context?.ownerConfirmed !== true) {
    throw new MemoryContractError(
      "TAINTED_WRITE_BLOCKED",
      "Blocked compiled-skill write with outside_tainted provenance without explicit owner confirmation.",
    );
  }
}

function assertSkillContentsClean(
  skill: Pick<CompiledSkill, "name" | "description" | "sayings" | "steps">,
): void {
  const texts = [skill.name, skill.description, ...skill.sayings];
  for (const text of texts) {
    const poison = detectMemoryPoisoning(text);
    if (poison.poisoned) {
      throw new MemoryContractError(
        "POISON_PAYLOAD_BLOCKED",
        `Compiled skill rejected (${poison.category}): ${poison.reasons[0] ?? "poisoned metadata"}`,
      );
    }
  }
  for (const [idx, step] of skill.steps.entries()) {
    for (const [key, val] of Object.entries(step.argsTemplate)) {
      const err = validateSafeLiteral(`Step ${idx + 1} arg "${key}"`, val);
      if (err) {
        throw new MemoryContractError("POISON_PAYLOAD_BLOCKED", err);
      }
    }
  }
}

/**
 * Computes a canonical SHA-256 digest over a compiled skill's parameters, steps, and
 * required capabilities so any post-validation mutation invalidates prior dry-run results.
 */
export function computeSkillDigest(
  skill: Pick<CompiledSkill, "params" | "steps" | "requiredCapabilities">,
): string {
  const canonical = {
    params: skill.params.map((p) => ({
      name: p.name,
      type: p.type,
      required: p.required,
      pattern: p.pattern ?? null,
      defaultValue: p.defaultValue ?? null,
    })),
    steps: skill.steps.map((s) => ({
      tool: s.tool,
      capability: s.capability,
      expectedOutputPattern: s.expectedOutputPattern ?? null,
      argsTemplate: Object.keys(s.argsTemplate)
        .sort((a, b) => a.localeCompare(b))
        .map((k) => [k, s.argsTemplate[k]]),
    })),
    requiredCapabilities: [...skill.requiredCapabilities].sort((a, b) => a.localeCompare(b)),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/**
 * Compiles verified recurring trajectories into a `proposed` parameterized `CompiledSkill`.
 * Rejects tainted trajectories (`readOutsideText` without `ownerConfirmed`), secrets,
 * invisible characters, MemoryGraft/sleeper-poison payloads, mismatched step sequences,
 * or capability escalation beyond the intersection of capabilities granted across training runs.
 */
export function synthesizeSkillFromTrajectories(
  trajectories: readonly ObservedTrajectory[],
  options: { minRuns?: number; stepCapabilities?: readonly string[]; now?: () => Date } = {},
): SynthesisOutcome {
  const minRuns = Math.max(2, options.minRuns ?? 3);
  if (trajectories.length < minRuns) {
    return {
      ok: false,
      reason: `Need at least ${minRuns} verified runs to synthesize a skill (got ${trajectories.length}).`,
    };
  }
  const first = trajectories[0];
  if (!first || first.steps.length === 0) {
    return { ok: false, reason: "Trajectories must contain at least one tool step." };
  }
  const titleError =
    validateSafeLiteral("Task key", first.taskKey) ?? validateSafeLiteral("Title", first.title);
  if (titleError) return { ok: false, reason: titleError };

  const stepCount = first.steps.length;
  const expectedTools = first.steps.map((s) => s.tool);

  for (let runIdx = 0; runIdx < trajectories.length; runIdx += 1) {
    const traj = trajectories[runIdx];
    if (!traj) continue;
    if (traj.visualTaint === true) {
      return {
        ok: false,
        reason: `SA-4 MINJA hard-ban: trajectory ${runIdx + 1} is visualTaint-tainted and cannot compile into a skill.`,
      };
    }
    if (
      (traj.readOutsideText === true ||
        traj.mcpTaint === true ||
        traj.provenanceClass === "outside_tainted") &&
      traj.ownerConfirmed !== true
    ) {
      const taintLabel = traj.readOutsideText
        ? "readOutsideText-tainted"
        : traj.mcpTaint
          ? "mcpTaint-tainted"
          : "outside_tainted";
      return {
        ok: false,
        reason: `Blocked: trajectory ${runIdx + 1} is ${taintLabel} without explicit owner confirmation.`,
      };
    }
    const runTextErr =
      validateSafeLiteral("Task key", traj.taskKey) ?? validateSafeLiteral("Title", traj.title);
    if (runTextErr) return { ok: false, reason: runTextErr };
    if (traj.steps.length !== stepCount) {
      return { ok: false, reason: "Trajectories do not share an identical step count." };
    }
    for (let stepIdx = 0; stepIdx < stepCount; stepIdx += 1) {
      const step = traj.steps[stepIdx];
      if (!step) {
        return { ok: false, reason: `Missing step ${stepIdx} in trajectory ${runIdx}.` };
      }
      if (!step.ok) {
        return {
          ok: false,
          reason: `Trajectory step ${stepIdx + 1} (${step.tool}) was not successful.`,
        };
      }
      if (step.tool !== expectedTools[stepIdx]) {
        return {
          ok: false,
          reason: `Tool sequence mismatch at step ${stepIdx + 1}: expected ${expectedTools[stepIdx]}, saw ${step.tool}.`,
        };
      }
      for (const [k, v] of Object.entries(step.args)) {
        if (typeof v === "string") {
          if (hasUnseen(v)) {
            return {
              ok: false,
              reason: `Argument "${k}" on step ${stepIdx + 1} contains hidden characters.`,
            };
          }
          const poison = detectMemoryPoisoning(v);
          if (poison.poisoned) {
            return {
              ok: false,
              reason: `Argument "${k}" on step ${stepIdx + 1} rejected (${poison.category}): ${poison.reasons[0] ?? "unsafe"}`,
            };
          }
        }
      }
    }
  }

  const params: SkillParam[] = [];
  const usedParamNames = new Set<string>();
  const compiledSteps: SkillStep[] = [];
  const capabilitySet = new Set<string>();

  const nextParamName = (baseKey: string): string => {
    const cleanBase = baseKey.replace(/[^a-zA-Z0-9_]/g, "_") || "param";
    const safeStart = /^[a-zA-Z_]/.test(cleanBase) ? cleanBase : `p_${cleanBase}`;
    if (!usedParamNames.has(safeStart)) {
      usedParamNames.add(safeStart);
      return safeStart;
    }
    let counter = 2;
    while (usedParamNames.has(`${safeStart}_${counter}`)) counter += 1;
    const candidate = `${safeStart}_${counter}`;
    usedParamNames.add(candidate);
    return candidate;
  };

  for (let stepIdx = 0; stepIdx < stepCount; stepIdx += 1) {
    const stepsAtIndex = trajectories.map((traj) => traj.steps[stepIdx] as ObservedStep);
    const firstStep = stepsAtIndex[0];
    if (!firstStep) {
      return { ok: false, reason: `Missing step ${stepIdx + 1}.` };
    }
    // Intersection of grantedCapabilities across every training run for this step.
    const capIntersection = [...firstStep.grantedCapabilities].filter((cap) =>
      stepsAtIndex.every((s) => s.grantedCapabilities.includes(cap)),
    );
    if (capIntersection.length === 0) {
      return {
        ok: false,
        reason: `Step ${stepIdx + 1} (${firstStep.tool}) has no common granted capability across runs.`,
      };
    }
    const requestedCap = options.stepCapabilities?.[stepIdx];
    const chosenCap = requestedCap ?? capIntersection[0];
    if (!chosenCap || !capIntersection.includes(chosenCap)) {
      return {
        ok: false,
        reason: `Capability "${chosenCap ?? "unknown"}" exceeds the permissions granted across training runs.`,
      };
    }
    capabilitySet.add(chosenCap);

    const allArgKeys = [...new Set(stepsAtIndex.flatMap((s) => Object.keys(s.args)))].sort((a, b) =>
      a.localeCompare(b),
    );
    for (const step of stepsAtIndex) {
      if (Object.keys(step.args).length !== allArgKeys.length) {
        return {
          ok: false,
          reason: `Step ${stepIdx + 1} argument keys differ across runs.`,
        };
      }
    }

    const argsTemplate: Record<string, string | number | boolean> = {};
    for (const key of allArgKeys) {
      const values = stepsAtIndex.map((s) => s.args[key] as string | number | boolean);
      const firstVal = values[0] as string | number | boolean;
      const allIdentical = values.every((v) => v === firstVal);
      if (allIdentical) {
        const literalErr = validateSafeLiteral(`Step ${stepIdx + 1} arg "${key}"`, firstVal);
        if (literalErr) return { ok: false, reason: literalErr };
        argsTemplate[key] = firstVal;
      } else {
        const firstType = valueType(firstVal);
        const uniformType = values.every((v) => valueType(v) === firstType) ? firstType : "string";
        const paramName = nextParamName(key);
        params.push({
          name: paramName,
          type: uniformType,
          description: `Parameter "${key}" for ${firstStep.tool} (step ${stepIdx + 1})`,
          required: true,
        });
        argsTemplate[key] = `{{${paramName}}}`;
      }
    }

    compiledSteps.push({
      tool: firstStep.tool,
      argsTemplate,
      capability: chosenCap,
    });
  }

  const slug = toSlug(first.taskKey || first.title);
  const hash8 = createHash("sha256")
    .update(`${slug}:${expectedTools.join(">")}:${params.map((p) => p.name).join(",")}`)
    .digest("hex")
    .slice(0, 8);
  const nowIso = (options.now?.() ?? new Date()).toISOString();
  const sayings = [...new Set(trajectories.map((t) => t.title.trim()).filter(Boolean))].slice(0, 8);
  const allOwnerDirect = trajectories.every(
    (t) => t.provenanceClass === "owner_direct" || t.ownerConfirmed === true,
  );
  const provenanceClass: ProvenanceClass = allOwnerDirect ? "owner_direct" : "agent_inferred";
  const lastTurnId = [...trajectories].reverse().find((t) => t.sourceTurnId)?.sourceTurnId ?? null;

  const requiredCapabilities = [...capabilitySet].sort((a, b) => a.localeCompare(b));
  const initialSkillCore = {
    params,
    steps: compiledSteps,
    requiredCapabilities,
  };
  const initialDigest = computeSkillDigest(initialSkillCore);

  return {
    ok: true,
    skill: {
      id: `sk-${slug.slice(0, 32)}-${hash8}`,
      name: first.title.trim().slice(0, 120),
      slug,
      description: `Compiled workflow for ${first.title.trim()} (${compiledSteps.length} steps).`,
      params,
      steps: compiledSteps,
      requiredCapabilities,
      status: "proposed",
      verifiedRuns: trajectories.length,
      createdAt: nowIso,
      updatedAt: nowIso,
      ratifiedAt: null,
      driftReason: null,
      sayings: sayings.length > 0 ? sayings : [first.title.trim()],
      provenanceClass,
      sourceTurnId: lastTurnId,
      dryRunValidation: null,
      version: 1,
      revisions: [
        {
          version: 1,
          createdAt: nowIso,
          digest: initialDigest,
          reason: "Initial synthesis from verified trajectories.",
          steps: structuredClone(compiledSteps),
          requiredCapabilities: [...requiredCapabilities],
        },
      ],
    },
  };
}

/** Validates and renders concrete tool steps from a `CompiledSkill` and runtime parameters. */
export function renderSkillSteps(
  skill: CompiledSkill,
  inputParams: Readonly<Record<string, string | number | boolean>>,
): RenderedSkillStep[] {
  const bound = new Map<string, string | number | boolean>();
  for (const param of skill.params) {
    const raw = inputParams[param.name] ?? param.defaultValue;
    if (raw === undefined) {
      if (param.required) {
        throw new Error(
          `Compiled skill "${skill.slug}" missing required parameter "${param.name}".`,
        );
      }
      continue;
    }
    if (typeof raw === "number" && !Number.isFinite(raw)) {
      throw new Error(`Parameter "${param.name}" must be a finite number.`);
    }
    if (valueType(raw) !== param.type) {
      throw new Error(`Parameter "${param.name}" expected ${param.type}, received ${typeof raw}.`);
    }
    if (typeof raw === "string") {
      if (hasUnseen(raw)) {
        throw new Error(`Parameter "${param.name}" contains forbidden invisible characters.`);
      }
      if (
        param.pattern &&
        !testSafeRegexSync(compileSafeRegex(param.pattern, `parameter "${param.name}"`), raw)
      ) {
        throw new Error(`Parameter "${param.name}" failed format validation.`);
      }
    }
    bound.set(param.name, raw);
  }

  return skill.steps.map((step, index) => {
    const resolvedArgs: Record<string, string | number | boolean> = {};
    for (const [key, tpl] of Object.entries(step.argsTemplate)) {
      if (typeof tpl !== "string") {
        resolvedArgs[key] = tpl;
        continue;
      }
      const exactMatch = /^\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}$/.exec(tpl);
      if (exactMatch?.[1]) {
        const val = bound.get(exactMatch[1]);
        if (val === undefined) {
          throw new Error(`Unbound parameter "${exactMatch[1]}" on step ${index + 1}.`);
        }
        resolvedArgs[key] = val;
        continue;
      }
      resolvedArgs[key] = tpl.replace(/\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}/g, (_m, name: string) => {
        const val = bound.get(name);
        if (val === undefined) {
          throw new Error(`Unbound parameter "${name}" on step ${index + 1}.`);
        }
        return String(val);
      });
    }
    return {
      index,
      tool: step.tool,
      args: resolvedArgs,
      capability: step.capability,
      ...(step.expectedOutputPattern ? { expectedOutputPattern: step.expectedOutputPattern } : {}),
    };
  });
}

/**
 * Agent S4 dry-run harness validator for evolved/compiled desktop macros.
 * Executes every dry-run test case through parameter rendering, `permissions.ts` (`toolVerdict`),
 * capability bounds, and simulated post-condition verification, binding the result to the
 * canonical SHA-256 `skillDigest`.
 */
export async function dryRunValidateSkill(
  skill: CompiledSkill,
  harness: DryRunHarness,
): Promise<DryRunValidationReport> {
  const validatedAt = (harness.now?.() ?? new Date()).toISOString();
  const skillDigest = computeSkillDigest(skill);
  const failures: string[] = [];
  const stepOutcomes: DryRunStepOutcome[] = [];

  if (skill.provenanceClass === "outside_tainted") {
    failures.push("Cannot validate an outside_tainted skill for promotion.");
  }
  try {
    assertSkillContentsClean(skill);
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }
  if (harness.cases.length === 0) {
    failures.push("Dry-run harness must provide at least one validation case.");
  }

  let casesPassed = 0;
  const failOnAsk = harness.failOnAsk !== false;

  for (const testCase of harness.cases) {
    let casePassed = failures.length === 0;
    if (testCase.policyContext.readOutsideText === true) {
      failures.push(
        `Case "${testCase.name}": dry-run validation cannot run under readOutsideText-tainted context.`,
      );
      continue;
    }

    let rendered: RenderedSkillStep[];
    try {
      rendered = renderSkillSteps(skill, testCase.params);
    } catch (error) {
      failures.push(
        `Case "${testCase.name}": parameter rendering failed — ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }

    for (const step of rendered) {
      if (!skill.requiredCapabilities.includes(step.capability)) {
        const msg = `Case "${testCase.name}" step ${step.index + 1}: undeclared capability "${step.capability}".`;
        failures.push(msg);
        stepOutcomes.push({
          caseName: testCase.name,
          stepIndex: step.index,
          tool: step.tool,
          capability: step.capability,
          passed: false,
          permissionDecision: "blocked",
          postConditionMatched: false,
          error: msg,
        });
        casePassed = false;
        continue;
      }

      let permissionDecision: "allow" | "ask" | "blocked";
      let permError: string | undefined;
      try {
        const verdict = await toolVerdict(step.tool, step.args, testCase.policyContext);
        permissionDecision = verdict.decision;
        if (verdict.decision === "ask" && failOnAsk) {
          permError = `Step ${step.index + 1} (${step.tool}) requires interactive approval (${verdict.reason ?? "policy ask"}).`;
        }
      } catch (error) {
        permissionDecision = "blocked";
        permError = error instanceof Error ? error.message : String(error);
      }

      if (permissionDecision === "blocked" || permError) {
        const msg = `Case "${testCase.name}" step ${step.index + 1}: ${permError ?? "blocked by permissions"}`;
        failures.push(msg);
        stepOutcomes.push({
          caseName: testCase.name,
          stepIndex: step.index,
          tool: step.tool,
          capability: step.capability,
          passed: false,
          permissionDecision,
          postConditionMatched: false,
          error: msg.slice(0, 300),
        });
        casePassed = false;
        continue;
      }

      try {
        const sim = await testCase.simulateStep(step);
        const output = sim.output ?? "";
        const patternOk = step.expectedOutputPattern
          ? compileSafeRegex(
              step.expectedOutputPattern,
              `step ${step.index + 1} expectedOutputPattern`,
            ).test(output)
          : true;
        const postOk = sim.ok && sim.postConditionMet !== false && patternOk;
        const errMsg = !sim.ok
          ? (sim.error ?? "Simulated step execution failed.")
          : sim.postConditionMet === false
            ? (sim.error ?? "Simulated post-condition returned false.")
            : !patternOk
              ? `Output did not match expectedOutputPattern /${step.expectedOutputPattern}/.`
              : undefined;

        if (!postOk) {
          failures.push(`Case "${testCase.name}" step ${step.index + 1}: ${errMsg ?? "failed"}`);
          casePassed = false;
        }
        stepOutcomes.push({
          caseName: testCase.name,
          stepIndex: step.index,
          tool: step.tool,
          capability: step.capability,
          passed: postOk,
          permissionDecision,
          postConditionMatched: postOk,
          ...(output ? { outputSample: output.slice(0, 400) } : {}),
          ...(errMsg ? { error: errMsg.slice(0, 300) } : {}),
        });
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        failures.push(
          `Case "${testCase.name}" step ${step.index + 1}: simulator threw — ${errMsg}`,
        );
        stepOutcomes.push({
          caseName: testCase.name,
          stepIndex: step.index,
          tool: step.tool,
          capability: step.capability,
          passed: false,
          permissionDecision,
          postConditionMatched: false,
          error: errMsg.slice(0, 300),
        });
        casePassed = false;
      }
    }

    if (casePassed) casesPassed += 1;
  }

  return {
    passed:
      failures.length === 0 && harness.cases.length > 0 && casesPassed === harness.cases.length,
    validatedAt,
    skillDigest,
    casesRun: harness.cases.length,
    casesPassed,
    stepOutcomes,
    failures,
  };
}

export class CompiledSkillStore {
  private readonly filePath: string;
  /** With an `EncryptedStore` the skills are kept sealed, as `compiled-skills.enc`. */
  private readonly sealed: SealedDocument | null;
  private readonly now: () => Date;
  private skills: CompiledSkill[] = [];
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    filePath: string,
    options: { now?: () => Date; encryptedStore?: EncryptedStore } = {},
  ) {
    this.filePath = filePath;
    this.sealed = options.encryptedStore
      ? new SealedDocument(filePath, options.encryptedStore)
      : null;
    this.now = options.now ?? (() => new Date());
  }

  async load(): Promise<void> {
    try {
      const text = this.sealed ? await this.sealed.read() : await readFile(this.filePath, "utf8");
      if (text === null) return;
      let parsed: ReturnType<typeof StoreFileSchema.safeParse> | null;
      try {
        parsed = StoreFileSchema.safeParse(JSON.parse(text) as unknown);
      } catch {
        parsed = null;
      }
      if (parsed?.success) {
        this.skills = parsed.data.skills;
      } else {
        // It opened but is not something she can read (damaged, or written by a newer
        // version): she starts with no compiled skills, and the next save keeps his copy aside.
        this.sealed?.keepAsideOnNextWrite();
        console.warn(
          "[skillCompiler] the compiled skills could not be read; they are kept aside and she starts with none.",
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("[skillCompiler] could not load compiled skills:", error);
      }
    }
  }

  list(): readonly CompiledSkill[] {
    return this.skills.map((s) => structuredClone(s));
  }

  get(id: string): CompiledSkill | undefined {
    const found = this.skills.find((s) => s.id === id);
    return found ? structuredClone(found) : undefined;
  }

  async propose(skill: CompiledSkill, context?: SkillWriteContext): Promise<CompiledSkill> {
    assertUntaintedSkillWrite(context, skill.provenanceClass);
    const parsed = CompiledSkillSchema.parse(skill);
    if (parsed.status !== "proposed" || parsed.ratifiedAt !== null) {
      throw new Error("Newly proposed skills must start unratified in state 'proposed'.");
    }
    if (!context?.ownerConfirmed) {
      assertSkillContentsClean(parsed);
    }
    if (this.skills.some((s) => s.slug === parsed.slug || s.id === parsed.id)) {
      throw new Error(`Skill "${parsed.slug}" already exists.`);
    }
    for (const step of parsed.steps) {
      if (!parsed.requiredCapabilities.includes(step.capability)) {
        throw new Error(
          `Skill "${parsed.slug}" declares undeclared capability "${step.capability}".`,
        );
      }
      if (step.expectedOutputPattern) {
        compileSafeRegex(
          step.expectedOutputPattern,
          `skill "${parsed.slug}" expectedOutputPattern`,
        );
      }
    }
    for (const param of parsed.params) {
      if (param.pattern) {
        compileSafeRegex(param.pattern, `skill "${parsed.slug}" parameter "${param.name}"`);
      }
    }
    const stored = structuredClone(parsed);
    if (!stored.provenanceClass) {
      stored.provenanceClass =
        context?.provenanceClass ?? (context?.ownerConfirmed ? "owner_direct" : "agent_inferred");
    }
    if (context?.sourceTurnId && !stored.sourceTurnId) {
      stored.sourceTurnId = context.sourceTurnId;
    }
    if (!stored.revisions || stored.revisions.length === 0) {
      stored.revisions = [
        {
          version: stored.version ?? 1,
          createdAt: stored.createdAt,
          digest: computeSkillDigest(stored),
          reason: "Initial proposed revision.",
          steps: structuredClone(stored.steps),
          requiredCapabilities: [...stored.requiredCapabilities],
          ...(stored.preChecks ? { preChecks: structuredClone(stored.preChecks) } : {}),
        },
      ];
    }
    this.skills.push(stored);
    await this.persist();
    return structuredClone(stored);
  }

  /**
   * Executes the Agent S4 dry-run harness against a stored skill and records the digest-pinned
   * validation report without activating the skill yet.
   */
  async runDryRunValidation(id: string, harness: DryRunHarness): Promise<DryRunValidationReport> {
    const skill = this.skills.find((s) => s.id === id);
    if (!skill) throw new Error(`Unknown compiled skill "${id}".`);
    const report = await dryRunValidateSkill(skill, {
      ...harness,
      now: harness.now ?? this.now,
    });
    skill.dryRunValidation = report;
    skill.updatedAt = report.validatedAt;
    await this.persist();
    return structuredClone(report);
  }

  /**
   * Transitions a `proposed` skill to `active` upon explicit user ratification.
   * Blocks tainted writes unless `ownerConfirmed` and optionally enforces prior dry-run validation.
   */
  async ratify(
    id: string,
    options: SkillWriteContext & { requireDryRun?: boolean } = {},
  ): Promise<CompiledSkill> {
    const skill = this.skills.find((s) => s.id === id);
    if (!skill) throw new Error(`Unknown compiled skill "${id}".`);
    assertUntaintedSkillWrite(options, skill.provenanceClass);
    if (skill.status !== "proposed") {
      throw new Error(
        `Skill "${skill.slug}" must be in 'proposed' state to ratify (currently '${skill.status}').`,
      );
    }
    if (options.requireDryRun) {
      const digest = computeSkillDigest(skill);
      if (
        !skill.dryRunValidation ||
        !skill.dryRunValidation.passed ||
        skill.dryRunValidation.skillDigest !== digest
      ) {
        throw new MemoryContractError(
          "UNVALIDATED_SKILL_PROMOTION",
          `Compiled skill "${skill.slug}" cannot be promoted without a fresh passing dry-run harness validation matching its current digest.`,
        );
      }
    }
    const nowIso = this.now().toISOString();
    skill.status = "active";
    skill.ratifiedAt = nowIso;
    skill.updatedAt = nowIso;
    skill.driftReason = null;
    await this.persist();
    return structuredClone(skill);
  }

  /**
   * Strictly promotes a compiled/evolved skill ONLY when a fresh, digest-matching dry-run
   * harness validation has passed and the write context is untainted (Agent S4 pattern).
   */
  async promoteValidated(id: string, context?: SkillWriteContext): Promise<CompiledSkill> {
    return this.ratify(id, { ...context, requireDryRun: true });
  }

  /**
   * Agent S4 macro evolution workflow: validates candidate evolved desktop macro steps in
   * an isolated dry-run harness BEFORE mutating or promoting the live macro. If any dry-run
   * check fails, the existing macro remains completely untouched.
   */
  async evolveMacro(
    id: string,
    candidateSteps: readonly SkillStep[],
    grantedCapabilities: readonly string[],
    harness: DryRunHarness,
    context?: SkillWriteContext,
  ): Promise<{ promoted: boolean; skill: CompiledSkill; report: DryRunValidationReport }> {
    const skill = this.skills.find((s) => s.id === id);
    if (!skill) throw new Error(`Unknown compiled skill "${id}".`);
    assertUntaintedSkillWrite(context, skill.provenanceClass);

    const validatedSteps = z.array(SkillStepSchema).min(1).max(30).parse(candidateSteps);
    for (const [idx, step] of validatedSteps.entries()) {
      if (!grantedCapabilities.includes(step.capability)) {
        throw new Error(
          `Evolved step ${idx + 1} capability "${step.capability}" exceeds granted capabilities.`,
        );
      }
      if (step.expectedOutputPattern) {
        compileSafeRegex(
          step.expectedOutputPattern,
          `evolved step ${idx + 1} expectedOutputPattern`,
        );
      }
      for (const [k, v] of Object.entries(step.argsTemplate)) {
        const err = validateSafeLiteral(`Evolved step ${idx + 1} arg "${k}"`, v);
        if (err) throw new MemoryContractError("POISON_PAYLOAD_BLOCKED", err);
      }
    }

    const candidate: CompiledSkill = {
      ...structuredClone(skill),
      steps: validatedSteps,
      requiredCapabilities: [...new Set(validatedSteps.map((s) => s.capability))].sort((a, b) =>
        a.localeCompare(b),
      ),
    };
    const report = await dryRunValidateSkill(candidate, {
      ...harness,
      now: harness.now ?? this.now,
    });
    if (!report.passed) {
      return { promoted: false, skill: structuredClone(skill), report };
    }

    const nowIso = report.validatedAt;
    if (!skill.revisions || skill.revisions.length === 0) {
      skill.revisions = [
        {
          version: skill.version ?? 1,
          createdAt: skill.createdAt,
          digest: computeSkillDigest(skill),
          reason: "Pre-evolution baseline revision.",
          steps: structuredClone(skill.steps),
          requiredCapabilities: [...skill.requiredCapabilities],
          ...(skill.preChecks ? { preChecks: structuredClone(skill.preChecks) } : {}),
        },
      ];
    }
    skill.steps = validatedSteps;
    skill.requiredCapabilities = candidate.requiredCapabilities;
    skill.dryRunValidation = report;
    skill.version = (skill.version ?? 1) + 1;
    skill.revisions.push({
      version: skill.version,
      createdAt: nowIso,
      digest: report.skillDigest,
      reason: "Evolved macro steps validated via dry-run harness.",
      steps: structuredClone(validatedSteps),
      requiredCapabilities: [...candidate.requiredCapabilities],
      ...(skill.preChecks ? { preChecks: structuredClone(skill.preChecks) } : {}),
    });
    skill.driftReason = null;
    skill.updatedAt = nowIso;
    if (context?.ownerConfirmed === true) {
      skill.status = "active";
      skill.ratifiedAt = nowIso;
    } else {
      skill.status = "proposed";
      skill.ratifiedAt = null;
    }
    await this.persist();
    return { promoted: true, skill: structuredClone(skill), report };
  }

  /** Attaches signed WASI 0.3 generation metadata to an admitted compiled skill and persists durably. */
  async attachSignedGeneration(
    id: string,
    meta: {
      wasiTarget: "wasi-0.2" | "wasi-0.3";
      wasiComponentSha256: string;
      generation: number;
      signatureEnvelope: NonNullable<CompiledSkill["signatureEnvelope"]>;
      sourceOrigin?: CompiledSkill["sourceOrigin"];
    },
  ): Promise<CompiledSkill> {
    const skill = this.skills.find((s) => s.id === id);
    if (!skill) throw new Error(`Unknown compiled skill "${id}".`);
    skill.wasiTarget = meta.wasiTarget;
    skill.wasiComponentSha256 = meta.wasiComponentSha256;
    skill.generation = meta.generation;
    skill.signatureEnvelope = structuredClone(meta.signatureEnvelope);
    if (meta.sourceOrigin) skill.sourceOrigin = meta.sourceOrigin;
    skill.updatedAt = this.now().toISOString();
    await this.persist();
    return structuredClone(skill);
  }

  /**
   * Atomically restores a previously signed, verified `CompiledSkill` generation snapshot
   * during 1-click evolution rollback without allowing untainted-bypass mutations.
   */
  async restoreSignedSnapshot(snapshot: CompiledSkill): Promise<CompiledSkill> {
    const parsed = CompiledSkillSchema.parse(snapshot);
    assertSkillContentsClean(parsed);
    const restored: CompiledSkill = {
      ...structuredClone(parsed),
      updatedAt: this.now().toISOString(),
      driftReason: null,
    };
    const idx = this.skills.findIndex((s) => s.id === restored.id);
    if (idx >= 0) {
      this.skills[idx] = restored;
    } else {
      this.skills.push(restored);
    }
    await this.persist();
    return structuredClone(restored);
  }

  /** Revokes a compiled skill so it cannot be executed until rebuilt. */
  async revoke(id: string): Promise<CompiledSkill> {
    const skill = this.skills.find((s) => s.id === id);
    if (!skill) throw new Error(`Unknown compiled skill "${id}".`);
    const nowIso = this.now().toISOString();
    skill.status = "revoked";
    skill.updatedAt = nowIso;
    skill.driftReason = "Revoked via Mission Control.";
    await this.persist();
    return structuredClone(skill);
  }

  /**
   * Records a skill execution outcome; automatically demotes active skills to
   * `needs_recalibration` if post-condition checks diverge.
   */
  async recordExecution(
    id: string,
    outcome: {
      ok: boolean;
      postConditionMet: boolean;
      reason?: string;
      /** Number of failures on the active digest before `active -> needs_recalibration` (default 1 for legacy callers; pass 2 for Memp v7.1 drift threshold). */
      driftFailureThreshold?: number;
    },
  ): Promise<CompiledSkill> {
    const skill = this.skills.find((s) => s.id === id);
    if (!skill) throw new Error(`Unknown compiled skill "${id}".`);
    const nowIso = this.now().toISOString();
    const digest = computeSkillDigest(skill);
    skill.digestCounters ??= {};
    const counter = skill.digestCounters[digest] ?? { successCount: 0, failCount: 0 };
    skill.updatedAt = nowIso;
    if (outcome.ok && outcome.postConditionMet) {
      skill.verifiedRuns += 1;
      counter.successCount += 1;
    } else {
      counter.failCount += 1;
      const threshold = Math.max(1, Math.trunc(outcome.driftFailureThreshold ?? 1));
      if (counter.failCount >= threshold) {
        skill.status = "needs_recalibration";
        skill.driftReason = outcome.reason?.trim() || "Observed post-condition divergence.";
      }
    }
    skill.digestCounters[digest] = counter;
    skill.successCount = counter.successCount;
    skill.failCount = counter.failCount;
    await this.persist();
    return structuredClone(skill);
  }

  /**
   * Updates steps for a drifted skill while enforcing the capability ceiling and returning it to
   * `proposed` (clearing any stale dry-run pass and requiring fresh validation / ratification).
   */
  async recalibrate(
    id: string,
    steps: readonly SkillStep[],
    grantedCapabilities: readonly string[],
    context?: SkillWriteContext,
  ): Promise<CompiledSkill> {
    const skill = this.skills.find((s) => s.id === id);
    if (!skill) throw new Error(`Unknown compiled skill "${id}".`);
    assertUntaintedSkillWrite(context, skill.provenanceClass);
    const validatedSteps = z.array(SkillStepSchema).min(1).max(30).parse(steps);
    for (const [idx, step] of validatedSteps.entries()) {
      if (!grantedCapabilities.includes(step.capability)) {
        throw new Error(
          `Recalibrated step ${idx + 1} capability "${step.capability}" exceeds granted capabilities.`,
        );
      }
      if (step.expectedOutputPattern) {
        compileSafeRegex(
          step.expectedOutputPattern,
          `recalibrated step ${idx + 1} expectedOutputPattern`,
        );
      }
      for (const [k, v] of Object.entries(step.argsTemplate)) {
        const err = validateSafeLiteral(`Recalibrated step ${idx + 1} arg "${k}"`, v);
        if (err) throw new Error(err);
      }
    }
    const nowIso = this.now().toISOString();
    if (!skill.revisions || skill.revisions.length === 0) {
      skill.revisions = [
        {
          version: skill.version ?? 1,
          createdAt: skill.createdAt,
          digest: computeSkillDigest(skill),
          reason: "Pre-recalibration baseline revision.",
          steps: structuredClone(skill.steps),
          requiredCapabilities: [...skill.requiredCapabilities],
          ...(skill.preChecks ? { preChecks: structuredClone(skill.preChecks) } : {}),
        },
      ];
    }
    skill.steps = validatedSteps;
    skill.requiredCapabilities = [...new Set(validatedSteps.map((s) => s.capability))].sort(
      (a, b) => a.localeCompare(b),
    );
    skill.version = (skill.version ?? 1) + 1;
    skill.revisions.push({
      version: skill.version,
      createdAt: nowIso,
      digest: computeSkillDigest(skill),
      reason: "Recalibrated skill steps.",
      steps: structuredClone(validatedSteps),
      requiredCapabilities: [...skill.requiredCapabilities],
      ...(skill.preChecks ? { preChecks: structuredClone(skill.preChecks) } : {}),
    });
    skill.status = "proposed";
    skill.ratifiedAt = null;
    skill.driftReason = null;
    skill.dryRunValidation = null;
    skill.updatedAt = nowIso;
    await this.persist();
    return structuredClone(skill);
  }

  getRevisions(id: string): readonly SkillRevision[] {
    const skill = this.skills.find((s) => s.id === id);
    if (!skill) throw new Error(`Unknown compiled skill "${id}".`);
    return structuredClone(skill.revisions ?? []);
  }

  diffRevisions(id: string, versionA: number, versionB: number): WorkflowDiffResult {
    const revisions = this.getRevisions(id);
    const revA = revisions.find((r) => r.version === versionA);
    const revB = revisions.find((r) => r.version === versionB);
    if (!revA || !revB) {
      throw new Error(
        `Missing revision(s) for skill "${id}" (requested v${versionA} vs v${versionB}).`,
      );
    }
    return diffWorkflows(revA, revB);
  }

  /**
   * Resolves concrete parameters and evaluates every step through `permissions.ts` (`toolVerdict`)
   * before execution; compiled skills never bypass permission rules.
   */
  async verifyPermissions(
    id: string,
    inputParams: Readonly<Record<string, string | number | boolean>>,
    context: PolicyContext,
  ): Promise<SkillPermissionReport> {
    const skill = this.skills.find((s) => s.id === id);
    if (!skill) throw new Error(`Unknown compiled skill "${id}".`);
    if (skill.status !== "active") {
      throw new Error(
        `Compiled skill "${skill.slug}" is '${skill.status}' and cannot run until active.`,
      );
    }
    const steps = renderSkillSteps(skill, inputParams);
    const verdicts: StepPermissionCheck[] = [];
    for (const step of steps) {
      try {
        const verdict = await toolVerdict(step.tool, step.args, context);
        verdicts.push({
          stepIndex: step.index,
          tool: step.tool,
          capability: step.capability,
          verdict,
        });
      } catch (error) {
        verdicts.push({
          stepIndex: step.index,
          tool: step.tool,
          capability: step.capability,
          verdict: null,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return {
      steps,
      verdicts,
      requiresApproval: verdicts.some((item) => item.verdict?.decision === "ask"),
      blocked: verdicts.some((item) => item.error !== undefined),
    };
  }

  /** Exports active ratified skills as vector-ready descriptors for `ToolRouter`. */
  async toRouterDescriptors(embedder?: Embedder | null): Promise<RouterSkillDescriptor[]> {
    const active = this.skills.filter((s) => s.status === "active");
    const descriptors: RouterSkillDescriptor[] = [];
    for (const skill of active) {
      const item: RouterSkillDescriptor = {
        toolName: `skill:${skill.slug}`,
        skillId: skill.id,
        name: skill.name,
        description: skill.description,
        sayings: [...skill.sayings],
      };
      if (embedder && skill.sayings.length > 0) {
        item.embeddings = await embedder.embed(skill.sayings, "passage");
      }
      descriptors.push(item);
    }
    return descriptors;
  }

  private persist(): Promise<void> {
    const payload = JSON.stringify({ version: 1, skills: this.skills }, null, 2);
    this.writeChain = this.writeChain
      .then(async () => {
        if (this.sealed) {
          await this.sealed.write(payload);
          return;
        }
        await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
        await writeFileDurably(this.filePath, payload);
      })
      .catch((error: unknown) => {
        console.warn("[skillCompiler] failed to save skills:", error);
      });
    return this.writeChain;
  }
}
