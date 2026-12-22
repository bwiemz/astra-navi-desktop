import type { EncryptedStore } from "./encryptedStore.ts";
import { inspectWasmBinary as inspectWasmBinaryImpl } from "./pluginWasmMeta.ts";
import type { ResourceGovernor } from "./resourceGovernor.ts";
import type { TransientDirs } from "./transientDirs.ts";
import {
  createWasi03ConnectorPipeline,
  evaluateWasi03RuntimeCapability,
  type Wasi03ConnectorPipeline,
  type Wasi03PipelineOptions,
  type Wasi03RuntimeCapability,
} from "./wasi03Streams.ts";
import type { WasmtimeProbeStatus } from "../shared/wasmPluginSandbox.ts";
import {
  ASTRA_WASM_AOT_CACHE_DOMAIN,
  ASTRA_WASM_STREAM_MAX_CONCURRENT,
  ASTRA_WASM_STREAM_MAX_QUEUE,
  computeClampedWasmMemoryBytes,
  computeHostAotCacheKey,
  DEFAULT_WASM_FUEL,
  DEFAULT_WASM_MAX_STDERR_BYTES,
  DEFAULT_WASM_MAX_STDOUT_BYTES,
  DEFAULT_WASM_MEMORY_MB,
  DEFAULT_WASM_TIMEOUT_MS,
  describeWasmLimitTrap as describeWasmLimitTrapImpl,
  MAX_IN_FLIGHT_HOSTCALLS,
  MAX_NDJSON_DEPTH,
  MAX_NDJSON_LINE_BYTES,
  MAX_WASM_FUEL,
  MAX_WASM_MEMORY_MB,
  MAX_WASM_PLUGIN_BYTES,
  MAX_WASM_TIMEOUT_MS,
  MIN_WASM_FUEL,
  MIN_WASM_MEMORY_BYTES,
  WASM_EMBED_MAX_BATCH,
  WASM_EMBED_MAX_CALLS_PER_RUN,
  WASM_EMBED_MAX_DIMENSIONS,
  WASM_EMBED_MAX_TEXT_CHARS,
} from "./wasmPluginHost/constants.ts";
import {
  executeMediatedWasmEmbed,
  executeMediatedWasmHttpImpl,
  validateWasmPreopenRootImpl,
} from "./wasmPluginHost/hostMediation.ts";
import {
  defaultWasmActiveProcessRegistry,
  HostcallConcurrencySemaphore,
  measureJsonNestingDepth,
  parseBoundedNdjsonFrame,
  WasmActiveProcessRegistry,
} from "./wasmPluginHost/ndjsonAndProcess.ts";
import { executeWasmPluginImpl } from "./wasmPluginHost/pluginRunner.ts";
import type {
  BoundedNdjsonParseResult,
  BuildWasmtimeRunArgsOptions,
  HostEmbedFrameRequest,
  HostEmbedFrameResponse,
  ParsedWasmtimeVersion,
  ProbeWasmtimeOptions,
  ResolveWasmtimeOptions,
  TrackedWasmProcess,
  WasmHostEmbedder,
  WasmHostEmbedPolicy,
  WasmHostHttpPolicy,
  WasmHostSidecarInfo,
  WasmPluginExecuteOptions,
  WasmPluginExecutionOutcome,
  WasmPluginHostOptions,
  WasmPreopenMount,
  WasmProcessAbortResult,
  WasmtimeProbeExecFn,
  WasmBinaryFormat,
  WasmBinaryInspection,
  WasmBinaryInspectionFailure,
} from "./wasmPluginHost/types.ts";
import {
  buildCleanWasmHostEnv as buildCleanWasmHostEnvImpl,
  buildWasmtimeRunArgsImpl,
  parseWasmtimeVersionImpl,
  probeWasmtimeImpl,
  resetWasmtimeProbeCacheForTest,
  resolveWasmtimeBinaryImpl,
} from "./wasmPluginHost/wasmtimeProbe.ts";

