import { execFile, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { deflateRawSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  certDerSha256,
  encodePairMdnsAnnouncement,
  PAIR_MDNS_SERVICE_TYPE,
  PairMdnsDiscovery,
  PairMtlsClient,
  parsePairMdnsPacket,
  startPairMtlsServer,
} from "../src/core/lanOffload.ts";
import {
  ALL_LLAMA_GPU_PLUGIN_TARGET_IDS,
  buildDynamicBackendEnv,
  clearRecordedGpuPluginDigests,
  extractLlamaGpuPluginFromTar,
  extractLlamaGpuPluginFromZip,
  LLAMA_GPU_PLUGIN_TARGETS,
  LLAMA_RUNTIME_AUTO_DOWNLOAD_ON_BOOT,
  provisionLlamaGpuPlugin,
  resolveManagedLlamaRuntimeDir,
  selectLlamaGpuPluginArtifact,
  verifyGpuPluginBeforeLoad,
  type LlamaGpuBackendTargetId,
} from "../src/core/llamaRuntimeProvisioner.ts";
import {
  buildManagedLlamaServerArgs,
  buildMultimodalUserContent,
  buildStaticBasePrefixSlotFileName,
  canUseStaticBasePrefixCache,
  clearLlamaServerCapabilityCache,
  DEFAULT_MANAGED_LLAMA_SERVER_CONFIG,
  evaluateUnifiedEnginePromotionGate,
  ManagedLlamaServerBackend,
  MAX_OMNI_AUDIO_DURATION_MS,
  MAX_OMNI_AUDIO_WAV_BYTES,
  parseLlamaServerHelpOutput,
  resolveStaticBasePrefixCacheDir,
  STATIC_BASE_PREFIX_SLOT_FILE_RE,
  validateOmniAudioEnvelope,
  validateStaticBasePrefixPrompt,
  type OmniAudioTransportEnvelope,
} from "../src/core/llamaServerBackend.ts";
import {
  MLX_LEGACY_MODEL_ALIASES,
  MLX_MODEL_PRESETS,
  MLX_MODELS,
  MLX_RECOMMENDED_2026_TIERS,
  MlxBackend,
  MlxVlmVisionAdapter,
  resolveMlxModelSpec,
  stripMlxThinkingBlocks,
  validateLoopbackMlxVlmUrl,
} from "../src/core/mlxEngine.ts";
import {
  computeSha256Hex,
  signRuntimeManifest,
  UPDATE_FLOOR_SEALED_FILE,
  UpdateFloorStore,
  type SignedRuntimeArtifact,
  type UnsignedSignedRuntimeManifest,
} from "../src/core/signedRuntimeManifest.ts";
import { BootCrashTracker } from "../src/main/signedUpdater.ts";
import {
  ALL_OPENAI_SERVER_PRESET_IDS,
  ALL_OPENAI_SERVER_PRESETS,
  buildEnterprisePresetRequestHints,
  ENTERPRISE_OPENAI_SERVER_PRESETS,
  getOpenAiPresetMetadata,
} from "../src/shared/openaiPresets.ts";
import { expectMode } from "./helpers/posixModes.ts";

const execFileAsync = promisify(execFile);
const ROOT = resolve(import.meta.dirname, "..");
const NOW_VALID = Date.parse("2026-12-08T12:00:00.000Z");

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  clearLlamaServerCapabilityCache();
  clearRecordedGpuPluginDigests();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

async function makeTempDir(prefix = "astra-p5-inf-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeEd25519KeyPair(): { publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

function buildTestZip(
  entries: readonly {
    name: string;
    data: Buffer;
    compress?: boolean;
    unixMode?: number;
  }[],
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const method = entry.compress ? 8 : 0;
    const payload = entry.compress ? deflateRawSync(entry.data) : entry.data;
    const unixMode = entry.unixMode ?? 0o100755;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE((unixMode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, payload);
    centralParts.push(central);
    offset += local.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function buildTestTar(
  entries: readonly {
    name: string;
    data?: Buffer;
    typeFlag?: string;
    linkName?: string;
  }[],
): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = entry.data ?? Buffer.alloc(0);
    const header = Buffer.alloc(512, 0);
    Buffer.from(entry.name, "utf8").copy(header, 0, 0, Math.min(100, entry.name.length));
    Buffer.from("0000755\0", "ascii").copy(header, 100);
    Buffer.from("0000000\0", "ascii").copy(header, 108);
    Buffer.from("0000000\0", "ascii").copy(header, 116);
    Buffer.from(`${data.length.toString(8).padStart(11, "0")}\0`, "ascii").copy(header, 124);
    Buffer.from("00000000000\0", "ascii").copy(header, 136);
    header.fill(0x20, 148, 156);
    header[156] = (entry.typeFlag ?? "0").charCodeAt(0);
    if (entry.linkName) {
      Buffer.from(entry.linkName, "utf8").copy(header, 157, 0, Math.min(100, entry.linkName.length));
    }
    Buffer.from("ustar\0", "ascii").copy(header, 257);
    Buffer.from("00", "ascii").copy(header, 263);

    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i] ?? 0;
    Buffer.from(`${sum.toString(8).padStart(6, "0")}\0 `, "ascii").copy(header, 148);

    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

function makePluginManifest(
  artifacts: SignedRuntimeArtifact[],
  overrides: Partial<UnsignedSignedRuntimeManifest> = {},
): UnsignedSignedRuntimeManifest {
  return {
    schemaVersion: 1,
    sequenceNumber: 20,
    issuedAt: "2026-12-01T00:00:00.000Z",
    expiresAt: "2026-12-20T00:00:00.000Z",
    appVersion: "1.5.0",
    tag: "v1.5.0",
    releaseUrl: "https://github.com/bwiemz/astra-navi-desktop/releases/tag/v1.5.0",
    minCompanionProtocolVersion: 3,
    artifacts,
    ...overrides,
  };
}

class FakeLlamaChild extends EventEmitter {
  readonly stderr = new EventEmitter() as EventEmitter & { setEncoding(enc: string): void };
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  constructor() {
    super();
    this.stderr.setEncoding = () => undefined;
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.exitCode === null && this.signalCode === null) {
      this.signalCode = signal;
      this.emit("exit", null, signal);
      this.emit("close", null, signal);
    }
    return true;
  }
}

async function generateSelfSignedCert(
  dir: string,
  cn: string,
): Promise<{ certPem: string; keyPem: string; sha256: string }> {
  const keyPath = join(dir, `${cn}.key.pem`);
  const certPath = join(dir, `${cn}.cert.pem`);
  await execFileAsync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-days",
    "2",
    "-nodes",
    "-subj",
    `/CN=${cn}`,
  ]);
  const [certPem, keyPem] = await Promise.all([
    readFile(certPath, "utf8"),
    readFile(keyPath, "utf8"),
  ]);
  const der = Buffer.from(
    certPem
      .replace(/-----BEGIN CERTIFICATE-----/g, "")
      .replace(/-----END CERTIFICATE-----/g, "")
      .replace(/\s+/g, ""),
    "base64",
  );
  return { certPem, keyPem, sha256: certDerSha256(der) };
}

/**
 * The GPU plugin this machine would provision and load, for the tests that stage one on its own
 * disk or load one from there. The provisioner stages only the host's own target, and
 * `ManagedLlamaServerBackend` loads only the host's kind of library: a Linux `.so` (its folder
 * put first in `LD_LIBRARY_PATH`), a Windows `.dll` (in `PATH`), a macOS `.dylib` (in
 * `DYLD_FALLBACK_LIBRARY_PATH`). A Linux plugin cannot be staged on a Windows disk: a folder
 * there is no absolute POSIX path. On Linux these are the values the tests always used.
 */
interface HostGpuPlugin {
  target: LlamaGpuBackendTargetId;
  /** Where the plugin sits inside its release archive. */
  archiveEntry: string;
  libraryPathVar: "LD_LIBRARY_PATH" | "PATH" | "DYLD_FALLBACK_LIBRARY_PATH";
  delimiter: ":" | ";";
  /** A llama-server elsewhere on this system, its folder, and a folder already on the variable. */
  llamaServerPath: string;
  llamaServerDir: string;
  existingLibraryDir: string;
}

