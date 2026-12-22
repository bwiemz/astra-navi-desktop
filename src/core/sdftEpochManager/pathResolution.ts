import { createHash } from "node:crypto";
import {
  existsSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { assertIsolatedBaseOnlyTraining } from "../dreaming3Compartments.ts";
import {
  DEFAULT_SDFT_CE_WEIGHT,
  DEFAULT_SDFT_KL_BETA,
  DEFAULT_SDFT_TEMP,
  MIN_SDFT_VRAM_GB,
} from "./gatesAndManifest.ts";
import type {
  HfBaseModelValidationResult,
  ResolveSdftBaseDirResult,
  ResolveSdftConvertScriptResult,
  ResolveSdftEvalModelResult,
} from "./types.ts";

function normalizePathCompare(pathValue: string): string {
  const resolved = resolve(pathValue);
  let trimmed = resolved;
  while (trimmed.length > 1 && (trimmed.endsWith("/") || trimmed.endsWith("\\"))) {
    trimmed = trimmed.slice(0, -1);
  }
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

function realpathOrResolved(pathValue: string): string {
  const abs = resolve(pathValue);
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    if (parent && parent !== abs) {
      try {
        return join(realpathSync(parent), basename(abs));
      } catch {
        // fall through
      }
    }
    return abs;
  }
}

export function isPathWithinDir(candidatePath: string, rootDir: string): boolean {
  const cand = normalizePathCompare(candidatePath);
  const root = normalizePathCompare(rootDir);
  if (!root || !cand) return false;
  if (cand === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return cand.startsWith(prefix);
}

/**
 * Returns true when `targetPath` resides inside OS temporary storage (`os.tmpdir()`, POSIX
 * `/tmp` or `/var/tmp`, `$XDG_RUNTIME_DIR`) or any caller-supplied ephemeral scratch root.
 */
export function isPathInsideTemporaryStorage(
  targetPath: string,
  extraTempRoots: readonly string[] = [],
): boolean {
  const trimmed = targetPath.trim();
  if (!trimmed) return false;
  const candidates = [resolve(trimmed), realpathOrResolved(trimmed)];
  const roots = new Set<string>();
  const addRoot = (raw: string | undefined): void => {
    const clean = raw?.trim();
    if (!clean) return;
    roots.add(resolve(clean));
    roots.add(realpathOrResolved(clean));
  };
  addRoot(tmpdir());
  addRoot(process.env["XDG_RUNTIME_DIR"]);
  if (process.platform !== "win32") {
    addRoot("/tmp");
    addRoot("/var/tmp");
  }
  for (const extra of extraTempRoots) {
    addRoot(extra);
  }
  for (const cand of candidates) {
    for (const root of roots) {
      if (isPathWithinDir(cand, root)) return true;
    }
  }
  return false;
}

/**
 * Sanitizes an SDFT `epochId` into a collision-resistant, path-safe `<epochId>.gguf` filename
 * strictly contained within the permanent managed adapter store.
 */
export function sanitizeSdftEpochFilename(epochId: string): string {
  const trimmed = epochId.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("SDFT epochId must be a non-empty string without NUL bytes.");
  }
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) {
    throw new Error(`Refused unsafe SDFT epochId containing path separators/traversal: "${trimmed}".`);
  }
  const safeBase = trimmed
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^\.+/, "")
    .slice(0, 96);
  const hashSuffix = createHash("sha256").update(trimmed, "utf8").digest("hex").slice(0, 8);
  const stem = !safeBase
    ? `epoch-${hashSuffix}`
    : safeBase === trimmed
      ? safeBase
      : `${safeBase.slice(0, 84)}-${hashSuffix}`;
  return `${stem}.gguf`;
}

/**
 * Validates that `candidatePath` is a genuine local HuggingFace safetensors model directory
 * (`config.json` + at least one non-empty `*.safetensors` file) and strictly refuses `.gguf`
 * files which `transformers.from_pretrained` cannot load.
 */
