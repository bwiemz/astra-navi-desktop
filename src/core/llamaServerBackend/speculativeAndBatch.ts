import { lstatSync, statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, parse, resolve, sep } from "node:path";
import {
  isSafeDraftModelGgufPath,
  pinnedDraftLaunchShape,
  resolveSpeculativeDecodingArgs,
  type SpeculativeDecodingMode,
} from "../kvCompression.ts";
import {
  findPinnedSpeculativeDraftByFileName,
  resolveMtpLaunchConfig,
  resolveSpeculativeDraftForModel,
  SPECULATIVE_DRAFT_VRAM_RESERVE_GB,
  speculativeDraftVramGb,
  type BrainModel,
  type LlamaCliKvPrecision,
  type SpeculativeDraftSpecType,
} from "../models.ts";
import {
  digestOfFile,
  fileMatchesPin,
  recordPinVerified,
  verifiedMarkerPath,
} from "../pinnedDigest.ts";
import { estimateManagedLlamaResourceFootprint } from "./resourceFootprint.ts";
import { isDeltaNetRecurrentModel } from "./staticPrefixCache.ts";
import {
  DEFAULT_PARALLEL_SLOTS,
  type LlamaServerCapabilities,
  type ManagedLlamaServerConfig,
  type UnusedDraft,
} from "./types.ts";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const HEX64_RE = /^[0-9a-f]{64}$/;

/**
 * Centralized production defaults for Track 2 lossless speculative decoding, prefill micro-batch
 * sizing, suffix KV reuse, and VRAM budget guardrails (aligned with RTX PRO 4500 sweeps).
 */
export const PERF_ENGINE_DEFAULTS = {
  /** Logical prefill batch size (`-b`) on > 8 GB GPUs. */
  gpuBatchSize: 2048,
  /** Physical prefill micro-batch size (`-ub`) on > 8 GB GPUs. */
  gpuUbatchSize: 1024,
  /** Graceful scale-down batch size (`-b`) on <= 8 GB VRAM cards. */
  tightVramBatchSize: 1024,
  /** Graceful scale-down micro-batch size (`-ub`) on <= 8 GB VRAM cards. */
  tightVramUbatchSize: 512,
  /**
   * Free card memory beside the brain below which the micro-batch drops to 512 on bigger cards
   * too: the 1.5 GiB reserve plus her voice and the picture reader, which load after the brain.
   * Measured on the card, 512 and 1024 read a prompt equally fast and 512 takes 116 MiB less.
   */
  roomyVramSpareBytes: 6 * GIB,
  /** Hard VRAM ceiling (8.5 GiB) at or below which GPU draft/MTP models are strictly blocked. */
  tightVramCeilingBytes: Math.round(8.5 * GIB),
  /** Additional GPU VRAM headroom required to safely activate native `--spec-type draft-mtp`. */
  mtpExtraVramReserveBytes: 900 * MIB,
  /** OS/compositor VRAM safety reserve kept free before loading GPU draft weights. */
  vramSafetyReserveBytes: Math.round(SPECULATIVE_DRAFT_VRAM_RESERVE_GB * GIB),
  /** Minimum total GPU VRAM (23.5 GiB) for Qwen4 f16 KV (+10% decode speed, only +178 MiB KV @ 16K). */
  qwen4F16KvMinVramBytes: Math.round(23.5 * GIB),
  /** Default `--spec-draft-n-max` for native MTP heads (Qwen3.6=4, Qwen4 built-in=2 / standalone=4, Qwen3.8=3). */
  mtpDraftTokens: 3,
  /** Default `--spec-draft-n-max` for DFlash parallel block drafters (4B/9B measured optimum n=6). */
  dflashDraftTokens: 6,
  /** Default `--spec-draft-n-max` for DFlash-2 parallel block drafters (27B/Muse measured optimum n=15). */
  dflash2DraftTokens: 15,
  /** Default `--spec-draft-n-max` for autoregressive same-family draft models. */
  simpleDraftTokens: 5,
  /** Default `--spec-draft-p-min` greedy probability floor for autoregressive draft models. */
  simpleDraftPMin: 0.5,
  /** Lossless rejection sampling mode (`--spec-draft-sampling probabilistic`: +35-55% decode at T=0.7). */
  specDraftSampling: "probabilistic" as const,
  /** Default `--cache-reuse` minimum chunk size in tokens for KV-shift-compatible models. */
  cacheReuseTokensDefault: 256,
  /** Prefer verified on-disk DFlash/DFlash-2 drafter over built-in MTP when both are supported. */
  preferDflashOverBuiltInMtp: true,
  /**
   * Auto `ngram-mod` fallback disabled by default (RTX PRO 4500 sweep measured slight regression on
   * short chat: 191.5 -> 186.3 tok/s with 0 drafts at default n-match 24); explicit `ngram-mod` remains supported.
   */
  enableAutoNgramModFallback: false,
} as const;

/**
 * Walks every component of `absPath` to verify neither the target nor any existing ancestor is a
 * symlink (tolerating macOS `/var`, `/tmp`, `/etc` OS-root aliases).
 */