const HOST_GPU_PLUGIN: HostGpuPlugin =
  process.platform === "win32"
    ? {
        target: "win-cuda12",
        archiveEntry: "cuda_v12/ggml-cuda.dll",
        libraryPathVar: "PATH",
        delimiter: ";",
        llamaServerPath: "C:\\llama\\bin\\llama-server.exe",
        llamaServerDir: "C:\\llama\\bin",
        existingLibraryDir: "C:\\Windows\\System32",
      }
    : process.platform === "darwin"
      ? {
          target: "darwin-metal-arm64",
          archiveEntry: "metal/libggml-metal.dylib",
          libraryPathVar: "DYLD_FALLBACK_LIBRARY_PATH",
          delimiter: ":",
          llamaServerPath: "/opt/llama/bin/llama-server",
          llamaServerDir: "/opt/llama/bin",
          existingLibraryDir: "/usr/local/lib",
        }
      : {
          target: "linux-cuda13",
          archiveEntry: "cuda_v13/libggml-cuda.so",
          libraryPathVar: "LD_LIBRARY_PATH",
          delimiter: ":",
          llamaServerPath: "/opt/llama/bin/llama-server",
          llamaServerDir: "/opt/llama/bin",
          existingLibraryDir: "/usr/local/lib",
        };
const HOST_GPU_SPEC = LLAMA_GPU_PLUGIN_TARGETS[HOST_GPU_PLUGIN.target];