/**
 * Cross-platform WebAssembly plugin host powered by Wasmtime (dual WASI 0.2 on Wasmtime 24+
 * and WASI 0.3 / Component Model on Wasmtime 46+).
 * Facade preserving all public exports while delegating cohesive stages to `./wasmPluginHost/*`.
 */

export {
  ASTRA_WASM_AOT_CACHE_DOMAIN,
  ASTRA_WASM_STREAM_MAX_CONCURRENT,
  ASTRA_WASM_STREAM_MAX_QUEUE,
  computeClampedWasmMemoryBytes,
  computeHostAotCacheKey,
  DEFAULT_WASM_FUEL,
  DEFAULT_WASM_MAX_STDERR_BYTES,
  DEFAULT_WASM_MAX_STDOUT_BYTES,
  DEFAULT_WASM_MEMORY_MB,
  DEFAULT_WASM_TIMEOUT_MS,
  defaultWasmActiveProcessRegistry,
  executeMediatedWasmEmbed,
  HostcallConcurrencySemaphore,
  MAX_IN_FLIGHT_HOSTCALLS,
  MAX_NDJSON_DEPTH,
  MAX_NDJSON_LINE_BYTES,
  MAX_WASM_FUEL,
  MAX_WASM_MEMORY_MB,
  MAX_WASM_PLUGIN_BYTES,
  MAX_WASM_TIMEOUT_MS,
  measureJsonNestingDepth,
  MIN_WASM_FUEL,
  MIN_WASM_MEMORY_BYTES,
  parseBoundedNdjsonFrame,
  resetWasmtimeProbeCacheForTest,
  WASM_EMBED_MAX_BATCH,
  WASM_EMBED_MAX_CALLS_PER_RUN,
  WASM_EMBED_MAX_DIMENSIONS,
  WASM_EMBED_MAX_TEXT_CHARS,
  WasmActiveProcessRegistry,
};

export type {
  BoundedNdjsonParseResult,
  BuildWasmtimeRunArgsOptions,
  HostEmbedFrameRequest,
  HostEmbedFrameResponse,
  ParsedWasmtimeVersion,
  ProbeWasmtimeOptions,
  ResolveWasmtimeOptions,
  TrackedWasmProcess,
  WasmBinaryFormat,
  WasmBinaryInspection,
  WasmBinaryInspectionFailure,
  WasmHostEmbedder,
  WasmHostEmbedPolicy,
  WasmHostHttpPolicy,
  WasmHostSidecarInfo,
  WasmPluginExecuteOptions,
  WasmPluginExecutionOutcome,
  WasmPluginHostOptions,
  WasmPreopenMount,
  WasmProcessAbortResult,
  WasmtimeProbeExecFn,
};

export const inspectWasmBinary = inspectWasmBinaryImpl;

/** Parses `wasmtime 51.0.1 (af889753a 2026-12-04)` or `wasmtime-cli 46.0.0`. */
export function parseWasmtimeVersion(output: string): ParsedWasmtimeVersion | null {
  return parseWasmtimeVersionImpl(output);
}

export function resolveWasmtimeBinary(
  options: ResolveWasmtimeOptions = {},
): { ok: true; binaryPath: string } | { ok: false; reason: string } {
  return resolveWasmtimeBinaryImpl(options);
}

export function buildCleanWasmHostEnv(
  platform: NodeJS.Platform = process.platform,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return buildCleanWasmHostEnvImpl(platform, baseEnv);
}

export async function probeWasmtime(
  options: ProbeWasmtimeOptions = {},
): Promise<WasmtimeProbeStatus> {
  return probeWasmtimeImpl(options);
}

export function buildWasmtimeRunArgs(options: BuildWasmtimeRunArgsOptions): string[] {
  return buildWasmtimeRunArgsImpl(options);
}

export async function validateWasmPreopenRoot(
  ...args: Parameters<typeof validateWasmPreopenRootImpl>
): ReturnType<typeof validateWasmPreopenRootImpl> {
  return validateWasmPreopenRootImpl(...args);
}

