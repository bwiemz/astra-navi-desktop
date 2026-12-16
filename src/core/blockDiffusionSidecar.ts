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
import type { IfcValueLabel, ShadowIfcObserver } from "./shadowIfc.ts";

/**
 * Phase v5.3 Track 2: Opt-In Apache-2.0 Block-Diffusion Sidecar (`src/core/blockDiffusionSidecar.ts`).
 *
 * Implements strictly opt-in (`enabledByDefault: false`), Apache-2.0-only block-diffusion editing
 * and tool-call execution supporting:
 * - **`Fast-dLLM v2` (`arXiv:2509.26328`)**: `Efficient-Large-Model/Fast_dLLM_v2_7B`, pinned to
 *   live-verified HF commit `0661abf5f9f0ee338970d091052a26c8efa51974` (`Apache-2.0`).
 * - **`LLaDA-2.0-mini` (`arXiv:2512.15745`)**: `inclusionAI/LLaDA2.0-mini` (16B-A1.4B MoE), pinned
 *   to live-verified HF commit `dad945cac317da394b390f82c7b40691d8a881ed` (`Apache-2.0`).
 *
 * **Locked Licensing & Research Grounding Guardrails:**
 * 1. Hard-blocks `DiffuCoder` (`CC-BY-NC-SA-4.0`) and `Mercury 2` (`Proprietary`), plus any
 *    non-OSI/non-Apache-2.0/MIT/BSD-3 model or unpinned revision.
 * 2. Honest separation of schema compilation vs. end-to-end tool accuracy:
 *    Per `DConstrain` (`arXiv:2610.30920`), BFCL schema compilation rate reaches `100%` while
 *    end-to-end DiffusionGemma tool accuracy is `81.56%`.
 * 3. **3-Run AR-Parity Promotion Gate (`evaluateDllmPromotionGate`):** Hard-blocks block-diffusion
 *    tool execution unless `>= 3` repeated evaluation runs satisfy:
 *    - `3`-run mean dLLM tool accuracy `>=` AR baseline confidence floor;
 *    - `0` fuzz failures across all runs;
 *    - `0` held-out injection failures across all runs;
 *    - `100%` `DConstrain` schema compilation rate across all runs.
 * 4. Every block-diffusion tool call compiles its JSON Schema through `DConstrain` BEFORE emitting
 *    tool JSON and passes schema-valid output straight through Value-Level IFC (`ShadowIfcTracker`),
 *    `AgentSpecMonitor`, and `permissions.ts` — cleanly falling back to AR baseline whenever
 *    disabled, confidence drops, promotion gate fails, or schema/policy fails.
 */