export function validateHuggingFaceBaseModelDir(candidatePath: string): HfBaseModelValidationResult {
  const raw = candidatePath.trim();
  if (!raw || raw.includes("\0") || raw.startsWith("-")) {
    return {
      ok: false,
      reason: "Invalid SDFT --base model directory path (empty, NUL byte, or leading '-').",
    };
  }
  const abs = resolve(raw);
  if (abs.toLowerCase().endsWith(".gguf")) {
    return {
      ok: false,
      reason:
        `Refused GGUF file "${abs}" as SDFT --base: train/lora.py (transformers.from_pretrained) requires ` +
        "a HuggingFace safetensors model directory containing config.json and *.safetensors " +
        "(configure sdft.baseModelDir, AI_CHAN_TRAIN_BASE_DIR, or ~/.local/share/ai-chan-train/<model>).",
    };
  }
  if (!existsSync(abs)) {
    return {
      ok: false,
      reason: `HuggingFace safetensors base model directory does not exist: "${abs}".`,
    };
  }
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(abs);
  } catch {
    return {
      ok: false,
      reason: `Could not stat HuggingFace base model directory: "${abs}".`,
    };
  }
  if (!st.isDirectory()) {
    return {
      ok: false,
      reason:
        `SDFT --base must be a HuggingFace safetensors directory (not a file): "${abs}".`,
    };
  }
  const configPath = join(abs, "config.json");
  let hasConfig: boolean;
  try {
    hasConfig = existsSync(configPath) && statSync(configPath).isFile();
  } catch {
    hasConfig = false;
  }
  if (!hasConfig) {
    return {
      ok: false,
      reason: `HuggingFace base model directory "${abs}" is missing config.json.`,
    };
  }
  let safetensorsFiles: string[];
  try {
    safetensorsFiles = readdirSync(abs, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".safetensors"))
      .map((entry) => join(abs, entry.name))
      .filter((full) => {
        try {
          return statSync(full).size > 0;
        } catch {
          return false;
        }
      })
      .sort();
  } catch {
    safetensorsFiles = [];
  }
  if (safetensorsFiles.length === 0) {
    return {
      ok: false,
      reason: `HuggingFace base model directory "${abs}" contains no non-empty *.safetensors weight files.`,
    };
  }
  return { ok: true, dirPath: abs, safetensorsFiles };
}

function extractModelFamilyStem(hint: string): string {
  const base = basename(hint.trim()).replace(/\.gguf$/i, "");
  return base
    .replace(/[-_](?:UD[-_])?(?:IQ\d(?:_[A-Z0-9]+)?|Q\d(?:_[A-Z0-9_]+)?|F16|BF16|F32)$/i, "")
    .trim();
}

function extractModelSizeTag(name: string): string | null {
  const m = /(?:^|[-_\s])(\d+(?:\.\d+)?b)(?:[-_\s.]|$)/i.exec(name);
  return m?.[1]?.toLowerCase() ?? null;
}

