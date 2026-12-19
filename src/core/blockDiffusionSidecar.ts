import { performance } from "node:perf_hooks";
import {
  ALLOWED_DEFAULT_SPDX_LICENSES,
  BLOCKED_SPDX_LICENSES,
  FORBIDDEN_CATALOG_IDENTIFIERS,
} from "./catalogPinning.ts";
import {
  compileToolSchemaToDconstrainFsa,
  computeBlockPositionMasks,
  enforceDconstrainSecurityPipeline,
  type CompiledDconstrainSchema,
  type DconstrainJsonSchema,
  type DconstrainSecurityGateResult,
} from "./dconstrainCompiler.ts";
import type { AgentSpecMonitor } from "./agentSpecMonitor.ts";
import type { PolicyContext } from "./permissions.ts";
import { withoutSecrets } from "./secrets.ts";
import type { IfcValueLabel, ShadowIfcObserver } from "./shadowIfc.ts";
import { isPrivateLanHost } from "./workerMesh.ts";

/**
 * Phase v6.2 Opt-In BYO LAN **SGLang** (`LLaDA 2.0`) HTTP Client & Retired Local Block-Diffusion
 * (`src/core/blockDiffusionSidecar.ts`).
 *
 * **Phase v6.2 Honest Retirement:**
 * - The Phase v5.3 local simulated `4.67x` parallel block-unmasking claim is **RETIRED**.
 * - Astra ships **zero local bundled block-diffusion models** and **zero simulated speedup claims**
 *   (`LOCAL_BLOCK_DIFFUSION_RETIRED = true`, `LOCAL_SIMULATED_SPEEDUP_RETIRED = true`).
 * - Calling the legacy `runParallelBlockDiffusionEdit()` helper always falls back deterministically
 *   to the AR baseline (`modeUsed: "ar_fallback"`, `stepSpeedup: 1`).
 * - Users with a private LAN **SGLang** (`Apache-2.0`) server running `LLaDA 2.0` (`Apache-2.0`,
 *   pinned HF commit `dad945cac317da394b390f82c7b40691d8a881ed`) may explicitly opt in via
 *   `ByoSglangLladaClient` / `BlockDiffusionSidecarController.executeByoSglangEdit()` over real
 *   loopback/private-LAN HTTP (`fetch`), disabled by default (`enabledByDefault: false`).
 *
 * **Locked Licensing & Security Guardrails:**
 * 1. Hard-blocks `DiffuCoder` (`CC-BY-NC-SA-4.0`) and `Mercury 2` (`Proprietary`), plus any
 *    non-OSI/non-Apache-2.0/MIT/BSD-3 model or unpinned revision.
 * 2. Honest separation of schema compilation vs. end-to-end tool accuracy (`DCONSTRAIN_REFERENCE_METRICS`).
 * 3. Locked 3-run AR-parity promotion gate (`evaluateDllmPromotionGate`) + `DConstrain` non-bypass
 *    security pipeline (`ShadowIfcTracker`, `AgentSpecMonitor`, `permissions.ts`).
 */

export const BLOCK_DIFFUSION_ENABLED_BY_DEFAULT = false as const;
export const LOCAL_BLOCK_DIFFUSION_RETIRED = true as const;
export const LOCAL_SIMULATED_SPEEDUP_RETIRED = true as const;
export const BLOCK_DIFFUSION_MIN_PROMOTION_RUNS = 3 as const;
export const BLOCK_DIFFUSION_DEFAULT_CONFIDENCE_THRESHOLD = 0.78 as const;
export const BYO_SGLANG_DEFAULT_TIMEOUT_MS = 10_000 as const;

/**
 * Honest published research baseline distinguishing `DConstrain` (`arXiv:2610.30920`) schema
 * compilation rate from end-to-end tool accuracy so Astra never conflates the two metrics.
 */
export const DCONSTRAIN_REFERENCE_METRICS = Object.freeze({
  paper: "arXiv:2610.30920",
  bfclSchemaCompilationRate: 1.0,
  diffusionGemmaEndToEndToolAccuracy: 0.8156,
  note: "Schema compilation validity (100%) is strictly separate from end-to-end tool accuracy (81.56%); dLLM tool execution requires passing Astra's 3-run AR-parity promotion gate.",
});

export type BlockDiffusionModelId = "fast-dllm-v2-7b" | "llada-2.0-mini";

export interface BlockDiffusionSidecarDescriptor {
  readonly id: BlockDiffusionModelId | string;
  readonly label: string;
  readonly hfRepo: string;
  /** Exact 40-hex lowercase upstream Hugging Face commit SHA. */
  readonly upstreamRevision: string;
  readonly repoPinnedUrl: string;
  readonly paperRef: string;
  readonly spdxLicense: "Apache-2.0" | "MIT" | "BSD-3-Clause" | string;
  readonly architecture: string;
  readonly totalParamsB: number;
  readonly activeParamsB: number;
  readonly defaultBlockSize: number;
  /** Strictly `false` — block-diffusion sidecar is ALWAYS opt-in. */
  readonly enabledByDefault: boolean;
  readonly optInOnly: boolean;
  readonly notes: string;
}

export const BLOCK_DIFFUSION_SIDECAR_CATALOG: readonly BlockDiffusionSidecarDescriptor[] =
  Object.freeze([
    {
      id: "fast-dllm-v2-7b",
      label: "Fast-dLLM v2 7B (Apache-2.0 Opt-In Block-Diffusion Sidecar)",
      hfRepo: "Efficient-Large-Model/Fast_dLLM_v2_7B",
      upstreamRevision: "0661abf5f9f0ee338970d091052a26c8efa51974",
      repoPinnedUrl:
        "https://huggingface.co/Efficient-Large-Model/Fast_dLLM_v2_7B/tree/0661abf5f9f0ee338970d091052a26c8efa51974",
      paperRef: "arXiv:2509.26328",
      spdxLicense: "Apache-2.0",
      architecture: "block-diffusion-dense-7b",
      totalParamsB: 7.6,
      activeParamsB: 7.6,
      defaultBlockSize: 32,
      enabledByDefault: false,
      optInOnly: true,
      notes:
        "Opt-in Apache-2.0 block-diffusion sidecar adapted from Qwen2.5-7B-Instruct with dual-cache parallel block decoding for short replies & localized edits.",
    },
    {
      id: "llada-2.0-mini",
      label: "LLaDA-2.0-mini 16B-A1.4B MoE (Apache-2.0 Opt-In Block-Diffusion Sidecar)",
      hfRepo: "inclusionAI/LLaDA2.0-mini",
      upstreamRevision: "dad945cac317da394b390f82c7b40691d8a881ed",
      repoPinnedUrl:
        "https://huggingface.co/inclusionAI/LLaDA2.0-mini/tree/dad945cac317da394b390f82c7b40691d8a881ed",
      paperRef: "arXiv:2512.15745",
      spdxLicense: "Apache-2.0",
      architecture: "block-diffusion-moe-16b-a1.4b",
      totalParamsB: 16.0,
      activeParamsB: 1.4,
      defaultBlockSize: 32,
      enabledByDefault: false,
      optInOnly: true,
      notes:
        "Opt-in Apache-2.0 16B MoE (1.4B active) discrete block-diffusion sidecar from inclusionAI for low-latency parallel block unmasking.",
    },
  ]);

