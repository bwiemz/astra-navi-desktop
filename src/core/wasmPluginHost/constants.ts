import { createHash } from "node:crypto";
import { isNetworkPath } from "../pathIdentity.ts";
import { MAX_WASM_PLUGIN_BYTES as MAX_WASM_PLUGIN_BYTES_META } from "../pluginWasmMeta.ts";
import type { ResourceGovernor } from "../resourceGovernor.ts";
import { withoutSecrets } from "../secrets.ts";

export const MAX_WASM_PLUGIN_BYTES = MAX_WASM_PLUGIN_BYTES_META;
export const DEFAULT_WASM_FUEL = 500_000_000;
export const MIN_WASM_FUEL = 10_000;
export const MAX_WASM_FUEL = 5_000_000_000;
export const MIN_WASM_MEMORY_BYTES = 4 * 1024 * 1024;
export const DEFAULT_WASM_MEMORY_MB = 64;
export const MAX_WASM_MEMORY_MB = 512;
export const DEFAULT_WASM_TIMEOUT_MS = 5_000;
export const MAX_WASM_TIMEOUT_MS = 30_000;
export const DEFAULT_WASM_MAX_STDOUT_BYTES = 4 * 1024 * 1024;
export const DEFAULT_WASM_MAX_STDERR_BYTES = 512 * 1024;
export const MAX_IN_FLIGHT_HOSTCALLS = 8;
export const MAX_NDJSON_DEPTH = 16;
export const MAX_NDJSON_LINE_BYTES = 512 * 1024;
/** Bounded WASI 0.3 async stream backpressure queue cap matching `astra-wasm-host` (`P5-5`). */
export const ASTRA_WASM_STREAM_MAX_QUEUE = 64;
/** Bounded WASI 0.3 concurrent async stream cap matching `astra-wasm-host` (`P5-5`). */
export const ASTRA_WASM_STREAM_MAX_CONCURRENT = 4;
/** Domain separator for host-keyed local `.cwasm` AOT cache keys. */
export const ASTRA_WASM_AOT_CACHE_DOMAIN = "astra-cwasm-v1" as const;
const MAX_QUEUED_HOSTCALLS = 512;
const REVOCATION_SIGKILL_FALLBACK_MS = 25;
const REVOCATION_ABORT_FAILSAFE_MS = 75;
const SIDECAR_HANDSHAKE_TIMEOUT_MS = 2_500;

/**
 * Computes the deterministic host-keyed `.cwasm` AOT cache key matching `hands/astra-wasm-host`:
 * `sha256("astra-cwasm-v1\0<wasmtimeVersion>\0<cpuFeatures>\0<entrySha256>")`.
 *
 * Precompiled `.cwasm` artifacts are ONLY generated locally by `astra-wasm-host` inside an
 * owner-only `0o700` transient cache directory — external/user-supplied `.cwasm` files are
 * unconditionally refused.
 */
export function computeHostAotCacheKey(params: {
  wasmtimeVersion: string;
  cpuFeatures: string;
  entrySha256: string;
}): string {
  const ver = params.wasmtimeVersion.trim();
  const cpu = params.cpuFeatures.trim();
  const sha = params.entrySha256.trim().toLowerCase();
  if (!ver || ver.includes("\0")) {
    throw new Error("Invalid wasmtimeVersion for AOT cache key.");
  }
  if (!cpu || cpu.includes("\0")) {
    throw new Error("Invalid cpuFeatures for AOT cache key.");
  }
  if (!/^[0-9a-f]{64}$/.test(sha)) {
    throw new Error("Invalid entrySha256 (expected 64-character hex) for AOT cache key.");
  }
  return createHash("sha256")
    .update(`${ASTRA_WASM_AOT_CACHE_DOMAIN}\0${ver}\0${cpu}\0${sha}`, "utf8")
    .digest("hex");
}

/** Host-mediated HTTP caps per plugin invocation. */
const DEFAULT_HOST_HTTP_MAX_REQUESTS = 16;
const DEFAULT_HOST_HTTP_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_HOST_HTTP_MAX_REQUEST_BODY_BYTES = 1 * 1024 * 1024;
const DEFAULT_HOST_HTTP_TIMEOUT_MS = 8_000;
const ALLOWED_HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const HTTP_HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// eslint-disable-next-line no-control-regex
const HTTP_HEADER_VALUE_FORBIDDEN_RE = /[\x00-\x08\x0a-\x1f\x7f\r\n]/;

/** Host-mediated local embedder caps per plugin invocation. */
export const WASM_EMBED_MAX_CALLS_PER_RUN = 16;
export const WASM_EMBED_MAX_BATCH = 16;
export const WASM_EMBED_MAX_TEXT_CHARS = 1_200;
export const WASM_EMBED_MAX_DIMENSIONS = 4_096;