function collectTrainRoots(options: {
  trainRootDir?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): string[] {
  const explicitRoot = options.trainRootDir?.trim();
  if (explicitRoot) {
    return [resolve(explicitRoot)];
  }
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();
  const raw = [
    env["AI_CHAN_TRAIN_DIR"],
    env["ASTRA_NAVI_TRAIN_DIR"],
    join(home, ".local", "share", "ai-chan-train"),
    join(home, ".local", "share", "astra-navi-train"),
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const clean = item?.trim();
    if (!clean) continue;
    const abs = resolve(clean);
    if (!seen.has(abs)) {
      seen.add(abs);
      out.push(abs);
    }
  }
  return out;
}

/**
 * Resolves a validated local HuggingFace safetensors directory for `train/lora.py --base`:
 * 1. Explicit `configuredBaseModelDir` (fails closed immediately if invalid or `.gguf`),
 * 2. Environment `AI_CHAN_TRAIN_BASE_DIR` / `ASTRA_NAVI_TRAIN_BASE_DIR` (fails closed if invalid),
 * 3. Standard `~/.local/share/ai-chan-train/<model>` safetensors directory probe.
 */
export function resolveSdftTrainingBaseModelDir(input: {
  configuredBaseModelDir?: string;
  env?: NodeJS.ProcessEnv;
  trainRootDir?: string;
  preferredModelHint?: string;
  homeDir?: string;
}): ResolveSdftBaseDirResult {
  const env = input.env ?? process.env;
  const explicitCfg = input.configuredBaseModelDir?.trim() ?? "";
  if (explicitCfg) {
    const v = validateHuggingFaceBaseModelDir(explicitCfg);
    if (!v.ok) return v;
    return { ok: true, baseModelDir: v.dirPath, source: "config" };
  }

  const envBase =
    env["AI_CHAN_TRAIN_BASE_DIR"]?.trim() || env["ASTRA_NAVI_TRAIN_BASE_DIR"]?.trim() || "";
  if (envBase) {
    const v = validateHuggingFaceBaseModelDir(envBase);
    if (!v.ok) return v;
    return { ok: true, baseModelDir: v.dirPath, source: "env" };
  }

  const hintRaw = input.preferredModelHint?.trim() ?? "";
  const hintStem = hintRaw ? extractModelFamilyStem(hintRaw).toLowerCase() : "";
  const trainRoots = collectTrainRoots({
    trainRootDir: input.trainRootDir,
    env,
    homeDir: input.homeDir,
  });

  const validProbes: string[] = [];
  for (const root of trainRoots) {
    if (!existsSync(root)) continue;
    if (hintStem) {
      const exactCandidate = join(root, extractModelFamilyStem(hintRaw));
      const exactValid = validateHuggingFaceBaseModelDir(exactCandidate);
      if (exactValid.ok) {
        return { ok: true, baseModelDir: exactValid.dirPath, source: "train_root_probe" };
      }
    }
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".") || entry.name === "lib" || entry.name === "llama.cpp") continue;
      const sub = join(root, entry.name);
      const valid = validateHuggingFaceBaseModelDir(sub);
      if (valid.ok) {
        validProbes.push(valid.dirPath);
      }
    }
  }

  if (validProbes.length > 0) {
    if (hintStem) {
      const matched = validProbes.find((dirPath) => {
        const lower = basename(dirPath).toLowerCase();
        return lower === hintStem || lower.startsWith(hintStem) || hintStem.startsWith(lower);
      });
      if (matched) {
        return { ok: true, baseModelDir: matched, source: "train_root_probe" };
      }
    }
    const sorted = [...validProbes].sort((a, b) => a.localeCompare(b));
    if (sorted[0]) {
      return { ok: true, baseModelDir: sorted[0], source: "train_root_probe" };
    }
  }

  const ggufNote = hintRaw.toLowerCase().endsWith(".gguf")
    ? ` (configured inference model "${basename(hintRaw)}" is a GGUF file, which transformers.from_pretrained cannot load)`
    : "";
  return {
    ok: false,
    reason:
      `No valid local HuggingFace safetensors base model directory found for overnight SDFT${ggufNote}. ` +
      "Set sdft.baseModelDir or AI_CHAN_TRAIN_BASE_DIR to a directory containing config.json + *.safetensors, " +
      "or install weights under ~/.local/share/ai-chan-train/<model>.",
  };
}

function validateConvertGgufScriptPath(candidatePath: string): { ok: true; scriptPath: string } | { ok: false; reason: string } {
  const raw = candidatePath.trim();
  if (!raw || raw.includes("\0") || raw.startsWith("-")) {
    return {
      ok: false,
      reason: "Invalid --convert-gguf script path (empty, NUL byte, or leading '-').",
    };
  }
  const abs = resolve(raw);
  if (!abs.toLowerCase().endsWith(".py")) {
    return {
      ok: false,
      reason: `Refused non-Python --convert-gguf script "${abs}" (expected convert_lora_to_gguf.py).`,
    };
  }
  try {
    const st = statSync(abs);
    if (!st.isFile() || st.size <= 0) {
      return {
        ok: false,
        reason: `GGUF converter script is not a non-empty regular file: "${abs}".`,
      };
    }
    return { ok: true, scriptPath: abs };
  } catch {
    return {
      ok: false,
      reason: `GGUF converter script not found on disk: "${abs}".`,
    };
  }
}

/**
 * Resolves a real local `convert_lora_to_gguf.py` script for exporting trained PEFT LoRA weights
 * to `.gguf` format (explicit config -> env -> standard `~/.local/share/ai-chan-train/llama.cpp`).
 */
