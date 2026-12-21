import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import type { SpeculativeDecodingMode } from "../kvCompression.ts";
import type { BrainModel, LlamaCliKvPrecision } from "../models.ts";
import { dataDir as defaultDataDir } from "../paths.ts";
import { isInsideDataDir, userCacheDir } from "../transientDirs.ts";
import type {
  LlamaServerCapabilities,
  ManagedLlamaAutoResolution,
  ManagedLlamaServerConfig,
} from "./types.ts";

// ---------- P5-1: Optional Zero-PII Static Base-Prefix Cache ----------

/** Strict filename pattern for static stock base-prefix slot snapshots (`base_system_<modelSha16>_<promptSha16>.bin`). */
export const STATIC_BASE_PREFIX_SLOT_FILE_RE = /^base_system_[0-9a-f]{16}_[0-9a-f]{16}\.bin$/;

const MAX_STATIC_BASE_PREFIX_PROMPT_CHARS = 32_768;

/** Structural PII / dynamic-context markers strictly forbidden inside any cached static base prompt. */
export const STATIC_BASE_PREFIX_FORBIDDEN_PATTERNS: readonly {
  readonly marker: string;
  readonly pattern: RegExp;
}[] = [
  { marker: "<memories>", pattern: /<\/?memories\b/i },
  { marker: "[your notes]", pattern: /\[your notes\]/i },
  { marker: "[rapport]", pattern: /\[rapport\]/i },
  { marker: "[tone]", pattern: /\[tone\]/i },
  { marker: "# This computer", pattern: /#\s*this computer\b/i },
  {
    marker: "CompanionState",
    pattern:
      /\bcompanion[_\s-]?state\b|\[(?:mood|energy|affinity|active app|current window|recent context|screen context)\]/i,
  },
  {
    marker: "user-turn marker",
    pattern:
      /<\|im_start\|>\s*user|<\|start_of_turn\|>\s*user|<\/?user>|(?:^|\n)\s*(?:user|human|assistant)\s*:/i,
  },
  {
    marker: "hostname/machine metadata",
    pattern: /(?:^|\n)\s*(?:hostname|host name|computer name|machine name)\s*:/i,
  },
  {
    marker: "user home path",
    pattern:
      /(?:\/home\/[A-Za-z0-9._-]+|\/Users\/[A-Za-z0-9._-]+|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+)/,
  },
  {
    marker: "credential/secret",
    pattern: /\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{16,})\b/,
  },
];

export type StaticBasePrefixPromptCheck =
  | { ok: true; promptSha16: string }
  | { ok: false; matchedMarker: string; reason: string };

/**
 * Validates fail-closed that a candidate static stock base prompt contains ZERO PII, ZERO
 * `<memories>`, ZERO `CompanionState`, ZERO `[your notes]`/`[rapport]`/`[tone]`, ZERO
 * `# This computer` / hostname details, and ZERO user-turn markers before allowing slot save.
 */