export function hasSafeNonSymlinkDraftPath(
  absPath: string,
  requireTargetExists: boolean,
): boolean {
  const normalized = resolve(absPath);
  const parsed = parse(normalized);
  const rel = normalized.slice(parsed.root.length);
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return false;

  let cur = parsed.root;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] ?? "";
    cur = i === 0 ? `${parsed.root}${part}` : `${cur}${cur.endsWith(sep) ? "" : sep}${part}`;
    const isFinal = i === parts.length - 1;
    if (
      !isFinal &&
      process.platform === "darwin" &&
      (cur === "/var" || cur === "/tmp" || cur === "/etc")
    ) {
      continue;
    }
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) return false;
      if (isFinal) {
        if (!st.isFile()) return false;
      } else if (!st.isDirectory()) {
        return false;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        return !requireTargetExists;
      }
      return false;
    }
  }
  return true;
}

/** Whether a draft may be run from this path; the file need not be there yet. */
export function draftMayRunFrom(path: string): boolean {
  return hasSafeDraftPathText(path) && hasSafeNonSymlinkDraftPath(path, false);
}

/** An absolute `.gguf` path on this computer: no network share, `..` or control characters. */
function hasSafeDraftPathText(path: string): boolean {
  return isSafeDraftModelGgufPath(path) && !path.startsWith("\\\\") && !path.startsWith("//");
}

async function draftMarkerMatches(filePath: string, expectedHex: string): Promise<boolean> {
  try {
    const [raw, info] = await Promise.all([
      readFile(verifiedMarkerPath(filePath), "utf8"),
      stat(filePath),
    ]);
    const parsed = JSON.parse(raw) as { digest?: unknown; size?: unknown; mtimeMs?: unknown };
    return (
      parsed.digest === expectedHex &&
      parsed.size === info.size &&
      parsed.mtimeMs === info.mtimeMs
    );
  } catch {
    return false;
  }
}

export type DraftModelVerificationResult =
  | {
      readonly ok: true;
      readonly resolvedPath: string;
      readonly actualSha256: string;
      readonly verifiedAgainstPin: boolean;
      readonly pinnedSpecType: SpeculativeDraftSpecType | null;
      readonly recommendedDraftMax: number | null;
      readonly recommendedDraftPMin: number | null;
    }
  | {
      readonly ok: false;
      readonly code:
        | "INVALID_PATH"
        | "SYMLINK_REFUSED"
        | "MISSING_OR_EMPTY"
        | "INVALID_EXPECTED_SHA256"
        | "UNPINNED_DRAFT_REJECTED"
        | "SHA256_MISMATCH";
      readonly reason: string;
    };

/**
 * Verifies a candidate speculative draft GGUF file fail-closed before passing it to `-md` /
 * `--model-draft`: enforces path/symlink containment, verifies exact constant-time SHA-256
 * against explicit `expectedSha256` or the pinned catalog digest (with sub-ms `.verified`
 * sidecar cache for untouched multi-GB files), and never deletes user files on mismatch.
 */
export async function verifyManagedDraftModelFile(
  rawPath: string,
  options?: {
    readonly expectedSha256?: string | null;
    readonly requirePin?: boolean;
  },
): Promise<DraftModelVerificationResult> {
  const trimmed = rawPath.trim();
  if (!hasSafeDraftPathText(trimmed)) {
    return {
      ok: false,
      code: "INVALID_PATH",
      reason: "Refused speculative draft GGUF: path must be an absolute .gguf file without '..', leading '-', or control characters.",
    };
  }
  const resolvedPath = resolve(trimmed);
  if (!hasSafeNonSymlinkDraftPath(resolvedPath, true)) {
    let exists: boolean;
    try {
      const st = lstatSync(resolvedPath);
      exists = st.isSymbolicLink() || st.isFile() || st.isDirectory();
    } catch {
      exists = false;
    }
    return {
      ok: false,
      code: exists ? "SYMLINK_REFUSED" : "MISSING_OR_EMPTY",
      reason: exists
        ? `Refused speculative draft "${basename(resolvedPath)}": symlinked draft file or ancestor directory is forbidden.`
        : `Refused speculative draft "${basename(resolvedPath)}": file does not exist on disk.`,
    };
  }
  try {
    const st = statSync(resolvedPath);
    if (!st.isFile() || st.size <= 0) {
      return {
        ok: false,
        code: "MISSING_OR_EMPTY",
        reason: `Refused speculative draft "${basename(resolvedPath)}": file is empty or not a regular file.`,
      };
    }
  } catch {
    return {
      ok: false,
      code: "MISSING_OR_EMPTY",
      reason: `Refused speculative draft "${basename(resolvedPath)}": unreadable file.`,
    };
  }

  const catalogPin = findPinnedSpeculativeDraftByFileName(resolvedPath);
  const explicitExpected = options?.expectedSha256?.trim().toLowerCase() || null;
  if (explicitExpected && !HEX64_RE.test(explicitExpected)) {
    return {
      ok: false,
      code: "INVALID_EXPECTED_SHA256",
      reason: `Refused speculative draft "${basename(resolvedPath)}": invalid expected SHA-256 digest.`,
    };
  }
  const expectedSha = explicitExpected ?? catalogPin?.sha256 ?? null;
  if (!expectedSha) {
    if (options?.requirePin === true) {
      return {
        ok: false,
        code: "UNPINNED_DRAFT_REJECTED",
        reason: `Refused speculative draft "${basename(resolvedPath)}": no pinned or caller-supplied SHA-256 digest.`,
      };
    }
    const actualSha256 = await digestOfFile(resolvedPath, { sha256: "" });
    return {
      ok: true,
      resolvedPath,
      actualSha256,
      verifiedAgainstPin: false,
      pinnedSpecType: null,
      recommendedDraftMax: null,
      recommendedDraftPMin: null,
    };
  }

  if (await draftMarkerMatches(resolvedPath, expectedSha)) {
    return {
      ok: true,
      resolvedPath,
      actualSha256: expectedSha,
      verifiedAgainstPin: true,
      pinnedSpecType: catalogPin?.specType ?? null,
      recommendedDraftMax: catalogPin?.recommendedDraftMax ?? null,
      recommendedDraftPMin: catalogPin?.recommendedDraftPMin ?? null,
    };
  }

  const check = await fileMatchesPin(resolvedPath, { sha256: expectedSha });
  if (!check.ok) {
    return {
      ok: false,
      code: "SHA256_MISMATCH",
      reason: `Refused speculative draft "${basename(resolvedPath)}": SHA-256 mismatch (expected ${expectedSha.slice(0, 12)}, got ${check.actual.slice(0, 12)}).`,
    };
  }
  await recordPinVerified(resolvedPath, { sha256: expectedSha }).catch(() => undefined);
  return {
    ok: true,
    resolvedPath,
    actualSha256: check.actual,
    verifiedAgainstPin: true,
    pinnedSpecType: catalogPin?.specType ?? null,
    recommendedDraftMax: catalogPin?.recommendedDraftMax ?? null,
    recommendedDraftPMin: catalogPin?.recommendedDraftPMin ?? null,
  };
}