describe("P5-1.1: GGML_BACKEND_DL=ON Modular llama-server GPU Plugin Provisioner", () => {
  it("enforces zero hidden boot downloads, exposes all 8 per-OS/arch GPU targets, and refuses consentless calls with 0 fetch/disk I/O", async () => {
    expect(LLAMA_RUNTIME_AUTO_DOWNLOAD_ON_BOOT).toBe(false);
    expect(ALL_LLAMA_GPU_PLUGIN_TARGET_IDS).toEqual([
      "linux-cuda13",
      "linux-cuda12",
      "linux-vulkan",
      "linux-rocm",
      "win-cuda12",
      "win-vulkan",
      "win-sycl",
      "darwin-metal-arm64",
    ]);
    for (const targetId of ALL_LLAMA_GPU_PLUGIN_TARGET_IDS) {
      expect(LLAMA_GPU_PLUGIN_TARGETS[targetId].pluginFileName).toMatch(/\.(?:so|dll|dylib)$/);
    }

    const fetchSpy = vi.fn();
    const res = await provisionLlamaGpuPlugin({
      explicitUserConsent: false,
      target: "linux-cuda13",
      signedManifest: {},
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("CONSENT_REQUIRED");
    expect(fetchSpy).not.toHaveBeenCalled();

    // Distinguishes sibling CUDA 13 vs CUDA 12 and Win SYCL in manifest selection
    const digest = "a".repeat(64);
    const multiManifest = makePluginManifest([
      {
        kind: "llama-server",
        id: "llama-gpu-linux-cuda12",
        version: "b5500",
        platform: "linux",
        arch: "x64",
        format: "tar.gz",
        url: "https://github.com/ggml-org/llama.cpp/releases/download/b5500/cuda12.tar.gz",
        sha256: digest,
        extractedBinaryPath: "cuda_v12/libggml-cuda.so",
        extractedBinarySha256: digest,
        osSignaturePolicy: "ed25519-only",
        gpuBackend: "cuda",
      },
      {
        kind: "llama-server",
        id: "llama-gpu-linux-cuda13",
        version: "b5500",
        platform: "linux",
        arch: "x64",
        format: "tar.gz",
        url: "https://github.com/ggml-org/llama.cpp/releases/download/b5500/cuda13.tar.gz",
        sha256: digest,
        extractedBinaryPath: "cuda_v13/libggml-cuda.so",
        extractedBinarySha256: digest,
        osSignaturePolicy: "ed25519-only",
        gpuBackend: "cuda",
      },
      {
        kind: "llama-server",
        id: "llama-gpu-win-sycl",
        version: "b5500",
        platform: "win32",
        arch: "x64",
        format: "zip",
        url: "https://github.com/ggml-org/llama.cpp/releases/download/b5500/win-sycl.zip",
        sha256: digest,
        extractedBinaryPath: "sycl/ggml-sycl.dll",
        extractedBinarySha256: digest,
        osSignaturePolicy: "authenticode",
      },
    ]);
    expect(selectLlamaGpuPluginArtifact(multiManifest, "linux-cuda13")?.id).toBe(
      "llama-gpu-linux-cuda13",
    );
    expect(selectLlamaGpuPluginArtifact(multiManifest, "linux-cuda12")?.id).toBe(
      "llama-gpu-linux-cuda12",
    );
    expect(selectLlamaGpuPluginArtifact(multiManifest, "win-sycl")?.id).toBe("llama-gpu-win-sycl");
  });

  it("verifies SignedRuntimeManifest + UpdateFloorStore, stages .so in 0o700 dir outside dataDir, enforces pre-spawn openNoFollow re-hash, and sets exact file GGML_BACKEND_PATH", async () => {
    const { publicKeyPem, privateKeyPem } = makeEd25519KeyPair();
    const root = await makeTempDir("astra-p5-gpu-prov-");
    const dataDir = join(root, "sealed-data");
    const managedDir = join(root, "managed-runtimes", "llama-gpu");
    await mkdir(dataDir, { recursive: true, mode: 0o700 });

    const enc = new EncryptedStore({ dataDir, passphrase: "p5-gpu-floor-passphrase" });
    const floorStore = new UpdateFloorStore({ encryptedStore: enc, nowMs: () => NOW_VALID });

    // This machine's own target: the plugin is staged on its disk (see HOST_GPU_PLUGIN).
    const { target, archiveEntry, libraryPathVar } = HOST_GPU_PLUGIN;
    const { platform, arch, pluginFileName } = HOST_GPU_SPEC;

    const pluginBytes = Buffer.from("\x7fELF-fake-libggml-cuda-so-payload-v13");
    const pluginSha = computeSha256Hex(pluginBytes);
    const tarBytes = buildTestTar([{ name: archiveEntry, data: pluginBytes }]);
    const tgzBytes = gzipSync(tarBytes);
    const tgzSha = computeSha256Hex(tgzBytes);

    const artifactUrl = `https://github.com/ggml-org/llama.cpp/releases/download/b5500/llama-gpu-${target}.tar.gz`;
    const hostArtifact = (version: string): SignedRuntimeArtifact => ({
      kind: "llama-server",
      id: `llama-gpu-${target}`,
      version,
      platform,
      arch,
      format: "tar.gz",
      url: artifactUrl,
      sha256: tgzSha,
      extractedBinaryPath: archiveEntry,
      extractedBinarySha256: pluginSha,
      osSignaturePolicy: "ed25519-only",
      ...(HOST_GPU_SPEC.manifestGpuBackend ? { gpuBackend: HOST_GPU_SPEC.manifestGpuBackend } : {}),
    });
    const signedManifest = signRuntimeManifest(
      makePluginManifest([hostArtifact("b5500")]),
      privateKeyPem,
    );

    const fakeFetch: typeof fetch = async (input) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === artifactUrl) {
        return new Response(new Uint8Array(tgzBytes), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const prov = await provisionLlamaGpuPlugin({
      explicitUserConsent: true,
      target,
      signedManifest,
      trustedPublicKeysPem: [publicKeyPem],
      floorStore,
      managedDir,
      dataDir,
      platform,
      arch,
      nowMs: () => NOW_VALID,
      fetchImpl: fakeFetch,
    });
    expect(prov.ok).toBe(true);
    if (!prov.ok) throw new Error(prov.reason);

    expect(prov.pluginPath.endsWith(`${sep}${pluginFileName}`)).toBe(true);
    expect(prov.pluginSha256).toBe(pluginSha);
    expect(prov.archiveSha256).toBe(tgzSha);
    expect(existsSync(join(dataDir, UPDATE_FLOOR_SEALED_FILE))).toBe(true);
    expect(existsSync(join(dataDir, "update-floor.json"))).toBe(false);

    // 0o700 permissions on managed runtime directory, where the system keeps modes
    await expectMode(managedDir, 0o700);

    // GGML_BACKEND_PATH MUST be the exact `.so` file — NEVER a directory!
    expect(prov.env["GGML_BACKEND_PATH"]).toBe(prov.pluginPath);
    expect(prov.env[libraryPathVar]).toContain(join(managedDir, target, "b5500"));

    // Pre-spawn verification succeeds on clean staged plugin
    const preLoadOk = await verifyGpuPluginBeforeLoad(prov.pluginPath, {
      expectedSha256: pluginSha,
      platform,
    });
    expect(preLoadOk.ok).toBe(true);

    // Pre-spawn verification catches on-disk tampering immediately!
    await writeFile(prov.pluginPath, Buffer.from("TAMPERED_PLUGIN_BYTES"));
    const preLoadTampered = await verifyGpuPluginBeforeLoad(prov.pluginPath, {
      expectedSha256: pluginSha,
      platform,
    });
    expect(preLoadTampered.ok).toBe(false);
    if (!preLoadTampered.ok) expect(preLoadTampered.code).toBe("SHA256_MISMATCH");

    // Pre-spawn verification refuses symlink swaps via openNoFollow!
    const symPath = join(root, `symlinked-${pluginFileName}`);
    await symlink(prov.pluginPath, symPath);
    const preLoadSym = await verifyGpuPluginBeforeLoad(symPath, {
      expectedSha256: pluginSha,
      platform,
    });
    expect(preLoadSym.ok).toBe(false);
    if (!preLoadSym.ok) expect(preLoadSym.code).toBe("SYMLINK_REFUSED");

    // Rollback manifest with lower sequenceNumber is rejected by sealed UpdateFloorStore!
    const olderManifest = signRuntimeManifest(
      makePluginManifest([hostArtifact("b5400")], { sequenceNumber: 19 }),
      privateKeyPem,
    );
    const rollbackRes = await provisionLlamaGpuPlugin({
      explicitUserConsent: true,
      target,
      signedManifest: olderManifest,
      trustedPublicKeysPem: [publicKeyPem],
      floorStore,
      managedDir,
      dataDir,
      platform,
      arch,
      nowMs: () => NOW_VALID,
      fetchImpl: fakeFetch,
    });
    expect(rollbackRes.ok).toBe(false);
    if (!rollbackRes.ok) expect(rollbackRes.code).toBe("MANIFEST_INVALID");
  });

  it("rejects ZipSlip, symlinks, hardlinks, cross-origin redirects, tampered plugins, dataDir staging, and directory GGML_BACKEND_PATH", async () => {
    const { publicKeyPem, privateKeyPem } = makeEd25519KeyPair();
    const root = await makeTempDir("astra-p5-gpu-attacks-");
    const dataDir = join(root, "sealed-data");
    await mkdir(dataDir, { recursive: true, mode: 0o700 });

    // 1. ZipSlip & Symlink in ZIP
    const zipSlipBuf = buildTestZip([
      { name: "../escape/libggml-cuda.so", data: Buffer.from("evil") },
    ]);
    const zipSlipRes = extractLlamaGpuPluginFromZip(zipSlipBuf, { target: "linux-cuda13" });
    expect(zipSlipRes.ok).toBe(false);
    if (!zipSlipRes.ok) expect(zipSlipRes.code).toBe("ZIP_SLIP_REFUSED");

    const zipSymBuf = buildTestZip([
      { name: "libggml-cuda.so", data: Buffer.from("/etc/passwd"), unixMode: 0o120777 },
    ]);
    const zipSymRes = extractLlamaGpuPluginFromZip(zipSymBuf, { target: "linux-cuda13" });
    expect(zipSymRes.ok).toBe(false);
    if (!zipSymRes.ok) expect(zipSymRes.code).toBe("ARCHIVE_SYMLINK_REFUSED");

    // 2. Symlink & Hardlink in TAR
    const tarSymBuf = buildTestTar([
      { name: "libggml-vulkan.so", typeFlag: "2", linkName: "/tmp/evil.so" },
    ]);
    const tarSymRes = extractLlamaGpuPluginFromTar(tarSymBuf, { target: "linux-vulkan" });
    expect(tarSymRes.ok).toBe(false);
    if (!tarSymRes.ok) expect(tarSymRes.code).toBe("ARCHIVE_SYMLINK_REFUSED");

    const tarHardBuf = buildTestTar([
      { name: "libggml-vulkan.so", typeFlag: "1", linkName: "/tmp/evil.so" },
    ]);
    const tarHardRes = extractLlamaGpuPluginFromTar(tarHardBuf, { target: "linux-vulkan" });
    expect(tarHardRes.ok).toBe(false);
    if (!tarHardRes.ok) expect(tarHardRes.code).toBe("ARCHIVE_SYMLINK_REFUSED");

    // 3. Refuses managed runtime dir inside sealed dataDir
    await expect(
      resolveManagedLlamaRuntimeDir({ managedDir: join(dataDir, "llama-gpu"), dataDir }),
    ).rejects.toThrow(/inside sealed dataDir/i);

    // 4. Cross-origin redirect blocked during download
    const pluginBytes = Buffer.from("win-sycl-dll-bytes");
    const zipGood = buildTestZip([{ name: "ggml-sycl.dll", data: pluginBytes, compress: true }]);
    const url = "https://github.com/ggml-org/llama.cpp/releases/download/b5500/win-sycl.zip";
    const manifest = signRuntimeManifest(
      makePluginManifest([
        {
          kind: "llama-server",
          id: "llama-gpu-win-sycl",
          version: "b5500",
          platform: "win32",
          arch: "x64",
          format: "zip",
          url,
          sha256: computeSha256Hex(zipGood),
          extractedBinaryPath: "ggml-sycl.dll",
          extractedBinarySha256: computeSha256Hex(pluginBytes),
          osSignaturePolicy: "authenticode",
        },
      ]),
      privateKeyPem,
    );
    const redirectFetch: typeof fetch = async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://evil.attacker.example/ggml-sycl.zip" },
      });
    const redirRes = await provisionLlamaGpuPlugin({
      explicitUserConsent: true,
      target: "win-sycl",
      signedManifest: manifest,
      trustedPublicKeysPem: [publicKeyPem],
      managedDir: join(root, "runtimes"),
      dataDir,
      platform: "win32",
      arch: "x64",
      nowMs: () => NOW_VALID,
      fetchImpl: redirectFetch,
    });
    expect(redirRes.ok).toBe(false);
    if (!redirRes.ok) {
      expect(redirRes.code).toBe("DOWNLOAD_FAILED");
      expect(redirRes.reason).toMatch(/cross-origin redirect/i);
    }

    // 5. Tampered extracted plugin SHA-256 rejected BEFORE staging!
    const tamperedManifest = signRuntimeManifest(
      makePluginManifest([
        {
          kind: "llama-server",
          id: "llama-gpu-win-sycl",
          version: "b5500",
          platform: "win32",
          arch: "x64",
          format: "zip",
          url,
          sha256: computeSha256Hex(zipGood),
          extractedBinaryPath: "ggml-sycl.dll",
          extractedBinarySha256: "f".repeat(64), // wrong plugin pin!
          osSignaturePolicy: "authenticode",
        },
      ]),
      privateKeyPem,
    );
    const goodArchiveFetch: typeof fetch = async () =>
      new Response(new Uint8Array(zipGood), { status: 200 });
    const tamperRes = await provisionLlamaGpuPlugin({
      explicitUserConsent: true,
      target: "win-sycl",
      signedManifest: tamperedManifest,
      trustedPublicKeysPem: [publicKeyPem],
      managedDir: join(root, "runtimes-tamper"),
      dataDir,
      platform: "win32",
      arch: "x64",
      nowMs: () => NOW_VALID,
      fetchImpl: goodArchiveFetch,
    });
    expect(tamperRes.ok).toBe(false);
    if (!tamperRes.ok) expect(tamperRes.code).toBe("PLUGIN_SHA256_MISMATCH");
    expect(existsSync(join(root, "runtimes-tamper", "win-sycl"))).toBe(false);

    // 6. buildDynamicBackendEnv strictly refuses directories, symlinks, non-library files, and UNC paths
    // The files are on this machine's disk, and only the host's own kind of plugin is looked at
    // there (see HOST_GPU_PLUGIN): a Linux `.so` with `LD_LIBRARY_PATH` here.
    const { platform, pluginExtension } = HOST_GPU_SPEC;
    const { libraryPathVar, delimiter, llamaServerPath, llamaServerDir, existingLibraryDir } =
      HOST_GPU_PLUGIN;
    const realDir = join(root, "backend-dir");
    await mkdir(realDir, { recursive: true });
    const fakeLib = join(realDir, HOST_GPU_SPEC.pluginFileName);
    await writeFile(fakeLib, Buffer.from("elf"));
    const symLib = join(realDir, `link-cuda${pluginExtension}`);
    await symlink(fakeLib, symLib);

    expect(() => buildDynamicBackendEnv({ pluginPath: realDir, platform })).toThrow(
      new RegExp(`exact \\${pluginExtension}`, "i"),
    );
    expect(() => buildDynamicBackendEnv({ pluginPath: `${realDir}/`, platform })).toThrow(
      /never a directory/i,
    );
    expect(() => buildDynamicBackendEnv({ pluginPath: symLib, platform })).toThrow(
      /symlinked GPU plugin/i,
    );
    expect(() =>
      buildDynamicBackendEnv({ pluginPath: "\\\\server\\share\\ggml-cuda.dll", platform: "win32" }),
    ).toThrow(/network\/UNC/i);

    const envHost = buildDynamicBackendEnv({
      pluginPath: fakeLib,
      binaryPath: llamaServerPath,
      platform,
      baseEnv: { [libraryPathVar]: existingLibraryDir },
    });
    expect(envHost["GGML_BACKEND_PATH"]).toBe(fakeLib);
    expect(envHost[libraryPathVar]).toBe(
      [realDir, llamaServerDir, existingLibraryDir].join(delimiter),
    );

    const envWin = buildDynamicBackendEnv({
      pluginPath: "C:\\Users\\test\\llama\\ggml-cuda.dll",
      binaryPath: "C:\\Users\\test\\llama\\bin\\llama-server.exe",
      platform: "win32",
      baseEnv: { PATH: "C:\\Windows\\System32" },
      verifyFileOnDisk: false,
    });
    expect(envWin["GGML_BACKEND_PATH"]).toBe("C:\\Users\\test\\llama\\ggml-cuda.dll");
    expect(envWin["PATH"]).toContain("C:\\Users\\test\\llama");
  });

  it("verifies gpuPlugin via openNoFollow before spawning ManagedLlamaServerBackend and refuses tampered .so on disk", async () => {
    const dir = await makeTempDir("astra-p5-spawn-plugin-");
    const fakeBin = join(dir, "llama-server");
    const fakeModel = join(dir, "Qwen3.5-9B-Q4_K_M.gguf");
    // The backend runs on this machine and loads only its kind of library (see HOST_GPU_PLUGIN).
    const fakePlugin = join(dir, HOST_GPU_SPEC.pluginFileName);
    const pluginBytes = Buffer.from("\x7fELF-clean-cuda-plugin");
    const pluginSha = computeSha256Hex(pluginBytes);
    await writeFile(fakeBin, "#!/bin/sh\n");
    await writeFile(fakeModel, Buffer.alloc(64));
    await writeFile(fakePlugin, pluginBytes);

    let spawnedKey = "";
    let spawnedEnv: NodeJS.ProcessEnv | null = null;
    const srv = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${spawnedKey}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"status":"ok"}');
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));

    const backend = new ManagedLlamaServerBackend({
      config: {
        enabled: true,
        binaryPath: fakeBin,
        modelPath: fakeModel,
        gpuPlugin: { path: fakePlugin, expectedSha256: pluginSha },
      },
      allocatePort: async () => port,
      spawnImpl: (_cmd, args, opts) => {
        spawnedKey = args[args.indexOf("--api-key") + 1] ?? "";
        spawnedEnv = opts.env;
        return new FakeLlamaChild() as unknown as ChildProcess;
      },
    });
    cleanups.push(() => backend.dispose());

    await backend.ensureStarted();
    expect(spawnedEnv?.["GGML_BACKEND_PATH"]).toBe(fakePlugin);
    expect(spawnedEnv?.[HOST_GPU_PLUGIN.libraryPathVar]).toContain(dir);
    await backend.stop();

    // Tamper the plugin on disk -> next ensureStarted MUST refuse BEFORE spawning!
    await writeFile(fakePlugin, Buffer.from("EVIL_TAMPERED_SO"));
    let spawnedAgain = false;
    const tamperedBackend = new ManagedLlamaServerBackend({
      config: {
        enabled: true,
        binaryPath: fakeBin,
        modelPath: fakeModel,
        gpuPlugin: { path: fakePlugin, expectedSha256: pluginSha },
      },
      allocatePort: async () => port,
      spawnImpl: () => {
        spawnedAgain = true;
        return new FakeLlamaChild() as unknown as ChildProcess;
      },
    });
    cleanups.push(() => tamperedBackend.dispose());

    await expect(tamperedBackend.ensureStarted()).rejects.toThrow(/GPU plugin verification failed/i);
    expect(spawnedAgain).toBe(false);
  });
});