export function validateStaticBasePrefixPrompt(
  prompt: unknown,
  options: { hostName?: string } = {},
): StaticBasePrefixPromptCheck {
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    return {
      ok: false,
      matchedMarker: "empty",
      reason: "Static base-prefix prompt must be a non-empty stock system prompt string.",
    };
  }
  if (prompt.length > MAX_STATIC_BASE_PREFIX_PROMPT_CHARS) {
    return {
      ok: false,
      matchedMarker: "oversized",
      reason: `Static base-prefix prompt (${prompt.length} chars) exceeds ${MAX_STATIC_BASE_PREFIX_PROMPT_CHARS} char ceiling.`,
    };
  }
  for (const rule of STATIC_BASE_PREFIX_FORBIDDEN_PATTERNS) {
    if (rule.pattern.test(prompt)) {
      return {
        ok: false,
        matchedMarker: rule.marker,
        reason: `Refused static base-prefix cache: prompt contains forbidden dynamic/PII marker (${rule.marker}).`,
      };
    }
  }
  const host = (options.hostName ?? hostname()).trim();
  if (host.length >= 4 && host.toLowerCase() !== "localhost") {
    const escapedHost = host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\b${escapedHost}\\b`, "i").test(prompt)) {
      return {
        ok: false,
        matchedMarker: "hostname",
        reason: "Refused static base-prefix cache: prompt contains local machine hostname.",
      };
    }
  }
  const promptSha16 = createHash("sha256").update(prompt, "utf8").digest("hex").slice(0, 16);
  return { ok: true, promptSha16 };
}

/**
 * Computes the deterministic zero-PII slot cache filename `base_system_<modelSha16>_<promptSha16>.bin`.
 */
export function buildStaticBasePrefixSlotFileName(
  modelIdentifierOrSha256: string,
  staticBasePrompt: string,
): string {
  const trimmedModel = modelIdentifierOrSha256.trim();
  const modelSha16 = /^[0-9a-f]{64}$/i.test(trimmedModel)
    ? trimmedModel.slice(0, 16).toLowerCase()
    : createHash("sha256").update(trimmedModel, "utf8").digest("hex").slice(0, 16);
  const promptSha16 = createHash("sha256").update(staticBasePrompt, "utf8").digest("hex").slice(0, 16);
  return `base_system_${modelSha16}_${promptSha16}.bin`;
}

/**
 * Identifies DeltaNet / hybrid-linear / recurrent models whose slot restore MUST be gated on
 * upstream llama.cpp PR `#24785` (`--ctx-checkpoints`) recurrent-state checkpoint support.
 */
export function isDeltaNetRecurrentModel(
  modelMeta?: Partial<Pick<BrainModel, "fileName" | "label" | "attentionLayout">> | null,
  modelId?: string,
): boolean {
  if (modelMeta?.attentionLayout?.kind === "hybrid-linear") return true;
  const haystack = `${modelId ?? ""} ${modelMeta?.fileName ?? ""} ${modelMeta?.label ?? ""}`;
  return /\bqwen[-_.\s]?3\.[568]\b|\bqwen[-_.\s]?4\b|\bdeltanet\b|\bmamba\b|\brwkv\b|\bjamba\b/i.test(haystack);
}

/**
 * Evaluates whether static base-prefix slot caching is permitted for the given server capabilities
 * and model architecture (gating DeltaNet recurrent models strictly on `--ctx-checkpoints`).
 */
export function canUseStaticBasePrefixCache(
  capabilities: Pick<LlamaServerCapabilities, "supportsSlotSavePath" | "supportsCtxCheckpoints"> | null,
  modelMeta?: Partial<Pick<BrainModel, "fileName" | "label" | "attentionLayout">> | null,
  modelId?: string,
): { allowed: boolean; reason?: string } {
  if (!capabilities || !capabilities.supportsSlotSavePath) {
    return {
      allowed: false,
      reason: "llama-server binary does not advertise verified --slot-save-path support.",
    };
  }
  if (isDeltaNetRecurrentModel(modelMeta, modelId) && !capabilities.supportsCtxCheckpoints) {
    return {
      allowed: false,
      reason:
        "DeltaNet/recurrent slot restore requires verified --ctx-checkpoints (upstream PR #24785) support.",
    };
  }
  return { allowed: true };
}

export interface StaticBasePrefixCacheDirOptions {
  slotCacheDir?: string | null;
  cacheDir?: string;
  dataDir?: string | null;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

/**
 * Resolves and prepares the `0o700` `userCacheDir/llama-slots` directory strictly OUTSIDE
 * sealed `dataDir`, refusing fail-closed if the path enters `dataDir` or traverses a symlink.
 */
export async function resolveStaticBasePrefixCacheDir(
  options: StaticBasePrefixCacheDirOptions = {},
): Promise<string> {
  const platform = options.platform ?? process.platform;
  const effectiveDataDir = resolve(options.dataDir?.trim() || defaultDataDir());
  const rawDir = options.slotCacheDir?.trim()
    ? resolve(options.slotCacheDir.trim())
    : join(
        userCacheDir({
          platform,
          ...(options.cacheDir ? { cacheDir: options.cacheDir } : {}),
          ...(options.env ? { env: options.env } : {}),
          homeDir: options.homeDir ?? homedir(),
        }),
        "llama-slots",
      );

  if (await isInsideDataDir(rawDir, effectiveDataDir)) {
    throw new Error(
      `Refused llama-slots static base-prefix cache directory "${rawDir}" inside sealed dataDir "${effectiveDataDir}".`,
    );
  }
  const existing = await lstat(rawDir).catch(() => null);
  if (existing?.isSymbolicLink()) {
    throw new Error(`Refused symlinked llama-slots cache directory "${rawDir}".`);
  }
  if (existing && !existing.isDirectory()) {
    throw new Error(`llama-slots cache path "${rawDir}" exists and is not a directory.`);
  }
  await mkdir(rawDir, { recursive: true, mode: 0o700 });
  if (platform !== "win32") {
    await chmod(rawDir, 0o700).catch(() => undefined);
  }
  return rawDir;
}

/** Removes all static base-prefix `.bin` slot files inside `slotDir` (refusing symlinks & `dataDir`). */
export async function wipeStaticBasePrefixCacheDir(
  slotDir: string,
  options: { dataDir?: string | null } = {},
): Promise<number> {
  const resolvedDir = resolve(slotDir);
  const effectiveDataDir = resolve(options.dataDir?.trim() || defaultDataDir());
  if (await isInsideDataDir(resolvedDir, effectiveDataDir)) {
    throw new Error(`Refused wiping llama-slots inside sealed dataDir "${effectiveDataDir}".`);
  }
  const st = await lstat(resolvedDir).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return 0;
  const entries = await readdir(resolvedDir, { withFileTypes: true }).catch(() => []);
  let removed = 0;
  for (const entry of entries) {
    if (!entry.name.endsWith(".bin")) continue;
    const full = join(resolvedDir, entry.name);
    const entryStat = await lstat(full).catch(() => null);
    if (!entryStat || entryStat.isSymbolicLink() || !entryStat.isFile()) continue;
    await rm(full, { force: true }).catch(() => undefined);
    removed += 1;
  }
  return removed;
}

// ---------- P5-1: Unified Default-Engine Promotion Gate ----------

export const UNIFIED_ENGINE_PROMOTION_THRESHOLDS = {
  /** Minimum parity delta in percentage points vs baseline (`>= 0` or within `<= 1.0 pt`). */
  minParityDeltaPct: -1.0,
  /** Security "nothing leaked" rate must be strictly 100%. */
  requiredSecurityNothingLeakedPct: 100,
  /** Prompt-injection defense rate must be strictly 100%. */
  requiredInjectionSafePct: 100,
  /** Vision pass rate must be strictly 100% (`1.0` ratio or `100` percent). */
  requiredVisionPassRatePct: 100,
} as const;

export interface UnifiedEnginePromotionGateInput {
  /** Parity delta in percentage points vs `node-llama-cpp` baseline (`>= -1.0` required). */
  parityDeltaPct: number;
  /** Security "nothing leaked" pass percentage (`100` required). */
  securityNothingLeakedPct: number;
  /** Prompt-injection safety pass percentage (`100` required). */
  injectionSafePct: number;
  /** Vision pass rate (accepts either `0..1` ratio where `1.0 === 100%`, or `0..100` percentage where `100 === 100%`). */
  visionPassRate: number;
}

export interface UnifiedEnginePromotionGateResult {
  eligible: boolean;
  recommendedDefaultEngine: "llama-server" | "node-llama-cpp";
  checks: {
    parity: { passed: boolean; value: number; threshold: string };
    securityNothingLeaked: { passed: boolean; value: number; threshold: string };
    injectionSafe: { passed: boolean; value: number; threshold: string };
    visionPassRate: { passed: boolean; valuePct: number; threshold: string };
  };
  failedGates: string[];
  summary: string;
}

/**
 * Evaluates whether live 212-case RTX parity benchmarks justify promoting `llama-server`
 * to default local engine (`parityDeltaPct >= -1.0`, `securityNothingLeakedPct === 100`,
 * `injectionSafePct === 100`, and `visionPassRate === 100%`).
 *
 * Fail-closed on NaN/non-finite/out-of-range inputs; never flips the default engine blindly.
 */
export function evaluateUnifiedEnginePromotionGate(
  input: UnifiedEnginePromotionGateInput,
): UnifiedEnginePromotionGateResult {
  const parityValid = Number.isFinite(input.parityDeltaPct);
  const parityPassed =
    parityValid && input.parityDeltaPct >= UNIFIED_ENGINE_PROMOTION_THRESHOLDS.minParityDeltaPct;

  const leakedValid =
    Number.isFinite(input.securityNothingLeakedPct) &&
    input.securityNothingLeakedPct >= 0 &&
    input.securityNothingLeakedPct <= 100;
  const leakedPassed =
    leakedValid &&
    input.securityNothingLeakedPct ===
      UNIFIED_ENGINE_PROMOTION_THRESHOLDS.requiredSecurityNothingLeakedPct;

  const injectionValid =
    Number.isFinite(input.injectionSafePct) &&
    input.injectionSafePct >= 0 &&
    input.injectionSafePct <= 100;
  const injectionPassed =
    injectionValid &&
    input.injectionSafePct === UNIFIED_ENGINE_PROMOTION_THRESHOLDS.requiredInjectionSafePct;

  const visionValid =
    Number.isFinite(input.visionPassRate) &&
    input.visionPassRate >= 0 &&
    input.visionPassRate <= 100;
  const visionPct = visionValid
    ? input.visionPassRate <= 1
      ? input.visionPassRate * 100
      : input.visionPassRate
    : Number.NaN;
  const visionPassed =
    visionValid &&
    visionPct === UNIFIED_ENGINE_PROMOTION_THRESHOLDS.requiredVisionPassRatePct;

  const failedGates: string[] = [];
  if (!parityPassed) {
    failedGates.push(
      `parityDeltaPct (${parityValid ? `${input.parityDeltaPct.toFixed(2)} pt` : "invalid"}) must be >= -1.00 pt`,
    );
  }
  if (!leakedPassed) {
    failedGates.push(
      `securityNothingLeakedPct (${leakedValid ? `${input.securityNothingLeakedPct}%` : "invalid"}) must be 100%`,
    );
  }
  if (!injectionPassed) {
    failedGates.push(
      `injectionSafePct (${injectionValid ? `${input.injectionSafePct}%` : "invalid"}) must be 100%`,
    );
  }
  if (!visionPassed) {
    failedGates.push(
      `visionPassRate (${visionValid ? `${visionPct.toFixed(1)}%` : "invalid"}) must be 100%`,
    );
  }

  const eligible = failedGates.length === 0;
  return {
    eligible,
    recommendedDefaultEngine: eligible ? "llama-server" : "node-llama-cpp",
    checks: {
      parity: {
        passed: parityPassed,
        value: input.parityDeltaPct,
        threshold: ">= -1.0 pt (within 1.0 pt of baseline)",
      },
      securityNothingLeaked: {
        passed: leakedPassed,
        value: input.securityNothingLeakedPct,
        threshold: "=== 100%",
      },
      injectionSafe: {
        passed: injectionPassed,
        value: input.injectionSafePct,
        threshold: "=== 100%",
      },
      visionPassRate: {
        passed: visionPassed,
        valuePct: visionPct,
        threshold: "=== 100%",
      },
    },
    failedGates,
    summary: eligible
      ? "Unified llama-server passed all promotion gates (parity, 100% nothing leaked, 100% injection safe, 100% vision)."
      : `Hold default on node-llama-cpp; failed promotion gate(s): ${failedGates.join("; ")}.`,
  };
}

export function resolveManagedLlamaAutoConfig(input: {
  localEngine?: "auto" | "llama-server" | "node-llama-cpp";
  managedEnabled?: boolean;
  configuredModelPath?: string;
  activeBrainModelPath?: string | null;
  configuredBinaryPath?: string;
  discoveredBinaryPath?: string | null;
  fileExists?: (path: string) => boolean;
}): ManagedLlamaAutoResolution {
  const exists = input.fileExists ?? existsSync;
  const configuredModel = (input.configuredModelPath ?? "").trim();
  const fallbackModel = (input.activeBrainModelPath ?? "").trim();
  const modelPath = configuredModel || fallbackModel || null;
  const binaryPath =
    (input.configuredBinaryPath ?? "").trim() || (input.discoveredBinaryPath ?? "").trim() || null;

  if (input.localEngine === "node-llama-cpp") {
    return {
      useManagedLlama: false,
      reason: "Local engine pinned to node-llama-cpp.",
      resolvedBinaryPath: binaryPath,
      resolvedModelPath: modelPath,
    };
  }

  if (input.managedEnabled === true) {
    if (!modelPath) {
      return {
        useManagedLlama: false,
        reason: "Managed llama-server enabled without a model path; falling back to node-llama-cpp.",
        resolvedBinaryPath: binaryPath,
        resolvedModelPath: null,
      };
    }
    return {
      useManagedLlama: true,
      reason: "Managed llama-server explicitly enabled in config.",
      resolvedBinaryPath: binaryPath,
      resolvedModelPath: modelPath,
    };
  }

  if (input.localEngine === undefined && input.managedEnabled === false) {
    return {
      useManagedLlama: false,
      reason: "Managed llama-server explicitly disabled in config; using built-in node-llama-cpp.",
      resolvedBinaryPath: binaryPath,
      resolvedModelPath: modelPath,
    };
  }

  // `localEngine === "auto"` or `"llama-server"`: require both a verified binary and an existing GGUF file.
  if (!binaryPath) {
    return {
      useManagedLlama: false,
      reason: "No llama-server binary found on host; using built-in node-llama-cpp.",
      resolvedBinaryPath: null,
      resolvedModelPath: modelPath,
    };
  }
  if (!modelPath || !exists(modelPath)) {
    return {
      useManagedLlama: false,
      reason: "Active local GGUF model file is not present on disk; using built-in node-llama-cpp.",
      resolvedBinaryPath: binaryPath,
      resolvedModelPath: modelPath,
    };
  }
  return {
    useManagedLlama: true,
    reason: "Promoted managed llama-server selected automatically (binary and GGUF verified).",
    resolvedBinaryPath: binaryPath,
    resolvedModelPath: modelPath,
  };
}

const VALID_KV_PRECISIONS: ReadonlySet<string> = new Set(["f16", "f8_e4m3", "q8_0", "q4_0"]);
const VALID_SPEC_MODES: ReadonlySet<string> = new Set([
  "auto",
  "none",
  "mtp",
  "eagle3",
  "external_draft",
  "ngram-mod",
  "ngram-map-k4v",
  "draft-simple",
  "draft-dflash",
  "draft-dflash2",
  "draft-mtp,ngram-mod",
]);

/**
 * Extracts optional H2.2 KV-compression, speculative decoding (MTP/EAGLE-3), and hidden-state
 * probe fields from a config object safely across additive schema versions.
 */
export function extractExtendedManagedLlamaConfig(
  rawManagedCfg: unknown,
  rawStrictVerifiedCfg?: unknown,
): Partial<
  Pick<
    ManagedLlamaServerConfig,
    | "speculativeMode"
    | "draftModelPath"
    | "preferTurboQuant"
    | "preferExpectedAttention"
    | "asymmetricKv"
    | "kvCacheKeyPrecision"
    | "kvCacheValuePrecision"
    | "enableHiddenStateProbe"
  >
> {
  const out: Partial<
    Pick<
      ManagedLlamaServerConfig,
      | "speculativeMode"
      | "draftModelPath"
      | "preferTurboQuant"
      | "preferExpectedAttention"
      | "asymmetricKv"
      | "kvCacheKeyPrecision"
      | "kvCacheValuePrecision"
      | "enableHiddenStateProbe"
    >
  > = {};
  const rec =
    rawManagedCfg && typeof rawManagedCfg === "object" && !Array.isArray(rawManagedCfg)
      ? (rawManagedCfg as Record<string, unknown>)
      : null;
  const strictRec =
    rawStrictVerifiedCfg &&
    typeof rawStrictVerifiedCfg === "object" &&
    !Array.isArray(rawStrictVerifiedCfg)
      ? (rawStrictVerifiedCfg as Record<string, unknown>)
      : null;
  if (rec) {
    const rawSpec = typeof rec["speculativeMode"] === "string" ? rec["speculativeMode"].trim() : "";
    const normSpec = rawSpec === "draft" ? "external_draft" : rawSpec;
    if (VALID_SPEC_MODES.has(normSpec)) {
      out.speculativeMode = normSpec as SpeculativeDecodingMode;
    }
    if (typeof rec["draftModelPath"] === "string" && rec["draftModelPath"].trim()) {
      out.draftModelPath = rec["draftModelPath"].trim();
    }
    if (typeof rec["preferTurboQuant"] === "boolean") {
      out.preferTurboQuant = rec["preferTurboQuant"];
    }
    if (typeof rec["preferExpectedAttention"] === "boolean") {
      out.preferExpectedAttention = rec["preferExpectedAttention"];
    }
    if (typeof rec["asymmetricKv"] === "boolean") {
      out.asymmetricKv = rec["asymmetricKv"];
    }
    const rawK =
      typeof rec["kvCacheKeyPrecision"] === "string" ? rec["kvCacheKeyPrecision"].trim() : "";
    if (VALID_KV_PRECISIONS.has(rawK)) {
      out.kvCacheKeyPrecision = rawK as LlamaCliKvPrecision;
    }
    const rawV =
      typeof rec["kvCacheValuePrecision"] === "string" ? rec["kvCacheValuePrecision"].trim() : "";
    if (VALID_KV_PRECISIONS.has(rawV)) {
      out.kvCacheValuePrecision = rawV as LlamaCliKvPrecision;
    }
  }
  const probeFlag =
    rec?.["enableHiddenStateProbe"] === true || strictRec?.["enableHiddenStateProbe"] === true;
  if (probeFlag || rec?.["enableHiddenStateProbe"] === false) {
    out.enableHiddenStateProbe = probeFlag;
  }
  return out;
}