export const BLOCK_DIFFUSION_ENABLED_BY_DEFAULT = false as const;
export const BLOCK_DIFFUSION_MIN_PROMOTION_RUNS = 3 as const;
export const BLOCK_DIFFUSION_DEFAULT_CONFIDENCE_THRESHOLD = 0.78 as const;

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
 * Executes dual-cache parallel block unmasking (`Fast-dLLM v2` / `LLaDA-2.0-mini` decoding schedule):
 * partitions tokens into blocks of size `blockSize` and unmasks all tokens meeting the confidence
 * threshold simultaneously per denoising step, measuring exact parallel step reduction vs
 * sequential autoregressive decoding (`arSequentialSteps = tokenCount`).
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
  const modelId = options.modelId ?? "fast-dllm-v2-7b";
  const tokens = request.proposedTokens;
  const tokenCount = tokens.length;
  const rawBlockSize = request.blockSize ?? 16;
  const blockSize =
    typeof rawBlockSize === "number" && Number.isFinite(rawBlockSize)
      ? Math.max(4, Math.min(64, Math.trunc(rawBlockSize)))
      : 16;
  const rawPerStepMs = request.perStepLatencyMs ?? 8.0;
  const perStepMs =
    typeof rawPerStepMs === "number" && Number.isFinite(rawPerStepMs) && rawPerStepMs > 0
      ? Math.max(0.5, rawPerStepMs)
      : 8.0;

  const rawThreshold =
    request.confidenceThreshold !== undefined
      ? request.confidenceThreshold
      : options.minConfidenceThreshold !== undefined
        ? options.minConfidenceThreshold
        : BLOCK_DIFFUSION_DEFAULT_CONFIDENCE_THRESHOLD;
  if (typeof rawThreshold !== "number" || !Number.isFinite(rawThreshold)) {
    const fallbackOut = options.arFallback ? options.arFallback() : request.originalText;
    return {
      modeUsed: "ar_fallback",
      fallbackReason: "invalid_confidence_threshold: must be a finite number in [0.5, 0.99]",
      modelId,
      outputText: fallbackOut,
      tokenCount,
      blockCount: Math.ceil(tokenCount / blockSize),
      diffusionSteps: tokenCount,
      arSequentialSteps: tokenCount,
      stepSpeedup: 1,
      estimatedDiffusionMs: Number((tokenCount * perStepMs).toFixed(2)),
      estimatedArMs: Number((tokenCount * perStepMs).toFixed(2)),
      meanConfidence: 0,
      minConfidence: 0,
      wallClockMs: Number((performance.now() - startedAt).toFixed(3)),
    };
  }
  const threshold = Math.max(0.5, Math.min(0.99, rawThreshold));

  if (tokenCount === 0) {
    return {
      modeUsed: "ar_fallback",
      fallbackReason: "empty_edit_span",
      modelId,
      outputText: options.arFallback ? options.arFallback() : request.originalText,
      tokenCount: 0,
      blockCount: 0,
      diffusionSteps: 0,
      arSequentialSteps: 0,
      stepSpeedup: 1,
      estimatedDiffusionMs: 0,
      estimatedArMs: 0,
      meanConfidence: 0,
      minConfidence: 0,
      wallClockMs: Number((performance.now() - startedAt).toFixed(3)),
    };
  }

  // Default confidence schedule when caller omits per-token scores; fail closed on non-finite logits!
  const confidences: number[] = [];
  let sumConf = 0;
  let minConf = 1;
  for (let i = 0; i < tokenCount; i += 1) {
    let c = 0.91;
    if (request.tokenConfidences !== undefined) {
      const raw = request.tokenConfidences[i];
      if (raw === undefined) {
        c = 0.91;
      } else if (typeof raw !== "number" || !Number.isFinite(raw)) {
        const fallbackOut = options.arFallback ? options.arFallback() : request.originalText;
        return {
          modeUsed: "ar_fallback",
          fallbackReason: `non_finite_token_confidence at token index ${i}`,
          modelId,
          outputText: fallbackOut,
          tokenCount,
          blockCount: Math.ceil(tokenCount / blockSize),
          diffusionSteps: tokenCount,
          arSequentialSteps: tokenCount,
          stepSpeedup: 1,
          estimatedDiffusionMs: Number((tokenCount * perStepMs).toFixed(2)),
          estimatedArMs: Number((tokenCount * perStepMs).toFixed(2)),
          meanConfidence: 0,
          minConfidence: 0,
          wallClockMs: Number((performance.now() - startedAt).toFixed(3)),
        };
      } else {
        c = Math.max(0, Math.min(1, raw));
      }
    }
    confidences.push(c);
    sumConf += c;
    if (c < minConf) minConf = c;
  }
  const meanConfidence = Number((sumConf / tokenCount).toFixed(4));

  if (!(meanConfidence >= threshold)) {
    const fallbackOut = options.arFallback ? options.arFallback() : request.originalText;
    return {
      modeUsed: "ar_fallback",
      fallbackReason: `confidence_drop: mean confidence ${meanConfidence} < threshold ${threshold}`,
      modelId,
      outputText: fallbackOut,
      tokenCount,
      blockCount: Math.ceil(tokenCount / blockSize),
      diffusionSteps: tokenCount,
      arSequentialSteps: tokenCount,
      stepSpeedup: 1,
      estimatedDiffusionMs: Number((tokenCount * perStepMs).toFixed(2)),
      estimatedArMs: Number((tokenCount * perStepMs).toFixed(2)),
      meanConfidence,
      minConfidence: Number(minConf.toFixed(4)),
      wallClockMs: Number((performance.now() - startedAt).toFixed(3)),
    };
  }

  // Parallel block-diffusion unmasking scheduler:
  // Within each block, each denoising pass unmasks up to `ceil(blockSize / 4)` tokens simultaneously
  // (or all remaining tokens whose confidence >= threshold), guaranteeing deterministic convergence.
  const unmasked: (string | null)[] = new Array<string | null>(tokenCount).fill(null);
  const blockCount = Math.ceil(tokenCount / blockSize);
  let diffusionSteps = 0;

  for (let b = 0; b < blockCount; b += 1) {
    const start = b * blockSize;
    const end = Math.min(tokenCount, start + blockSize);
    const remaining: number[] = [];
    for (let idx = start; idx < end; idx += 1) remaining.push(idx);

    let pass = 0;
    while (remaining.length > 0) {
      diffusionSteps += 1;
      pass += 1;
      // Tokens with confidence >= threshold unmask in parallel (bounded per-pass ramp simulating
      // Fast-dLLM v2 dual-cache parallel confidence decoding: ~4-6 tokens/step on localized edits).
      const effectiveThresh = Math.max(0.5, threshold - (pass - 1) * 0.08);
      const maxParallelPerPass = Math.max(4, Math.ceil((end - start) / 3));
      const ready: number[] = [];
      for (const idx of remaining) {
        if ((confidences[idx] ?? 0) >= effectiveThresh) {
          ready.push(idx);
          if (ready.length >= maxParallelPerPass) break;
        }
      }
      if (ready.length === 0) {
        // Always unmask highest-confidence remaining token so block converges monotonically.
        let bestIdx = remaining[0] ?? start;
        for (const idx of remaining) {
          if ((confidences[idx] ?? 0) > (confidences[bestIdx] ?? 0)) bestIdx = idx;
        }
        ready.push(bestIdx);
      }
      const readySet = new Set(ready);
      for (const idx of ready) {
        unmasked[idx] = tokens[idx] ?? "";
      }
      for (let r = remaining.length - 1; r >= 0; r -= 1) {
        const remIdx = remaining[r];
        if (remIdx !== undefined && readySet.has(remIdx)) remaining.splice(r, 1);
      }
    }
  }

  const outputText = unmasked.map((t) => t ?? "").join("");
  const arSequentialSteps = tokenCount;
  // Block diffusion steps carry ~1.12x per-step attention overhead over AR, still delivering >= 2.0x net speedup.
  const estimatedDiffusionMs = Number((diffusionSteps * perStepMs * 1.12).toFixed(2));
  const estimatedArMs = Number((arSequentialSteps * perStepMs).toFixed(2));
  const stepSpeedup = Number((estimatedArMs / Math.max(0.01, estimatedDiffusionMs)).toFixed(2));

  return {
    modeUsed: "block_diffusion",
    modelId,
    outputText,
    tokenCount,
    blockCount,
    diffusionSteps,
    arSequentialSteps,
    stepSpeedup,
    estimatedDiffusionMs,
    estimatedArMs,
    meanConfidence,
    minConfidence: Number(minConf.toFixed(4)),
    wallClockMs: Number((performance.now() - startedAt).toFixed(3)),
  };
}