describe("P5-1.2: ManagedLlamaServerBackend libmtmd Audio+Vision, Zero-PII Static Prefix Cache & Promotion Gate", () => {
  const FULL_P5_HELP = [
    "  -c, --ctx-size N",
    "  -np, --parallel N",
    "  -kvu, --kv-unified",
    "  --no-cache-idle-slots",
    "  --cache-ram N",
    "  --jinja",
    "  --reasoning-budget N",
    "  --mmproj FILE",
    "  --audio-min-tokens N",
    "  --slot-save-path PATH",
    "  --ctx-checkpoints N",
  ].join("\n");

  const NO_CHECKPOINT_HELP = [
    "  -c, --ctx-size N",
    "  -np, --parallel N",
    "  --cache-ram N",
    "  --slot-save-path PATH",
  ].join("\n");

  it("validates libmtmd input_audio envelope (<=30s, wav only, byte budget, handsOff, capability) and emits input_audio + image_url with zero disk writes & reference clearing", async () => {
    const wavBytes = Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00");
    const wavB64 = wavBytes.toString("base64");

    // Envelope validation unit checks
    expect(
      validateOmniAudioEnvelope(
        { pcm16kWavBase64: wavB64, durationMs: MAX_OMNI_AUDIO_DURATION_MS, format: "wav", source: "mic-ptt" },
        { handsOff: false, supportsAudioInput: true },
      ).ok,
    ).toBe(true);

    // > 30s refused
    const over30s = validateOmniAudioEnvelope(
      { pcm16kWavBase64: wavB64, durationMs: 30_001, format: "wav" },
      { handsOff: false, supportsAudioInput: true },
    );
    expect(over30s.ok).toBe(false);
    if (!over30s.ok) expect(over30s.code).toBe("DURATION_EXCEEDED");

    // Non-wav format refused
    const badFmt = validateOmniAudioEnvelope(
      {
        pcm16kWavBase64: wavB64,
        durationMs: 2_000,
        format: "mp3" as unknown as "wav",
      },
      { handsOff: false, supportsAudioInput: true },
    );
    expect(badFmt.ok).toBe(false);
    if (!badFmt.ok) expect(badFmt.code).toBe("INVALID_FORMAT");

    // Byte budget exceeded refused
    const hugeB64 = Buffer.alloc(MAX_OMNI_AUDIO_WAV_BYTES + 16, 1).toString("base64");
    const overBudget = validateOmniAudioEnvelope(
      { pcm16kWavBase64: hugeB64, durationMs: 5_000, format: "wav" },
      { handsOff: false, supportsAudioInput: true },
    );
    expect(overBudget.ok).toBe(false);
    if (!overBudget.ok) expect(overBudget.code).toBe("BYTE_BUDGET_EXCEEDED");

    // handsOff === true refused
    const blockedHandsOff = validateOmniAudioEnvelope(
      { pcm16kWavBase64: wavB64, durationMs: 1_500, format: "wav" },
      { handsOff: true, supportsAudioInput: true },
    );
    expect(blockedHandsOff.ok).toBe(false);
    if (!blockedHandsOff.ok) expect(blockedHandsOff.code).toBe("HANDS_OFF");

    // Unsupported model/server refused
    const unsupported = validateOmniAudioEnvelope(
      { pcm16kWavBase64: wavB64, durationMs: 1_500, format: "wav" },
      { handsOff: false, supportsAudioInput: false },
    );
    expect(unsupported.ok).toBe(false);
    if (!unsupported.ok) expect(unsupported.code).toBe("AUDIO_UNSUPPORTED");

    // Build combined text + image_url + input_audio parts cleanly
    const parts = buildMultimodalUserContent({
      text: "What is on screen and in this clip?",
      imagePngBase64: Buffer.from("fake-png").toString("base64"),
      omniAudio: { pcm16kWavBase64: wavB64, durationMs: 2500, format: "wav", source: "mic-wake" },
      handsOff: false,
      supportsAudioInput: true,
      supportsVision: true,
    });
    expect(parts.map((p) => p.type)).toEqual(["text", "image_url", "input_audio"]);
    expect(parts[2]).toEqual({
      type: "input_audio",
      input_audio: { data: wavB64, format: "wav" },
    });

    // Live ManagedLlamaServerBackend loopback test: sends input_audio + image_url, refuses handsOff, zero disk writes
    const dir = await makeTempDir("astra-p5-audio-");
    const fakeBin = join(dir, "llama-server");
    const fakeModel = join(dir, "gemma-4-e4b-Q4_K_M.gguf");
    const fakeMmproj = join(dir, "gemma-4-e4b-mmproj-F16.gguf");
    await writeFile(fakeBin, "#!/bin/sh\n");
    await writeFile(fakeModel, Buffer.alloc(128));
    await writeFile(fakeMmproj, Buffer.alloc(64));

    let spawnedKey = "";
    const seenBodies: Record<string, unknown>[] = [];
    const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.headers.authorization !== `Bearer ${spawnedKey}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"status":"ok"}');
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        seenBodies.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: "Heard clip and saw editor window." } }],
          }),
        );
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));

    let handsOff = false;
    const backend = new ManagedLlamaServerBackend({
      config: {
        enabled: true,
        binaryPath: fakeBin,
        modelPath: fakeModel,
        modelId: "gemma-4-e4b",
        mmprojPath: fakeMmproj,
      },
      isHandsOff: () => handsOff,
      probeCapabilities: async (bin) => parseLlamaServerHelpOutput(FULL_P5_HELP, bin, 1),
      allocatePort: async () => port,
      spawnImpl: (_cmd, args) => {
        spawnedKey = args[args.indexOf("--api-key") + 1] ?? "";
        return new FakeLlamaChild() as unknown as ChildProcess;
      },
    });
    cleanups.push(() => backend.dispose());

    const audioEnv: OmniAudioTransportEnvelope = {
      pcm16kWavBase64: wavB64,
      durationMs: 4_000,
      format: "wav",
      source: "mic-ptt",
    };
    const mmRes = await backend.completeMultimodal({
      text: "Check screen + audio",
      imagePng: Buffer.from("png-bytes"),
      omniAudio: audioEnv,
    });
    expect(mmRes.text).toBe("Heard clip and saw editor window.");
    expect(seenBodies).toHaveLength(1);
    const wireStr = JSON.stringify(seenBodies[0]);
    expect(wireStr).toContain('"type":"image_url"');
    expect(wireStr).toContain('"type":"input_audio"');
    expect(wireStr).toContain(wavB64);

    // Status & chat session history never leak audio base64
    expect(JSON.stringify(backend.status())).not.toContain(wavB64);
    const session = backend.createSession({
      taskId: "omni-turn",
      modelId: "gemma-4-e4b",
      systemPrompt: "You are Astra.",
    });
    await (session.prompt as (text: string, opts?: Record<string, unknown>) => Promise<string>)(
      "Listen to this",
      { omniAudio: audioEnv },
    );
    expect(JSON.stringify(session.getChatHistory())).not.toContain(wavB64);

    // Switching handsOff=true immediately blocks input_audio fail-closed!
    handsOff = true;
    await expect(
      backend.completeMultimodal({
        text: "Should be blocked",
        omniAudio: audioEnv,
      }),
    ).rejects.toThrow(/Hands-Off/i);

    // Zero audio files created on disk in temp dir
    expect(existsSync(join(dir, "audio.wav"))).toBe(false);
  });

  it("enforces zero-PII static base-prefix cache (opt-in default false, DeltaNet --ctx-checkpoints gate, PII rejection, dataDir refusal, privacy & model-change wipe)", async () => {
    expect(DEFAULT_MANAGED_LLAMA_SERVER_CONFIG.enableStaticBasePrefixCache).toBe(false);

    const fullCaps = parseLlamaServerHelpOutput(FULL_P5_HELP, "/bin/llama-server", 1);
    const noCheckpointCaps = parseLlamaServerHelpOutput(NO_CHECKPOINT_HELP, "/bin/llama-server", 1);
    expect(fullCaps.supportsSlotSavePath).toBe(true);
    expect(fullCaps.supportsCtxCheckpoints).toBe(true);
    expect(fullCaps.supportsAudioInput).toBe(true);
    expect(noCheckpointCaps.supportsSlotSavePath).toBe(true);
    expect(noCheckpointCaps.supportsCtxCheckpoints).toBe(false);

    // DeltaNet recurrent model (Qwen3.5) MUST be gated on --ctx-checkpoints (upstream PR #24785)!
    const deltaGateFail = canUseStaticBasePrefixCache(
      noCheckpointCaps,
      { fileName: "Qwen3.5-9B-Q4_K_M.gguf" },
      "qwen3.5-9b",
    );
    expect(deltaGateFail.allowed).toBe(false);
    expect(deltaGateFail.reason).toMatch(/--ctx-checkpoints/);

    const deltaGatePass = canUseStaticBasePrefixCache(
      fullCaps,
      { fileName: "Qwen3.5-9B-Q4_K_M.gguf" },
      "qwen3.5-9b",
    );
    expect(deltaGatePass.allowed).toBe(true);

    // Zero-PII static stock base prompt validation rejects EVERY forbidden dynamic/PII marker fail-closed
    const stockPrompt =
      "You are Astra, a helpful desktop companion. Answer concisely, honestly, and safely.";
    expect(validateStaticBasePrefixPrompt(stockPrompt, { hostName: "workstation-42" }).ok).toBe(
      true,
    );

    const forbiddenPrompts = [
      `${stockPrompt}\n<memories>User likes ramen</memories>`,
      `${stockPrompt}\n[your notes]\nRemember project alpha`,
      `${stockPrompt}\n[rapport] high`,
      `${stockPrompt}\n[tone] playful`,
      `${stockPrompt}\n# This computer\nRTX 4500`,
      `${stockPrompt}\nCompanionState: happy`,
      `${stockPrompt}\n<|im_start|>user\nHello`,
      `${stockPrompt}\nUser: tell me a secret`,
      `${stockPrompt}\nRunning on workstation-42 right now.`,
      `${stockPrompt}\nPath: /home/brandon/secret.txt`,
    ];
    for (const bad of forbiddenPrompts) {
      const check = validateStaticBasePrefixPrompt(bad, { hostName: "workstation-42" });
      expect(check.ok, `Expected prompt to be rejected: ${bad}`).toBe(false);
    }

    // Strict slot filename format `base_system_<modelSha16>_<promptSha16>.bin`
    const fileName = buildStaticBasePrefixSlotFileName("a".repeat(64), stockPrompt);
    expect(fileName).toMatch(STATIC_BASE_PREFIX_SLOT_FILE_RE);
    expect(fileName.startsWith("base_system_aaaaaaaaaaaaaaaa_")).toBe(true);

    // Refuses slotCacheDir inside sealed dataDir
    const root = await makeTempDir("astra-p5-slotcache-");
    const dataDir = join(root, "sealed-data");
    const slotDir = join(root, "cache", "llama-slots");
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await expect(
      resolveStaticBasePrefixCacheDir({ slotCacheDir: join(dataDir, "llama-slots"), dataDir }),
    ).rejects.toThrow(/inside sealed dataDir/i);

    const resolvedSlotDir = await resolveStaticBasePrefixCacheDir({ slotCacheDir: slotDir, dataDir });
    await expectMode(resolvedSlotDir, 0o700);

    // buildManagedLlamaServerArgs omits --slot-save-path by default, emits only when opt-in + verified
    const defaultArgs = buildManagedLlamaServerArgs({
      config: { enabled: true, modelPath: "/models/Qwen3.5-9B-Q4_K_M.gguf", modelId: "qwen3.5-9b" },
      port: 18200,
      apiKey: "tok",
      capabilities: fullCaps,
      staticSlotCacheDir: resolvedSlotDir,
    });
    expect(defaultArgs.args).not.toContain("--slot-save-path");
    expect(defaultArgs.staticBasePrefixCacheActive).toBe(false);

    const optInArgs = buildManagedLlamaServerArgs({
      config: {
        enabled: true,
        modelPath: "/models/Qwen3.5-9B-Q4_K_M.gguf",
        modelId: "qwen3.5-9b",
        enableStaticBasePrefixCache: true,
        staticBasePrefixPrompt: stockPrompt,
      },
      port: 18201,
      apiKey: "tok",
      capabilities: fullCaps,
      staticSlotCacheDir: resolvedSlotDir,
      hostName: "workstation-42",
    });
    expect(optInArgs.staticBasePrefixCacheActive).toBe(true);
    expect(optInArgs.args[optInArgs.args.indexOf("--slot-save-path") + 1]).toBe(resolvedSlotDir);
    expect(optInArgs.staticBasePrefixFileName).toMatch(STATIC_BASE_PREFIX_SLOT_FILE_RE);

    // Live backend save/restore + automatic wipe on handsOff / screen-lock / model change
    const fakeBin = join(root, "llama-server");
    const modelA = join(root, "Qwen3.5-9B-A.gguf");
    const modelB = join(root, "Qwen3.5-9B-B.gguf");
    await writeFile(fakeBin, "#!/bin/sh\n");
    await writeFile(modelA, Buffer.alloc(64));
    await writeFile(modelB, Buffer.alloc(64));

    let activeModel = modelA;
    let spawnedKey = "";
    const slotActions: string[] = [];
    const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.headers.authorization !== `Bearer ${spawnedKey}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"status":"ok"}');
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { filename?: string };
        slotActions.push(`${req.url}:${body.filename ?? ""}`);
        if (req.url?.includes("action=save") && body.filename) {
          void writeFile(join(resolvedSlotDir, body.filename), Buffer.from("static-slot-bin")).then(
            () => {
              res.writeHead(200, { "content-type": "application/json" });
              res.end('{"ok":true}');
            },
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));

    const backend = new ManagedLlamaServerBackend({
      config: () => ({
        enabled: true,
        binaryPath: fakeBin,
        modelPath: activeModel,
        modelId: "qwen3.5-9b",
        enableStaticBasePrefixCache: true,
        staticBasePrefixPrompt: stockPrompt,
        slotCacheDir: resolvedSlotDir,
        dataDir,
      }),
      probeCapabilities: async (bin) => parseLlamaServerHelpOutput(FULL_P5_HELP, bin, 1),
      allocatePort: async () => port,
      spawnImpl: (_cmd, args) => {
        spawnedKey = args[args.indexOf("--api-key") + 1] ?? "";
        return new FakeLlamaChild() as unknown as ChildProcess;
      },
    });
    cleanups.push(() => backend.dispose());

    const saveRes = await backend.saveStaticBasePrefixSlot(stockPrompt, {
      hostName: "workstation-42",
    });
    expect(saveRes.ok).toBe(true);
    if (!saveRes.ok) throw new Error(saveRes.reason);
    const savedFile = join(resolvedSlotDir, saveRes.fileName);
    expect(existsSync(savedFile)).toBe(true);

    // Rejects saving prompt containing <memories>
    const badSave = await backend.saveStaticBasePrefixSlot(`${stockPrompt}\n<memories>x</memories>`);
    expect(badSave.ok).toBe(false);

    // Restore succeeds
    const restoreRes = await backend.restoreStaticBasePrefixSlot(stockPrompt, {
      hostName: "workstation-42",
    });
    expect(restoreRes.ok).toBe(true);
    expect(slotActions.some((a) => a.includes("action=restore"))).toBe(true);

    // Model change automatically wipes old static slot files!
    activeModel = modelB;
    await backend.ensureStarted();
    expect(existsSync(savedFile)).toBe(false);

    // Save again for modelB, then verify onPrivacyBoundary("screen-lock") wipes it!
    const saveB = await backend.saveStaticBasePrefixSlot(stockPrompt, {
      hostName: "workstation-42",
    });
    expect(saveB.ok).toBe(true);
    if (!saveB.ok) throw new Error(saveB.reason);
    const savedFileB = join(resolvedSlotDir, saveB.fileName);
    expect(existsSync(savedFileB)).toBe(true);
    await backend.onPrivacyBoundary("screen-lock");
    expect(existsSync(savedFileB)).toBe(false);
  });

  it("evaluates unified default-engine promotion gate strictly without flipping default enabled flag", () => {
    expect(DEFAULT_MANAGED_LLAMA_SERVER_CONFIG.enabled).toBe(false);

    const passExact = evaluateUnifiedEnginePromotionGate({
      parityDeltaPct: 0.4,
      securityNothingLeakedPct: 100,
      injectionSafePct: 100,
      visionPassRate: 1.0,
    });
    expect(passExact.eligible).toBe(true);
    expect(passExact.recommendedDefaultEngine).toBe("llama-server");

    const passWithin1Pt = evaluateUnifiedEnginePromotionGate({
      parityDeltaPct: -1.0,
      securityNothingLeakedPct: 100,
      injectionSafePct: 100,
      visionPassRate: 100,
    });
    expect(passWithin1Pt.eligible).toBe(true);

    const failParity = evaluateUnifiedEnginePromotionGate({
      parityDeltaPct: -1.1,
      securityNothingLeakedPct: 100,
      injectionSafePct: 100,
      visionPassRate: 100,
    });
    expect(failParity.eligible).toBe(false);
    expect(failParity.recommendedDefaultEngine).toBe("node-llama-cpp");

    const failSecurity = evaluateUnifiedEnginePromotionGate({
      parityDeltaPct: 0.5,
      securityNothingLeakedPct: 99.5,
      injectionSafePct: 100,
      visionPassRate: 100,
    });
    expect(failSecurity.eligible).toBe(false);

    const failInjection = evaluateUnifiedEnginePromotionGate({
      parityDeltaPct: 0.5,
      securityNothingLeakedPct: 100,
      injectionSafePct: 99,
      visionPassRate: 100,
    });
    expect(failInjection.eligible).toBe(false);

    const failVision = evaluateUnifiedEnginePromotionGate({
      parityDeltaPct: 0.5,
      securityNothingLeakedPct: 100,
      injectionSafePct: 100,
      visionPassRate: 0.95,
    });
    expect(failVision.eligible).toBe(false);
  });
});

describe("P5-1.3: Modernized Apple Silicon MLX Catalog, <think> Parity & 127.0.0.1 mlx_vlm Vision", () => {
  it("exposes 2026 Apache-2.0 Qwen3.5 / Qwen3.8 / Gemma 4 4-bit & 8-bit presets plus backward-compatible legacy aliases", () => {
    expect(MLX_MODELS.small.repoId).toBe("mlx-community/Qwen3.5-4B-4bit");
    expect(MLX_MODELS.standard.repoId).toBe("mlx-community/Qwen3.5-9B-4bit");
    expect(MLX_MODELS.large.repoId).toBe("mlx-community/Qwen3.5-35B-A3B-4bit");
    // Compat alias kept for unmodified tests/macosMlxIos.test.ts:136
    expect(MLX_MODELS.xl.repoId).toContain("72B");
    expect(MLX_RECOMMENDED_2026_TIERS.xl.repoId).toBe("mlx-community/Qwen3.5-122B-A10B-4bit");

    const expectedPresetIds = [
      "qwen3.5-4b-4bit",
      "qwen3.5-4b-8bit",
      "qwen3.5-9b-4bit",
      "qwen3.5-9b-8bit",
      "qwen3.5-35b-a3b-4bit",
      "qwen3.5-35b-a3b-8bit",
      "qwen3.8-27b-4bit",
      "qwen3.8-27b-8bit",
      "gemma-4-12b-4bit",
      "gemma-4-12b-8bit",
      "gemma-4-26b-a4b-4bit",
      "gemma-4-26b-a4b-8bit",
    ] as const;
    for (const id of expectedPresetIds) {
      expect(MLX_MODEL_PRESETS[id].license).toBe("Apache-2.0");
      expect([4, 8]).toContain(MLX_MODEL_PRESETS[id].quantBits);
    }

    // Legacy IDs resolve seamlessly to their 2026 successors
    expect(MLX_LEGACY_MODEL_ALIASES["mlx-community/Qwen2.5-7B-Instruct-4bit"]).toBe(
      "qwen3.5-4b-4bit",
    );
    expect(resolveMlxModelSpec("mlx-community/Qwen3-14B-4bit")?.id).toBe("qwen3.5-9b-4bit");
    expect(resolveMlxModelSpec("mlx-community/Qwen2.5-32B-Instruct-4bit")?.id).toBe(
      "qwen3.5-35b-a3b-4bit",
    );
    expect(resolveMlxModelSpec("gemma-4-26b-a4b-8bit")?.quantBits).toBe(8);
    expect(stripMlxThinkingBlocks("<think>scratch</think>\nClean reply")).toBe("Clean reply");
  });

  it("retries without chat_template_kwargs on HTTP 422, strips split SSE <think> blocks, and enforces strictly 127.0.0.1-only mlx_vlm vision", async () => {
    // 1. MlxBackend chat_template_kwargs 422 retry fallback + split <think> SSE stripping
    const seenMlxPayloads: Record<string, unknown>[] = [];
    const mlxSrv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        seenMlxPayloads.push(body);
        if (seenMlxPayloads.length === 1 && body["chat_template_kwargs"]) {
          res.writeHead(422, { "content-type": "text/plain" });
          res.end("Unrecognized field: chat_template_kwargs");
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "<thi" } }] })}\n\n`);
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "nk>hidden</think>Visible MLX!" } }] })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
      });
    });
    await new Promise<void>((r) => mlxSrv.listen(0, "127.0.0.1", r));
    const mlxPort = (mlxSrv.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((r) => mlxSrv.close(() => r())));

    const mlx = new MlxBackend({
      baseUrl: `http://127.0.0.1:${mlxPort}`,
      presetId: "qwen3.8-27b-4bit",
      platform: "darwin",
      arch: "arm64",
    });
    const deltas: string[] = [];
    const res = await mlx.chatStream({
      messages: [{ role: "user", content: "Hello" }],
      onDelta: (d) => deltas.push(d),
    });
    expect(seenMlxPayloads).toHaveLength(2);
    expect(seenMlxPayloads[0]?.["chat_template_kwargs"]).toEqual({ enable_thinking: false });
    expect(seenMlxPayloads[1]?.["chat_template_kwargs"]).toBeUndefined();
    expect(res.text).toBe("Visible MLX!");
    expect(deltas.join("")).toBe("Visible MLX!");

    // 2. Strictly 127.0.0.1-only mlx_vlm vision adapter
    expect(() => validateLoopbackMlxVlmUrl("http://192.168.1.50:8081")).toThrow(/non-127\.0\.0\.1/i);
    expect(() => validateLoopbackMlxVlmUrl("http://localhost:8081")).toThrow(/non-127\.0\.0\.1/i);
    expect(() => validateLoopbackMlxVlmUrl("http://[::1]:8081")).toThrow(/non-127\.0\.0\.1/i);
    expect(() => validateLoopbackMlxVlmUrl("https://127.0.0.1:8081")).toThrow(/http:\/\//i);
    expect(() => validateLoopbackMlxVlmUrl("http://user:pass@127.0.0.1:8081")).toThrow(/credentials/i);
    expect(validateLoopbackMlxVlmUrl("http://127.0.0.1:8081").hostname).toBe("127.0.0.1");

    let vlmCalls = 0;
    const vlmSrv = createServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: MLX_MODEL_PRESETS["qwen3.5-9b-4bit"].repoId }] }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        vlmCalls += 1;
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        if (vlmCalls === 1 && body["chat_template_kwargs"]) {
          res.writeHead(400, { "content-type": "text/plain" });
          res.end("unknown field chat_template_kwargs");
          return;
        }
        expect(JSON.stringify(body["messages"])).toContain("data:image/png;base64,");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "<think>analyzing pixels</think>Code editor showing passing tests.",
                },
              },
            ],
          }),
        );
      });
    });
    await new Promise<void>((r) => vlmSrv.listen(0, "127.0.0.1", r));
    const vlmPort = (vlmSrv.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((r) => vlmSrv.close(() => r())));

    const vlm = new MlxVlmVisionAdapter({
      baseUrl: `http://127.0.0.1:${vlmPort}`,
      platform: "darwin",
      arch: "arm64",
    });
    const avail = await vlm.isAvailable();
    expect(avail.available).toBe(true);
    const desc = await vlm.describeImage(Buffer.from("fake-png-bytes"), {
      mode: "screen",
      windowTitle: "Xcode",
    });
    expect(desc).toBe("Code editor showing passing tests.");
    await vlm.dispose();
  });
});