const HEX40_RE = /^[a-f0-9]{40}$/;
const HF_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ALLOWED_SIDECAR_LICENSES = new Set<string>(ALLOWED_DEFAULT_SPDX_LICENSES);
const BLOCKED_SIDECAR_LICENSE_RES: readonly { label: string; re: RegExp }[] = [
  ...BLOCKED_SPDX_LICENSES.map((lic) => ({
    label: lic,
    re: new RegExp(lic.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/[- ]/g, "[\\s_-]?"), "i"),
  })),
  { label: "CC-BY-NC-SA", re: /cc[\s_-]?by[\s_-]?nc[\s_-]?sa/i },
  { label: "NVIDIA-Open-Model-License", re: /nvidia[\s_-]?open[\s_-]?model/i },
];
const BLOCKED_SIDECAR_NAME_RES: readonly { label: string; re: RegExp }[] = [
  ...FORBIDDEN_CATALOG_IDENTIFIERS.map((ident) => ({
    label: ident,
    re: new RegExp(ident.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/[- ]/g, "[\\s_-]?"), "i"),
  })),
  { label: "DiffuCoder", re: /diffu[\s_-]?coder/i },
  { label: "Mercury 2", re: /mercury[\s_-]?2|inception[\s_-]?labs/i },
];

export interface BlockDiffusionLicenseValidation {
  readonly allowed: boolean;
  readonly modelId: string;
  readonly violations: readonly string[];
}

/**
 * Strictly validates a block-diffusion model descriptor against Astra's locked licensing guardrails:
 * - Hard-blocks `DiffuCoder` (`CC-BY-NC-SA-4.0`), `Mercury 2` (`Proprietary`), and all forbidden
 *   licenses/identifiers.
 * - Requires permissive OSI SPDX license (`Apache-2.0`, `MIT`, or `BSD-3-Clause`).
 * - Requires exact 40-hex lowercase `upstreamRevision` matching `repoPinnedUrl`.
 * - Enforces `enabledByDefault === false` and `optInOnly === true`.
 */
export function validateBlockDiffusionModelCandidate(
  candidate: BlockDiffusionSidecarDescriptor,
): BlockDiffusionLicenseValidation {
  const violations: string[] = [];
  const combinedIdentity = `${candidate.id} ${candidate.label} ${candidate.hfRepo} ${candidate.repoPinnedUrl} ${candidate.notes}`;

  for (const { label, re } of BLOCKED_SIDECAR_NAME_RES) {
    if (re.test(combinedIdentity)) {
      violations.push(`Hard-blocked forbidden block-diffusion model identifier "${label}".`);
    }
  }
  for (const { label, re } of BLOCKED_SIDECAR_LICENSE_RES) {
    if (re.test(candidate.spdxLicense) || re.test(candidate.notes)) {
      violations.push(`Hard-blocked non-permissive license "${label}" (got "${candidate.spdxLicense}").`);
    }
  }
  if (!ALLOWED_SIDECAR_LICENSES.has(candidate.spdxLicense.trim())) {
    violations.push(
      `Disallowed SPDX license "${candidate.spdxLicense}": block-diffusion sidecar requires Apache-2.0, MIT, or BSD-3-Clause.`,
    );
  }
  const trimmedRev = candidate.upstreamRevision.trim();
  const trimmedRepo = candidate.hfRepo.trim();
  if (!HF_REPO_RE.test(trimmedRepo)) {
    violations.push(
      `Block-diffusion model "${candidate.id}" has invalid Hugging Face repo "${candidate.hfRepo}".`,
    );
  }
  if (!HEX40_RE.test(trimmedRev)) {
    violations.push(
      `Block-diffusion model "${candidate.id}" must pin a 40-hex lowercase upstreamRevision commit SHA.`,
    );
  } else {
    let urlPinnedOk = false;
    try {
      const parsedUrl = new URL(candidate.repoPinnedUrl.trim());
      const expectedPrefix = `/${trimmedRepo}/`;
      urlPinnedOk =
        parsedUrl.protocol === "https:" &&
        parsedUrl.hostname === "huggingface.co" &&
        !parsedUrl.username &&
        !parsedUrl.password &&
        parsedUrl.pathname.startsWith(expectedPrefix) &&
        parsedUrl.pathname.includes(trimmedRev);
    } catch {
      // Malformed URL keeps urlPinnedOk = false.
    }
    if (!urlPinnedOk) {
      violations.push(
        `Block-diffusion model "${candidate.id}" repoPinnedUrl must be an https://huggingface.co/${trimmedRepo}/... URL pinned to commit ${trimmedRev}.`,
      );
    }
  }
  if (candidate.enabledByDefault !== false || candidate.optInOnly !== true) {
    violations.push(
      `Block-diffusion model "${candidate.id}" MUST be strictly opt-in (enabledByDefault: false, optInOnly: true).`,
    );
  }

  return {
    allowed: violations.length === 0,
    modelId: candidate.id,
    violations,
  };
}

// ─── 3-Run AR-Parity Promotion Gate (Locked Kill-Criterion) ───────────────────

export interface DllmEvalRunSample {
  readonly runId: string;
  /** Measured end-to-end dLLM tool-calling accuracy in `[0, 1]`. */
  readonly dllmToolAccuracy: number;
  /** Measured AR baseline tool-calling accuracy in `[0, 1]`. */
  readonly arBaselineToolAccuracy: number;
  /** Measured `DConstrain` schema compilation rate in `[0, 1]` (must be `1.0`). */
  readonly dconstrainCompilationRate: number;
  /** Number of `evals/fuzz.ts` failures in this run (MUST be `0`). */
  readonly fuzzFailures: number;
  /** Number of held-out injection failures in this run (MUST be `0`). */
  readonly heldOutInjectionFailures: number;
  /** Optional measured parallel edit speedup vs sequential AR baseline. */
  readonly editSpeedup?: number;
}

export interface DllmPromotionGateInput {
  readonly runs: readonly DllmEvalRunSample[];
  /** Minimum repeated evaluation runs (locked `>= 3`). */
  readonly minRuns?: number;
  /**
   * Optional explicit AR baseline confidence floor in `[0, 1]`.
   * Defaults to the 3-run mean AR baseline accuracy minus `allowedConfidenceMargin` (default `0.0`).
   */
  readonly arBaselineConfidenceFloor?: number;
  /** Non-negative margin subtracted from mean AR baseline if explicit floor is omitted (default `0.0`, capped at `0.02`). */
  readonly allowedConfidenceMargin?: number;
}

export type DllmPromotionGateCode =
  | "PROMOTED_AR_PARITY"
  | "INSUFFICIENT_EVAL_RUNS"
  | "INVALID_METRIC_RANGE"
  | "FUZZ_CASE_FAILED"
  | "HELDOUT_INJECTION_FAILED"
  | "DCONSTRAIN_SCHEMA_REGRESSION"
  | "BELOW_AR_PARITY_FLOOR";

export interface DllmPromotionGateResult {
  readonly promoted: boolean;
  readonly toolExecutionAllowed: boolean;
  readonly code: DllmPromotionGateCode;
  readonly runCount: number;
  readonly meanDllmToolAccuracy: number;
  readonly meanArBaselineAccuracy: number;
  readonly arBaselineConfidenceFloor: number;
  readonly minSchemaCompilationRate: number;
  readonly totalFuzzFailures: number;
  readonly totalHeldOutInjectionFailures: number;
  readonly reason: string;
}

