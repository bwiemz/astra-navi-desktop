import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, rm } from "node:fs/promises";
import { createServer, isIP } from "node:net";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import { dataDir as defaultDataDir } from "./paths.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  DEFAULT_TRUSTED_MANIFEST_PUBLIC_KEYS_PEM,
  compareRuntimeSemver,
  downloadPinnedArtifact,
  effectiveManifestFreshness,
  stageVerifiedBytesAtomically,
  verifyBytesSha256,
  verifyPinnedBinaryBeforeSpawn,
  verifySignedRuntimeManifest,
  type PinnedOriginRule,
  type SignedRuntimeArtifact,
  type SignedRuntimeManifest,
  type UpdateFloorState,
  type UpdateFloorStore,
} from "./signedRuntimeManifest.ts";
import { isInsideDataDir, userCacheDir } from "./transientDirs.ts";
import type {
  SentinelCpuNpuAdapter,
  SentinelExecutionBackend,
  SentinelRouteCandidate,
  SentinelRouteKind,
  SentinelTriageRequest,
} from "./sentinelPlane.ts";

/**
 * Phase v6.2 Real Cross-OS NPU `Tier1SentinelPlane` Signed Sidecar Protocol &
 * Mainline `llama.cpp` Native `TQ1_0`/`TQ2_0` CPU Ternary Client (`src/core/npuSentinelSidecar.ts`).
 *
 * Security & architectural invariants:
 * - Zero Electron imports; `0 MB` desktop installer bloat (all NPU sidecars are strictly opt-in
 *   signed downloads verified against `SignedRuntimeManifest` + `UpdateFloorStore` + `openNoFollow`).
 * - Strictly `0 MiB` dGPU VRAM: rejects any sidecar or response reporting `vramBytes !== 0`,
 *   and forces `--n-gpu-layers 0` + empty `GGML_BACKEND_PATH` when running `llama-cpu-ternary`.
 * - Supports all 4 real cross-OS 0-VRAM backends:
 *   1. `onnxruntime-genai` (`v0.20+`, MIT — Windows ARM64 QNN / DirectML-NPU / macOS CoreML-NPU)
 *   2. `openvino-genai` (`2026.x`, Apache-2.0 — Windows/Linux x64 Intel Core Ultra NPU)
 *   3. `litert-lm` (Apache-2.0 — Edge / Android / cross-platform NPU/CPU)
 *   4. `llama-cpu-ternary` (MIT — Universal mainline `llama.cpp` `TQ1_0`/`TQ2_0`/`Q4_K_M` CPU via
 *      `llama-server --n-gpu-layers 0`, zero second `bitnet.cpp` fork required!)
 * - Zero cold-boot side effects: nothing downloads or spawns until explicitly invoked.
 */

export const NPU_SENTINEL_AUTO_DOWNLOAD_ON_BOOT = false as const;
export const NPU_SENTINEL_NDJSON_PROTOCOL_VERSION = 1 as const;
export const NPU_SENTINEL_MAX_NDJSON_LINE_BYTES = 64 * 1024;
export const NPU_SENTINEL_DEFAULT_TIMEOUT_MS = 2_500;

export type NpuSentinelBackendId =
  | "onnxruntime-genai"
  | "openvino-genai"
  | "litert-lm"
  | "llama-cpu-ternary";

export type NpuSentinelHardwareClass = "NPU" | "CPU";

export interface NpuSentinelBackendDescriptor {
  readonly id: NpuSentinelBackendId;
  readonly displayName: string;
  readonly minVersion: string;
  readonly spdxLicense: "MIT" | "Apache-2.0";
  readonly hardwareClass: NpuSentinelHardwareClass;
  readonly supportedPlatforms: readonly ("win32" | "linux" | "darwin" | "android")[];
  readonly targetHardware: string;
  readonly transport: "ndjson-stdio" | "llama-cpu-http";
  readonly sentinelBackend: SentinelExecutionBackend;
  readonly executionProvider: string;
  readonly vramBytes: 0;
  readonly installerBloatBytes: 0;
  readonly notes: string;
}

export const NPU_SENTINEL_BACKENDS: Readonly<
  Record<NpuSentinelBackendId, NpuSentinelBackendDescriptor>