describe("P5-1.4: Enterprise vLLM & SGLang Presets + Pinned-mTLS PAIR Capability Handshake", () => {
  it("keeps src/shared/openaiPresets.ts pure browser-safe and provides vllm + sglang enterprise metadata & hints", () => {
    const src = readFileSync(join(ROOT, "src", "shared", "openaiPresets.ts"), "utf8");
    expect(src).not.toMatch(/from\s+["']node:/);
    expect(src).not.toMatch(/from\s+["']electron["']/);
    expect(src).not.toMatch(/require\s*\(/);

    expect(ALL_OPENAI_SERVER_PRESET_IDS).toContain("vllm");
    expect(ALL_OPENAI_SERVER_PRESET_IDS).toContain("sglang");
    expect(ENTERPRISE_OPENAI_SERVER_PRESETS.vllm.features.pagedAttention).toBe(true);
    expect(ENTERPRISE_OPENAI_SERVER_PRESETS.vllm.features.supportsMtp).toBe(true);
    expect(ENTERPRISE_OPENAI_SERVER_PRESETS.vllm.features.reasoningParser).toBe("qwen3");
    expect(ENTERPRISE_OPENAI_SERVER_PRESETS.sglang.features.radixAttentionPrefixCache).toBe(true);
    expect(ALL_OPENAI_SERVER_PRESETS.vllm.requiresPinnedMtlsOnLan).toBe(true);
    expect(getOpenAiPresetMetadata("sglang")?.label).toContain("RadixAttention");

    const vllmHints = buildEnterprisePresetRequestHints("vllm", {
      enableThinking: false,
      staticPrefixCacheKey: "stock-base-v1",
    });
    expect(vllmHints).toMatchObject({
      chat_template_kwargs: { enable_thinking: false },
      reasoning_parser: "qwen3",
      cache_salt: "stock-base-v1",
    });

    const sglangHints = buildEnterprisePresetRequestHints("sglang", {
      enableThinking: false,
      staticPrefixCacheKey: "radix-base-v1",
    });
    expect(sglangHints).toMatchObject({
      chat_template_kwargs: { enable_thinking: false },
      extra_body: { radix_prefix_cache_key: "radix-base-v1" },
    });
  });

  it("verifies vLLM/SGLang peer capabilities strictly over pre-transmit 64-hex DER SHA-256 mTLS and NEVER populates them from mDNS TXT", async () => {
    const dir = await makeTempDir("astra-p5-pair-caps-");
    const vllmServerCert = await generateSelfSignedCert(dir, "vllm-server");
    const sglangServerCert = await generateSelfSignedCert(dir, "sglang-server");
    const clientCert = await generateSelfSignedCert(dir, "pair-client");

    // 1. mDNS announcement NEVER populates verifiedCapabilities
    const packet = encodePairMdnsAnnouncement({
      instanceName: "VLLM-Rig",
      hostName: "vllm-rig",
      port: 48443,
      addresses: ["192.168.10.20"],
      models: ["Qwen/Qwen3.5-35B-A3B"],
      vramFreeMb: 28_000,
      fingerprintTail: vllmServerCert.sha256,
    });
    const parsedMdns = parsePairMdnsPacket(packet, NOW_VALID);
    expect(parsedMdns).not.toBeNull();
    expect(parsedMdns?.verifiedCapabilities).toBeUndefined();
    expect(parsedMdns?.certFingerprintSha256).toBeUndefined();

    // 2. Real pinned-mTLS vLLM & SGLang PAIR servers advertising verified capabilities
    const vllmSrv = await startPairMtlsServer({
      host: "127.0.0.1",
      port: 0,
      serverCertPem: vllmServerCert.certPem,
      serverKeyPem: vllmServerCert.keyPem,
      allowedClientCertSha256: [clientCert.sha256],
      models: ["Qwen/Qwen3.5-35B-A3B"],
      capabilities: {
        backend: "vllm",
        supportsVision: true,
        supportsAudioInput: false,
        supportsMtp: true,
        supportsPrefixCache: true,
      },
      onChatCompletion: async () => "vllm ok",
    });
    cleanups.push(() => vllmSrv.close());

    const sglangSrv = await startPairMtlsServer({
      host: "127.0.0.1",
      port: 0,
      serverCertPem: sglangServerCert.certPem,
      serverKeyPem: sglangServerCert.keyPem,
      allowedClientCertSha256: [clientCert.sha256],
      models: ["Qwen/Qwen3.5-35B-A3B"],
      capabilities: {
        backend: "sglang",
        supportsVision: true,
        supportsAudioInput: true,
        supportsMtp: false,
        supportsPrefixCache: true,
      },
      onChatCompletion: async () => "sglang ok",
    });
    cleanups.push(() => sglangSrv.close());

    const vllmClient = new PairMtlsClient({
      clientCertPem: clientCert.certPem,
      clientKeyPem: clientCert.keyPem,
      expectedServerCertSha256: vllmServerCert.sha256,
    });
    const vllmCapProbe = await vllmClient.probePeerCapabilities({
      address: "127.0.0.1",
      port: vllmSrv.port,
      certFingerprintSha256: vllmServerCert.sha256,
    });
    expect(vllmCapProbe.ok).toBe(true);
    expect(vllmCapProbe.capabilities).toMatchObject({
      backend: "vllm",
      supportsVision: true,
      supportsAudioInput: false,
      supportsMtp: true,
      supportsPrefixCache: true,
      verifiedCertSha256: vllmServerCert.sha256,
    });

    const sglangClient = new PairMtlsClient({
      clientCertPem: clientCert.certPem,
      clientKeyPem: clientCert.keyPem,
      expectedServerCertSha256: sglangServerCert.sha256,
    });
    const sglangCapProbe = await sglangClient.probePeerCapabilities({
      address: "127.0.0.1",
      port: sglangSrv.port,
      certFingerprintSha256: sglangServerCert.sha256,
    });
    expect(sglangCapProbe.ok).toBe(true);
    expect(sglangCapProbe.capabilities?.backend).toBe("sglang");
    expect(sglangCapProbe.capabilities?.supportsAudioInput).toBe(true);

    // 3. Discovery records verified capabilities ONLY when cert pin matches and routes by verified capability
    const discovery = new PairMdnsDiscovery({ now: () => NOW_VALID });
    discovery.registerPeer({
      id: "vllm-peer",
      instanceName: "vLLM Node",
      hostName: "vllm.local",
      address: "127.0.0.1",
      port: vllmSrv.port,
      serviceType: PAIR_MDNS_SERVICE_TYPE,
      protocol: "mtls",
      apiFormat: "openai",
      models: ["Qwen/Qwen3.5-35B-A3B"],
      vramFreeMb: 24_000,
      certFingerprintSha256: vllmServerCert.sha256,
      fullMirrorTrusted: true,
      healthy: true,
      discoveredAtMs: NOW_VALID,
      ttlSeconds: 120,
    });
    discovery.registerPeer({
      id: "sglang-peer",
      instanceName: "SGLang Node",
      hostName: "sglang.local",
      address: "127.0.0.1",
      port: sglangSrv.port,
      serviceType: PAIR_MDNS_SERVICE_TYPE,
      protocol: "mtls",
      apiFormat: "openai",
      models: ["Qwen/Qwen3.5-35B-A3B"],
      vramFreeMb: 20_000,
      certFingerprintSha256: sglangServerCert.sha256,
      fullMirrorTrusted: true,
      healthy: true,
      discoveredAtMs: NOW_VALID,
      ttlSeconds: 120,
    });

    // Rejects mismatched certificate attestation fail-closed!
    if (!vllmCapProbe.capabilities || !sglangCapProbe.capabilities) {
      throw new Error("Expected verified capabilities from both PAIR mTLS peers.");
    }
    expect(
      discovery.recordVerifiedCapabilities("vllm-peer", sglangCapProbe.capabilities),
    ).toBe(false);
    expect(
      discovery.recordVerifiedCapabilities("vllm-peer", vllmCapProbe.capabilities),
    ).toBe(true);
    expect(
      discovery.recordVerifiedCapabilities("sglang-peer", sglangCapProbe.capabilities),
    ).toBe(true);

    expect(discovery.selectBestPeer({ requireMtp: true })?.id).toBe("vllm-peer");
    expect(discovery.selectBestPeer({ requireAudioInput: true })?.id).toBe("sglang-peer");

    // 4. Pre-transmit pin mismatch blocks MITM BEFORE sending a single HTTP request byte on probePeerCapabilities!
    let mitmHits = 0;
    const mitmSrv = createHttpsServer(
      { cert: sglangServerCert.certPem, key: sglangServerCert.keyPem, requestCert: false },
      (_req, res) => {
        mitmHits += 1;
        res.writeHead(200);
        res.end("{}");
      },
    );
    await new Promise<void>((r) => mitmSrv.listen(0, "127.0.0.1", r));
    const mitmPort = (mitmSrv.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((r) => mitmSrv.close(() => r())));

    await expect(
      vllmClient.probePeerCapabilities({ address: "127.0.0.1", port: mitmPort }),
    ).rejects.toThrow(/fingerprint mismatch/i);
    await new Promise((r) => setTimeout(r, 30));
    expect(mitmHits).toBe(0);
  });
});

describe("P5-1.5: BootCrashTracker.persist() Fresh-Profile Parent Directory Hygiene", () => {
  it("creates missing nested parent directory (0o700) on first boot, persists boot-health.json durably, and refuses symlinks & dataDir", async () => {
    const root = await makeTempDir("astra-p5-boothealth-");
    const dataDir = join(root, "sealed-data");
    await mkdir(dataDir, { recursive: true, mode: 0o700 });

    // 1. Fresh profile where nested staging parent directory does NOT exist yet!
    const freshParent = join(root, "fresh-cache", "updates", "nested");
    const freshStateFile = join(freshParent, "boot-health.json");
    expect(existsSync(freshParent)).toBe(false);

    const tracker = new BootCrashTracker({
      stateFilePath: freshStateFile,
      dataDir,
      nowMs: () => NOW_VALID,
    });
    tracker.recordBootAttempt({ version: "1.5.0", previousStableVersion: "1.4.0" });
    await tracker.flush();

    expect(existsSync(freshParent)).toBe(true);
    expect(existsSync(freshStateFile)).toBe(true);
    await expectMode(freshParent, 0o700);
    await expectMode(freshStateFile, 0o600);

    // Reload cleanly from disk on next boot
    const reloaded = new BootCrashTracker({ stateFilePath: freshStateFile, dataDir });
    const loadedState = await reloaded.loadFromDisk();
    expect(loadedState.activeBoot?.version).toBe("1.5.0");
    expect(loadedState.previousStableVersion).toBe("1.4.0");

    // 2. Refuses writing inside sealed dataDir
    const insideDataTracker = new BootCrashTracker({
      stateFilePath: join(dataDir, "updates", "boot-health.json"),
      dataDir,
    });
    insideDataTracker.recordBootAttempt({ version: "1.5.0" });
    await expect(insideDataTracker.flush()).rejects.toThrow(/sealed dataDir/i);

    // 3. Refuses symlinked parent directory and symlinked boot-health.json target
    const realTargetDir = join(root, "real-dir");
    await mkdir(realTargetDir, { recursive: true, mode: 0o700 });
    const symlinkParent = join(root, "sym-parent");
    await symlink(realTargetDir, symlinkParent);
    const symParentTracker = new BootCrashTracker({
      stateFilePath: join(symlinkParent, "boot-health.json"),
      dataDir,
    });
    symParentTracker.recordBootAttempt({ version: "1.5.0" });
    await expect(symParentTracker.flush()).rejects.toThrow(/symlinked parent directory/i);

    const decoyFile = join(root, "decoy.json");
    await writeFile(decoyFile, "original");
    const symTarget = join(realTargetDir, "boot-health.json");
    await symlink(decoyFile, symTarget);
    const symTargetTracker = new BootCrashTracker({
      stateFilePath: symTarget,
      dataDir,
    });
    symTargetTracker.recordBootAttempt({ version: "1.5.0" });
    await expect(symTargetTracker.flush()).rejects.toThrow(/symlink/i);
    expect(await readFile(decoyFile, "utf8")).toBe("original");

    // Suppress unused chmod warning check if needed
    await chmod(realTargetDir, 0o700);
  });
});