export function resolveSdftConvertGgufScript(input: {
  configuredScriptPath?: string;
  env?: NodeJS.ProcessEnv;
  trainRootDir?: string;
  homeDir?: string;
}): ResolveSdftConvertScriptResult {
  const env = input.env ?? process.env;
  const explicitCfg = input.configuredScriptPath?.trim() ?? "";
  if (explicitCfg) {
    const v = validateConvertGgufScriptPath(explicitCfg);
    if (!v.ok) return v;
    return { ok: true, scriptPath: v.scriptPath, source: "config" };
  }

  const envScript =
    env["AI_CHAN_CONVERT_LORA_GGUF"]?.trim() ||
    env["ASTRA_NAVI_CONVERT_LORA_GGUF"]?.trim() ||
    env["AI_CHAN_CONVERT_GGUF_SCRIPT"]?.trim() ||
    "";
  if (envScript) {
    const v = validateConvertGgufScriptPath(envScript);
    if (!v.ok) return v;
    return { ok: true, scriptPath: v.scriptPath, source: "env" };
  }

  const trainRoots = collectTrainRoots({
    trainRootDir: input.trainRootDir,
    env,
    homeDir: input.homeDir,
  });
  for (const root of trainRoots) {
    for (const candidate of [
      join(root, "llama.cpp", "convert_lora_to_gguf.py"),
      join(root, "convert_lora_to_gguf.py"),
    ]) {
      const v = validateConvertGgufScriptPath(candidate);
      if (v.ok) {
        return { ok: true, scriptPath: v.scriptPath, source: "train_root_probe" };
      }
    }
  }

  return {
    ok: false,
    reason:
      "Missing llama.cpp convert_lora_to_gguf.py script for overnight SDFT GGUF conversion. " +
      "Set AI_CHAN_CONVERT_LORA_GGUF or install convert_lora_to_gguf.py under " +
      "~/.local/share/ai-chan-train/llama.cpp/convert_lora_to_gguf.py.",
  };
}

const GGUF_QUANT_PREFERENCE = ["q4_k_m", "q5_k_m", "q6_k", "q8_0", "f16"];

/**
 * Resolves the local base `.gguf` model file matching the HuggingFace `baseModelDir` used during
 * SDFT training so baseline-vs-LoRA evaluation always loads a tensor-compatible base GGUF.
 */
export function resolveSdftEvalBaseGgufModelPath(input: {
  explicitEvalModelPath?: string;
  managedModelPath?: string;
  baseModelDir: string;
  modelsDirs?: readonly string[];
}): ResolveSdftEvalModelResult {
  const isValidGgufFile = (p: string): boolean => {
    const clean = p.trim();
    if (!clean || !clean.toLowerCase().endsWith(".gguf")) return false;
    if (basename(clean).toLowerCase().includes("mmproj")) return false;
    try {
      const st = statSync(resolve(clean));
      return st.isFile() && st.size > 0;
    } catch {
      return false;
    }
  };

  const explicit = input.explicitEvalModelPath?.trim() ?? "";
  if (explicit) {
    if (isValidGgufFile(explicit)) {
      return { ok: true, modelPath: resolve(explicit) };
    }
    return {
      ok: false,
      reason: `Configured SDFT evaluation base GGUF does not exist or is not a valid .gguf file: "${explicit}".`,
    };
  }

  const baseName = basename(resolve(input.baseModelDir));
  const baseStemLower = baseName.toLowerCase();
  const baseSizeTag = extractModelSizeTag(baseName);
  const managed = input.managedModelPath?.trim() ?? "";
  const managedValid = managed ? isValidGgufFile(managed) : false;

  if (managedValid) {
    const managedStemLower = extractModelFamilyStem(managed).toLowerCase();
    if (
      managedStemLower === baseStemLower ||
      basename(managed).toLowerCase().startsWith(baseStemLower)
    ) {
      return { ok: true, modelPath: resolve(managed) };
    }
  }

  const searchDirs = new Set<string>();
  if (managed) {
    searchDirs.add(dirname(resolve(managed)));
  }
  for (const dir of input.modelsDirs ?? []) {
    if (dir.trim()) searchDirs.add(resolve(dir.trim()));
  }

  const matchingGgufs: string[] = [];
  for (const dir of searchDirs) {
    if (!existsSync(dir)) continue;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".gguf")) continue;
      const lower = entry.name.toLowerCase();
      if (lower.includes("mmproj")) continue;
      if (
        lower.startsWith(baseStemLower) ||
        extractModelFamilyStem(entry.name).toLowerCase() === baseStemLower
      ) {
        const full = join(dir, entry.name);
        if (isValidGgufFile(full)) {
          matchingGgufs.push(full);
        }
      }
    }
  }

  if (matchingGgufs.length > 0) {
    matchingGgufs.sort((a, b) => {
      const la = basename(a).toLowerCase();
      const lb = basename(b).toLowerCase();
      const ra = GGUF_QUANT_PREFERENCE.findIndex((q) => la.includes(q));
      const rb = GGUF_QUANT_PREFERENCE.findIndex((q) => lb.includes(q));
      const rankA = ra >= 0 ? ra : GGUF_QUANT_PREFERENCE.length;
      const rankB = rb >= 0 ? rb : GGUF_QUANT_PREFERENCE.length;
      return rankA - rankB || la.localeCompare(lb);
    });
    if (matchingGgufs[0]) {
      return { ok: true, modelPath: matchingGgufs[0] };
    }
  }

  if (managedValid) {
    const managedSizeTag = extractModelSizeTag(basename(managed));
    if (baseSizeTag && managedSizeTag && baseSizeTag !== managedSizeTag) {
      return {
        ok: false,
        reason:
          `No local base GGUF matching trained HF base "${baseName}" was found ` +
          `(configured managedLlamaServer.modelPath "${basename(managed)}" has mismatched size ${managedSizeTag} vs ${baseSizeTag}).`,
      };
    }
    return { ok: true, modelPath: resolve(managed) };
  }

  return {
    ok: false,
    reason:
      `Local base GGUF matching trained HF base "${baseName}" was not found for live baseline-vs-LoRA evaluation.`,
  };
}