export async function executeMediatedWasmHttp(
  ...args: Parameters<typeof executeMediatedWasmHttpImpl>
): ReturnType<typeof executeMediatedWasmHttpImpl> {
  return executeMediatedWasmHttpImpl(...args);
}

/** Classifies a Wasmtime non-zero exit/stderr caused by deterministic sandbox limits. */
export function describeWasmLimitTrap(
  stderr: string,
  limits: { fuel: number; memoryMb: number; timeoutMs: number },
): { kind: "fuel" | "memory" | "timeout"; reason: string } | null {
  return describeWasmLimitTrapImpl(stderr, limits);
}

export async function executeWasmPlugin(
  options: WasmPluginExecuteOptions,
): Promise<WasmPluginExecutionOutcome> {
  return executeWasmPluginImpl(options);
}

/**
 * Stateful WebAssembly plugin host wrapper binding host services (`ResourceGovernor`,
 * `LocalEmbedder`, `EncryptedStore`, `TransientDirs`, `WasmActiveProcessRegistry`, `wasmtimeBin`)
 * to `executeWasmPlugin()`.
 */
export class WasmPluginHost {
  private readonly options: WasmPluginHostOptions;

  constructor(options: WasmPluginHostOptions = {}) {
    this.options = options;
  }

  private resolveGovernor(): ResourceGovernor | null {
    const src = this.options.resourceGovernor;
    return (typeof src === "function" ? src() : src) ?? null;
  }

  private resolveMaxMemoryBytes(): number | undefined {
    const src = this.options.wasmMaxMemoryBytes;
    return typeof src === "function" ? src() : src;
  }

  private resolveEmbedder(): WasmHostEmbedder | null {
    const src = this.options.embedder;
    return (typeof src === "function" ? src() : src) ?? null;
  }

  private resolveEncryptedStore(): EncryptedStore | null {
    const src = this.options.encryptedStore;
    return (typeof src === "function" ? src() : src) ?? null;
  }

  private resolveTransientDirs(): Pick<TransientDirs, "scratch"> | null {
    const src = this.options.transientDirs;
    return (typeof src === "function" ? src() : src) ?? null;
  }

  private resolveTransientScratchDir(): string | undefined {
    const src = this.options.transientScratchDir;
    return typeof src === "function" ? src() : src;
  }