/**
 * Returns true when a model gets a measured decode speedup from `f16` KV (`-ctk f16 -ctv f16`)
 * over `q8_0` KV with negligible VRAM overhead (Qwen4-35B-A3B has only 10 full-attention layers,
 * so `f16` KV @ 16K adds just +178 MiB VRAM while boosting decode +10% on >= 24 GB GPUs).
 */
export function shouldPreferF16KvForModel(input: {
  readonly modelMeta?: Partial<Pick<BrainModel, "fileName" | "label">> | null;
  readonly modelId?: string;
  readonly totalVramBytes?: number | null;
  readonly contextSize: number;
  readonly gpuLayers: string;
}): boolean {
  if (input.gpuLayers === "0") return false;
  if (input.contextSize >= 65_536) return false;
  const tag = `${input.modelId ?? ""} ${input.modelMeta?.fileName ?? ""} ${input.modelMeta?.label ?? ""}`;
  if (!/qwen4[-_.\s]?35b/i.test(tag)) return false;
  if (
    typeof input.totalVramBytes === "number" &&
    Number.isFinite(input.totalVramBytes) &&
    input.totalVramBytes > 0 &&
    input.totalVramBytes < PERF_ENGINE_DEFAULTS.qwen4F16KvMinVramBytes
  ) {
    return false;
  }
  return true;
}

export interface PrefillBatchAndCacheReuseResolution {
  readonly batchSize: number | null;
  readonly ubatchSize: number | null;
  readonly cacheReuseTokens: number | null;
  readonly args: string[];
  readonly scaledForTightVram: boolean;
}

/**
 * Slots (`-np`) of a launch. Two when nothing is saved: slot 0 keeps her chat and slot 1 answers
 * the short questions beside it. With one slot each of those throws the chat's cache away.
 */
export function resolveParallelSlots(configured: number | null | undefined): number {
  return typeof configured === "number" && configured >= 1
    ? Math.min(8, Math.floor(configured))
    : DEFAULT_PARALLEL_SLOTS;
}

/**
 * The main micro-batch (`-ub`) for a brain on the graphics card: 512 where memory is tight, 1024
 * where there is plenty. Shared by the launcher and the hardware tuner.
 */
export function resolveGpuUbatchSize(input: {
  readonly totalVramBytes?: number | null | undefined;
  readonly freeVramBytes?: number | null;
  /** What the brain itself is estimated to take; without it only the card's size decides. */
  readonly brainVramBytes?: number | null;
  /**
   * The brain reads pictures itself. The server caps a picture's detail at the micro-batch for
   * models that read it in one go, so the smaller one would cost sharpness there.
   */
  readonly readsPictures?: boolean;
}): number {
  const total = positiveBytes(input.totalVramBytes);
  if (total !== null && total <= PERF_ENGINE_DEFAULTS.tightVramCeilingBytes) {
    return PERF_ENGINE_DEFAULTS.tightVramUbatchSize;
  }
  const brain = positiveBytes(input.brainVramBytes);
  const available = Math.min(total ?? Infinity, positiveBytes(input.freeVramBytes) ?? Infinity);
  if (input.readsPictures === true || brain === null || !Number.isFinite(available)) {
    return PERF_ENGINE_DEFAULTS.gpuUbatchSize;
  }
  return available - brain < PERF_ENGINE_DEFAULTS.roomyVramSpareBytes
    ? PERF_ENGINE_DEFAULTS.tightVramUbatchSize
    : PERF_ENGINE_DEFAULTS.gpuUbatchSize;
}