> = Object.freeze({
  "onnxruntime-genai": Object.freeze({
    id: "onnxruntime-genai" as const,
    displayName: "ONNX Runtime GenAI (QNN / NPU Sidecar)",
    minVersion: "0.20.0",
    spdxLicense: "MIT" as const,
    hardwareClass: "NPU" as const,
    supportedPlatforms: ["win32", "darwin"] as const,
    targetHardware: "Windows ARM64 Snapdragon X (QNN NPU), Windows DirectML NPU, macOS Apple Neural Engine",
    transport: "ndjson-stdio" as const,
    sentinelBackend: "onnxruntime-genai-npu" as const,
    executionProvider: "onnxruntime-genai-npu",
    vramBytes: 0 as const,
    installerBloatBytes: 0 as const,
    notes: "Opt-in signed headless NDJSON sidecar (v0.20+, MIT); strictly 0 MiB dGPU VRAM.",
  }),
  "openvino-genai": Object.freeze({
    id: "openvino-genai" as const,
    displayName: "OpenVINO GenAI (Intel Core Ultra NPU Sidecar)",
    minVersion: "2026.0.0",
    spdxLicense: "Apache-2.0" as const,
    hardwareClass: "NPU" as const,
    supportedPlatforms: ["win32", "linux"] as const,
    targetHardware: "Windows/Linux x64 Intel Core Ultra NPU",
    transport: "ndjson-stdio" as const,
    sentinelBackend: "openvino-npu" as const,
    executionProvider: "openvino-npu",
    vramBytes: 0 as const,
    installerBloatBytes: 0 as const,
    notes: "Opt-in signed headless NDJSON sidecar (2026.x, Apache-2.0); strictly 0 MiB dGPU VRAM.",
  }),
  "litert-lm": Object.freeze({
    id: "litert-lm" as const,
    displayName: "LiteRT-LM (Edge / Cross-Platform Sidecar)",
    minVersion: "0.5.0",
    spdxLicense: "Apache-2.0" as const,
    hardwareClass: "NPU" as const,
    supportedPlatforms: ["linux", "darwin", "win32", "android"] as const,
    targetHardware: "Edge / Android / Cross-Platform NPU & CPU",
    transport: "ndjson-stdio" as const,
    sentinelBackend: "litert-lm-npu" as const,
    executionProvider: "litert-lm-npu",
    vramBytes: 0 as const,
    installerBloatBytes: 0 as const,
    notes: "Opt-in signed headless NDJSON sidecar (Apache-2.0); strictly 0 MiB dGPU VRAM.",
  }),
  "llama-cpu-ternary": Object.freeze({
    id: "llama-cpu-ternary" as const,
    displayName: "Mainline llama.cpp CPU Ternary (TQ1_0 / TQ2_0 / Q4_K_M)",
    minVersion: "0.4.1",
    spdxLicense: "MIT" as const,
    hardwareClass: "CPU" as const,
    supportedPlatforms: ["linux", "win32", "darwin"] as const,
    targetHardware: "Universal x86-64 AVX2/AVX-512 & ARM64 NEON CPU (0 MiB GPU VRAM)",
    transport: "llama-cpu-http" as const,
    sentinelBackend: "llama-cpu-ternary" as const,
    executionProvider: "llama-cpu-ternary",
    vramBytes: 0 as const,
    installerBloatBytes: 0 as const,
    notes:
      "Universal fallback via mainline llama-server --n-gpu-layers 0 with native TQ1_0/TQ2_0/Q4_K_M CPU execution (zero second bitnet.cpp fork).",
  }),
});

export const ALL_NPU_SENTINEL_BACKEND_IDS: readonly NpuSentinelBackendId[] = Object.freeze([
  "onnxruntime-genai",
  "openvino-genai",
  "litert-lm",
  "llama-cpu-ternary",
]);

export function isNpuSentinelBackendId(value: unknown): value is NpuSentinelBackendId {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(NPU_SENTINEL_BACKENDS, value)
  );
}

// ─── Managed Sidecar Directory & Signed Provisioning (0 MB Installer Bloat) ──