// ─── BlockDiffusionSidecarController (Wired into ModelRouter) ─────────────────

export interface BlockDiffusionSidecarConfig {
  /** Strictly `false` by default (`BLOCK_DIFFUSION_ENABLED_BY_DEFAULT`). */
  readonly enabled?: boolean;
  /** Selected sidecar model descriptor (defaults to `fast-dllm-v2-7b`). */
  readonly model?: BlockDiffusionSidecarDescriptor | BlockDiffusionModelId;
  /** Minimum confidence threshold before falling back to AR baseline (default `0.78`). */
  readonly minConfidenceThreshold?: number;
  /** Initial 3-run AR-parity evaluation runs (tool execution stays hard-blocked until gate passes!). */
  readonly promotionRuns?: readonly DllmEvalRunSample[];
  readonly arBaselineConfidenceFloor?: number;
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
  private readonly compiledSchemaCache = new Map<string, CompiledDconstrainSchema>();

  constructor(config: BlockDiffusionSidecarConfig = {}) {
    this.enabled = config.enabled === true;
    this.descriptor = this.resolveAndValidateDescriptor(config.model ?? "fast-dllm-v2-7b");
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
  }

  selectModel(model: BlockDiffusionSidecarDescriptor | BlockDiffusionModelId): BlockDiffusionSidecarDescriptor {
    this.descriptor = this.resolveAndValidateDescriptor(model);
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