  async execute(options: WasmPluginExecuteOptions): Promise<WasmPluginExecutionOutcome> {
    const maxBytes = options.wasmMaxMemoryBytes ?? this.resolveMaxMemoryBytes();
    const governor = options.resourceGovernor ?? this.resolveGovernor();
    const embedder = options.embedder ?? this.resolveEmbedder();
    const encryptedStore = options.encryptedStore ?? this.resolveEncryptedStore();
    const transientDirs = options.transientDirs ?? this.resolveTransientDirs();
    const transientScratchDir = options.transientScratchDir ?? this.resolveTransientScratchDir();
    return executeWasmPlugin({
      ...options,
      ...(this.options.wasmtimeBin && !options.wasmtimeBin
        ? { wasmtimeBin: this.options.wasmtimeBin }
        : {}),
      ...(this.options.astraWasmHostBin && !options.astraWasmHostBin
        ? { astraWasmHostBin: this.options.astraWasmHostBin }
        : {}),
      ...(this.options.expectedAstraWasmHostSha256 && !options.expectedAstraWasmHostSha256
        ? { expectedAstraWasmHostSha256: this.options.expectedAstraWasmHostSha256 }
        : {}),
      ...(this.options.astraWasmHostChecksumManifest && !options.astraWasmHostChecksumManifest
        ? { astraWasmHostChecksumManifest: this.options.astraWasmHostChecksumManifest }
        : {}),
      ...(this.options.probeAstraWasmHost && !options.probeAstraWasmHost
        ? { probeAstraWasmHost: this.options.probeAstraWasmHost }
        : {}),
      ...(this.options.preferSidecar !== undefined && options.preferSidecar === undefined
        ? { preferSidecar: this.options.preferSidecar }
        : {}),
      ...(this.options.aotCacheDir && !options.aotCacheDir
        ? { aotCacheDir: this.options.aotCacheDir }
        : {}),
      ...(this.options.bundledAppDir && !options.bundledAppDir
        ? { bundledAppDir: this.options.bundledAppDir }
        : {}),
      ...(this.options.expectedWasmtimeSha256 && !options.expectedWasmtimeSha256
        ? { expectedWasmtimeSha256: this.options.expectedWasmtimeSha256 }
        : {}),
      ...(this.options.wasmtimeChecksumManifest && !options.wasmtimeChecksumManifest
        ? { wasmtimeChecksumManifest: this.options.wasmtimeChecksumManifest }
        : {}),
      ...(this.options.probeWasmtime && !options.probeWasmtime
        ? { probeWasmtime: this.options.probeWasmtime }
        : {}),
      ...(this.options.activeProcessRegistry && !options.activeProcessRegistry
        ? { activeProcessRegistry: this.options.activeProcessRegistry }
        : {}),
      ...(maxBytes !== undefined ? { wasmMaxMemoryBytes: maxBytes } : {}),
      ...(governor ? { resourceGovernor: governor } : {}),
      ...(embedder ? { embedder } : {}),
      ...(encryptedStore ? { encryptedStore } : {}),
      ...(transientDirs ? { transientDirs } : {}),
      ...(transientScratchDir ? { transientScratchDir } : {}),
    });
  }

  /**
   * Probes Wasmtime `>= 46` (`MIN_WASMTIME_WASI03_MAJOR`) readiness for native WASI 0.3
   * chained untrusted connector streams.
   */
  async probeWasi03StreamCapability(): Promise<Wasi03RuntimeCapability> {
    const probe = this.options.probeWasmtime
      ? await this.options.probeWasmtime()
      : await probeWasmtime({
          ...(this.options.wasmtimeBin ? { explicitBinaryPath: this.options.wasmtimeBin } : {}),
          ...(this.options.bundledAppDir ? { bundledAppDir: this.options.bundledAppDir } : {}),
          ...(this.options.expectedWasmtimeSha256
            ? { expectedSha256: this.options.expectedWasmtimeSha256 }
            : {}),
          ...(this.options.wasmtimeChecksumManifest
            ? { checksumManifest: this.options.wasmtimeChecksumManifest }
            : {}),
        });
    return evaluateWasi03RuntimeCapability(probe);
  }

  /**
   * Builds a bounded WASI 0.3 chained untrusted connector stream pipeline backed by this
   * host's Wasmtime 46+ probe and `ASTRA_WASM_STREAM_MAX_QUEUE` backpressure cap.
   */
  async createWasi03ConnectorPipeline(
    options: Omit<Wasi03PipelineOptions, "wasmtimeProbe"> & {
      wasmtimeProbe?: WasmtimeProbeStatus | null;
    },
  ): Promise<Wasi03ConnectorPipeline> {
    const probe =
      options.wasmtimeProbe !== undefined
        ? options.wasmtimeProbe
        : this.options.probeWasmtime
          ? await this.options.probeWasmtime()
          : await probeWasmtime({
              ...(this.options.wasmtimeBin ? { explicitBinaryPath: this.options.wasmtimeBin } : {}),
              ...(this.options.bundledAppDir ? { bundledAppDir: this.options.bundledAppDir } : {}),
            });
    const boundedHwm = Math.min(
      ASTRA_WASM_STREAM_MAX_QUEUE,
      Math.max(1, Math.trunc(options.highWaterMark ?? 16)),
    );
    return createWasi03ConnectorPipeline({
      ...options,
      wasmtimeProbe: probe,
      highWaterMark: boundedHwm,
    });
  }
}