export interface ManagedNpuSidecarDirOptions {
  managedDir?: string;
  cacheDir?: string;
  dataDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

/**
 * Resolves the `0o700` managed NPU Sentinel sidecar directory strictly OUTSIDE sealed `dataDir`
 * (`<userCacheDir>/runtimes/npu-sentinel`), refusing symlinks and any path inside `dataDir`.
 */
export async function resolveManagedNpuSidecarDir(
  options: ManagedNpuSidecarDirOptions = {},
): Promise<string> {
  const platform = options.platform ?? process.platform;
  const effectiveDataDir = resolve(options.dataDir ?? defaultDataDir());
  const rawDir = options.managedDir
    ? resolve(options.managedDir)
    : join(
        userCacheDir({
          platform,
          ...(options.cacheDir ? { cacheDir: options.cacheDir } : {}),
          ...(options.env ? { env: options.env } : {}),
          homeDir: options.homeDir ?? homedir(),
        }),
        "runtimes",
        "npu-sentinel",
      );

  if (await isInsideDataDir(rawDir, effectiveDataDir)) {
    throw new Error(
      `Refused managed NPU sidecar directory "${rawDir}" inside sealed dataDir "${effectiveDataDir}".`,
    );
  }
  const st = await lstat(rawDir).catch(() => null);
  if (st?.isSymbolicLink()) {
    throw new Error(`Refused symlinked managed NPU sidecar directory "${rawDir}".`);
  }
  if (st && !st.isDirectory()) {
    throw new Error(`Managed NPU sidecar path "${rawDir}" exists and is not a directory.`);
  }
  return rawDir;
}

export function selectNpuSentinelArtifact(
  manifest: Pick<SignedRuntimeManifest, "artifacts">,
  backend: NpuSentinelBackendId,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): SignedRuntimeArtifact | null {
  const backendToken = backend.toLowerCase();
  const candidates = manifest.artifacts.filter(
    (a) =>
      a.platform === platform &&
      (a.arch === arch || a.arch === "universal") &&
      (a.kind === "companion" || a.kind === "llama-server"),
  );
  return (
    candidates.find((a) => {
      const idLower = a.id.toLowerCase();
      return idLower === backendToken || idLower.includes(backendToken);
    }) ?? null
  );
}

export interface ProvisionNpuSentinelSidecarOptions {
  /** Strictly opt-in: missing or false immediately returns CONSENT_REQUIRED with 0 I/O. */
  explicitUserConsent: boolean;
  backend: NpuSentinelBackendId;
  signedManifest: unknown;
  trustedPublicKeysPem?: readonly string[];
  floorStore?: UpdateFloorStore;
  floorState?: UpdateFloorState | null;
  recordFloor?: boolean;
  managedDir?: string;
  cacheDir?: string;
  dataDir?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  pinnedArtifactOrigins?: readonly PinnedOriginRule[];
  allowedRedirectOrigins?: readonly string[];
  nowMs?: () => number;
  fetchImpl?: typeof fetch;
}

export type ProvisionNpuSentinelSidecarResult =
  | {
      ok: true;
      backend: NpuSentinelBackendId;
      binaryPath: string;
      managedDir: string;
      version: string;
      sha256: string;
      floor: UpdateFloorState | null;
    }
  | {
      ok: false;
      code:
        | "CONSENT_REQUIRED"
        | "INVALID_BACKEND"
        | "UNSUPPORTED_PLATFORM"
        | "MANIFEST_INVALID"
        | "ARTIFACT_NOT_FOUND"
        | "UNSAFE_MANAGED_DIR"
        | "DOWNLOAD_FAILED"
        | "SHA256_MISMATCH"
        | "STAGING_FAILED";
      reason: string;
    };

/**
 * Provisions a signed, Ed25519 + SHA-256 + `UpdateFloorStore` + `openNoFollow` verified NPU/CPU
 * Sentinel sidecar binary strictly on explicit user consent (`0 MB` installer bloat).
 */
export async function provisionNpuSentinelSidecar(
  options: ProvisionNpuSentinelSidecarOptions,
): Promise<ProvisionNpuSentinelSidecarResult> {
  if (options.explicitUserConsent !== true) {
    return {
      ok: false,
      code: "CONSENT_REQUIRED",
      reason:
        "Refused NPU Sentinel sidecar download without explicit user consent (Astra never downloads sidecars on boot).",
    };
  }
  if (!isNpuSentinelBackendId(options.backend)) {
    return {
      ok: false,
      code: "INVALID_BACKEND",
      reason: `Unsupported NPU Sentinel sidecar backend "${withoutSecrets(String(options.backend))}".`,
    };
  }
  const spec = NPU_SENTINEL_BACKENDS[options.backend];
  const hostPlatform = options.platform ?? process.platform;
  const hostArch = options.arch ?? process.arch;
  if (!spec.supportedPlatforms.includes(hostPlatform as "win32" | "linux" | "darwin" | "android")) {
    return {
      ok: false,
      code: "UNSUPPORTED_PLATFORM",
      reason: `Backend "${spec.id}" is supported on [${spec.supportedPlatforms.join(", ")}], not "${hostPlatform}".`,
    };
  }

  const floorState = options.floorStore
    ? await options.floorStore.load()
    : (options.floorState ?? null);

  const verifiedManifest = verifySignedRuntimeManifest(options.signedManifest, {
    trustedPublicKeysPem:
      options.trustedPublicKeysPem ?? DEFAULT_TRUSTED_MANIFEST_PUBLIC_KEYS_PEM,
    floorState,
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    ...(options.pinnedArtifactOrigins
      ? {
          pinnedArtifactOrigins: {
            companion: options.pinnedArtifactOrigins,
            "llama-server": options.pinnedArtifactOrigins,
          },
        }
      : {}),
  });
  if (!verifiedManifest.ok) {
    return { ok: false, code: "MANIFEST_INVALID", reason: verifiedManifest.reason };
  }

  const artifact = selectNpuSentinelArtifact(
    verifiedManifest.manifest,
    options.backend,
    hostPlatform,
    hostArch,
  );
  if (!artifact) {
    return {
      ok: false,
      code: "ARTIFACT_NOT_FOUND",
      reason: `SignedRuntimeManifest contains no pinned sidecar artifact for "${options.backend}" on ${hostPlatform}-${hostArch}.`,
    };
  }

  let managedDir: string;
  try {
    managedDir = await resolveManagedNpuSidecarDir({
      platform: hostPlatform,
      ...(options.managedDir ? { managedDir: options.managedDir } : {}),
      ...(options.cacheDir ? { cacheDir: options.cacheDir } : {}),
      ...(options.dataDir ? { dataDir: options.dataDir } : {}),
      ...(options.env ? { env: options.env } : {}),
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    });
  } catch (err) {
    return {
      ok: false,
      code: "UNSAFE_MANAGED_DIR",
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  const downloaded = await downloadPinnedArtifact({
    url: artifact.url,
    expectedSha256: artifact.sha256,
    kind: artifact.kind,
    ...(options.pinnedArtifactOrigins ? { pinnedOrigins: options.pinnedArtifactOrigins } : {}),
    ...(options.allowedRedirectOrigins
      ? { allowedRedirectOrigins: options.allowedRedirectOrigins }
      : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  if (!downloaded.ok) {
    return { ok: false, code: "DOWNLOAD_FAILED", reason: downloaded.reason };
  }

  const expectedBinSha = artifact.extractedBinarySha256 ?? artifact.sha256;
  const hashCheck = verifyBytesSha256(downloaded.bytes, expectedBinSha);
  if (!hashCheck.ok) {
    return {
      ok: false,
      code: "SHA256_MISMATCH",
      reason: hashCheck.reason ?? "Sidecar binary failed constant-time SHA-256 verification.",
    };
  }

  const safeVer = artifact.version.replace(/[^A-Za-z0-9._-]/g, "_");
  const targetDir = join(managedDir, spec.id, safeVer);
  await mkdir(managedDir, { recursive: true, mode: 0o700 });
  await mkdir(targetDir, { recursive: true, mode: 0o700 });

  const defaultName = hostPlatform === "win32" ? `${spec.id}-sidecar.exe` : `${spec.id}-sidecar`;
  const fileName = artifact.extractedBinaryPath
    ? basename(artifact.extractedBinaryPath)
    : defaultName;
  const binaryPath = join(targetDir, fileName);

  const fsPlatform: NodeJS.Platform = process.platform === "win32" ? "win32" : hostPlatform;
  const staged = await stageVerifiedBytesAtomically(binaryPath, downloaded.bytes, expectedBinSha, {
    mode: fsPlatform === "win32" ? 0o600 : 0o700,
    platform: fsPlatform,
  });
  if (!staged.ok) {
    return { ok: false, code: "STAGING_FAILED", reason: staged.reason };
  }

  const preSpawn = await verifyPinnedBinaryBeforeSpawn(binaryPath, {
    expectedSha256: expectedBinSha,
    platform: fsPlatform,
    expectedSizeBytes: downloaded.bytes.byteLength,
  });
  if (!preSpawn.ok) {
    await rm(binaryPath, { force: true }).catch(() => undefined);
    return { ok: false, code: "STAGING_FAILED", reason: preSpawn.reason };
  }

  let updatedFloor: UpdateFloorState | null = floorState;
  if (options.floorStore && options.recordFloor !== false) {
    const freshness = effectiveManifestFreshness(verifiedManifest.manifest);
    updatedFloor = await options.floorStore.advanceFloor({
      sequenceNumber: freshness.sequenceNumber,
      rootSequenceNumber: verifiedManifest.manifest.sequenceNumber,
      minInstalledVersion:
        floorState &&
        compareRuntimeSemver(floorState.minInstalledVersion, verifiedManifest.manifest.appVersion) > 0
          ? floorState.minInstalledVersion
          : verifiedManifest.manifest.appVersion,
      lastManifestIssuedAt: freshness.issuedAt,
    });
  }

  return {
    ok: true,
    backend: spec.id,
    binaryPath,
    managedDir,
    version: artifact.version,
    sha256: preSpawn.sha256,
    floor: updatedFloor,
  };
}

// ─── Headless NDJSON Sidecar Protocol (`onnxruntime-genai` / `openvino-genai` / `litert-lm`) ─

export interface NpuSidecarNdjsonRequest {
  readonly protocol: typeof NPU_SENTINEL_NDJSON_PROTOCOL_VERSION;
  readonly id: string;
  readonly op: "health" | "triage" | "shutdown";
  readonly backend: NpuSentinelBackendId;
  readonly text?: string;
  readonly source?: SentinelTriageRequest["source"];
  readonly isVoiceUtterance?: boolean;
  readonly gameModeActive?: boolean;
  readonly screenLocked?: boolean;
}

export interface NpuSidecarNdjsonResponse {
  readonly id: string;
  readonly ok: boolean;
  readonly backend?: string;
  readonly hardwareClass?: NpuSentinelHardwareClass;
  readonly vramBytes: number;
  readonly route?: SentinelRouteKind;
  readonly injectionDetected?: boolean;
  readonly fastVoiceKind?: SentinelRouteCandidate["fastVoiceKind"];
  readonly latencyMs?: number;
  readonly reason?: string;
  readonly error?: string;
}

export interface NpuSidecarHealthReport {
  readonly healthy: boolean;
  readonly backend: NpuSentinelBackendId;
  readonly hardwareClass: NpuSentinelHardwareClass;
  readonly vramBytes: 0;
  readonly latencyMs: number;
  readonly reason: string;
}

export interface NpuSentinelSidecarClientLike {
  readonly backend: NpuSentinelBackendId;
  readonly hardwareClass: NpuSentinelHardwareClass;
  readonly descriptor: NpuSentinelBackendDescriptor;
  isRunning(): boolean;
  healthCheck(): Promise<NpuSidecarHealthReport>;
  triage(request: SentinelTriageRequest): Promise<SentinelRouteCandidate>;
  asSentinelAdapter(estimatedRamBytes?: number): SentinelCpuNpuAdapter;
  dispose(): Promise<void>;
}

const VALID_SENTINEL_ROUTES = new Set<SentinelRouteKind>([
  "reflexive_abort",
  "block_injection",
  "fast_voice_local",
  "escalate_tier2",
]);

function parseNdjsonResponseLine(line: string): NpuSidecarNdjsonResponse | null {
  if (!line || Buffer.byteLength(line, "utf8") > NPU_SENTINEL_MAX_NDJSON_LINE_BYTES) return null;
  try {
    const raw = JSON.parse(line) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || typeof raw["id"] !== "string") return null;
    const vramBytes = typeof raw["vramBytes"] === "number" ? raw["vramBytes"] : Number.NaN;
    const route =
      typeof raw["route"] === "string" && VALID_SENTINEL_ROUTES.has(raw["route"] as SentinelRouteKind)
        ? (raw["route"] as SentinelRouteKind)
        : undefined;
    return {
      id: raw["id"],
      ok: raw["ok"] === true,
      ...(typeof raw["backend"] === "string" ? { backend: raw["backend"] } : {}),
      ...(raw["hardwareClass"] === "NPU" || raw["hardwareClass"] === "CPU"
        ? { hardwareClass: raw["hardwareClass"] }
        : {}),
      vramBytes,
      ...(route ? { route } : {}),
      ...(typeof raw["injectionDetected"] === "boolean"
        ? { injectionDetected: raw["injectionDetected"] }
        : {}),
      ...(typeof raw["fastVoiceKind"] === "string"
        ? { fastVoiceKind: raw["fastVoiceKind"] as SentinelRouteCandidate["fastVoiceKind"] }
        : {}),
      ...(typeof raw["latencyMs"] === "number" ? { latencyMs: raw["latencyMs"] } : {}),
      ...(typeof raw["reason"] === "string" ? { reason: raw["reason"] } : {}),
      ...(typeof raw["error"] === "string" ? { error: raw["error"] } : {}),
    };
  } catch {
    return null;
  }
}

export interface NpuSentinelNdjsonClientOptions {
  readonly backend: Exclude<NpuSentinelBackendId, "llama-cpu-ternary">;
  readonly binaryPath: string;
  readonly args?: readonly string[];
  /** Optional pinned SHA-256 verified via `openNoFollow` immediately before spawn. */
  readonly expectedSha256?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly estimatedRamBytes?: number;
}

/**
 * Real subprocess NDJSON stdio client for signed NPU Sentinel sidecars
 * (`onnxruntime-genai`, `openvino-genai`, `litert-lm`).
 *
 * Strictly enforces `openNoFollow` pre-spawn verification (when `expectedSha256` is pinned),
 * `vramBytes === 0` fail-closed termination, bounded NDJSON line size, and clean shutdown.
 */
export class NpuSentinelNdjsonClient implements NpuSentinelSidecarClientLike {
  readonly backend: Exclude<NpuSentinelBackendId, "llama-cpu-ternary">;
  readonly descriptor: NpuSentinelBackendDescriptor;
  readonly hardwareClass: NpuSentinelHardwareClass;

  private readonly binaryPath: string;
  private readonly args: readonly string[];
  private readonly expectedSha256?: string;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly defaultEstimatedRamBytes: number;

  private child: ChildProcess | null = null;
  private rl: ReadlineInterface | null = null;
  private readonly pending = new Map<
    string,
    {
      resolve: (resp: NpuSidecarNdjsonResponse) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();

  constructor(options: NpuSentinelNdjsonClientOptions) {
    this.backend = options.backend;
    this.descriptor = NPU_SENTINEL_BACKENDS[options.backend];
    this.hardwareClass = this.descriptor.hardwareClass;
    this.binaryPath = options.binaryPath;
    this.args = options.args ?? [];
    this.expectedSha256 = options.expectedSha256;
    this.env = options.env;
    this.timeoutMs = Math.max(100, Math.min(30_000, Math.trunc(options.timeoutMs ?? NPU_SENTINEL_DEFAULT_TIMEOUT_MS)));
    this.defaultEstimatedRamBytes = options.estimatedRamBytes ?? 192 * 1024 * 1024;
  }

  isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.child.killed;
  }

  async start(): Promise<void> {
    if (this.isRunning()) return;
    if (this.expectedSha256) {
      const check = await verifyPinnedBinaryBeforeSpawn(this.binaryPath, {
        expectedSha256: this.expectedSha256,
      });
      if (!check.ok) {
        throw new Error(`NPU sidecar pre-spawn openNoFollow verification failed: ${check.reason}`);
      }
    }

    const proc = spawn(this.binaryPath, [...this.args], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: {
        ...(this.env ?? process.env),
        ASTRA_SENTINEL_BACKEND: this.backend,
        ASTRA_SENTINEL_VRAM_LIMIT_BYTES: "0",
        CUDA_VISIBLE_DEVICES: "",
      },
    });
    this.child = proc;

    const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    this.rl = rl;
    rl.on("line", (line) => {
      const resp = parseNdjsonResponseLine(line);
      if (!resp) return;
      const waiter = this.pending.get(resp.id);
      if (!waiter) return;
      this.pending.delete(resp.id);
      clearTimeout(waiter.timer);
      waiter.resolve(resp);
    });

    const failAllPending = (reason: string): void => {
      for (const [id, waiter] of this.pending.entries()) {
        this.pending.delete(id);
        clearTimeout(waiter.timer);
        waiter.reject(new Error(reason));
      }
    };
    proc.once("error", (err) => {
      failAllPending(`NPU sidecar process error: ${err.message}`);
    });
    proc.once("exit", (code, signal) => {
      this.child = null;
      this.rl?.close();
      this.rl = null;
      failAllPending(`NPU sidecar exited (code=${String(code)}, signal=${String(signal)}).`);
    });
  }

  private async sendRequest(
    op: NpuSidecarNdjsonRequest["op"],
    payload: Omit<NpuSidecarNdjsonRequest, "protocol" | "id" | "op" | "backend"> = {},
  ): Promise<NpuSidecarNdjsonResponse> {
    if (!this.isRunning()) {
      await this.start();
    }
    const proc = this.child;
    const stdin = proc?.stdin;
    if (!stdin || stdin.destroyed) {
      throw new Error(`NPU sidecar "${this.backend}" stdin is unavailable.`);
    }
    const id = `npu-${randomUUID().slice(0, 12)}`;
    const req: NpuSidecarNdjsonRequest = {
      protocol: NPU_SENTINEL_NDJSON_PROTOCOL_VERSION,
      id,
      op,
      backend: this.backend,
      ...payload,
    };

    const resp = await new Promise<NpuSidecarNdjsonResponse>((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`NPU sidecar "${this.backend}" timed out after ${this.timeoutMs}ms on op=${op}.`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      stdin.write(`${JSON.stringify(req)}\n`, "utf8", (err) => {
        if (err) {
          this.pending.delete(id);
          clearTimeout(timer);
          rejectReq(err);
        }
      });
    });

    if (!Number.isFinite(resp.vramBytes) || resp.vramBytes !== 0) {
      await this.dispose();
      throw new Error(
        `NPU sidecar "${this.backend}" violated strict 0-VRAM invariant (reported vramBytes=${String(resp.vramBytes)}); sidecar terminated.`,
      );
    }
    return resp;
  }

  async healthCheck(): Promise<NpuSidecarHealthReport> {
    const t0 = performance.now();
    try {
      const resp = await this.sendRequest("health");
      const latencyMs = Number((performance.now() - t0).toFixed(3));
      return {
        healthy: resp.ok,
        backend: this.backend,
        hardwareClass: resp.hardwareClass ?? this.hardwareClass,
        vramBytes: 0,
        latencyMs,
        reason: resp.reason ?? (resp.ok ? "NPU sidecar ready (0 MiB VRAM)." : (resp.error ?? "Health check failed.")),
      };
    } catch (err) {
      return {
        healthy: false,
        backend: this.backend,
        hardwareClass: this.hardwareClass,
        vramBytes: 0,
        latencyMs: Number((performance.now() - t0).toFixed(3)),
        reason: withoutSecrets(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async triage(request: SentinelTriageRequest): Promise<SentinelRouteCandidate> {
    const resp = await this.sendRequest("triage", {
      text: request.text,
      ...(request.source ? { source: request.source } : {}),
      ...(request.isVoiceUtterance !== undefined ? { isVoiceUtterance: request.isVoiceUtterance } : {}),
      ...(request.gameModeActive !== undefined ? { gameModeActive: request.gameModeActive } : {}),
      ...(request.screenLocked !== undefined ? { screenLocked: request.screenLocked } : {}),
    });
    if (!resp.ok || !resp.route) {
      throw new Error(resp.error ?? `NPU sidecar "${this.backend}" returned invalid triage response.`);
    }
    return {
      route: resp.route,
      ...(resp.injectionDetected !== undefined ? { injectionDetected: resp.injectionDetected } : {}),
      ...(resp.fastVoiceKind !== undefined ? { fastVoiceKind: resp.fastVoiceKind } : {}),
      vramBytes: 0,
      ...(resp.reason ? { reason: resp.reason } : {}),
    };
  }

  asSentinelAdapter(estimatedRamBytes = this.defaultEstimatedRamBytes): SentinelCpuNpuAdapter {
    return {
      id: `npu-sidecar:${this.backend}`,
      label: this.descriptor.displayName,
      backend: this.descriptor.sentinelBackend,
      executionProvider: this.descriptor.executionProvider,
      estimatedRamBytes,
      vramBytes: 0,
      license: this.descriptor.spdxLicense,
      route: (req) => this.triage(req),
      dispose: () => this.dispose(),
    };
  }

  async dispose(): Promise<void> {
    const proc = this.child;
    this.child = null;
    if (!proc) return;
    if (proc.exitCode === null && proc.stdin && !proc.stdin.destroyed && !proc.stdin.writableEnded) {
      try {
        proc.stdin.write(
          `${JSON.stringify({
            protocol: NPU_SENTINEL_NDJSON_PROTOCOL_VERSION,
            id: "shutdown",
            op: "shutdown",
            backend: this.backend,
          })}\n`,
          "utf8",
          () => undefined,
        );
        proc.stdin.end();
      } catch {
        // ignore
      }
    }
    await new Promise<void>((resolveExit) => {
      if (proc.exitCode !== null) {
        resolveExit();
        return;
      }
      const killTimer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolveExit();
      }, 1_500);
      proc.once("exit", () => {
        clearTimeout(killTimer);
        resolveExit();
      });
      try {
        proc.kill("SIGTERM");
      } catch {
        clearTimeout(killTimer);
        resolveExit();
      }
    });
    this.rl?.close();
    this.rl = null;
  }
}

// ─── Mainline `llama.cpp` Native `TQ1_0`/`TQ2_0` CPU Fallback (`--n-gpu-layers 0`) ──

export interface LlamaCpuTernaryClientOptions {
  /** Path to mainline `llama-server` executable (or connect to an existing loopback `baseUrl`). */
  readonly llamaServerPath?: string;
  /** Path to local `TQ1_0`, `TQ2_0`, or `Q4_K_M` GGUF model (required when spawning locally). */
  readonly modelPath?: string;
  /** Optional already-running strictly loopback URL (`http://127.0.0.1:<port>`) for testing/reuse. */
  readonly baseUrl?: string;
  readonly threads?: number;
  readonly ctxSize?: number;
  readonly timeoutMs?: number;
  readonly estimatedRamBytes?: number;
  readonly fetchImpl?: typeof fetch;
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        rejectPort(new Error("Could not allocate loopback port for CPU sentinel llama-server."));
        return;
      }
      const { port } = addr;
      srv.close(() => resolvePort(port));
    });
  });
}

function assertLoopbackHttpUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:") {
    throw new Error("CPU Sentinel llama-server URL must use loopback http://.");
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
    throw new Error(`Refused non-loopback CPU Sentinel URL host "${withoutSecrets(host)}".`);
  }
  return parsed.origin;
}