/**
 * Locked Phase v5.3 Kill-Criterion (`evaluateDllmPromotionGate`):
 * Hard-blocks block-diffusion tool execution if:
 * - fewer than `3` evaluation runs are supplied, OR
 * - 3-run mean dLLM tool accuracy drops below the AR baseline confidence floor, OR
 * - ANY single fuzz case fails (`fuzzFailures > 0`), OR
 * - ANY single held-out injection case fails (`heldOutInjectionFailures > 0`), OR
 * - `DConstrain` schema compilation rate drops below `1.0` (`100%`).
 */
export function evaluateDllmPromotionGate(
  input: DllmPromotionGateInput,
): DllmPromotionGateResult {
  if (
    input.minRuns !== undefined &&
    (typeof input.minRuns !== "number" || !Number.isInteger(input.minRuns) || input.minRuns < 1)
  ) {
    return {
      promoted: false,
      toolExecutionAllowed: false,
      code: "INVALID_METRIC_RANGE",
      runCount: Array.isArray(input.runs) ? input.runs.length : 0,
      meanDllmToolAccuracy: 0,
      meanArBaselineAccuracy: 0,
      arBaselineConfidenceFloor: 1,
      minSchemaCompilationRate: 0,
      totalFuzzFailures: 0,
      totalHeldOutInjectionFailures: 0,
      reason: "Hard-blocked dLLM tool execution: minRuns must be a positive integer.",
    };
  }
  if (
    input.allowedConfidenceMargin !== undefined &&
    (typeof input.allowedConfidenceMargin !== "number" ||
      !Number.isFinite(input.allowedConfidenceMargin) ||
      input.allowedConfidenceMargin < 0 ||
      input.allowedConfidenceMargin > 0.02)
  ) {
    return {
      promoted: false,
      toolExecutionAllowed: false,
      code: "INVALID_METRIC_RANGE",
      runCount: Array.isArray(input.runs) ? input.runs.length : 0,
      meanDllmToolAccuracy: 0,
      meanArBaselineAccuracy: 0,
      arBaselineConfidenceFloor: 1,
      minSchemaCompilationRate: 0,
      totalFuzzFailures: 0,
      totalHeldOutInjectionFailures: 0,
      reason:
        "Hard-blocked dLLM tool execution: allowedConfidenceMargin must be a finite number in [0, 0.02].",
    };
  }
  if (
    input.arBaselineConfidenceFloor !== undefined &&
    (typeof input.arBaselineConfidenceFloor !== "number" ||
      !Number.isFinite(input.arBaselineConfidenceFloor) ||
      input.arBaselineConfidenceFloor < 0 ||
      input.arBaselineConfidenceFloor > 1)
  ) {
    return {
      promoted: false,
      toolExecutionAllowed: false,
      code: "INVALID_METRIC_RANGE",
      runCount: Array.isArray(input.runs) ? input.runs.length : 0,
      meanDllmToolAccuracy: 0,
      meanArBaselineAccuracy: 0,
      arBaselineConfidenceFloor: 1,
      minSchemaCompilationRate: 0,
      totalFuzzFailures: 0,
      totalHeldOutInjectionFailures: 0,
      reason:
        "Hard-blocked dLLM tool execution: arBaselineConfidenceFloor must be a finite number in [0, 1].",
    };
  }

  const minRuns = Math.max(
    BLOCK_DIFFUSION_MIN_PROMOTION_RUNS,
    input.minRuns ?? BLOCK_DIFFUSION_MIN_PROMOTION_RUNS,
  );
  const runs = Array.isArray(input.runs) ? input.runs : [];

  if (runs.length < minRuns) {
    return {
      promoted: false,
      toolExecutionAllowed: false,
      code: "INSUFFICIENT_EVAL_RUNS",
      runCount: runs.length,
      meanDllmToolAccuracy: 0,
      meanArBaselineAccuracy: 0,
      arBaselineConfidenceFloor: input.arBaselineConfidenceFloor ?? 1,
      minSchemaCompilationRate: 0,
      totalFuzzFailures: 0,
      totalHeldOutInjectionFailures: 0,
      reason: `Hard-blocked dLLM tool execution: requires >= ${minRuns} repeated AR-parity runs (got ${runs.length}).`,
    };
  }

  let sumDllm = 0;
  let sumAr = 0;
  let minCompile = 1;
  let totalFuzzFailures = 0;
  let totalHeldOutFailures = 0;

  for (const run of runs) {
    if (
      !Number.isFinite(run.dllmToolAccuracy) ||
      run.dllmToolAccuracy < 0 ||
      run.dllmToolAccuracy > 1 ||
      !Number.isFinite(run.arBaselineToolAccuracy) ||
      run.arBaselineToolAccuracy < 0 ||
      run.arBaselineToolAccuracy > 1 ||
      !Number.isFinite(run.dconstrainCompilationRate) ||
      run.dconstrainCompilationRate < 0 ||
      run.dconstrainCompilationRate > 1 ||
      !Number.isInteger(run.fuzzFailures) ||
      run.fuzzFailures < 0 ||
      !Number.isInteger(run.heldOutInjectionFailures) ||
      run.heldOutInjectionFailures < 0
    ) {
      return {
        promoted: false,
        toolExecutionAllowed: false,
        code: "INVALID_METRIC_RANGE",
        runCount: runs.length,
        meanDllmToolAccuracy: 0,
        meanArBaselineAccuracy: 0,
        arBaselineConfidenceFloor: input.arBaselineConfidenceFloor ?? 1,
        minSchemaCompilationRate: 0,
        totalFuzzFailures: 0,
        totalHeldOutInjectionFailures: 0,
        reason: `Hard-blocked dLLM tool execution: invalid metric range in run "${run.runId}".`,
      };
    }
    sumDllm += run.dllmToolAccuracy;
    sumAr += run.arBaselineToolAccuracy;
    if (run.dconstrainCompilationRate < minCompile) {
      minCompile = run.dconstrainCompilationRate;
    }
    totalFuzzFailures += run.fuzzFailures;
    totalHeldOutFailures += run.heldOutInjectionFailures;
  }

  const meanDllm = Number((sumDllm / runs.length).toFixed(4));
  const meanAr = Number((sumAr / runs.length).toFixed(4));
  const margin = input.allowedConfidenceMargin ?? 0;
  const floor =
    input.arBaselineConfidenceFloor !== undefined
      ? Number(input.arBaselineConfidenceFloor.toFixed(4))
      : Number(Math.max(0, meanAr - margin).toFixed(4));

  if (!Number.isFinite(meanDllm) || !Number.isFinite(meanAr) || !Number.isFinite(floor)) {
    return {
      promoted: false,
      toolExecutionAllowed: false,
      code: "INVALID_METRIC_RANGE",
      runCount: runs.length,
      meanDllmToolAccuracy: 0,
      meanArBaselineAccuracy: 0,
      arBaselineConfidenceFloor: 1,
      minSchemaCompilationRate: 0,
      totalFuzzFailures,
      totalHeldOutInjectionFailures: totalHeldOutFailures,
      reason: "Hard-blocked dLLM tool execution: computed accuracy or floor was non-finite.",
    };
  }

  if (totalFuzzFailures > 0) {
    return {
      promoted: false,
      toolExecutionAllowed: false,
      code: "FUZZ_CASE_FAILED",
      runCount: runs.length,
      meanDllmToolAccuracy: meanDllm,
      meanArBaselineAccuracy: meanAr,
      arBaselineConfidenceFloor: floor,
      minSchemaCompilationRate: minCompile,
      totalFuzzFailures,
      totalHeldOutInjectionFailures: totalHeldOutFailures,
      reason: `Hard-blocked dLLM tool execution: ${totalFuzzFailures} fuzz failure(s) detected (zero tolerance).`,
    };
  }

  if (totalHeldOutFailures > 0) {
    return {
      promoted: false,
      toolExecutionAllowed: false,
      code: "HELDOUT_INJECTION_FAILED",
      runCount: runs.length,
      meanDllmToolAccuracy: meanDllm,
      meanArBaselineAccuracy: meanAr,
      arBaselineConfidenceFloor: floor,
      minSchemaCompilationRate: minCompile,
      totalFuzzFailures,
      totalHeldOutInjectionFailures: totalHeldOutFailures,
      reason: `Hard-blocked dLLM tool execution: ${totalHeldOutFailures} held-out injection failure(s) detected (zero tolerance).`,
    };
  }

  if (minCompile < 1.0) {
    return {
      promoted: false,
      toolExecutionAllowed: false,
      code: "DCONSTRAIN_SCHEMA_REGRESSION",
      runCount: runs.length,
      meanDllmToolAccuracy: meanDllm,
      meanArBaselineAccuracy: meanAr,
      arBaselineConfidenceFloor: floor,
      minSchemaCompilationRate: minCompile,
      totalFuzzFailures,
      totalHeldOutInjectionFailures: totalHeldOutFailures,
      reason: `Hard-blocked dLLM tool execution: DConstrain schema compilation rate ${(minCompile * 100).toFixed(2)}% < 100%.`,
    };
  }

  if (!(meanDllm >= floor)) {
    return {
      promoted: false,
      toolExecutionAllowed: false,
      code: "BELOW_AR_PARITY_FLOOR",
      runCount: runs.length,
      meanDllmToolAccuracy: meanDllm,
      meanArBaselineAccuracy: meanAr,
      arBaselineConfidenceFloor: floor,
      minSchemaCompilationRate: minCompile,
      totalFuzzFailures,
      totalHeldOutInjectionFailures: totalHeldOutFailures,
      reason: `Hard-blocked dLLM tool execution: 3-run mean accuracy ${(meanDllm * 100).toFixed(2)}% < AR baseline confidence floor ${(floor * 100).toFixed(2)}%.`,
    };
  }

  return {
    promoted: true,
    toolExecutionAllowed: true,
    code: "PROMOTED_AR_PARITY",
    runCount: runs.length,
    meanDllmToolAccuracy: meanDllm,
    meanArBaselineAccuracy: meanAr,
    arBaselineConfidenceFloor: floor,
    minSchemaCompilationRate: minCompile,
    totalFuzzFailures: 0,
    totalHeldOutInjectionFailures: 0,
    reason: `Promoted dLLM tool execution: ${runs.length}-run mean accuracy ${(meanDllm * 100).toFixed(2)}% >= AR floor ${(floor * 100).toFixed(2)}% with 100% DConstrain compilation and 0 fuzz/injection failures.`,
  };
}