export function isUncOrNetworkPath(candidate: string): boolean {
  return isNetworkPath(candidate) || /^(?:\\\\|\/\/)[^\\/\s]/.test(candidate);
}

/**
 * Computes the R-2 clamped WebAssembly linear memory ceiling in bytes:
 * `min(manifestCap, governorBudget)`, where `manifestCap = min(requestedMemoryMb, manifest.wasmMaxMemoryMb)`.
 */
export function computeClampedWasmMemoryBytes(options: {
  requestedMemoryMb: number;
  manifestMaxMemoryMb?: number;
  explicitMaxMemoryBytes?: number;
  resourceGovernor?: ResourceGovernor | null;
}): { ok: true; memoryBytes: number; manifestCapBytes: number; governorBudgetBytes: number | null } | { ok: false; reason: string } {
  const effectiveReqMb =
    options.manifestMaxMemoryMb !== undefined
      ? Math.min(options.requestedMemoryMb, options.manifestMaxMemoryMb)
      : options.requestedMemoryMb;
  const manifestCapBytes = Math.max(
    MIN_WASM_MEMORY_BYTES,
    Math.min(MAX_WASM_MEMORY_MB * 1024 * 1024, Math.trunc(effectiveReqMb) * 1024 * 1024),
  );

  let governorBudgetBytes: number | null = null;
  if (
    options.explicitMaxMemoryBytes !== undefined &&
    Number.isFinite(options.explicitMaxMemoryBytes)
  ) {
    governorBudgetBytes = Math.max(0, Math.trunc(options.explicitMaxMemoryBytes));
  }
  if (options.resourceGovernor) {
    const govBudget = options.resourceGovernor.getWasmMemoryBudgetBytes();
    governorBudgetBytes =
      governorBudgetBytes === null ? govBudget : Math.min(governorBudgetBytes, govBudget);
  }

  const effectiveBytes =
    governorBudgetBytes === null
      ? manifestCapBytes
      : Math.min(manifestCapBytes, governorBudgetBytes);

  if (effectiveBytes < MIN_WASM_MEMORY_BYTES) {
    return {
      ok: false,
      reason: `WebAssembly RAM budget exhausted by ResourceGovernor (R-2 RAM cap: ${effectiveBytes} bytes < minimum ${MIN_WASM_MEMORY_BYTES} bytes).`,
    };
  }
  return {
    ok: true,
    memoryBytes: effectiveBytes,
    manifestCapBytes,
    governorBudgetBytes,
  };
}

/** Classifies a Wasmtime non-zero exit/stderr caused by deterministic sandbox limits. */
export function describeWasmLimitTrap(
  stderr: string,
  limits: { fuel: number; memoryMb: number; timeoutMs: number },
): { kind: "fuel" | "memory" | "timeout"; reason: string } | null {
  if (/all fuel consumed|out of fuel/i.test(stderr)) {
    return {
      kind: "fuel",
      reason: `Plugin was stopped at its WebAssembly CPU fuel limit (${limits.fuel.toLocaleString("en-US")} instructions).`,
    };
  }
  if (/timed out after deadline|wasm trap:\s*interrupt/i.test(stderr)) {
    return {
      kind: "timeout",
      reason: `Plugin execution timed out after ${limits.timeoutMs}ms.`,
    };
  }
  if (
    /forcing trap when growing memory|out of memory|memory grow|failed to allocate.*memory|stack overflow|wasm trap:\s*call stack exhausted/i.test(
      stderr,
    )
  ) {
    return {
      kind: "memory",
      reason: `Plugin exceeded its WebAssembly memory or stack limit (${limits.memoryMb} MiB).`,
    };
  }
  return null;
}

export function scrubUnknown(value: unknown, depth = 0): unknown {
  if (depth > 16) return "[truncated]";
  if (typeof value === "string") return withoutSecrets(value);
  if (Array.isArray(value)) return value.map((item) => scrubUnknown(item, depth + 1));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubUnknown(v, depth + 1);
    }
    return out;
  }
  return value;
}

export {
  MAX_QUEUED_HOSTCALLS,
  REVOCATION_SIGKILL_FALLBACK_MS,
  REVOCATION_ABORT_FAILSAFE_MS,
  SIDECAR_HANDSHAKE_TIMEOUT_MS,
  DEFAULT_HOST_HTTP_MAX_REQUESTS,
  DEFAULT_HOST_HTTP_MAX_RESPONSE_BYTES,
  DEFAULT_HOST_HTTP_MAX_REQUEST_BODY_BYTES,
  DEFAULT_HOST_HTTP_TIMEOUT_MS,
  ALLOWED_HTTP_METHODS,
  HTTP_HEADER_TOKEN_RE,
  HTTP_HEADER_VALUE_FORBIDDEN_RE,
};