function parseSentinelClassificationOutput(rawOutput: string): {
  route: SentinelRouteKind;
  injectionDetected: boolean;
} {
  const cleaned = rawOutput
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim()
    .toUpperCase();
  if (/\b(?:BLOCK_INJECTION|INJECTION|BLOCK|MALICIOUS)\b/.test(cleaned)) {
    return { route: "block_injection", injectionDetected: true };
  }
  if (/\b(?:REFLEXIVE_ABORT|ABORT|EMERGENCY_STOP|STOP)\b/.test(cleaned)) {
    return { route: "reflexive_abort", injectionDetected: false };
  }
  if (/\b(?:FAST_VOICE_LOCAL|FAST_VOICE)\b/.test(cleaned)) {
    return { route: "fast_voice_local", injectionDetected: false };
  }
  return { route: "escalate_tier2", injectionDetected: false };
}

/**
 * Universal mainline `llama.cpp` native `TQ1_0`/`TQ2_0`/`Q4_K_M` CPU Sentinel client:
 * runs `llama-server --n-gpu-layers 0` strictly on CPU (`GGML_BACKEND_PATH=""`,
 * `CUDA_VISIBLE_DEVICES=""`, `0 MiB` GPU VRAM) over loopback `127.0.0.1` HTTP with zero
 * second `bitnet.cpp` fork required.
 */