/**
 * Builds deterministic, shell-free argv for `train/lora.py --mode sdft --qlora` sized safely
 * to the local GPU VRAM tier (`16 GB` → 2K–4K ctx, `24–32 GB` → 6K–8K ctx).
 */
export function buildSdftTrainArgs(input: {
  scriptPath: string;
  baseModelDir: string;
  datasetPath: string;
  outDir: string;
  totalVramGb: number;
  klBeta?: number;
  sdftTemp?: number;
  ceWeight?: number;
  maxSteps?: number;
  accumulate?: number;
  maxTokens?: number;
  rank?: number;
  convertGgufScript?: string;
  ggufOutPath?: string;
  /** Optional Phase v5.4 Dreaming 3.0 Exact-Deletion Rule 1 check: must always be `[]`. */
  mountedAdapters?: readonly string[];
  compartmentId?: string;
  baseModelSha256?: string;
}): string[] {
  if (input.mountedAdapters !== undefined || input.compartmentId !== undefined) {
    assertIsolatedBaseOnlyTraining({
      compartmentId: input.compartmentId ?? "sdft-default",
      baseModelSha256:
        input.baseModelSha256 ??
        createHash("sha256").update(resolve(input.baseModelDir.trim()), "utf8").digest("hex"),
      mountedAdapters: input.mountedAdapters ?? [],
      recordCompartmentIds: [],
    });
  }
  const baseTrimmed = input.baseModelDir.trim();
  if (!baseTrimmed || baseTrimmed.toLowerCase().endsWith(".gguf")) {
    throw new Error(
      `Refused invalid SDFT --base "${input.baseModelDir}": expected a HuggingFace safetensors directory, never a .gguf file.`,
    );
  }
  const defaultMaxTokens = input.totalVramGb >= 24 ? 6_144 : 3_072;
  const maxTokens =
    typeof input.maxTokens === "number" && Number.isInteger(input.maxTokens) && input.maxTokens >= 128
      ? input.maxTokens
      : defaultMaxTokens;
  const rank = Math.max(4, Math.min(32, Math.trunc(input.rank ?? (input.totalVramGb >= 24 ? 16 : 8))));
  const args = [
    resolve(input.scriptPath),
    "--base",
    resolve(baseTrimmed),
    "--data",
    resolve(input.datasetPath),
    "--out",
    resolve(input.outDir),
    "--mode",
    "sdft",
    "--qlora",
    "--rank",
    String(rank),
    "--alpha",
    String(rank * 2),
    "--max-tokens",
    String(maxTokens),
    "--kl-beta",
    String(input.klBeta ?? DEFAULT_SDFT_KL_BETA),
    "--sdft-temp",
    String(input.sdftTemp ?? DEFAULT_SDFT_TEMP),
    "--sdft-ce-weight",
    String(input.ceWeight ?? DEFAULT_SDFT_CE_WEIGHT),
    "--min-vram-gb",
    String(MIN_SDFT_VRAM_GB),
  ];
  if (typeof input.maxSteps === "number" && Number.isInteger(input.maxSteps) && input.maxSteps > 0) {
    args.push("--steps", String(input.maxSteps));
  }
  if (
    typeof input.accumulate === "number" &&
    Number.isInteger(input.accumulate) &&
    input.accumulate > 0
  ) {
    args.push("--accumulate", String(input.accumulate));
  }
  if (input.convertGgufScript?.trim()) {
    args.push("--convert-gguf", resolve(input.convertGgufScript.trim()));
  }
  if (input.ggufOutPath?.trim()) {
    args.push("--gguf-out", resolve(input.ggufOutPath.trim()));
  }
  return args;
}