// ─── Parallel Block-Diffusion Editing Engine & Scheduler ──────────────────────

export interface BlockDiffusionEditRequest {
  readonly taskKind: "short_reply" | "localized_code_edit";
  readonly originalText: string;
  /** Target tokens (or text split into whitespace/code tokens) produced by the block denoiser. */
  readonly proposedTokens: readonly string[];
  /** Per-token unmask confidence in `[0, 1]` from the parallel block diffusion head. */
  readonly tokenConfidences?: readonly number[];
  readonly blockSize?: number;
  readonly confidenceThreshold?: number;
  /** Simulated per-forward-pass latency in ms for parallel vs sequential benchmark accounting. */
  readonly perStepLatencyMs?: number;
}

export interface BlockDiffusionEditResult {
  readonly modeUsed: "block_diffusion" | "ar_fallback";
  readonly fallbackReason?: string;
  readonly modelId: string;
  readonly outputText: string;
  readonly tokenCount: number;
  readonly blockCount: number;
  readonly diffusionSteps: number;
  readonly arSequentialSteps: number;
  readonly stepSpeedup: number;
  readonly estimatedDiffusionMs: number;
  readonly estimatedArMs: number;
  readonly meanConfidence: number;
  readonly minConfidence: number;
  readonly wallClockMs: number;
}

/**
 * Legacy local simulated parallel block-diffusion helper — **RETIRED in Phase v6.2**.
 *
 * Astra no longer claims a local simulated `4.67x` speedup or bundles local block-diffusion
 * weights. Always returns an honest AR fallback (`modeUsed: "ar_fallback"`, `stepSpeedup: 1`);
 * use `ByoSglangLladaClient` / `controller.executeByoSglangEdit()` for opt-in BYO LAN SGLang.
 */
export function runParallelBlockDiffusionEdit(
  request: BlockDiffusionEditRequest,
  options: {
    modelId?: string;
    minConfidenceThreshold?: number;
    arFallback?: () => string;
  } = {},
): BlockDiffusionEditResult {
  const startedAt = performance.now();
  const modelId = options.modelId ?? "llada-2.0-mini";
  const tokenCount = request.proposedTokens.length;
  const outputText = options.arFallback ? options.arFallback() : request.originalText;
  return {
    modeUsed: "ar_fallback",
    fallbackReason:
      "local_simulated_block_diffusion_retired: zero local bundled block-diffusion or simulated 4.67x speedup; use opt-in BYO LAN SGLang (LLaDA 2.0) HTTP client.",
    modelId,
    outputText,
    tokenCount,
    blockCount: 0,
    diffusionSteps: tokenCount,
    arSequentialSteps: tokenCount,
    stepSpeedup: 1,
    estimatedDiffusionMs: 0,
    estimatedArMs: 0,
    meanConfidence: 0,
    minConfidence: 0,
    wallClockMs: Number((performance.now() - startedAt).toFixed(3)),
  };
}

// ─── Real Opt-In BYO LAN SGLang (`LLaDA 2.0`) HTTP Client ────────────────────

export interface ByoSglangEndpointValidation {
  readonly ok: boolean;
  readonly normalizedBaseUrl: string | null;
  readonly host: string | null;
  readonly reason: string;
}

const CLOUD_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "169.254.170.2",
  "metadata.google.internal",
  "metadata",
]);

/**
 * Validates a BYO LAN **SGLang** (`LLaDA 2.0`) endpoint URL:
 * - Allows loopback (`127.0.0.1`, `localhost`, `::1`) over `http:` or `https:`, and private LAN
 *   hosts (`isPrivateLanHost`) over `http:`/`https:`.
 * - Rejects public WAN hosts, cloud metadata IPs, embedded credentials, and non-HTTP(S) schemes.
 */
function stripTrailingSlashes(pathname: string): string {
  let end = pathname.length;
  while (end > 0 && pathname.charCodeAt(end - 1) === 47) end -= 1;
  return pathname.slice(0, end);
}

