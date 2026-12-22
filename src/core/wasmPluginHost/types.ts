import type { Embedder } from "../embedder.ts";
import type { EncryptedStore } from "../encryptedStore.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import type { PolicyContext } from "../permissions.ts";
import type { PluginNetBrokerEvent, PluginNetDestination } from "../pluginNetBroker.ts";
import type { PluginManifest } from "../pluginSdk.ts";
import type { WasmBinaryFormat, WasmBinaryInspection, WasmBinaryInspectionFailure } from "../pluginWasmMeta.ts";
import type { ProofCarryingWasiBundle } from "../proofCarryingWasi.ts";
import type { PrivateRuntimeDir } from "../ramDir.ts";
import type { ResourceGovernor } from "../resourceGovernor.ts";
import type { TransientDirs } from "../transientDirs.ts";
import type { AstraWasmHostLocatorResult, WasmtimeExecFileFn } from "../wasmtimeLocator.ts";
import type { WasmPluginTrustTier } from "../../shared/wasmCommunityIpc.ts";
import type { ASTRA_WASM_PROTOCOL_VERSION, WasmtimeProbeStatus, WasmWasiTarget } from "../../shared/wasmPluginSandbox.ts";
import type { WasmActiveProcessRegistry } from "./ndjsonAndProcess.ts";

export type { WasmBinaryFormat, WasmBinaryInspection, WasmBinaryInspectionFailure };

export interface ParsedWasmtimeVersion {
  version: string;
  major: number;
  minor: number;
  patch: number;
}

export type WasmtimeProbeExecFn = WasmtimeExecFileFn;

export interface ResolveWasmtimeOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: Readonly<Record<string, string | undefined>>;
  homeDir?: string;
  explicitBinaryPath?: string;
  bundledAppDir?: string;
  /** Test hook replacing filesystem regular-file existence check. */
  isRegularFile?: (candidate: string) => boolean;
}

export interface ProbeWasmtimeOptions extends ResolveWasmtimeOptions {
  runExecFile?: WasmtimeProbeExecFn;
  expectedSha256?: string;
  checksumManifest?: Readonly<Record<string, string>>;
  requireChecksumPin?: boolean;
  computeSha256?: boolean;
  hashFile?: (filePath: string) => Promise<string>;
  bypassCache?: boolean;
}

export interface WasmPreopenMount {
  hostPath: string;
  guestPath: string;
  readOnly: boolean;
}

export interface BuildWasmtimeRunArgsOptions {
  wasmFilePath: string;
  /** Raw `--dir` preopens are unconditionally prohibited; pass `[]` (or omit). */
  preopens?: readonly WasmPreopenMount[];
  fuel: number;
  memoryBytes: number;
  timeoutMs: number;
  /** WASI execution target (`"wasi-0.2"` => `-S p3=n`; `"wasi-0.3"` => `-S p3=y -W component-model-async=y`). */
  wasiTarget?: WasmWasiTarget;
  /** Optional detected Wasmtime major version (omits p3 flags on Wasmtime 24..41 running WASI 0.2). */
  wasmtimeMajorVersion?: number;
  maxWasmStackBytes?: number;
  maxResources?: number;
  maxIoSizeBytes?: number;
  maxComponentHandles?: number;
}

export type BoundedNdjsonParseResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; reason: "not_object" | "invalid_json" | "line_too_large" | "depth_exceeded"; error?: string };

export interface TrackedWasmProcess {
  runId: string;
  pluginId: string;
  trustTier: WasmPluginTrustTier;
  publisherKeyId?: string;
  publisherFingerprintSha256?: string;
  pid?: number;
  startedAtMs: number;
  abort: (reason: string) => Promise<void>;
}

export interface WasmProcessAbortResult {
  matched: number;
  killed: number;
  elapsedMs: number;
  pluginIds: string[];
}

export interface HostEmbedFrameRequest {
  protocol?: string;
  kind: "host_embed";
  id: string;
  texts: unknown;
  embedKind?: "query" | "passage";
}

export interface HostEmbedFrameResponse {
  protocol: typeof ASTRA_WASM_PROTOCOL_VERSION;
  kind: "host_embed_result";
  id: string;
  ok: boolean;
  blocked?: boolean;
  dimensions?: number;
  vectors?: number[][];
  error?: string;
}

export interface WasmHostEmbedder extends Embedder {
  isLoaded?(): boolean;
  isOnDisk?(): boolean;
}

export interface WasmHostEmbedPolicy {
  allowEmbed: boolean;
  embedder?: WasmHostEmbedder | null;
  maxCalls?: number;
  maxBatch?: number;
  maxTextChars?: number;
}