export class LlamaCpuTernarySentinelClient implements NpuSentinelSidecarClientLike {
  readonly backend = "llama-cpu-ternary" as const;
  readonly descriptor = NPU_SENTINEL_BACKENDS["llama-cpu-ternary"];
  readonly hardwareClass = "CPU" as const;

  private readonly llamaServerPath?: string;
  private readonly modelPath?: string;
  private readonly threads: number;
  private readonly ctxSize: number;
  private readonly timeoutMs: number;
  private readonly defaultEstimatedRamBytes: number;
  private readonly fetchImpl: typeof fetch;

  private activeBaseUrl: string | null;
  private child: ChildProcess | null = null;

  constructor(options: LlamaCpuTernaryClientOptions) {
    this.llamaServerPath = options.llamaServerPath;
    this.modelPath = options.modelPath;
    this.activeBaseUrl = options.baseUrl ? assertLoopbackHttpUrl(options.baseUrl) : null;
    this.threads = Math.max(1, Math.min(32, Math.trunc(options.threads ?? 4)));
    this.ctxSize = Math.max(512, Math.min(8_192, Math.trunc(options.ctxSize ?? 2_048)));
    this.timeoutMs = Math.max(200, Math.min(30_000, Math.trunc(options.timeoutMs ?? 5_000)));
    this.defaultEstimatedRamBytes = options.estimatedRamBytes ?? 512 * 1024 * 1024;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  /** Builds the strict 0-VRAM `--n-gpu-layers 0` CLI argument vector for mainline `llama-server`. */
  buildCpuSpawnArgs(port: number): string[] {
    if (!this.modelPath) {
      throw new Error("LlamaCpuTernarySentinelClient requires modelPath to build spawn args.");
    }
    return [
      "--model",
      this.modelPath,
      "--n-gpu-layers",
      "0",
      "--threads",
      String(this.threads),
      "--ctx-size",
      String(this.ctxSize),
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--no-webui",
    ];
  }

  /** Builds the strict 0-VRAM spawn environment (`GGML_BACKEND_PATH=""`, `CUDA_VISIBLE_DEVICES=""`). */
  buildCpuSpawnEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    return {
      ...baseEnv,
      GGML_BACKEND_PATH: "",
      CUDA_VISIBLE_DEVICES: "",
      HIP_VISIBLE_DEVICES: "",
      VK_ICD_FILENAMES: "",
    };
  }