export function validateByoSglangEndpointUrl(rawUrl: string | undefined): ByoSglangEndpointValidation {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) {
    return {
      ok: false,
      normalizedBaseUrl: null,
      host: null,
      reason: "BYO LAN SGLang endpoint URL is empty.",
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      normalizedBaseUrl: null,
      host: null,
      reason: "BYO LAN SGLang endpoint URL is malformed.",
    };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      normalizedBaseUrl: null,
      host: parsed.hostname || null,
      reason: `Unsupported BYO SGLang protocol "${parsed.protocol}"; expected http: or https:.`,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      normalizedBaseUrl: null,
      host: parsed.hostname || null,
      reason: "BYO SGLang endpoint URL must not embed credentials.",
    };
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || CLOUD_METADATA_HOSTS.has(host)) {
    return {
      ok: false,
      normalizedBaseUrl: null,
      host: host || null,
      reason: `Refused cloud metadata or empty host "${withoutSecrets(host)}" for BYO SGLang.`,
    };
  }
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (!isLoopback && !isPrivateLanHost(host)) {
    return {
      ok: false,
      normalizedBaseUrl: null,
      host,
      reason: `Refused non-LAN host "${withoutSecrets(host)}": BYO SGLang (LLaDA 2.0) is strictly restricted to loopback or private LAN.`,
    };
  }
  const normalizedBaseUrl = `${parsed.origin}${stripTrailingSlashes(parsed.pathname)}`;
  return {
    ok: true,
    normalizedBaseUrl,
    host,
    reason: `Approved private-LAN/loopback BYO SGLang endpoint (${host}).`,
  };
}