export interface HostHttpFrameRequest {
  protocol?: string;
  kind: "host_http";
  id: string;
  method?: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface HostHttpFrameResponse {
  protocol: typeof ASTRA_WASM_PROTOCOL_VERSION;
  kind: "host_http_result";
  id: string;
  ok: boolean;
  blocked?: boolean;
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  error?: string;
}

export interface WasmHostHttpPolicy {
  declaresNetwork: boolean;
  destinations: readonly PluginNetDestination[];
  allowPublicWeb: boolean;
  holdRemote?: {
    reason: string;
    destinations: readonly PluginNetDestination[];
    publicWeb: boolean;
  } | null;
  reservedLoopbackPorts: readonly number[];
  resolveHost?: (host: string) => Promise<string[]>;
  maxRequests?: number;
  maxResponseBytes?: number;
  events: PluginNetBrokerEvent[];
}

export interface WasmPluginExecuteOptions {
  manifest: PluginManifest;
  entryBytes: Uint8Array;
  action: string;
  input: Record<string, unknown>;
  settings: Readonly<Record<string, unknown>>;
  policyContext: PolicyContext;
  exclusionPolicy?: ExclusionPolicy;
  platform: NodeJS.Platform;
  workspaceDir?: string;
  approvedTelemetryDirs?: readonly string[];
  approvedRoots?: readonly string[];
  approvedRenderRoots?: readonly string[];
  destinations: readonly PluginNetDestination[];
  allowPublicWeb: boolean;
  declaresNetwork: boolean;
  holdRemote?: {
    reason: string;
    destinations: readonly PluginNetDestination[];
    publicWeb: boolean;
  } | null;
  reservedLoopbackPorts: readonly number[];
  resolveHost?: (host: string) => Promise<string[]>;
  timeoutMs: number;
  memoryMb: number;
  fuel: number;
  /** Optional explicit WASI target override (`"wasi-0.2"` or `"wasi-0.3"`). Defaults to `manifest.wasiTarget ?? "wasi-0.3"`. */
  wasiTarget?: WasmWasiTarget;
  /** Optional R-2 hard RAM ceiling in bytes (clamped via `min(manifestCap, governorBudget)`). */
  wasmMaxMemoryBytes?: number;
  /** Optional `ResourceGovernor` for R-2 RAM cap clamping and tracked WASM RAM slot accounting. */
  resourceGovernor?: ResourceGovernor | null;
  /** Optional local embedder for manifest-gated `host_embed` calls (strictly local-only). */
  embedder?: WasmHostEmbedder | null;
  /** Host override that can disable `host_embed` even when manifest declares `"embed"` (default true when declared). */
  allowLocalEmbed?: boolean;
  /** Optional `EncryptedStore` backing manifest-gated sealed per-plugin KV (`host_kv_*`). */
  encryptedStore?: EncryptedStore | null;
  /** Optional trust tier verified by `PluginSandbox` / `CommunityPublisherKeyring`. */
  trustTier?: WasmPluginTrustTier;
  /** Optional Phase v5.4 Verus/Dafny + Quint proof-carrying bundle (mandatory when `trustTier === "verified-proof-carrying"`). */
  proofCarryingBundle?: ProofCarryingWasiBundle | null;
  /** Trusted Ed25519 proof-authority public keys PEM for `"verified-proof-carrying"` verification. */
  proofAuthorityPublicKeysPem?: readonly string[];
  /** Optional revoked proof certificate IDs for `"verified-proof-carrying"` verification. */
  revokedProofCertIds?: readonly string[];
  /** Optional revoked proof-authority key fingerprints for `"verified-proof-carrying"` verification. */
  revokedProofAuthorityFingerprints?: readonly string[];
  /** Mandatory Ed25519 plugin signature when executing at `"verified-proof-carrying"` tier. */
  pluginSignature?: string | null;
  /** Trusted Ed25519 plugin signing public keys when executing at `"verified-proof-carrying"` tier. */
  pluginTrustedPublicKeysPem?: readonly string[];
  /** Optional raw manifest.json bytes for exact manifest SHA-256 verification under `"verified-proof-carrying"`. */
  manifestBytes?: Uint8Array;
  /** Optional raw Verus/Dafny proof artifact bytes to cross-check before Wasmtime spawn. */
  proofArtifactBytes?: Uint8Array;
  /** Optional raw Quint specification bytes to cross-check before Wasmtime spawn. */
  quintSpecBytes?: Uint8Array;
  /** Optional raw Quint trace bytes to cross-check before Wasmtime spawn. */
  quintTraceBytes?: Uint8Array;
  /** Verified signing publisher key ID (for live revocation kill tracking). */
  publisherKeyId?: string;
  /** Verified signing publisher key fingerprint (for live revocation kill tracking). */
  publisherFingerprintSha256?: string;
  /** Optional host override that can disable `host_kv_*` even when manifest declares `"kv"` (default true when declared). */
  allowKv?: boolean;
  /** Optional per-run VFS cumulative write byte cap (defaults to 8 MiB). */
  vfsMaxWriteBytesPerRun?: number;
  /** Optional single-file VFS write byte cap (defaults to 4 MiB). */
  vfsMaxWriteFileBytes?: number;
  /** Optional `TransientDirs` providing `.scratch` for ephemeral `.wasm` staging (never under `dataDir`). */
  transientDirs?: Pick<TransientDirs, "scratch"> | null;
  /** Optional explicit transient scratch root path (must lie outside `dataDir` / `privateDirs`). */
  transientScratchDir?: string;
  /** Optional active WASM process registry for live revocation kill (`<100ms`). */
  activeProcessRegistry?: WasmActiveProcessRegistry;
  /** Optional bundled app resources directory for locating packaged `wasmtime`. */
  bundledAppDir?: string;
  /** Optional pinned 64-hex SHA-256 digest enforced on the Wasmtime binary via `openNoFollow` + `timingSafeEqual` before `spawn()`. */
  expectedWasmtimeSha256?: string;
  /** Optional checksum manifest mapping `"<version>:<platform>-<arch>"` / `"<platform>-<arch>"` / `"<platform>"` to pinned SHA-256 digests. */
  wasmtimeChecksumManifest?: Readonly<Record<string, string>>;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  wasmtimeBin?: string;
  probeWasmtime?: () => Promise<WasmtimeProbeStatus>;
  /** Optional explicit path to the lean Rust `astra-wasm-host` sidecar binary. */
  astraWasmHostBin?: string;
  /** Optional pinned 64-hex SHA-256 digest enforced on `astra-wasm-host` via `openNoFollow` + `timingSafeEqual`. */
  expectedAstraWasmHostSha256?: string;
  /** Optional checksum manifest for `astra-wasm-host` sidecar binaries. */
  astraWasmHostChecksumManifest?: Readonly<Record<string, string>>;
  /** Optional testable override for `locateAstraWasmHost()`. */
  probeAstraWasmHost?: () => Promise<AstraWasmHostLocatorResult>;
  /** Prefer `astra-wasm-host` sidecar when available (default `true`), falling back seamlessly to `wasmtime` CLI. */
  preferSidecar?: boolean;
  /** Optional `0o700` transient cache directory for host-keyed `.cwasm` AOT caching (must lie outside `dataDir`). */
  aotCacheDir?: string;
  signal?: AbortSignal;
}

export interface WasmHostSidecarInfo {
  used: boolean;
  binaryPath: string | null;
  version: string | null;
  aotCacheHit?: boolean;
  aotCacheKey?: string | null;
  protocol?: string;
}

export interface WasmPluginExecutionOutcome {
  ok: boolean;
  blocked: boolean;
  timedOut: boolean;
  isolated: boolean;
  sandboxBackend: "wasmtime" | "none";
  hostSidecar?: WasmHostSidecarInfo;
  trustTier?: WasmPluginTrustTier;
  wasiTarget?: WasmWasiTarget;
  effectiveMemoryBytes?: number;
  peakInFlightHostcalls?: number;
  result?: unknown;
  output?: unknown;
  stdout?: string;
  stderr?: string;
  reason?: string;
  error?: string;
  cancelled?: boolean;
  netEvents: PluginNetBrokerEvent[];
}

export interface WasmSpawnOutcome {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  outputExceeded: boolean;
  hostCallBlocked: boolean;
  protocolViolation: string | null;
  revokedReason: string | null;
  peakInFlightHostcalls: number;
  finalFrame: { ok?: boolean; result?: unknown; error?: string } | null;
  spawnError?: string;
  aotCacheHit?: boolean;
  aotCacheKey?: string | null;
}

export interface PreparedWasmStaging {
  runDir: string;
  wasmFilePath: string;
  privateRuntimeDir: PrivateRuntimeDir | null;
}

export interface WasmPluginHostOptions {
  wasmtimeBin?: string;
  astraWasmHostBin?: string;
  expectedAstraWasmHostSha256?: string;
  astraWasmHostChecksumManifest?: Readonly<Record<string, string>>;
  probeAstraWasmHost?: () => Promise<AstraWasmHostLocatorResult>;
  preferSidecar?: boolean;
  aotCacheDir?: string;
  bundledAppDir?: string;
  expectedWasmtimeSha256?: string;
  wasmtimeChecksumManifest?: Readonly<Record<string, string>>;
  probeWasmtime?: () => Promise<WasmtimeProbeStatus>;
  resourceGovernor?: ResourceGovernor | null | (() => ResourceGovernor | null | undefined);
  wasmMaxMemoryBytes?: number | (() => number | undefined);
  embedder?: WasmHostEmbedder | null | (() => WasmHostEmbedder | null | undefined);
  encryptedStore?: EncryptedStore | null | (() => EncryptedStore | null | undefined);
  transientDirs?: Pick<TransientDirs, "scratch"> | null | (() => Pick<TransientDirs, "scratch"> | null | undefined);
  transientScratchDir?: string | (() => string | undefined);
  activeProcessRegistry?: WasmActiveProcessRegistry;
}