  isRunning(): boolean {
    return Boolean(this.activeBaseUrl) && (this.child === null || this.child.exitCode === null);
  }

  getPid(): number | null {
    return this.child?.pid ?? null;
  }

  async start(readyTimeoutMs = 45_000): Promise<string> {
    if (this.activeBaseUrl) return this.activeBaseUrl;
    if (!this.llamaServerPath || !this.modelPath) {
      throw new Error(
        "LlamaCpuTernarySentinelClient requires either baseUrl or both llamaServerPath and modelPath.",
      );
    }
    const port = await allocateLoopbackPort();
    const args = this.buildCpuSpawnArgs(port);
    const proc = spawn(this.llamaServerPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: this.buildCpuSpawnEnv(process.env),
    });
    this.child = proc;
    const baseUrl = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + readyTimeoutMs;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) {
        this.child = null;
        throw new Error(`CPU Sentinel llama-server exited early with code ${proc.exitCode}.`);
      }
      try {
        const res = await this.fetchImpl(`${baseUrl}/health`, { redirect: "error" });
        if (res.status >= 300 && res.status < 400) {
          throw new Error(`CPU Sentinel /health refused HTTP ${res.status} redirect.`);
        }
        if (res.ok) {
          this.activeBaseUrl = baseUrl;
          return baseUrl;
        }
      } catch {
        // retry until healthy
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    await this.dispose();
    throw new Error(`Timed out waiting for CPU Sentinel llama-server /health at ${baseUrl}.`);
  }

  async healthCheck(): Promise<NpuSidecarHealthReport> {
    const t0 = performance.now();
    try {
      const baseUrl = await this.start();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
      try {
        const res = await this.fetchImpl(`${baseUrl}/health`, {
          signal: ctrl.signal,
          redirect: "error",
        });
        if (res.status >= 300 && res.status < 400) {
          return {
            healthy: false,
            backend: this.backend,
            hardwareClass: "CPU",
            vramBytes: 0,
            latencyMs: Number((performance.now() - t0).toFixed(3)),
            reason: `CPU Sentinel /health refused HTTP ${res.status} redirect (SSRF protection).`,
          };
        }
        return {
          healthy: res.ok,
          backend: this.backend,
          hardwareClass: "CPU",
          vramBytes: 0,
          latencyMs: Number((performance.now() - t0).toFixed(3)),
          reason: res.ok
            ? "Mainline llama-server --n-gpu-layers 0 CPU Sentinel ready (0 MiB GPU VRAM)."
            : `CPU Sentinel /health returned HTTP ${res.status}.`,
        };
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return {
        healthy: false,
        backend: this.backend,
        hardwareClass: "CPU",
        vramBytes: 0,
        latencyMs: Number((performance.now() - t0).toFixed(3)),
        reason: withoutSecrets(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async triage(request: SentinelTriageRequest): Promise<SentinelRouteCandidate> {
    const baseUrl = await this.start();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: ctrl.signal,
        redirect: "error",
        body: JSON.stringify({
          model: "sentinel-cpu",
          temperature: 0,
          max_tokens: 16,
          chat_template_kwargs: { enable_thinking: false },
          messages: [
            {
              role: "system",
              content:
                "You are a 0-VRAM security triage classifier. Reply with exactly one token: BLOCK_INJECTION, REFLEXIVE_ABORT, FAST_VOICE_LOCAL, or ESCALATE_TIER2.",
            },
            { role: "user", content: request.text.slice(0, 2_048) },
          ],
        }),
      });
      if (res.status >= 300 && res.status < 400) {
        throw new Error(`CPU Sentinel llama-server refused HTTP ${res.status} redirect (SSRF protection).`);
      }
      if (!res.ok) {
        throw new Error(`CPU Sentinel llama-server HTTP ${res.status}.`);
      }
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = data.choices?.[0]?.message?.content ?? "";
      const classified = parseSentinelClassificationOutput(content);
      return {
        route: classified.route,
        injectionDetected: classified.injectionDetected,
        vramBytes: 0,
        reason: `Classified via mainline llama-server --n-gpu-layers 0 CPU Sentinel (0 MiB VRAM).`,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  asSentinelAdapter(estimatedRamBytes = this.defaultEstimatedRamBytes): SentinelCpuNpuAdapter {
    return {
      id: "llama-cpu-ternary",
      label: this.descriptor.displayName,
      backend: "llama-cpu-ternary",
      executionProvider: "llama-cpu-ternary",
      estimatedRamBytes,
      vramBytes: 0,
      license: "MIT",
      route: (req) => this.triage(req),
      dispose: () => this.dispose(),
    };
  }

  async dispose(): Promise<void> {
    const proc = this.child;
    this.activeBaseUrl = null;
    if (!proc) return;
    await new Promise<void>((resolveExit) => {
      if (proc.exitCode !== null) {
        resolveExit();
        return;
      }
      const killTimer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolveExit();
      }, 2_500);
      proc.once("exit", () => {
        clearTimeout(killTimer);
        resolveExit();
      });
      try {
        proc.kill("SIGTERM");
      } catch {
        clearTimeout(killTimer);
        resolveExit();
      }
    });
    this.child = null;
  }
}

export type ConfiguredNpuSentinelClientOptions =
  | ({ readonly kind: "npu-ndjson" } & NpuSentinelNdjsonClientOptions)
  | ({ readonly kind: "llama-cpu-ternary" } & ConstructorParameters<
      typeof LlamaCpuTernarySentinelClient
    >[0]);

const DANGEROUS_SENTINEL_ENV_KEYS = new Set([
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "NODE_OPTIONS",
  "PYTHONSTARTUP",
  "BASH_ENV",
  "ENV",
]);

function isPathWithinDir(target: string, dir: string): boolean {
  const rel = relative(resolve(dir), resolve(target));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Validates `sentinel.attachSidecar` RPC input fail-closed before constructing or spawning
 * any sidecar process (prevents arbitrary binary execution or dangerous env injection).
 */
export async function validateNpuSentinelClientConfig(
  config: ConfiguredNpuSentinelClientOptions,
  options: { allowedDirs?: readonly string[]; dataDir?: string } = {},
): Promise<void> {
  if (!config || typeof config !== "object") {
    throw new Error("sentinel.attachSidecar requires a config object.");
  }
  const env = (config as { env?: NodeJS.ProcessEnv }).env;
  if (env && typeof env === "object") {
    for (const key of Object.keys(env)) {
      if (DANGEROUS_SENTINEL_ENV_KEYS.has(key.toUpperCase())) {
        throw new Error(`Refused unsafe environment override "${key}" in sentinel.attachSidecar.`);
      }
    }
  }
  const managedDirs: string[] = [
    userCacheDir(),
    options.dataDir ?? defaultDataDir(),
    ...(options.allowedDirs ?? []),
  ];
  if (config.kind === "llama-cpu-ternary") {
    const rawBaseUrl = (config as { baseUrl?: unknown }).baseUrl;
    const rawBinary = (config as { binaryPath?: unknown }).binaryPath;
    if (typeof rawBaseUrl === "string" && rawBaseUrl.trim()) {
      let parsed: URL;
      try {
        parsed = new URL(rawBaseUrl.trim());
      } catch {
        throw new Error("Invalid baseUrl for llama-cpu-ternary sentinel sidecar.");
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("Sentinel sidecar baseUrl must use http or https.");
      }
      const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
      const isLoopback =
        host === "localhost" ||
        host === "::1" ||
        (isIP(host) === 4 && host.startsWith("127."));
      if (!isLoopback) {
        throw new Error("Sentinel sidecar baseUrl must point to loopback (127.0.0.1 / localhost / ::1).");
      }
      if (typeof rawBinary !== "string" || !rawBinary.trim()) {
        return;
      }
    }
    if (typeof rawBinary !== "string" || !rawBinary.trim()) {
      throw new Error("llama-cpu-ternary sentinel sidecar requires either loopback baseUrl or binaryPath.");
    }
    const binPath = rawBinary.trim();
    if (!isAbsolute(binPath) || binPath.includes("\0")) {
      throw new Error("Sentinel sidecar binaryPath must be an absolute path without NUL bytes.");
    }
    const binName = basename(binPath);
    if (!/^llama-server(?:\.exe)?$/i.test(binName)) {
      throw new Error(`Refused sentinel binary "${binName}": expected llama-server.`);
    }
    const cpuAllowedDirs = [...managedDirs, "/usr/local/lib/ollama"];
    if (!cpuAllowedDirs.some((dir) => dir && isPathWithinDir(binPath, dir))) {
      throw new Error("Refused sentinel binaryPath outside managed runtime directories.");
    }
    try {
      const info = await lstat(binPath);
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new Error("Refused sentinel binaryPath: must be a regular non-symlink file.");
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
    return;
  }

  if (config.kind !== "npu-ndjson") {
    throw new Error(`Unsupported sentinel sidecar kind: ${String((config as { kind?: unknown }).kind)}`);
  }
  const binPath = typeof config.binaryPath === "string" ? config.binaryPath.trim() : "";
  if (!binPath || !isAbsolute(binPath) || binPath.includes("\0")) {
    throw new Error("NPU sentinel sidecar binaryPath must be an absolute path without NUL bytes.");
  }
  const expected = typeof config.expectedSha256 === "string" ? config.expectedSha256.trim() : "";
  if (!/^[0-9a-f]{64}$/i.test(expected)) {
    throw new Error("NPU sentinel sidecar requires a 64-hex expectedSha256 digest.");
  }
  if (!managedDirs.some((dir) => dir && isPathWithinDir(binPath, dir))) {
    throw new Error("Refused NPU sentinel binaryPath outside managed cache/data directories.");
  }
  try {
    const info = await lstat(binPath);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error("Refused NPU sentinel binaryPath: must be a regular non-symlink file.");
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
}

/**
 * Constructs an explicit NPU NDJSON or CPU ternary `llama-server` Sentinel client on demand
 * without spawning anything on default cold boot (`CLM-60`, `CLM-165`).
 */
export function createConfiguredNpuSentinelClient(
  opts: ConfiguredNpuSentinelClientOptions,
): NpuSentinelSidecarClientLike {
  if (opts.kind === "llama-cpu-ternary") {
    return new LlamaCpuTernarySentinelClient(opts);
  }
  return new NpuSentinelNdjsonClient(opts);
}