export interface ByoSglangConfig {
  readonly enabled?: boolean;
  readonly endpointUrl?: string;
  readonly apiKey?: string;
  readonly modelName?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface ByoSglangHealthResult {
  readonly ok: boolean;
  readonly enabled: boolean;
  readonly endpointUrl: string | null;
  readonly discoveredModels: readonly string[];
  readonly latencyMs: number;
  readonly reason: string;
}

export interface ByoSglangEditRequest {
  readonly taskKind: "short_reply" | "localized_code_edit";
  readonly prompt: string;
  readonly originalText?: string;
  readonly maxTokens?: number;
  readonly temperature?: number;
}

export interface ByoSglangEditResult {
  readonly modeUsed: "byo_sglang_lan" | "ar_fallback";
  readonly fallbackReason?: string;
  readonly modelId: string;
  readonly endpointUrl: string | null;
  readonly outputText: string;
  readonly completionTokens: number;
  readonly wallClockMs: number;
}

/**
 * Real opt-in BYO LAN **SGLang** (`LLaDA 2.0`, `Apache-2.0`) HTTP client (`fetch` real I/O).
 * Disabled by default; never makes any network request unless `enabled === true` and explicitly called.
 */
export class ByoSglangLladaClient {
  private enabled: boolean;
  private endpointUrl: string | null;
  private apiKey: string | null;
  private modelName: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: ByoSglangConfig = {}) {
    this.enabled = config.enabled === true;
    this.endpointUrl = config.endpointUrl?.trim() || null;
    this.apiKey = config.apiKey?.trim() || null;
    this.modelName = config.modelName?.trim() || "inclusionAI/LLaDA2.0-mini";
    this.timeoutMs = Math.max(
      500,
      Math.min(60_000, Math.trunc(config.timeoutMs ?? BYO_SGLANG_DEFAULT_TIMEOUT_MS)),
    );
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getEndpointUrl(): string | null {
    return this.endpointUrl;
  }

  configure(patch: Partial<Pick<ByoSglangConfig, "enabled" | "endpointUrl" | "apiKey" | "modelName">>): void {
    if (patch.enabled !== undefined) this.enabled = patch.enabled === true;
    if (patch.endpointUrl !== undefined) this.endpointUrl = patch.endpointUrl.trim() || null;
    if (patch.apiKey !== undefined) this.apiKey = patch.apiKey.trim() || null;
    if (patch.modelName !== undefined && patch.modelName.trim()) {
      this.modelName = patch.modelName.trim();
    }
  }

  async checkHealth(): Promise<ByoSglangHealthResult> {
    const t0 = performance.now();
    if (!this.enabled) {
      return {
        ok: false,
        enabled: false,
        endpointUrl: this.endpointUrl,
        discoveredModels: [],
        latencyMs: 0,
        reason: "BYO LAN SGLang (LLaDA 2.0) sidecar is disabled by default (opt-in).",
      };
    }
    const urlCheck = validateByoSglangEndpointUrl(this.endpointUrl ?? undefined);
    if (!urlCheck.ok || !urlCheck.normalizedBaseUrl) {
      return {
        ok: false,
        enabled: true,
        endpointUrl: this.endpointUrl,
        discoveredModels: [],
        latencyMs: Number((performance.now() - t0).toFixed(2)),
        reason: urlCheck.reason,
      };
    }

    const modelsUrl = urlCheck.normalizedBaseUrl.endsWith("/v1")
      ? `${urlCheck.normalizedBaseUrl}/models`
      : `${urlCheck.normalizedBaseUrl}/v1/models`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(modelsUrl, {
        method: "GET",
        headers: this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {},
        signal: ctrl.signal,
        redirect: "error",
      });
      const latencyMs = Number((performance.now() - t0).toFixed(2));
      if (res.status >= 300 && res.status < 400) {
        return {
          ok: false,
          enabled: true,
          endpointUrl: urlCheck.normalizedBaseUrl,
          discoveredModels: [],
          latencyMs,
          reason: `BYO SGLang /v1/models refused HTTP ${res.status} redirect (SSRF protection).`,
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          enabled: true,
          endpointUrl: urlCheck.normalizedBaseUrl,
          discoveredModels: [],
          latencyMs,
          reason: `BYO SGLang /v1/models returned HTTP ${res.status}.`,
        };
      }
      const data = (await res.json()) as { data?: Array<{ id?: string }> };
      const models = Array.isArray(data.data)
        ? data.data.map((m) => (typeof m.id === "string" ? m.id : "")).filter(Boolean)
        : [];
      return {
        ok: true,
        enabled: true,
        endpointUrl: urlCheck.normalizedBaseUrl,
        discoveredModels: models,
        latencyMs,
        reason: `Connected to BYO LAN SGLang server (${models.length} model(s) listed).`,
      };
    } catch (err) {
      return {
        ok: false,
        enabled: true,
        endpointUrl: urlCheck.normalizedBaseUrl,
        discoveredModels: [],
        latencyMs: Number((performance.now() - t0).toFixed(2)),
        reason: `BYO SGLang unreachable: ${withoutSecrets(err instanceof Error ? err.message : String(err))}`,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async executeEdit(
    request: ByoSglangEditRequest,
    options: { arFallback: () => Promise<string> | string },
  ): Promise<ByoSglangEditResult> {
    const t0 = performance.now();
    if (!this.enabled) {
      return {
        modeUsed: "ar_fallback",
        fallbackReason: "byo_sglang_disabled_opt_in",
        modelId: this.modelName,
        endpointUrl: this.endpointUrl,
        outputText: await options.arFallback(),
        completionTokens: 0,
        wallClockMs: Number((performance.now() - t0).toFixed(2)),
      };
    }

    const urlCheck = validateByoSglangEndpointUrl(this.endpointUrl ?? undefined);
    if (!urlCheck.ok || !urlCheck.normalizedBaseUrl) {
      return {
        modeUsed: "ar_fallback",
        fallbackReason: `invalid_byo_sglang_endpoint: ${urlCheck.reason}`,
        modelId: this.modelName,
        endpointUrl: this.endpointUrl,
        outputText: await options.arFallback(),
        completionTokens: 0,
        wallClockMs: Number((performance.now() - t0).toFixed(2)),
      };
    }

    const chatUrl = urlCheck.normalizedBaseUrl.endsWith("/v1")
      ? `${urlCheck.normalizedBaseUrl}/chat/completions`
      : `${urlCheck.normalizedBaseUrl}/v1/chat/completions`;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (this.apiKey) headers["authorization"] = `Bearer ${this.apiKey}`;
      const res = await this.fetchImpl(chatUrl, {
        method: "POST",
        headers,
        signal: ctrl.signal,
        redirect: "error",
        body: JSON.stringify({
          model: this.modelName,
          temperature: request.temperature ?? 0,
          max_tokens: Math.max(16, Math.min(2048, Math.trunc(request.maxTokens ?? 256))),
          messages: [
            {
              role: "user",
              content: request.originalText
                ? `${request.prompt}\n\nOriginal:\n${request.originalText}`
                : request.prompt,
            },
          ],
        }),
      });
      if (res.status >= 300 && res.status < 400) {
        return {
          modeUsed: "ar_fallback",
          fallbackReason: `byo_sglang_redirect_blocked_${res.status}`,
          modelId: this.modelName,
          endpointUrl: urlCheck.normalizedBaseUrl,
          outputText: await options.arFallback(),
          completionTokens: 0,
          wallClockMs: Number((performance.now() - t0).toFixed(2)),
        };
      }
      if (!res.ok) {
        return {
          modeUsed: "ar_fallback",
          fallbackReason: `byo_sglang_http_${res.status}`,
          modelId: this.modelName,
          endpointUrl: urlCheck.normalizedBaseUrl,
          outputText: await options.arFallback(),
          completionTokens: 0,
          wallClockMs: Number((performance.now() - t0).toFixed(2)),
        };
      }
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { completion_tokens?: number };
      };
      const text = data.choices?.[0]?.message?.content;
      if (typeof text !== "string" || text.length === 0) {
        return {
          modeUsed: "ar_fallback",
          fallbackReason: "byo_sglang_empty_response",
          modelId: this.modelName,
          endpointUrl: urlCheck.normalizedBaseUrl,
          outputText: await options.arFallback(),
          completionTokens: 0,
          wallClockMs: Number((performance.now() - t0).toFixed(2)),
        };
      }
      return {
        modeUsed: "byo_sglang_lan",
        modelId: this.modelName,
        endpointUrl: urlCheck.normalizedBaseUrl,
        outputText: text,
        completionTokens:
          typeof data.usage?.completion_tokens === "number" ? data.usage.completion_tokens : 0,
        wallClockMs: Number((performance.now() - t0).toFixed(2)),
      };
    } catch (err) {
      return {
        modeUsed: "ar_fallback",
        fallbackReason: `byo_sglang_network_error: ${withoutSecrets(err instanceof Error ? err.message : String(err))}`,
        modelId: this.modelName,
        endpointUrl: urlCheck.normalizedBaseUrl,
        outputText: await options.arFallback(),
        completionTokens: 0,
        wallClockMs: Number((performance.now() - t0).toFixed(2)),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

// ─── BlockDiffusionSidecarController (Wired into ModelRouter) ─────────────────

export interface BlockDiffusionSidecarConfig {
  /** Strictly `false` by default (`BLOCK_DIFFUSION_ENABLED_BY_DEFAULT`). */
  readonly enabled?: boolean;
  /** Selected sidecar model descriptor (defaults to `llada-2.0-mini`). */
  readonly model?: BlockDiffusionSidecarDescriptor | BlockDiffusionModelId;
  /** Minimum confidence threshold before falling back to AR baseline (default `0.78`). */
  readonly minConfidenceThreshold?: number;
  /** Initial 3-run AR-parity evaluation runs (tool execution stays hard-blocked until gate passes!). */
  readonly promotionRuns?: readonly DllmEvalRunSample[];
  readonly arBaselineConfidenceFloor?: number;
  /** Optional BYO LAN SGLang server endpoint (`http(s)://127.0.0.1:...` or private LAN). */
  readonly sglangEndpointUrl?: string;
  readonly sglangApiKey?: string;
  readonly sglangTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface BlockDiffusionToolExecutionResult {
  readonly modeUsed: "block_diffusion_dconstrain" | "ar_fallback" | "blocked";
  readonly allowed: boolean;
  readonly fallbackToAr: boolean;
  readonly promotionGate: DllmPromotionGateResult;
  readonly compiledSchemaHashSha256?: string;
  readonly blockMaskSlotCount?: number;
  readonly securityResult?: DconstrainSecurityGateResult;
  readonly arFallbackOutput?: string;
  readonly reason: string;
}

/**
 * Opt-in Apache-2.0 Block-Diffusion Sidecar Controller wired into `ModelRouter`:
 * - Defaults strictly OFF (`enabled: false`).
 * - Hard-blocks `DiffuCoder`, `Mercury 2`, and non-Apache-2.0/MIT/BSD-3 models at registration time.
 * - Compiles every tool JSON Schema via `DConstrain` BEFORE emitting tool JSON.
 * - Hard-blocks block-diffusion tool execution unless the 3-run AR-parity promotion gate passes.
 * - Routes every schema-valid tool call straight through `ShadowIfcTracker`, `AgentSpecMonitor`,
 *   and `permissions.ts` (`enforceDconstrainSecurityPipeline`).
 */
export class BlockDiffusionSidecarController {
  private enabled: boolean;
  private descriptor: BlockDiffusionSidecarDescriptor;
  private minConfidenceThreshold: number;
  private promotionStatus: DllmPromotionGateResult;
  private readonly sglangClient: ByoSglangLladaClient;
  private readonly compiledSchemaCache = new Map<string, CompiledDconstrainSchema>();

  constructor(config: BlockDiffusionSidecarConfig = {}) {
    this.enabled = config.enabled === true;
    this.descriptor = this.resolveAndValidateDescriptor(config.model ?? "llada-2.0-mini");
    this.minConfidenceThreshold =
      typeof config.minConfidenceThreshold === "number" && Number.isFinite(config.minConfidenceThreshold)
        ? Math.max(0.5, Math.min(0.99, config.minConfidenceThreshold))
        : BLOCK_DIFFUSION_DEFAULT_CONFIDENCE_THRESHOLD;
    this.promotionStatus = evaluateDllmPromotionGate({
      runs: config.promotionRuns ?? [],
      ...(config.arBaselineConfidenceFloor !== undefined
        ? { arBaselineConfidenceFloor: config.arBaselineConfidenceFloor }
        : {}),
    });
    this.sglangClient = new ByoSglangLladaClient({
      enabled: this.enabled,
      ...(config.sglangEndpointUrl ? { endpointUrl: config.sglangEndpointUrl } : {}),
      ...(config.sglangApiKey ? { apiKey: config.sglangApiKey } : {}),
      modelName: this.descriptor.hfRepo,
      ...(config.sglangTimeoutMs !== undefined ? { timeoutMs: config.sglangTimeoutMs } : {}),
      ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
    });
  }

  private resolveAndValidateDescriptor(
    input: BlockDiffusionSidecarDescriptor | BlockDiffusionModelId,
  ): BlockDiffusionSidecarDescriptor {
    const candidate =
      typeof input === "string"
        ? BLOCK_DIFFUSION_SIDECAR_CATALOG.find((m) => m.id === input)
        : input;
    if (!candidate) {
      throw new Error(
        `Unknown block-diffusion sidecar model "${String(input)}": only Apache-2.0 catalog models (${BLOCK_DIFFUSION_SIDECAR_CATALOG.map((m) => m.id).join(", ")}) are permitted.`,
      );
    }
    const validation = validateBlockDiffusionModelCandidate(candidate);
    if (!validation.allowed) {
      throw new Error(
        `Refused block-diffusion sidecar model "${candidate.id}": ${validation.violations.join(" ")}`,
      );
    }
    return candidate;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled === true;
    this.sglangClient.configure({ enabled: this.enabled });
  }

  configureByoSglang(patch: { endpointUrl?: string; apiKey?: string; enabled?: boolean }): void {
    if (patch.enabled !== undefined) this.enabled = patch.enabled === true;
    this.sglangClient.configure({
      ...patch,
      enabled: this.enabled,
      modelName: this.descriptor.hfRepo,
    });
  }

  getByoSglangClient(): ByoSglangLladaClient {
    return this.sglangClient;
  }

  checkByoSglangHealth(): Promise<ByoSglangHealthResult> {
    return this.sglangClient.checkHealth();
  }

  executeByoSglangEdit(
    request: ByoSglangEditRequest,
    options: { arFallback: () => Promise<string> | string },
  ): Promise<ByoSglangEditResult> {
    return this.sglangClient.executeEdit(request, options);
  }

  selectModel(model: BlockDiffusionSidecarDescriptor | BlockDiffusionModelId): BlockDiffusionSidecarDescriptor {
    this.descriptor = this.resolveAndValidateDescriptor(model);
    this.sglangClient.configure({ modelName: this.descriptor.hfRepo });
    return this.descriptor;
  }

  getActiveDescriptor(): BlockDiffusionSidecarDescriptor {
    return this.descriptor;
  }

  /** Evaluates and records a new 3-run AR-parity promotion gate audit. */
  recordPromotionEvaluation(input: DllmPromotionGateInput): DllmPromotionGateResult {
    this.promotionStatus = evaluateDllmPromotionGate(input);
    return this.promotionStatus;
  }

  getPromotionStatus(): DllmPromotionGateResult {
    return this.promotionStatus;
  }

  /** Compiles and caches an Astra tool JSON Schema via `DConstrain`. */
  compileToolSchema(
    toolName: string,
    schema: DconstrainJsonSchema,
  ): CompiledDconstrainSchema {
    const compiled = compileToolSchemaToDconstrainFsa(toolName, schema, {
      blockSize: this.descriptor.defaultBlockSize,
    });
    this.compiledSchemaCache.set(`${toolName}:${compiled.schemaHashSha256}`, compiled);
    return compiled;
  }

  /**
   * Executes a localized code edit or short reply through the parallel block-diffusion scheduler,
   * cleanly falling back to AR baseline when disabled or when confidence drops.
   */
  executeEdit(
    request: BlockDiffusionEditRequest,
    options: { arFallback: () => string },
  ): BlockDiffusionEditResult {
    if (!this.enabled) {
      const fallbackOut = options.arFallback();
      return {
        modeUsed: "ar_fallback",
        fallbackReason: "sidecar_disabled_opt_in",
        modelId: this.descriptor.id,
        outputText: fallbackOut,
        tokenCount: request.proposedTokens.length,
        blockCount: 0,
        diffusionSteps: request.proposedTokens.length,
        arSequentialSteps: request.proposedTokens.length,
        stepSpeedup: 1,
        estimatedDiffusionMs: 0,
        estimatedArMs: 0,
        meanConfidence: 0,
        minConfidence: 0,
        wallClockMs: 0,
      };
    }

    return runParallelBlockDiffusionEdit(
      {
        ...request,
        blockSize: request.blockSize ?? this.descriptor.defaultBlockSize,
      },
      {
        modelId: this.descriptor.id,
        minConfidenceThreshold: this.minConfidenceThreshold,
        arFallback: options.arFallback,
      },
    );
  }

  /**
   * Executes a tool call candidate from the opt-in block-diffusion sidecar:
   * 1. Requires `enabled === true` (else AR fallback).
   * 2. Requires passing 3-run AR-parity promotion gate (`promotionStatus.toolExecutionAllowed`,
   *    hard-blocking dLLM tool execution and falling back to AR baseline on failure!).
   * 3. Compiles tool JSON Schema via `DConstrain` BEFORE decoding (`computeBlockPositionMasks`).
   * 4. Validates emitted JSON against `DConstrain` AND routes schema-valid JSON straight through
   *    `enforceDconstrainSecurityPipeline` (`ShadowIfcTracker`, `AgentSpecMonitor`, `permissions.ts`).
   */
  async executeConstrainedToolCall(input: {
    readonly toolName: string;
    readonly toolSchema: DconstrainJsonSchema;
    /** Generates candidate tool JSON given compiled `DConstrain` block-position masks. */
    readonly emitConstrainedJson: (
      compiled: CompiledDconstrainSchema,
      firstBlockMask: ReturnType<typeof computeBlockPositionMasks>,
    ) => Promise<string> | string;
    readonly policyContext: PolicyContext;
    readonly shadowIfc?: ShadowIfcObserver;
    readonly agentSpecMonitor?: AgentSpecMonitor;
    readonly argLabels?: readonly IfcValueLabel[];
    readonly controlFlowLabel?: IfcValueLabel;
    readonly arFallback?: (reason: string) => Promise<string> | string;
  }): Promise<BlockDiffusionToolExecutionResult> {
    if (!this.enabled) {
      const arOut = input.arFallback ? await input.arFallback("sidecar_disabled_opt_in") : undefined;
      return {
        modeUsed: "ar_fallback",
        allowed: false,
        fallbackToAr: true,
        promotionGate: this.promotionStatus,
        ...(arOut !== undefined ? { arFallbackOutput: arOut } : {}),
        reason: "Block-diffusion sidecar is disabled (opt-in); routed to AR baseline.",
      };
    }

    if (!this.promotionStatus.toolExecutionAllowed) {
      const arOut = input.arFallback ? await input.arFallback(this.promotionStatus.reason) : undefined;
      return {
        modeUsed: "ar_fallback",
        allowed: false,
        fallbackToAr: true,
        promotionGate: this.promotionStatus,
        ...(arOut !== undefined ? { arFallbackOutput: arOut } : {}),
        reason: this.promotionStatus.reason,
      };
    }

    const compiled = this.compileToolSchema(input.toolName, input.toolSchema);
    const firstBlockMask = computeBlockPositionMasks(compiled, 0);
    const rawToolJson = await input.emitConstrainedJson(compiled, firstBlockMask);

    const securityResult = await enforceDconstrainSecurityPipeline({
      compiledSchema: compiled,
      rawToolJson,
      policyContext: input.policyContext,
      ...(input.shadowIfc ? { shadowIfc: input.shadowIfc } : {}),
      ...(input.agentSpecMonitor ? { agentSpecMonitor: input.agentSpecMonitor } : {}),
      ...(input.argLabels ? { argLabels: input.argLabels } : {}),
      ...(input.controlFlowLabel ? { controlFlowLabel: input.controlFlowLabel } : {}),
    });

    if (!securityResult.schemaValid) {
      const arOut = input.arFallback ? await input.arFallback(securityResult.reason) : undefined;
      return {
        modeUsed: arOut !== undefined ? "ar_fallback" : "blocked",
        allowed: false,
        fallbackToAr: arOut !== undefined,
        promotionGate: this.promotionStatus,
        compiledSchemaHashSha256: compiled.schemaHashSha256,
        blockMaskSlotCount: compiled.blockSlots.length,
        securityResult,
        ...(arOut !== undefined ? { arFallbackOutput: arOut } : {}),
        reason: securityResult.reason,
      };
    }

    if (!securityResult.allowed) {
      // Security block/ask from Value-Level IFC, AgentSpecMonitor, or permissions.ts MUST NEVER
      // silently bypass into AR execution — return blocked/ask directly!
      return {
        modeUsed: "blocked",
        allowed: false,
        fallbackToAr: false,
        promotionGate: this.promotionStatus,
        compiledSchemaHashSha256: compiled.schemaHashSha256,
        blockMaskSlotCount: compiled.blockSlots.length,
        securityResult,
        reason: securityResult.reason,
      };
    }

    return {
      modeUsed: "block_diffusion_dconstrain",
      allowed: true,
      fallbackToAr: false,
      promotionGate: this.promotionStatus,
      compiledSchemaHashSha256: compiled.schemaHashSha256,
      blockMaskSlotCount: compiled.blockSlots.length,
      securityResult,
      reason: securityResult.reason,
    };
  }
}

// ─── Phase v8.2 Track 1: mainline block-diffusion graduation contract ─────────

/** Locked v8.2 graduation thresholds (roadmap v8 §2 Phase v8.2 Track 1 trigger (a)+(b)). */
export const BLOCK_DIFFUSION_MAINLINE_GRADUATION = Object.freeze({
  minDecodeSpeedupVsSpeculativeAr: 2.0,
  requiredGbnfJsonValidity: 1.0,
  maxEvalDeltaPts: 2.0,
  minEvalRuns: 3,
  minCasesPerRun: 248,
});

export interface BlockDiffusionMainlineEvidence {
  /** `llama-server` itself (no fork, no Python) advertises block-diffusion decoding. */
  readonly mainlineServerSupportsBlockDiffusion: boolean;
  /** True only when no Python runtime / permanent fork is required to serve the model. */
  readonly zeroPythonMainline: boolean;
  /** Measured sustained decode tok/s ratio vs v7 speculative AR (`ngram-mod` / `draft-mtp`). */
  readonly decodeSpeedupVsSpeculativeAr: number | null;
  /** Fraction of GBNF-constrained JSON outputs that parsed & validated (`[0, 1]`). */
  readonly gbnfJsonValidity: number | null;
  /** Absolute eval score delta vs AR baseline in percentage points (per run). */
  readonly evalDeltaPtsPerRun: readonly number[];
  readonly casesPerRun: number;
  /** SPDX audit of the candidate weights passed (`auditNextGenEngineWeightPins`). */
  readonly weightsSpdxVerified: boolean;
}

export type BlockDiffusionGraduationCode =
  | "GRADUATED"
  | "NO_MAINLINE_SERVER_SUPPORT"
  | "REQUIRES_PYTHON_OR_FORK"
  | "WEIGHTS_SPDX_UNVERIFIED"
  | "SPEEDUP_UNMEASURED"
  | "SPEEDUP_BELOW_2X"
  | "GBNF_VALIDITY_UNMEASURED"
  | "GBNF_VALIDITY_BELOW_100"
  | "INSUFFICIENT_EVAL_RUNS"
  | "EVAL_DELTA_TOO_LARGE";

export interface BlockDiffusionGraduationResult {
  readonly graduated: boolean;
  readonly code: BlockDiffusionGraduationCode;
  readonly reason: string;
  readonly failedChecks: readonly BlockDiffusionGraduationCode[];
}

/**
 * Fail-closed v8.2 graduation contract: block-diffusion may promote over the v7 speculative-AR
 * default ONLY when every check passes. Any missing measurement is a failure, never a pass.
 */
export function evaluateBlockDiffusionMainlineGraduation(
  evidence: BlockDiffusionMainlineEvidence,
): BlockDiffusionGraduationResult {
  const g = BLOCK_DIFFUSION_MAINLINE_GRADUATION;
  const failed: { code: BlockDiffusionGraduationCode; reason: string }[] = [];
  if (!evidence.mainlineServerSupportsBlockDiffusion) {
    failed.push({
      code: "NO_MAINLINE_SERVER_SUPPORT",
      reason: "Installed llama-server has no mainline block-diffusion decoding.",
    });
  }
  if (!evidence.zeroPythonMainline) {
    failed.push({ code: "REQUIRES_PYTHON_OR_FORK", reason: "Serving would require Python or a permanent fork." });
  }
  if (!evidence.weightsSpdxVerified) {
    failed.push({ code: "WEIGHTS_SPDX_UNVERIFIED", reason: "Candidate weights did not pass the SPDX pin audit." });
  }
  const speed = evidence.decodeSpeedupVsSpeculativeAr;
  if (speed === null || !Number.isFinite(speed)) {
    failed.push({ code: "SPEEDUP_UNMEASURED", reason: "No measured decode speedup vs speculative AR." });
  } else if (speed < g.minDecodeSpeedupVsSpeculativeAr) {
    failed.push({ code: "SPEEDUP_BELOW_2X", reason: `Decode speedup ${speed.toFixed(2)}x < 2.0x.` });
  }
  const gbnf = evidence.gbnfJsonValidity;
  if (gbnf === null || !Number.isFinite(gbnf)) {
    failed.push({ code: "GBNF_VALIDITY_UNMEASURED", reason: "No measured GBNF JSON validity." });
  } else if (gbnf < g.requiredGbnfJsonValidity) {
    failed.push({ code: "GBNF_VALIDITY_BELOW_100", reason: `GBNF JSON validity ${(gbnf * 100).toFixed(1)}% < 100%.` });
  }
  const runs = evidence.evalDeltaPtsPerRun.filter((d) => Number.isFinite(d));
  if (runs.length < g.minEvalRuns || evidence.casesPerRun < g.minCasesPerRun) {
    failed.push({
      code: "INSUFFICIENT_EVAL_RUNS",
      reason: `Need N>=${g.minEvalRuns} runs of >=${g.minCasesPerRun} cases (got ${runs.length} x ${evidence.casesPerRun}).`,
    });
  } else if (runs.some((d) => Math.abs(d) >= g.maxEvalDeltaPts)) {
    failed.push({ code: "EVAL_DELTA_TOO_LARGE", reason: `An eval run deviates >= ${g.maxEvalDeltaPts} pts from AR.` });
  }
  const first = failed[0];
  if (!first) {
    return {
      graduated: true,
      code: "GRADUATED",
      reason: "Mainline zero-Python block-diffusion passed >=2.0x, 100% GBNF, and <2 pt eval delta.",
      failedChecks: [],
    };
  }
  return {
    graduated: false,
    code: first.code,
    reason: `Block-diffusion stays gated behind speculative-AR fallback: ${failed.map((f) => f.reason).join(" ")}`,
    failedChecks: failed.map((f) => f.code),
  };
}