function positiveBytes(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Resolves probed-only prefill batching (`-b`, `-ub`) and suffix KV reuse (`--cache-reuse`),
 * scaling down gracefully on `<= 8 GB` cards and omitting any flag not advertised by `--help`.
 */
export function resolvePrefillBatchAndCacheReuseArgs(input: {
  readonly capabilities: LlamaServerCapabilities | null;
  readonly gpuLayers: string;
  readonly totalVramBytes?: number | null;
  readonly freeVramBytes?: number | null;
  /** Estimated VRAM of the whole launch (`resolveGpuUbatchSize`). */
  readonly brainVramBytes?: number | null;
  readonly readsPictures?: boolean;
  readonly cacheRamMb: number;
  readonly modelMeta?: Partial<Pick<BrainModel, "fileName" | "label" | "attentionLayout">> | null;
  readonly modelId?: string;
  readonly batchSizeOverride?: number | null;
  readonly ubatchSizeOverride?: number | null;
  readonly cacheReuseOverride?: number | null;
}): PrefillBatchAndCacheReuseResolution {
  const caps = input.capabilities;
  const isCpu = input.gpuLayers === "0";
  const tightVram =
    typeof input.totalVramBytes === "number" &&
    Number.isFinite(input.totalVramBytes) &&
    input.totalVramBytes > 0 &&
    input.totalVramBytes <= PERF_ENGINE_DEFAULTS.tightVramCeilingBytes;

  const args: string[] = [];
  let batchSize: number | null = null;
  let ubatchSize: number | null = null;
  let cacheReuseTokens: number | null = null;

  if (caps?.supportsBatchSize === true && input.batchSizeOverride !== null) {
    const resolvedBatch =
      typeof input.batchSizeOverride === "number" &&
      Number.isFinite(input.batchSizeOverride) &&
      input.batchSizeOverride >= 64
        ? Math.min(8192, Math.trunc(input.batchSizeOverride))
        : isCpu
          ? null
          : tightVram
            ? PERF_ENGINE_DEFAULTS.tightVramBatchSize
            : PERF_ENGINE_DEFAULTS.gpuBatchSize;
    if (resolvedBatch !== null) {
      batchSize = resolvedBatch;
      args.push("-b", String(resolvedBatch));
    }
  }

  if (caps?.supportsUbatchSize === true && input.ubatchSizeOverride !== null) {
    const resolvedUbatch =
      typeof input.ubatchSizeOverride === "number" &&
      Number.isFinite(input.ubatchSizeOverride) &&
      input.ubatchSizeOverride >= 64
        ? Math.min(batchSize ?? 4096, Math.trunc(input.ubatchSizeOverride))
        : isCpu
          ? null
          : resolveGpuUbatchSize(input);
    if (resolvedUbatch !== null) {
      ubatchSize = resolvedUbatch;
      args.push("-ub", String(resolvedUbatch));
    }
  }

  // `--cache-reuse` uses KV shifting and requires prompt caching (`cacheRamMb > 0`).
  // Default on for non-DeltaNet KV-attention models (e.g. Muse Glimmer 1.5, Gemma 4) unless explicitly overridden.
  if (
    caps?.supportsCacheReuse === true &&
    input.cacheRamMb > 0 &&
    input.cacheReuseOverride !== null
  ) {
    const isDeltaNet = isDeltaNetRecurrentModel(input.modelMeta, input.modelId);
    const resolvedReuse =
      typeof input.cacheReuseOverride === "number" && Number.isFinite(input.cacheReuseOverride)
        ? Math.max(0, Math.min(4096, Math.trunc(input.cacheReuseOverride)))
        : !isDeltaNet && !isCpu
          ? PERF_ENGINE_DEFAULTS.cacheReuseTokensDefault
          : 0;
    if (resolvedReuse > 0) {
      cacheReuseTokens = resolvedReuse;
      args.push("--cache-reuse", String(resolvedReuse));
    }
  }

  return {
    batchSize,
    ubatchSize,
    cacheReuseTokens,
    args,
    scaledForTightVram: tightVram,
  };
}

export interface AutoSpeculativePlanInput {
  readonly config: ManagedLlamaServerConfig;
  readonly modelMeta: Partial<
    Pick<
      BrainModel,
      | "id"
      | "supportsMtp"
      | "fileName"
      | "label"
      | "vramGb"
      | "totalParamsB"
      | "activeParamsB"
      | "sizeBytes"
      | "attentionLayout"
    >
  >;
  readonly capabilities: LlamaServerCapabilities | null;
  readonly gpuLayers: string;
  readonly contextSize: number;
  readonly kvKeyPrecision: LlamaCliKvPrecision;
  readonly kvValuePrecision: LlamaCliKvPrecision;
  readonly parallelSlots: number;
  readonly kvUnified: boolean;
  readonly cpuMoeLayers: number | null;
  readonly moeTensorOverride: string | null;
  readonly cacheRamMb: number;
  readonly totalVramBytes?: number | null;
  readonly freeVramBytes?: number | null;
  readonly modelsDir?: string | null;
  readonly verifiedDraftModelPath?: string | null;
  readonly draftVerificationCompleted?: boolean;
  readonly verifiedDraftSpecType?: SpeculativeDraftSpecType | null;
  readonly verifiedDraftRecommendedMax?: number | null;
  readonly verifiedDraftRecommendedPMin?: number | null;
}

export interface AutoSpeculativePlanResult {
  readonly mode: SpeculativeDecodingMode;
  readonly activeSpecType: string;
  readonly mtpEnabled: boolean;
  readonly mtpDraftTokens: number;
  readonly draftModelPath: string | null;
  readonly draftGpuLayers: number | "all" | "auto" | "0" | null;
  /** `--spec-draft-n-ubatch` among `cliArgs`; absent when the draft inherits the main `-ub`. */
  readonly draftUbatchSize?: number | null;
  readonly cliArgs: string[];
  readonly blockedByVramBudget: boolean;
  readonly reason: string;
}

/**
 * Evaluates whether adding `extraVramBytes` on top of the active base model footprint fits safely
 * inside available GPU VRAM (strictly refusing GPU speculation on `<= 8 GB` cards).
 */
export function hasVramHeadroomForGpuSpeculation(input: {
  readonly baseVramBytes: number;
  readonly extraVramBytes: number;
  readonly totalVramBytes?: number | null;
  readonly freeVramBytes?: number | null;
  readonly gpuLayers: string;
}): { readonly fits: boolean; readonly reason: string } {
  if (input.gpuLayers === "0") {
    return { fits: false, reason: "CPU-only offload (-ngl 0): GPU draft/MTP disabled." };
  }
  const totalVram =
    typeof input.totalVramBytes === "number" &&
    Number.isFinite(input.totalVramBytes) &&
    input.totalVramBytes > 0
      ? input.totalVramBytes
      : null;
  const freeVram =
    typeof input.freeVramBytes === "number" &&
    Number.isFinite(input.freeVramBytes) &&
    input.freeVramBytes > 0
      ? input.freeVramBytes
      : null;

  if (totalVram !== null && totalVram <= PERF_ENGINE_DEFAULTS.tightVramCeilingBytes) {
    return {
      fits: false,
      reason: `Tight <= 8 GB VRAM card (${(totalVram / GIB).toFixed(1)} GiB): blocking GPU draft/MTP to prevent OOM.`,
    };
  }
  const requiredTotal =
    input.baseVramBytes + input.extraVramBytes + PERF_ENGINE_DEFAULTS.vramSafetyReserveBytes;
  if (totalVram !== null && requiredTotal > totalVram) {
    return {
      fits: false,
      reason: `GPU speculative footprint (${(requiredTotal / GIB).toFixed(2)} GiB incl. reserve) exceeds total VRAM (${(totalVram / GIB).toFixed(2)} GiB).`,
    };
  }
  if (freeVram !== null && requiredTotal > freeVram) {
    return {
      fits: false,
      reason: `GPU speculative footprint (${(requiredTotal / GIB).toFixed(2)} GiB incl. reserve) exceeds free VRAM (${(freeVram / GIB).toFixed(2)} GiB).`,
    };
  }
  return { fits: true, reason: "Sufficient VRAM headroom for GPU speculative decoding." };
}

/**
 * Automatic lossless speculative decoding planner (`speculativeMode: "auto"`):
 * Selects the highest-speedup lossless decoder supported by probed `llama-server --help` flags
 * and verified VRAM headroom:
 * 1. Verified on-disk DFlash / DFlash-2 (`draft-dflash` / `draft-dflash2`) when matched & supported
 * 2. Native `--spec-type draft-mtp` when `model.supportsMtp === true` & VRAM fits (+~900 MiB)
 * 3. Verified on-disk same-family GPU draft model (`-md` + `-ngld 99` + tuned n-max/p-min)
 * 4. Zero-VRAM `--spec-type ngram-mod` fallback when server supports `ngram-mod`
 * 5. `"none"` when binary lacks speculative support
 */
export function resolveAutoLosslessSpeculativePlan(
  input: AutoSpeculativePlanInput,
): AutoSpeculativePlanResult {
  const caps = input.capabilities;
  if (!caps || caps.supportsSpecType === false) {
    return {
      mode: "none",
      activeSpecType: "none",
      mtpEnabled: false,
      mtpDraftTokens: 0,
      draftModelPath: null,
      draftGpuLayers: null,
      cliArgs: [],
      blockedByVramBudget: false,
      reason: "llama-server binary does not advertise --spec-type support.",
    };
  }

  const baseFootprint = estimateManagedLlamaResourceFootprint({
    modelPath: input.config.modelPath,
    mmprojPath: input.config.mmprojPath ?? null,
    modelId: input.config.modelId,
    gpuLayers: input.gpuLayers,
    contextSize: input.contextSize,
    kvKeyPrecision: input.kvKeyPrecision,
    kvValuePrecision: input.kvValuePrecision,
    parallelSlots: input.parallelSlots,
    kvUnified: input.kvUnified,
    mtpEnabled: false,
    cpuMoeLayers: input.cpuMoeLayers,
    moeTensorOverride: input.moeTensorOverride,
    cacheRamMb: input.cacheRamMb,
  });

  const mtpConfig = resolveMtpLaunchConfig(
    {
      fileName: input.modelMeta.fileName ?? input.config.modelPath,
      label: input.modelMeta.label ?? input.config.modelId ?? "",
      supportsMtp: input.modelMeta.supportsMtp,
    },
    {
      draftTokens: input.config.mtpDraftTokens,
      flashAttentionSafe: input.config.flashAttention !== false,
      preferQuantizedMainKv: (input.config.kvCachePrecision ?? "q8_0") !== "f16",
    },
  );

  // Determine any verified draft candidate (either pre-verified by backend or discoverable in modelsDir).
  let draftCandidatePath: string | null = input.verifiedDraftModelPath ?? null;
  let draftCandidateSpecType: SpeculativeDraftSpecType | null = input.verifiedDraftSpecType ?? null;
  let draftCandidateVramBytes = 0;
  let draftRecommendedMax = input.verifiedDraftRecommendedMax ?? null;
  let draftRecommendedPMin = input.verifiedDraftRecommendedPMin ?? null;

  if (draftCandidatePath) {
    const pin = findPinnedSpeculativeDraftByFileName(draftCandidatePath);
    draftCandidateSpecType = draftCandidateSpecType ?? pin?.specType ?? "draft-simple";
    draftCandidateVramBytes = Math.round(
      (pin
        ? speculativeDraftVramGb(
            pin,
            pinnedDraftLaunchShape(pin, {
              capabilities: caps,
              parallelSlots: input.parallelSlots,
              draftTokens: input.config.mtpDraftTokens ?? draftRecommendedMax ?? undefined,
            }),
          )
        : 0.9) * GIB,
    );
    draftRecommendedMax = draftRecommendedMax ?? pin?.recommendedDraftMax ?? PERF_ENGINE_DEFAULTS.simpleDraftTokens;
    draftRecommendedPMin = draftRecommendedPMin ?? pin?.recommendedDraftPMin ?? null;
  } else if (
    input.draftVerificationCompleted !== true &&
    input.modelsDir &&
    input.gpuLayers !== "0"
  ) {
    const spareFreeBytes =
      typeof input.freeVramBytes === "number" && Number.isFinite(input.freeVramBytes)
        ? Math.max(0, input.freeVramBytes - baseFootprint.vramBytes)
        : typeof input.totalVramBytes === "number" && Number.isFinite(input.totalVramBytes)
          ? Math.max(0, input.totalVramBytes - baseFootprint.vramBytes)
          : null;
    const matched = resolveSpeculativeDraftForModel(
      input.modelMeta,
      input.modelsDir,
      spareFreeBytes,
      {
        totalVramBytes: input.totalVramBytes ?? null,
        requireOnDisk: true,
        launchShape: (asset) =>
          pinnedDraftLaunchShape(asset, {
            capabilities: caps,
            parallelSlots: input.parallelSlots,
            draftTokens: input.config.mtpDraftTokens,
          }),
      },
    );
    if (matched && matched.onDisk && matched.fitsVram) {
      draftCandidatePath = matched.draftPath;
      draftCandidateSpecType = matched.specType;
      draftCandidateVramBytes = matched.draftVramBytes;
      draftRecommendedMax = matched.recommendedDraftMax;
      draftRecommendedPMin = matched.recommendedDraftPMin ?? null;
    }
  }

  let blockedByVramBudget = false;
  const draftGpuLayers: number | "all" | "auto" | "0" = input.config.draftGpuLayers ?? 99;

  const tryActivateDflash = (): AutoSpeculativePlanResult | null => {
    if (
      !draftCandidatePath ||
      (draftCandidateSpecType !== "draft-dflash" && draftCandidateSpecType !== "draft-dflash2")
    ) {
      return null;
    }
    const serverSupports =
      draftCandidateSpecType === "draft-dflash2"
        ? caps.supportsDflash2 === true || caps.supportsDflash === true
        : caps.supportsDflash === true;
    if (!serverSupports || caps.supportsSpecDraftModel === false) return null;
    const vramCheck = hasVramHeadroomForGpuSpeculation({
      baseVramBytes: baseFootprint.vramBytes,
      extraVramBytes: draftCandidateVramBytes,
      totalVramBytes: input.totalVramBytes,
      freeVramBytes: input.freeVramBytes,
      gpuLayers: input.gpuLayers,
    });
    if (!vramCheck.fits) {
      blockedByVramBudget = true;
      return null;
    }
    const defaultDflashMax =
      draftCandidateSpecType === "draft-dflash2"
        ? PERF_ENGINE_DEFAULTS.dflash2DraftTokens
        : PERF_ENGINE_DEFAULTS.dflashDraftTokens;
    const resolvedDflashMax = input.config.mtpDraftTokens ?? draftRecommendedMax ?? defaultDflashMax;
    const res = resolveSpeculativeDecodingArgs({
      mode: draftCandidateSpecType,
      draftModelPath: draftCandidatePath,
      draftTokens: resolvedDflashMax,
      draftTokensMin: input.config.specDraftNMin ?? null,
      draftPMin: input.config.specDraftPMin ?? null,
      draftGpuLayers,
      draftSampling: PERF_ENGINE_DEFAULTS.specDraftSampling,
      parallelSlots: input.parallelSlots,
      capabilities: caps,
    });
    if (res.activeMode === "none") return null;
    return {
      mode: res.activeMode,
      activeSpecType: res.specTypeString ?? res.activeMode,
      mtpEnabled: false,
      mtpDraftTokens: resolvedDflashMax,
      draftModelPath: draftCandidatePath,
      draftGpuLayers,
      draftUbatchSize: res.draftUbatchSize ?? null,
      cliArgs: res.cliArgs,
      blockedByVramBudget: false,
      reason: res.reason,
    };
  };

  const tryActivateBuiltInMtp = (): AutoSpeculativePlanResult | null => {
    if (!mtpConfig.enabled || caps.supportsMtp !== true) return null;
    const mtpAllowsDualSlot =
      caps.supportsSpecDraftSampling === true && caps.supportsKvUnified === true;

    // If a verified standalone MTP head (e.g. mtp-Qwen4-35B-A3B-Q4_K.gguf, n=4 -> 252.8 tok/s)
    // is present on disk and fits VRAM, prefer it; otherwise fall back cleanly to zero-download built-in MTP.
    let standaloneMtpPath: string | null = null;
    let resolvedMtpTokens = mtpConfig.mtpDraftTokens;
    if (draftCandidateSpecType === "draft-mtp" && draftCandidatePath && caps.supportsSpecDraftModel !== false) {
      const standaloneCheck = hasVramHeadroomForGpuSpeculation({
        baseVramBytes: baseFootprint.vramBytes,
        extraVramBytes: Math.max(
          PERF_ENGINE_DEFAULTS.mtpExtraVramReserveBytes,
          draftCandidateVramBytes,
        ),
        totalVramBytes: input.totalVramBytes,
        freeVramBytes: input.freeVramBytes,
        gpuLayers: input.gpuLayers,
      });
      if (standaloneCheck.fits) {
        standaloneMtpPath = draftCandidatePath;
        resolvedMtpTokens =
          input.config.mtpDraftTokens ?? draftRecommendedMax ?? mtpConfig.mtpDraftTokens;
      }
    }

    if (!standaloneMtpPath) {
      const vramCheck = hasVramHeadroomForGpuSpeculation({
        baseVramBytes: baseFootprint.vramBytes,
        extraVramBytes: PERF_ENGINE_DEFAULTS.mtpExtraVramReserveBytes,
        totalVramBytes: input.totalVramBytes,
        freeVramBytes: input.freeVramBytes,
        gpuLayers: input.gpuLayers,
      });
      if (!vramCheck.fits) {
        blockedByVramBudget = true;
        return null;
      }
    }

    const res = resolveSpeculativeDecodingArgs({
      mode: "mtp",
      draftTokens: resolvedMtpTokens,
      draftTokensMin: input.config.specDraftNMin ?? null,
      draftModelPath: standaloneMtpPath,
      draftGpuLayers: standaloneMtpPath ? draftGpuLayers : null,
      draftSampling: PERF_ENGINE_DEFAULTS.specDraftSampling,
      allowParallelSlots: mtpAllowsDualSlot,
      mtpDraftKvPrecision: mtpConfig.mtpDraftKvPrecision,
      capabilities: caps,
    });
    if (res.activeMode === "none") return null;
    return {
      mode: "mtp",
      activeSpecType: res.specTypeString ?? "draft-mtp",
      mtpEnabled: true,
      mtpDraftTokens: resolvedMtpTokens,
      draftModelPath: standaloneMtpPath,
      draftGpuLayers: standaloneMtpPath ? draftGpuLayers : null,
      cliArgs: res.cliArgs,
      blockedByVramBudget: false,
      reason: res.reason,
    };
  };

  const tryActivateSimpleDraft = (): AutoSpeculativePlanResult | null => {
    if (!draftCandidatePath || draftCandidateSpecType !== "draft-simple") return null;
    if (caps.supportsSpecDraftModel === false) return null;
    const vramCheck = hasVramHeadroomForGpuSpeculation({
      baseVramBytes: baseFootprint.vramBytes,
      extraVramBytes: draftCandidateVramBytes,
      totalVramBytes: input.totalVramBytes,
      freeVramBytes: input.freeVramBytes,
      gpuLayers: input.gpuLayers,
    });
    if (!vramCheck.fits) {
      blockedByVramBudget = true;
      return null;
    }
    const mode: SpeculativeDecodingMode =
      caps.supportsDraftSimple === true ? "draft-simple" : "external_draft";
    const nMax =
      input.config.mtpDraftTokens ?? draftRecommendedMax ?? PERF_ENGINE_DEFAULTS.simpleDraftTokens;
    const pMin =
      input.config.specDraftPMin ?? draftRecommendedPMin ?? PERF_ENGINE_DEFAULTS.simpleDraftPMin;
    const res = resolveSpeculativeDecodingArgs({
      mode,
      draftModelPath: draftCandidatePath,
      draftTokens: nMax,
      draftTokensMin: input.config.specDraftNMin ?? null,
      draftPMin: pMin,
      draftGpuLayers,
      draftSampling: PERF_ENGINE_DEFAULTS.specDraftSampling,
      capabilities: caps,
    });
    if (res.activeMode === "none") return null;
    return {
      mode: res.activeMode,
      activeSpecType: res.specTypeString ?? res.activeMode,
      mtpEnabled: false,
      mtpDraftTokens: nMax,
      draftModelPath: draftCandidatePath,
      draftGpuLayers,
      cliArgs: res.cliArgs,
      blockedByVramBudget: false,
      reason: res.reason,
    };
  };

  // Priority cascade: DFlash vs Built-in MTP (ordered by PERF_ENGINE_DEFAULTS), then same-family GPU draft.
  const orderedEvaluators = PERF_ENGINE_DEFAULTS.preferDflashOverBuiltInMtp
    ? [tryActivateDflash, tryActivateBuiltInMtp, tryActivateSimpleDraft]
    : [tryActivateBuiltInMtp, tryActivateDflash, tryActivateSimpleDraft];

  for (const evaluate of orderedEvaluators) {
    const selected = evaluate();
    if (selected) return selected;
  }

  // Zero-VRAM lossless fallback: `--spec-type ngram-mod` whenever no GPU draft/MTP is active.
  if (PERF_ENGINE_DEFAULTS.enableAutoNgramModFallback && caps.supportsNgramMod === true) {
    const ngramRes = resolveSpeculativeDecodingArgs({
      mode: "ngram-mod",
      capabilities: caps,
    });
    if (ngramRes.activeMode !== "none") {
      return {
        mode: "ngram-mod",
        activeSpecType: "ngram-mod",
        mtpEnabled: false,
        mtpDraftTokens: 0,
        draftModelPath: null,
        draftGpuLayers: null,
        cliArgs: ngramRes.cliArgs,
        blockedByVramBudget,
        reason: blockedByVramBudget
          ? "VRAM budget blocked GPU draft/MTP; fell back cleanly to zero-VRAM --spec-type ngram-mod."
          : ngramRes.reason,
      };
    }
  }

  return {
    mode: "none",
    activeSpecType: "none",
    mtpEnabled: false,
    mtpDraftTokens: 0,
    draftModelPath: null,
    draftGpuLayers: null,
    cliArgs: [],
    blockedByVramBudget,
    reason: blockedByVramBudget
      ? "VRAM budget blocked GPU draft/MTP and binary lacks ngram-mod fallback."
      : "No supported speculative decoding strategy available for this model and binary.",
  };
}

export interface PreSpawnDraftResolution {
  readonly verifiedDraftModelPath: string | null;
  readonly verifiedDraftSpecType: SpeculativeDraftSpecType | null;
  readonly verifiedDraftRecommendedMax: number | null;
  readonly verifiedDraftRecommendedPMin: number | null;
  readonly rejectReason: string | null;
  /** The draft that lies ready for the model and is left out. */
  readonly unused: UnusedDraft | null;
}

/** Notes why the draft at `draftPath` is not in use; null without a path. */
export function unusedDraft(
  draftPath: string | null,
  why: UnusedDraft["why"],
): UnusedDraft | null {
  if (draftPath === null) return null;
  const writtenAtMs = statSync(draftPath, { throwIfNoEntry: false })?.mtimeMs ?? null;
  return { draftPath, why, writtenAtMs };
}

/**
 * What the launch that came of `check` leaves out. A server that knows the draft's kind is started
 * without a checked one only when the whole plan does not fit the card.
 */
export function draftLeftOut(
  check: PreSpawnDraftResolution,
  activeDraftModelPath: string | null,
): UnusedDraft | null {
  if (check.unused || activeDraftModelPath !== null) return check.unused;
  return unusedDraft(check.verifiedDraftModelPath, "no-room");
}

/**
 * Resolves and cryptographically verifies (SHA-256 + non-symlink) any candidate draft GGUF
 * before `ManagedLlamaServerBackend` spawns `llama-server`.
 */
export async function resolveAndVerifyPreSpawnDraft(input: {
  readonly effectiveSpecMode: SpeculativeDecodingMode | undefined;
  readonly specDisabledForConfig: boolean;
  readonly desiredGpuLayers: string;
  readonly explicitDraftModelPath: string | null;
  readonly explicitDraftModelSha256: string | null;
  readonly targetModelMeta: Partial<
    Pick<BrainModel, "id" | "fileName" | "label" | "vramGb" | "totalParamsB">
  >;
  readonly modelsDir: string;
  readonly totalVramBytes: number | null;
  readonly freeVramBytes: number | null;
  readonly capabilities: LlamaServerCapabilities | null;
  readonly parallelSlots: number;
  readonly draftTokens?: number;
}): Promise<PreSpawnDraftResolution> {
  const empty: PreSpawnDraftResolution = {
    verifiedDraftModelPath: null,
    verifiedDraftSpecType: null,
    verifiedDraftRecommendedMax: null,
    verifiedDraftRecommendedPMin: null,
    rejectReason: null,
    unused: null,
  };
  if (input.effectiveSpecMode === "none" || input.specDisabledForConfig) {
    return empty;
  }
  const explicitDraft = input.explicitDraftModelPath?.trim() || null;
  if (explicitDraft) {
    const check = await verifyManagedDraftModelFile(explicitDraft, {
      expectedSha256: input.explicitDraftModelSha256,
    });
    if (!check.ok) {
      return { ...empty, rejectReason: check.reason };
    }
    return {
      ...empty,
      verifiedDraftModelPath: check.resolvedPath,
      verifiedDraftSpecType: check.pinnedSpecType,
      verifiedDraftRecommendedMax: check.recommendedDraftMax,
      verifiedDraftRecommendedPMin: check.recommendedDraftPMin,
    };
  }
  if (input.effectiveSpecMode === "auto") {
    const matched = resolveSpeculativeDraftForModel(
      input.targetModelMeta,
      input.modelsDir,
      input.freeVramBytes,
      {
        totalVramBytes: input.totalVramBytes,
        // Also one that does not fit: Settings says so.
        requireOnDisk: false,
        launchShape: (asset) => pinnedDraftLaunchShape(asset, input),
      },
    );
    if (!matched?.onDisk) return empty;
    const leaveOut = (why: UnusedDraft["why"]): PreSpawnDraftResolution => ({
      ...empty,
      unused: unusedDraft(matched.draftPath, why),
    });
    if (input.desiredGpuLayers === "0") return leaveOut("processor");
    if (!matched.fitsVram) return leaveOut("no-room");
    const check = await verifyManagedDraftModelFile(matched.draftPath, {
      expectedSha256: matched.expectedSha256,
      requirePin: true,
    });
    if (!check.ok) {
      return {
        ...(check.code === "SHA256_MISMATCH" ? leaveOut("damaged") : empty),
        rejectReason: check.reason,
      };
    }
    return {
      ...empty,
      verifiedDraftModelPath: check.resolvedPath,
      verifiedDraftSpecType: matched.specType,
      verifiedDraftRecommendedMax: matched.recommendedDraftMax,
      verifiedDraftRecommendedPMin: matched.recommendedDraftPMin ?? null,
    };
  }
  return empty;
}
