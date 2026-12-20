import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { probeKvAndSpeculativeCapabilities } from "../kvCompression.ts";
import { verifyRwkv7GgufWeights } from "../rwkvRecurrentProfile.ts";
import { buildLlamaServerEnv } from "../visionSidecar.ts";
import type { ExecFileHelpFn, LlamaServerCapabilities } from "./types.ts";

const HELP_PROBE_DEFAULT_TIMEOUT_MS = 8_000;
const HELP_PROBE_MAX_BUFFER_BYTES = 1024 * 1024;

/** Help-text flags that would indicate mainline `llama-server` block-diffusion decoding. */
const BLOCK_DIFFUSION_SERVER_FLAGS = [
  "--diffusion-steps",
  "--diffusion-block-length",
  "--diffusion-algorithm",
  "--block-diffusion",
] as const;

function hasHelpFlag(helpText: string, flag: string): boolean {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[\\s,])${escaped}(?=$|[\\s,=])`, "m").test(helpText);
}

function defaultExecFileHelp(
  binaryPath: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: true; env: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    execFile(binaryPath, [...args], { ...options, encoding: "utf8" }, (err, stdout, stderr) => {
      const out = typeof stdout === "string" ? stdout : "";
      const errText = typeof stderr === "string" ? stderr : "";
      if (!err) {
        resolvePromise({ stdout: out, stderr: errText });
        return;
      }
      const combined = `${out}\n${errText}`;
      if (
        hasHelpFlag(combined, "--ctx-size") ||
        hasHelpFlag(combined, "--host") ||
        hasHelpFlag(combined, "--port")
      ) {
        resolvePromise({ stdout: out, stderr: errText });
        return;
      }
      reject(err);
    });
  });
}

export interface ExecutionEngineHelpFlags {
  readonly supportsBlockDiffusion: boolean;
  readonly supportsFp8Kv: boolean;
  readonly supportsMtp: boolean;
  readonly supportsAotWarmup: boolean;
  readonly supportsGbnf: boolean;
  readonly supportsNgramMod: boolean;
  readonly supportsSpecDraftNMax: boolean;
  readonly supportsSlotSavePath: boolean;
  readonly specTypes: readonly string[];
  readonly kvCacheTypes: readonly string[];
  /** Speculative drafters that are themselves block-diffusion models (e.g. `draft-dflash`). */
  readonly blockDiffusionDraftSpecTypes: readonly string[];
}

function parseHelpList(helpText: string, flagRe: RegExp): string[] {
  const m = flagRe.exec(helpText);
  if (!m?.[1]) return [];
  return m[1]
    .split(/[,\s]+/)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => /^[a-z0-9_.-]{1,32}$/.test(t));
}

/** Parses `llama-server --help` for the v8.2 execution-engine capability flags. */
export function parseExecutionEngineHelpOutput(helpText: string): ExecutionEngineHelpFlags {
  const kvSpec = probeKvAndSpeculativeCapabilities(helpText);
  const specTypes = parseHelpList(helpText, /--spec-type\s+([a-z0-9_,-]{3,400})/i);
  const kvCacheTypes = parseHelpList(
    helpText,
    /--cache-type-k\s+TYPE[\s\S]{0,120}?allowed values:\s*([a-z0-9_, ]{3,200})/i,
  );
  const fp8Names = new Set(["f8_e4m3", "fp8_e4m3", "fp8", "e4m3"]);
  return {
    supportsBlockDiffusion: BLOCK_DIFFUSION_SERVER_FLAGS.some((f) => hasHelpFlag(helpText, f)),
    supportsFp8Kv: kvCacheTypes.some((t) => fp8Names.has(t)),
    supportsMtp: specTypes.includes("draft-mtp"),
    supportsAotWarmup: hasHelpFlag(helpText, "--warmup"),
    supportsGbnf: hasHelpFlag(helpText, "--grammar"),
    supportsNgramMod: specTypes.includes("ngram-mod") || kvSpec.supportsNgramMod === true,
    supportsSpecDraftNMax: kvSpec.supportsSpecDraftNMax === true,
    supportsSlotSavePath: hasHelpFlag(helpText, "--slot-save-path"),
    specTypes,
    kvCacheTypes,
    blockDiffusionDraftSpecTypes: specTypes.filter((t) => /dflash|diffusion/.test(t)),
  };
}

export interface ExecutionEngineCapabilities extends ExecutionEngineHelpFlags {
  readonly probed: boolean;
  readonly binaryPath: string | null;
  readonly versionLine: string | null;
  /** Sibling `llama-diffusion-cli` (example CLI, NOT server decoding) present on disk. */
  readonly diffusionCliPresent: boolean;
  readonly supportsRwkv7: boolean;
  readonly rwkv7Reason: string;
  readonly rwkv7StateBytes: number | null;
  readonly blockDiffusionReason: string;
  readonly probedAtMs: number;
}

export function unprobedExecutionEngineCapabilities(reason: string): ExecutionEngineCapabilities {
  return {
    probed: false,
    binaryPath: null,
    versionLine: null,
    supportsBlockDiffusion: false,
    supportsFp8Kv: false,
    supportsMtp: false,
    supportsAotWarmup: false,
    supportsGbnf: false,
    supportsNgramMod: false,
    supportsSpecDraftNMax: false,
    supportsSlotSavePath: false,
    specTypes: [],
    kvCacheTypes: [],
    blockDiffusionDraftSpecTypes: [],
    diffusionCliPresent: false,
    supportsRwkv7: false,
    rwkv7Reason: reason,
    rwkv7StateBytes: null,
    blockDiffusionReason: reason,
    probedAtMs: 0,
  };
}

/**
 * Converts probed `LlamaServerCapabilities` (captured during `ManagedLlamaServerBackend` startup)
 * into `ExecutionEngineCapabilities` with zero extra subprocess spawns.
 */
export function executionEngineCapabilitiesFromLlamaCaps(
  caps: LlamaServerCapabilities | null | undefined,
  options?: { readonly rwkvVerified?: boolean; readonly rwkvReason?: string; readonly rwkvStateBytes?: number | null },
): ExecutionEngineCapabilities {
  if (!caps || !caps.probed) {
    return unprobedExecutionEngineCapabilities("llama-server capabilities not probed yet.");
  }
  const kvCacheTypes =
    caps.kvCacheTypes && caps.kvCacheTypes.length > 0
      ? caps.kvCacheTypes
      : caps.supportsCacheTypeK
        ? ["f16", "q8_0", "q4_0"]
        : ["f16"];
  const specTypes =
    caps.specTypes && caps.specTypes.length > 0
      ? caps.specTypes
      : [
          ...(caps.supportsMtp ? ["draft-mtp"] : []),
          ...(caps.supportsNgramMod ? ["ngram-mod"] : []),
          ...(caps.supportsEagle3 ? ["draft-eagle3"] : []),
          ...(caps.supportsDraftSimple ? ["draft-simple"] : []),
        ];
  const supportsBlockDiffusion = caps.supportsBlockDiffusion === true;
  const supportsRwkv7 = caps.supportsRwkv7 === true || options?.rwkvVerified === true;
  return {
    probed: true,
    binaryPath: caps.binaryPath || null,
    versionLine: null,
    supportsBlockDiffusion,
    supportsFp8Kv: caps.supportsFp8Kv === true,
    supportsMtp: caps.supportsMtp === true || specTypes.includes("draft-mtp"),
    supportsAotWarmup: caps.supportsAotWarmup === true,
    supportsGbnf: caps.supportsGbnf === true,
    supportsNgramMod: caps.supportsNgramMod === true || specTypes.includes("ngram-mod"),
    supportsSpecDraftNMax: caps.supportsSpecDraftNMax === true,
    supportsSlotSavePath: caps.supportsSlotSavePath === true,
    specTypes,
    kvCacheTypes,
    blockDiffusionDraftSpecTypes: specTypes.filter((t) => /dflash|diffusion/.test(t)),
    diffusionCliPresent: false,
    supportsRwkv7,
    rwkv7Reason:
      options?.rwkvReason ??
      (supportsRwkv7
        ? "Verified RWKV-7 GGUF weights available."
        : "No verified RWKV-7 GGUF configured on this server."),
    rwkv7StateBytes: options?.rwkvStateBytes ?? null,
    blockDiffusionReason: supportsBlockDiffusion
      ? "llama-server advertises block-diffusion decoding flags."
      : "NO_MAINLINE_SERVER_SUPPORT: installed llama-server advertises no block-diffusion decoding flags.",
    probedAtMs: caps.mtimeMs,
  };
}

/**
 * Probes the installed `llama-server` (`--help` + `--version`, `execFile`, zero shell, bounded
 * timeout) and an optional opt-in RWKV-7 GGUF header.
 */
export async function probeExecutionEngineCapabilities(
  binaryPath: string | null,
  options?: {
    readonly execFileImpl?: ExecFileHelpFn;
    readonly timeoutMs?: number;
    readonly rwkvModelPath?: string | null;
    readonly nowMs?: () => number;
  },
): Promise<ExecutionEngineCapabilities> {
  const now = options?.nowMs ?? Date.now;
  if (!binaryPath) return unprobedExecutionEngineCapabilities("No llama-server binary found.");
  const timeout = Math.max(250, Math.min(10_000, Math.trunc(options?.timeoutMs ?? HELP_PROBE_DEFAULT_TIMEOUT_MS)));
  const runner = options?.execFileImpl ?? defaultExecFileHelp;
  const execOpts = {
    timeout,
    maxBuffer: HELP_PROBE_MAX_BUFFER_BYTES,
    windowsHide: true as const,
    env: buildLlamaServerEnv(binaryPath, "0"),
  };
  let helpText: string;
  try {
    const { stdout, stderr } = await runner(binaryPath, ["--help"], execOpts);
    helpText = `${stdout}\n${stderr}`;
  } catch {
    return { ...unprobedExecutionEngineCapabilities("llama-server --help probe failed."), binaryPath };
  }
  if (!hasHelpFlag(helpText, "--ctx-size") && !hasHelpFlag(helpText, "--port")) {
    return { ...unprobedExecutionEngineCapabilities("Binary did not print llama-server help."), binaryPath };
  }
  let versionLine: string | null;
  try {
    const { stdout, stderr } = await runner(binaryPath, ["--version"], execOpts);
    versionLine = `${stdout}\n${stderr}`.split(/\r?\n/).find((l) => /version/i.test(l))?.trim().slice(0, 160) ?? null;
  } catch {
    versionLine = null;
  }
  const flags = parseExecutionEngineHelpOutput(helpText);
  const exeSuffix = process.platform === "win32" ? ".exe" : "";
  const diffusionCliPresent = existsSync(join(dirname(binaryPath), `llama-diffusion-cli${exeSuffix}`));
  const rwkv = await verifyRwkv7GgufWeights(options?.rwkvModelPath ?? null);
  return {
    ...flags,
    probed: true,
    binaryPath,
    versionLine,
    diffusionCliPresent,
    supportsRwkv7: rwkv.verified,
    rwkv7Reason: rwkv.reason,
    rwkv7StateBytes: rwkv.stateBytes,
    blockDiffusionReason: flags.supportsBlockDiffusion
      ? "llama-server advertises block-diffusion decoding flags."
      : `NO_MAINLINE_SERVER_SUPPORT: Installed llama-server advertises no block-diffusion decoding flags${
          diffusionCliPresent ? " (llama-diffusion-cli is an example CLI, not server decoding)" : ""
        }${flags.blockDiffusionDraftSpecTypes.length > 0 ? `; ${flags.blockDiffusionDraftSpecTypes.join("/")} is a speculative drafter, not Fast-dLLM v2 decoding` : ""}.`,
    probedAtMs: now(),
  };
}
