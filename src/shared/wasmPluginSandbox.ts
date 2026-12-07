/**
 * Shared non-secret types for the cross-platform WebAssembly plugin sandbox
 * (Wasmtime 46+ with WASI 0.3) and host sandbox readiness reporting.
 *
 * Used by core (`wasmPluginHost.ts`, `pluginSandbox.ts`, `pluginSigning.ts`),
 * daemon RPCs (`plugins.sandbox.status`), Settings UI (`#sec-plugins`), and
 * `window.aichanDebug().info.pluginSandbox`.
 */

export const PLUGIN_RUNTIME_KINDS = ["node", "wasm"] as const;
export type PluginRuntimeKind = (typeof PLUGIN_RUNTIME_KINDS)[number];

/** Supported WebAssembly Component Model / WASI execution targets. */
export const WASM_WASI_TARGETS = ["wasi-0.2", "wasi-0.3"] as const;
export type WasmWasiTarget = (typeof WASM_WASI_TARGETS)[number];

/** Default WASI target when a `runtime: "wasm"` manifest omits `wasiTarget`. */
export const DEFAULT_WASM_WASI_TARGET: WasmWasiTarget = "wasi-0.3";

/** Minimum Wasmtime major version supporting stable WASI 0.2 (`wasm32-wasip2`). */
export const MIN_WASMTIME_WASI02_MAJOR = 24;

/** Minimum Wasmtime major version with WASI 0.3 enabled by default. */
export const MIN_WASMTIME_WASI03_MAJOR = 46;

/** Protocol version marker for structured NDJSON host<->guest stdio framing. */
export const ASTRA_WASM_PROTOCOL_VERSION = "astra-wasm-v1" as const;

/** Result of probing a local Wasmtime installation for WASI 0.2 / 0.3 readiness. */
export interface WasmtimeProbeStatus {
  available: boolean;
  /** Checked local absolute path to `wasmtime` / `wasmtime.exe`, or null when unavailable. */
  binaryPath: string | null;
  /** Semantic version string reported by `wasmtime --version` (e.g. `"51.0.1"`). */
  version: string | null;
  majorVersion: number | null;
  /** True when Wasmtime supports stable WASI 0.2 components (`wasm32-wasip2`). */
  wasi02Supported?: boolean;
  /** True only when Wasmtime >= 46 (WASI 0.3 enabled by default) is available. */
  wasi03Supported: boolean;
  /** Plain-language explanation when unavailable or below Wasmtime 46. */
  reason: string | null;
  checkedAt: string;
}

export interface NativeBwrapSandboxStatus {
  /** True only on Linux. */
  supported: boolean;
  /** True only on Linux when rootless `bwrap` is usable. */
  available: boolean;
  reason: string | null;
}

/**
 * Complete non-secret plugin sandbox readiness snapshot across both backends:
 * - Native Linux JS plugins (`bwrap`)
 * - Cross-platform WebAssembly plugins (`wasmtime` 46+ with WASI 0.3)
 */
export interface PluginSandboxPlatformSummary {
  platform: NodeJS.Platform;
  nativeBwrap: NativeBwrapSandboxStatus;
  wasmtime: WasmtimeProbeStatus;
  /** Concise single-line human summary for Settings UI and diagnostics. */
  summary: string;
}

export function createUnavailableWasmtimeProbeStatus(
  reason: string,
  options: {
    binaryPath?: string | null;
    version?: string | null;
    majorVersion?: number | null;
    checkedAt?: string;
  } = {},
): WasmtimeProbeStatus {
  return {
    available: false,
    binaryPath: options.binaryPath ?? null,
    version: options.version ?? null,
    majorVersion: options.majorVersion ?? null,
    wasi03Supported: false,
    reason,
    checkedAt: options.checkedAt ?? new Date().toISOString(),
  };
}

export function createDefaultPluginSandboxPlatformSummary(
  platform: NodeJS.Platform = typeof process !== "undefined" && process.platform
    ? process.platform
    : "linux",
): PluginSandboxPlatformSummary {
  const nativeSupported = platform === "linux";
  const wasmtime = createUnavailableWasmtimeProbeStatus(
    "Wasmtime has not been probed yet.",
  );
  return {
    platform,
    nativeBwrap: {
      supported: nativeSupported,
      available: false,
      reason: nativeSupported
        ? "Bubblewrap (bwrap) has not been probed yet."
        : `Native JS plugins require Linux rootless bubblewrap (bwrap); unsupported on ${platform}.`,
    },
    wasmtime,
    summary: buildPluginSandboxSummaryText(
      platform,
      {
        supported: nativeSupported,
        available: false,
        reason: nativeSupported
          ? "Bubblewrap (bwrap) has not been probed yet."
          : `Native JS plugins require Linux rootless bubblewrap (bwrap); unsupported on ${platform}.`,
      },
      wasmtime,
    ),
  };
}

export function buildPluginSandboxSummaryText(
  platform: NodeJS.Platform,
  nativeBwrap: NativeBwrapSandboxStatus,
  wasmtime: WasmtimeProbeStatus,
): string {
  const wasmPart =
    wasmtime.available && wasmtime.wasi03Supported
      ? `WebAssembly sandbox ready (Wasmtime ${wasmtime.version ?? "46+"}, WASI 0.2/0.3)`
      : wasmtime.version && !wasmtime.wasi03Supported
        ? `WebAssembly sandbox unavailable (Wasmtime ${wasmtime.version} found; Wasmtime ${MIN_WASMTIME_WASI03_MAJOR}+ required for WASI 0.2/0.3)`
        : `WebAssembly sandbox unavailable (install Wasmtime ${MIN_WASMTIME_WASI03_MAJOR}+ for cross-platform WASM plugins)`;
  const nativePart =
    platform === "linux"
      ? nativeBwrap.available
        ? "Native Linux JS sandbox ready (rootless bwrap)"
        : "Native Linux JS sandbox unavailable (rootless bwrap missing)"
      : `Native JS plugins are Linux-only (unsupported on ${platform})`;
  return `${wasmPart}. ${nativePart}.`;
}
