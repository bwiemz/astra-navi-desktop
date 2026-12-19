#!/usr/bin/env node
/**
 * Pre-v8 Entry Gate `G8.3` — Automated Pre-Flight v8 Testbed Health Probe.
 *
 * Performs live, zero-mock host capability and reachability probes required before
 * opening Roadmap v8 (`v8.0`–`v8.3`):
 *   1. Node.js & OpenSSL versions + live `crypto.generateKeyPairSync("ml-kem-768")`
 *      encap/decap round-trip (`ctLen === 1088`, `ssLen === 32`) + live loopback
 *      TLS 1.3 `X25519MLKEM768` handshake (`node:tls` + `generateSelfSignedCertPem`).
 *   2. Local hardware security presence: TPM 2.0 (`/dev/tpm0`, `/dev/tpmrm0`, sysfs
 *      version, user R/W permission check, `tpm2_getcap`) and FIDO2 (`fido2-token`,
 *      `/dev/hidraw*` uevent scan).
 *   3. GPU & VRAM state via `nvidia-smi` (model, used/total MiB, `P8` idle state,
 *      compute apps, stray `llama-server` count).
 *   4. Native sandboxing & toolchains: `wasmtime`, `bwrap`, `rustc`, `cargo`.
 *   5. `llama-server` binary capabilities (`--ctx-checkpoints`, `--spec-type`,
 *      `--control-vector`, zero-VRAM binary route scan for `/v1/audio/speech` and
 *      `/v1/audio/transcriptions`, plus optional live HTTP `/v1/audio/speech` probe
 *      when `--llama-url <url>` is supplied).
 *   6. Android SDK (`$ANDROID_HOME` / `$ANDROID_SDK_ROOT` / `~/Android/Sdk`) inventory.
 *   7. Proxmox LAN testbed reachability (`192.168.50.14` ports `8006` and `22`),
 *      candidly reporting `offline` when unreachable — never fabricating reachability.
 *
 * Exit codes:
 *   - `0`: Probe completed and core local PQC (`ML-KEM-768` + TLS 1.3 `X25519MLKEM768`) passed
 *          (optional hardware/LAN/upstream gaps are reported candidly in `gaps`).
 *   - `1`: Core local PQC probe failed (or `--strict-all` was passed and any gap remains).
 *
 * Usage:
 *   node scripts/check-v8-testbed.ts
 *   node scripts/check-v8-testbed.ts --json
 *   node scripts/check-v8-testbed.ts --json --proxmox-host 192.168.50.14 --timeout-ms 1500
 *   node scripts/check-v8-testbed.ts --json --llama-url http://127.0.0.1:8080
 *   node scripts/check-v8-testbed.ts --json --skip-proxmox
 */
import { execFile } from "node:child_process";
import console from "node:console";
import { decapsulate, encapsulate, generateKeyPairSync } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { connect as netConnect } from "node:net";
import { arch, homedir, platform, release } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import process from "node:process";
import { connect as tlsConnect, createServer as createTlsServer } from "node:tls";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import { findLlamaServerBinary } from "../src/core/visionSidecar.ts";

const execFileAsync = promisify(execFile);

export const DEFAULT_PROXMOX_HOST = "192.168.50.14";
export const DEFAULT_PROXMOX_API_PORT = 8006;
export const DEFAULT_PROXMOX_SSH_PORT = 22;
export const DEFAULT_TCP_TIMEOUT_MS = 1_500;
export const ML_KEM_768_CIPHERTEXT_BYTES = 1_088;
export const ML_KEM_768_SHARED_SECRET_BYTES = 32;

export interface MlKem768ProbeResult {
  readonly ok: boolean;
  readonly algorithm: "ml-kem-768";
  readonly ciphertextBytes: number;
  readonly sharedSecretBytes: number;
  readonly roundTripMatch: boolean;
  readonly durationMs: number;
  readonly error?: string;
}

export interface Tls13HybridLoopbackProbeResult {
  readonly ok: boolean;
  readonly protocol: string | null;
  readonly cipher: string | null;
  readonly ephemeralType: string | null;
  readonly ephemeralGroup: string | null;
  readonly durationMs: number;
  readonly error?: string;
}

export interface DeviceNodeStatus {
  readonly path: string;
  readonly exists: boolean;
  readonly userReadWrite: boolean;
  readonly accessError: string | null;
}

export interface HardwareSecurityProbeResult {
  readonly tpm: {
    readonly present: boolean;
    readonly versionMajor: string | null;
    readonly sysfsDevice: string | null;
    readonly tpm0: DeviceNodeStatus;
    readonly tpmrm0: DeviceNodeStatus;
    readonly tpm2GetCapInstalled: boolean;
  };
  readonly fido2: {
    readonly fido2TokenInstalled: boolean;
    readonly fido2TokenDevices: readonly string[];
    readonly hidrawCount: number;
    readonly hidrawFidoCandidates: readonly string[];
  };
}

export interface GpuComputeAppInfo {
  readonly pid: number;
  readonly processName: string;
  readonly usedMemoryMiB: number;
}

export interface GpuProbeResult {
  readonly available: boolean;
  readonly name: string | null;
  readonly memoryUsedMiB: number | null;
  readonly memoryTotalMiB: number | null;
  readonly pstate: string | null;
  readonly isIdleP8: boolean;
  readonly utilizationGpuPct: number | null;
  readonly temperatureC: number | null;
  readonly computeApps: readonly GpuComputeAppInfo[];
  readonly strayLlamaServerCount: number;
  readonly error?: string;
}

export interface BinaryToolProbeResult {
  readonly name: string;
  readonly installed: boolean;
  readonly path: string | null;
  readonly version: string | null;
  readonly error?: string;
}

export interface ToolchainsProbeResult {
  readonly wasmtime: BinaryToolProbeResult;
  readonly bwrap: BinaryToolProbeResult;
  readonly rustc: BinaryToolProbeResult;
  readonly cargo: BinaryToolProbeResult;
}

export interface LlamaAudioSpeechProbeResult {
  readonly binaryRoutePresent: boolean;
  readonly audioTranscriptionsRoutePresent: boolean;
  readonly pocketTtsArchPresent: boolean;
  readonly inspectedFiles: readonly string[];
  readonly liveHttp: {
    readonly probed: boolean;
    readonly url: string | null;
    readonly httpStatus: number | null;
    readonly supported: boolean | null;
    readonly detail: string;
  };
}

export interface LlamaServerProbeResult {
  readonly found: boolean;
  readonly binaryPath: string | null;
  readonly version: string | null;
  readonly flags: {
    readonly ctxCheckpoints: boolean;
    readonly specType: boolean;
    readonly specTypes: readonly string[];
    readonly controlVector: boolean;
  };
  readonly audioSpeechProbe: LlamaAudioSpeechProbeResult;
  readonly error?: string;
}

export interface AndroidSdkProbeResult {
  readonly present: boolean;
  readonly sdkDir: string | null;
  readonly source: "ANDROID_HOME" | "ANDROID_SDK_ROOT" | "default_home" | "not_found";
  readonly adbPresent: boolean;
  readonly emulatorPresent: boolean;
  readonly cmdlineToolsPresent: boolean;
  readonly buildToolsPresent: boolean;
  readonly systemImagesPresent: boolean;
  readonly platforms: readonly string[];
}

export interface TcpPortProbeResult {
  readonly port: number;
  readonly reachable: boolean;
  readonly latencyMs: number;
  readonly reason: string;
}

export interface ProxmoxProbeResult {
  readonly host: string;
  readonly status: "online" | "offline" | "skipped";
  readonly apiPort: TcpPortProbeResult | null;
  readonly sshPort: TcpPortProbeResult | null;
}

export interface V8TestbedHealthReport {
  readonly schemaVersion: "v8-testbed-health.v1";
  readonly timestamp: string;
  readonly host: {
    readonly platform: NodeJS.Platform;
    readonly arch: string;
    readonly release: string;
    readonly nodeVersion: string;
    readonly opensslVersion: string;
  };
  readonly pqc: {
    readonly mlKem768: MlKem768ProbeResult;
    readonly tls13HybridLoopback: Tls13HybridLoopbackProbeResult;
  };
  readonly hardwareSecurity: HardwareSecurityProbeResult;
  readonly gpu: GpuProbeResult;
  readonly toolchains: ToolchainsProbeResult;
  readonly llamaServer: LlamaServerProbeResult;
  readonly androidSdk: AndroidSdkProbeResult;
  readonly proxmox: ProxmoxProbeResult;
  readonly readinessSummary: {
    readonly coreLocalPqcReady: boolean;
    readonly coreLocalToolchainsReady: boolean;
    readonly allGatesGreen: boolean;
    readonly gaps: readonly string[];
  };
}

export interface V8TestbedProbeOptions {
  readonly proxmoxHost?: string;
  readonly proxmoxApiPort?: number;
  readonly proxmoxSshPort?: number;
  readonly tcpTimeoutMs?: number;
  readonly skipProxmox?: boolean;
  readonly llamaBinaryPath?: string;
  readonly liveLlamaUrl?: string;
}

/** Replaces the current user's home directory prefix with `~` so output never leaks local usernames. */
export function redactHomePath(targetPath: string | null): string | null {
  if (!targetPath) return null;
  const home = homedir();
  if (!home) return targetPath;
  const normTarget = targetPath.replaceAll("\\", "/");
  let normHome = home.replaceAll("\\", "/");
  while (normHome.endsWith("/")) normHome = normHome.slice(0, -1);
  if (normTarget === normHome) return "~";
  if (normTarget.startsWith(`${normHome}/`)) {
    return `~${normTarget.slice(normHome.length)}`;
  }
  return targetPath;
}

/** Live FIPS 203 `ML-KEM-768` keygen + encapsulate + decapsulate round-trip via Node.js/OpenSSL. */
export function probeMlKem768(): MlKem768ProbeResult {
  const t0 = performance.now();
  try {
    const { publicKey, privateKey } = generateKeyPairSync("ml-kem-768");
    const { ciphertext, sharedKey } = encapsulate(publicKey);
    const decapsulated = decapsulate(privateKey, ciphertext);
    const roundTripMatch = Buffer.compare(sharedKey, decapsulated) === 0;
    const ok =
      ciphertext.length === ML_KEM_768_CIPHERTEXT_BYTES &&
      sharedKey.length === ML_KEM_768_SHARED_SECRET_BYTES &&
      roundTripMatch;
    return {
      ok,
      algorithm: "ml-kem-768",
      ciphertextBytes: ciphertext.length,
      sharedSecretBytes: sharedKey.length,
      roundTripMatch,
      durationMs: Number((performance.now() - t0).toFixed(2)),
    };
  } catch (err) {
    return {
      ok: false,
      algorithm: "ml-kem-768",
      ciphertextBytes: 0,
      sharedSecretBytes: 0,
      roundTripMatch: false,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Live loopback TLS 1.3 `X25519MLKEM768` hybrid post-quantum handshake over `127.0.0.1`. */
export async function probeTls13HybridLoopback(): Promise<Tls13HybridLoopbackProbeResult> {
  const t0 = performance.now();
  const { certPem, keyPem } = generateSelfSignedCertPem({
    commonName: "127.0.0.1",
    dnsNames: ["localhost"],
    ipAddresses: ["127.0.0.1"],
    days: 1,
  });

  const server = createTlsServer(
    {
      key: keyPem,
      cert: certPem,
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      ecdhCurve: "X25519MLKEM768",
    },
    (socket) => {
      socket.end();
    },
  );

  try {
    const port = await new Promise<number>((resolvePort, rejectPort) => {
      server.once("error", rejectPort);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (!addr || typeof addr === "string") {
          rejectPort(new Error("Loopback TLS server did not bind a TCP port"));
          return;
        }
        resolvePort(addr.port);
      });
    });

    const negotiated = await new Promise<{
      protocol: string | null;
      cipher: string | null;
      ephemeralType: string | null;
      ephemeralGroup: string | null;
    }>((resolveClient, rejectClient) => {
      const client = tlsConnect(
        {
          host: "127.0.0.1",
          port,
          minVersion: "TLSv1.3",
          maxVersion: "TLSv1.3",
          ecdhCurve: "X25519MLKEM768",
          ca: [certPem],
          servername: "localhost",
          checkServerIdentity: () => undefined,
        },
        () => {
          const cipherInfo = client.getCipher();
          const eph = client.getEphemeralKeyInfo() as
            | { type?: string; name?: string }
            | null
            | undefined;
          const result = {
            protocol: client.getProtocol(),
            cipher: cipherInfo?.name ?? null,
            ephemeralType: typeof eph?.type === "string" ? eph.type : null,
            ephemeralGroup: typeof eph?.name === "string" ? eph.name : null,
          };
          client.end();
          resolveClient(result);
        },
      );
      client.setTimeout(5_000, () => {
        client.destroy(new Error("TLS 1.3 loopback handshake timed out"));
      });
      client.once("error", rejectClient);
    });

    const ok =
      negotiated.protocol === "TLSv1.3" && negotiated.ephemeralGroup === "X25519MLKEM768";
    return {
      ok,
      protocol: negotiated.protocol,
      cipher: negotiated.cipher,
      ephemeralType: negotiated.ephemeralType,
      ephemeralGroup: negotiated.ephemeralGroup,
      durationMs: Number((performance.now() - t0).toFixed(2)),
    };
  } catch (err) {
    return {
      ok: false,
      protocol: null,
      cipher: null,
      ephemeralType: null,
      ephemeralGroup: null,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    });
  }
}

function findExecutableOnPath(
  name: string,
  extraDirs: readonly string[] = [],
  envPath: string = process.env["PATH"] ?? "",
): string | null {
  const exeName = process.platform === "win32" ? `${name}.exe` : name;
  const home = homedir();
  const homeExtras = home ? [join(home, ".local", "bin"), join(home, ".cargo", "bin")] : [];
  const searchDirs = [
    ...extraDirs.filter(Boolean),
    ...envPath.split(delimiter).filter(Boolean),
    ...homeExtras,
  ];
  const seen = new Set<string>();
  for (const dir of searchDirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const candidate = join(dir, exeName);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function inspectDeviceNode(devicePath: string): DeviceNodeStatus {
  if (!existsSync(devicePath)) {
    return { path: devicePath, exists: false, userReadWrite: false, accessError: "ENOENT" };
  }
  try {
    accessSync(devicePath, fsConstants.R_OK | fsConstants.W_OK);
    return { path: devicePath, exists: true, userReadWrite: true, accessError: null };
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err && typeof err.code === "string"
        ? err.code
        : err instanceof Error
          ? err.message
          : String(err);
    return { path: devicePath, exists: true, userReadWrite: false, accessError: code };
  }
}

/** Real filesystem + CLI inspection for local hardware TPM 2.0 and FIDO2 tokens. */
export async function probeHardwareSecurity(): Promise<HardwareSecurityProbeResult> {
  const tpm0 = inspectDeviceNode("/dev/tpm0");
  const tpmrm0 = inspectDeviceNode("/dev/tpmrm0");
  let versionMajor: string | null = null;
  let sysfsDevice: string | null = null;

  try {
    if (existsSync("/sys/class/tpm/tpm0/tpm_version_major")) {
      versionMajor = readFileSync("/sys/class/tpm/tpm0/tpm_version_major", "utf8").trim() || null;
    }
  } catch {
    versionMajor = null;
  }

  try {
    if (existsSync("/sys/class/tpm/tpm0")) {
      const link = readlinkSync("/sys/class/tpm/tpm0");
      const parts = link.split("/").filter(Boolean);
      const tpmIdx = parts.lastIndexOf("tpm");
      sysfsDevice = tpmIdx > 0 ? (parts[tpmIdx - 1] ?? null) : (parts.at(-1) ?? null);
    }
  } catch {
    sysfsDevice = null;
  }

  const tpm2GetCapInstalled = findExecutableOnPath("tpm2_getcap") !== null;
  const fido2Path = findExecutableOnPath("fido2-token");
  const fido2TokenDevices: string[] = [];

  if (fido2Path) {
    try {
      const { stdout } = await execFileAsync(fido2Path, ["-L"], { timeout: 3_000 });
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) fido2TokenDevices.push(trimmed);
      }
    } catch {
      // Leave empty when no FIDO2 device responds or access is denied.
    }
  }

  let hidrawCount = 0;
  const hidrawFidoCandidates: string[] = [];
  const fidoPattern = /\b(?:fido|u2f|yubikey|yubico|solokey|nitrokey|titan\s+security|feitian|onlykey)\b/i;
  try {
    if (existsSync("/sys/class/hidraw")) {
      const entries = readdirSync("/sys/class/hidraw").sort((a, b) => a.localeCompare(b));
      hidrawCount = entries.length;
      for (const entry of entries) {
        const ueventPath = join("/sys/class/hidraw", entry, "device", "uevent");
        if (!existsSync(ueventPath)) continue;
        try {
          const text = readFileSync(ueventPath, "utf8");
          const nameMatch = /^HID_NAME=(.+)$/m.exec(text);
          const hidName = nameMatch?.[1]?.trim() ?? "";
          if (hidName && fidoPattern.test(hidName)) {
            hidrawFidoCandidates.push(`${entry}: ${hidName}`);
          }
        } catch {
          // Ignore unreadable sysfs uevent files.
        }
      }
    }
  } catch {
    hidrawCount = 0;
  }

  return {
    tpm: {
      present: tpm0.exists || tpmrm0.exists || versionMajor !== null,
      versionMajor,
      sysfsDevice,
      tpm0,
      tpmrm0,
      tpm2GetCapInstalled,
    },
    fido2: {
      fido2TokenInstalled: fido2Path !== null,
      fido2TokenDevices,
      hidrawCount,
      hidrawFidoCandidates,
    },
  };
}

/** Live GPU & VRAM status via `nvidia-smi` (non-invasive, zero GPU allocation). */
export async function probeGpuVram(): Promise<GpuProbeResult> {
  const nvidiaSmi = findExecutableOnPath("nvidia-smi");
  if (!nvidiaSmi) {
    return {
      available: false,
      name: null,
      memoryUsedMiB: null,
      memoryTotalMiB: null,
      pstate: null,
      isIdleP8: false,
      utilizationGpuPct: null,
      temperatureC: null,
      computeApps: [],
      strayLlamaServerCount: 0,
      error: "nvidia-smi not found on PATH",
    };
  }

  try {
    const [{ stdout: gpuOut }, { stdout: appsOut }] = await Promise.all([
      execFileAsync(
        nvidiaSmi,
        [
          "--query-gpu=name,memory.used,memory.total,pstate,utilization.gpu,temperature.gpu",
          "--format=csv,noheader,nounits",
        ],
        { timeout: 5_000 },
      ),
      execFileAsync(
        nvidiaSmi,
        ["--query-compute-apps=pid,process_name,used_memory", "--format=csv,noheader,nounits"],
        { timeout: 5_000 },
      ).catch(() => ({ stdout: "" })),
    ]);

    const firstLine = gpuOut
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    if (!firstLine) {
      return {
        available: false,
        name: null,
        memoryUsedMiB: null,
        memoryTotalMiB: null,
        pstate: null,
        isIdleP8: false,
        utilizationGpuPct: null,
        temperatureC: null,
        computeApps: [],
        strayLlamaServerCount: 0,
        error: "nvidia-smi returned empty GPU query",
      };
    }

    const parts = firstLine.split(",").map((p) => p.trim());
    const name = parts[0] || null;
    const memoryUsedMiB = Number.isFinite(Number(parts[1])) ? Number(parts[1]) : null;
    const memoryTotalMiB = Number.isFinite(Number(parts[2])) ? Number(parts[2]) : null;
    const pstate = parts[3] || null;
    const utilizationGpuPct = Number.isFinite(Number(parts[4])) ? Number(parts[4]) : null;
    const temperatureC = Number.isFinite(Number(parts[5])) ? Number(parts[5]) : null;

    const computeApps: GpuComputeAppInfo[] = [];
    for (const rawLine of appsOut.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const cols = line.split(",").map((c) => c.trim());
      const pid = Number.parseInt(cols[0] ?? "", 10);
      const procName = cols[1] ?? "";
      const usedMem = Number(cols[2] ?? "0");
      if (Number.isInteger(pid) && procName) {
        computeApps.push({
          pid,
          processName: redactHomePath(procName) ?? procName,
          usedMemoryMiB: Number.isFinite(usedMem) ? usedMem : 0,
        });
      }
    }

    const strayLlamaServerCount = computeApps.filter((a) =>
      /llama-server/i.test(a.processName),
    ).length;

    return {
      available: true,
      name,
      memoryUsedMiB,
      memoryTotalMiB,
      pstate,
      isIdleP8: pstate === "P8",
      utilizationGpuPct,
      temperatureC,
      computeApps,
      strayLlamaServerCount,
    };
  } catch (err) {
    return {
      available: false,
      name: null,
      memoryUsedMiB: null,
      memoryTotalMiB: null,
      pstate: null,
      isIdleP8: false,
      utilizationGpuPct: null,
      temperatureC: null,
      computeApps: [],
      strayLlamaServerCount: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function probeBinaryTool(
  name: string,
  versionArgs: readonly string[] = ["--version"],
): Promise<BinaryToolProbeResult> {
  const fullPath = findExecutableOnPath(name);
  if (!fullPath) {
    return { name, installed: false, path: null, version: null };
  }
  try {
    const { stdout, stderr } = await execFileAsync(fullPath, [...versionArgs], { timeout: 5_000 });
    const combined = `${stdout}\n${stderr}`
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    return {
      name,
      installed: true,
      path: redactHomePath(fullPath),
      version: combined ?? null,
    };
  } catch (err) {
    return {
      name,
      installed: true,
      path: redactHomePath(fullPath),
      version: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Live version checks for `wasmtime`, `bwrap`, `rustc`, and `cargo`. */
export async function probeToolchains(): Promise<ToolchainsProbeResult> {
  const [wasmtime, bwrap, rustc, cargo] = await Promise.all([
    probeBinaryTool("wasmtime", ["--version"]),
    probeBinaryTool("bwrap", ["--version"]),
    probeBinaryTool("rustc", ["--version"]),
    probeBinaryTool("cargo", ["--version"]),
  ]);
  return { wasmtime, bwrap, rustc, cargo };
}

/** Parses `llama-server --help` text for v8 capability flags. */
export function parseLlamaServerHelpCapabilities(helpText: string): {
  ctxCheckpoints: boolean;
  specType: boolean;
  specTypes: string[];
  controlVector: boolean;
} {
  const ctxCheckpoints = /--ctx-checkpoints\b/.test(helpText);
  const controlVector = /--control-vector\b/.test(helpText);
  const specLineMatch = /--spec-type\s+([^\r\n]+)/.exec(helpText);
  const specType = Boolean(specLineMatch);
  const firstToken = specLineMatch?.[1]?.trim().split(/\s+/)[0] ?? "";
  const specTypes = firstToken
    ? firstToken
        .split(",")
        .map((s) => s.trim())
        .filter((s) => /^[a-z0-9-]+$/i.test(s))
    : [];

  return { ctxCheckpoints, specType, specTypes, controlVector };
}

function scanLlamaBinaryRouteMarkers(binaryPath: string): {
  binaryRoutePresent: boolean;
  audioTranscriptionsRoutePresent: boolean;
  pocketTtsArchPresent: boolean;
  inspectedFiles: string[];
} {
  const binDir = dirname(binaryPath);
  const candidateFiles = [
    binaryPath,
    join(binDir, "libllama-server-impl.so"),
    join(binDir, "libllama.so"),
  ];
  const inspectedFiles: string[] = [];
  let binaryRoutePresent = false;
  let audioTranscriptionsRoutePresent = false;
  let pocketTtsArchPresent = false;

  const speechMarker = Buffer.from("/v1/audio/speech", "ascii");
  const transcriptionsMarker = Buffer.from("/v1/audio/transcriptions", "ascii");
  const pocketTtsMarker = Buffer.from("pockettts", "ascii");

  for (const file of candidateFiles) {
    if (!existsSync(file)) continue;
    try {
      const buf = readFileSync(file);
      inspectedFiles.push(basename(file));
      if (buf.includes(speechMarker)) binaryRoutePresent = true;
      if (buf.includes(transcriptionsMarker)) audioTranscriptionsRoutePresent = true;
      if (buf.includes(pocketTtsMarker)) pocketTtsArchPresent = true;
    } catch {
      // Ignore unreadable sibling libs.
    }
  }

  return {
    binaryRoutePresent,
    audioTranscriptionsRoutePresent,
    pocketTtsArchPresent,
    inspectedFiles,
  };
}

/**
 * Probes local `llama-server` CLI flags and `/v1/audio/speech` route availability without
 * allocating GPU VRAM. Optionally sends a live loopback HTTP `POST /v1/audio/speech` when
 * `liveLlamaUrl` is supplied.
 */
export async function probeLlamaServer(options?: {
  explicitBinaryPath?: string;
  liveLlamaUrl?: string;
  timeoutMs?: number;
}): Promise<LlamaServerProbeResult> {
  const extraDirs = ["/usr/local/lib/ollama", "/usr/local/bin", "/usr/bin"];
  const binaryPath = findLlamaServerBinary(options?.explicitBinaryPath, extraDirs);

  if (!binaryPath) {
    return {
      found: false,
      binaryPath: null,
      version: null,
      flags: {
        ctxCheckpoints: false,
        specType: false,
        specTypes: [],
        controlVector: false,
      },
      audioSpeechProbe: {
        binaryRoutePresent: false,
        audioTranscriptionsRoutePresent: false,
        pocketTtsArchPresent: false,
        inspectedFiles: [],
        liveHttp: {
          probed: false,
          url: null,
          httpStatus: null,
          supported: null,
          detail: "llama-server binary not found",
        },
      },
      error: "llama-server binary not found on PATH or /usr/local/lib/ollama",
    };
  }

  let version: string | null = null;
  let helpText = "";
  let probeError: string | undefined;

  try {
    const [verRes, helpRes] = await Promise.all([
      execFileAsync(binaryPath, ["--version"], { timeout: 5_000, maxBuffer: 2 * 1024 * 1024 }),
      execFileAsync(binaryPath, ["--help"], { timeout: 5_000, maxBuffer: 4 * 1024 * 1024 }),
    ]);
    version =
      `${verRes.stdout}\n${verRes.stderr}`
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => /^version:/i.test(l) || l.length > 0) ?? null;
    helpText = `${helpRes.stdout}\n${helpRes.stderr}`;
  } catch (err) {
    probeError = err instanceof Error ? err.message : String(err);
  }

  const flags = parseLlamaServerHelpCapabilities(helpText);
  const routeScan = scanLlamaBinaryRouteMarkers(binaryPath);

  const rawLiveUrl = (options?.liveLlamaUrl ?? process.env["ASTRA_NAVI_LLAMA_URL"] ?? "").trim();
  let liveHttp: LlamaAudioSpeechProbeResult["liveHttp"] = {
    probed: false,
    url: null,
    httpStatus: null,
    supported: null,
    detail: routeScan.binaryRoutePresent
      ? "binary exposes /v1/audio/speech; pass --llama-url http://127.0.0.1:<port> for live HTTP probe"
      : "no running --llama-url supplied (zero-VRAM probe); binary route scan confirms /v1/audio/speech is not compiled into this llama-server build",
  };

  if (rawLiveUrl) {
    try {
      const parsed = new URL(rawLiveUrl);
      const isLoopback =
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "localhost" ||
        parsed.hostname === "::1" ||
        parsed.hostname === "[::1]";
      if (!isLoopback || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
        liveHttp = {
          probed: false,
          url: rawLiveUrl,
          httpStatus: null,
          supported: null,
          detail: "refused non-loopback --llama-url for safety",
        };
      } else {
        const endpoint = new URL("/v1/audio/speech", parsed.origin).toString();
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "probe", input: "test" }),
          signal: AbortSignal.timeout(options?.timeoutMs ?? DEFAULT_TCP_TIMEOUT_MS),
        });
        const supported = res.status !== 404 && res.status !== 405 && res.status !== 501;
        liveHttp = {
          probed: true,
          url: endpoint,
          httpStatus: res.status,
          supported,
          detail: supported
            ? `live POST /v1/audio/speech responded HTTP ${res.status}`
            : `live POST /v1/audio/speech returned HTTP ${res.status} (route unsupported)`,
        };
      }
    } catch (err) {
      liveHttp = {
        probed: true,
        url: rawLiveUrl,
        httpStatus: null,
        supported: false,
        detail: `live HTTP probe error: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  return {
    found: true,
    binaryPath: redactHomePath(binaryPath),
    version,
    flags,
    audioSpeechProbe: {
      ...routeScan,
      liveHttp,
    },
    ...(probeError ? { error: probeError } : {}),
  };
}

/** Real filesystem inventory of local Android SDK (`$ANDROID_HOME`, `$ANDROID_SDK_ROOT`, `~/Android/Sdk`). */
export function probeAndroidSdk(): AndroidSdkProbeResult {
  const candidates: readonly { dir: string; source: AndroidSdkProbeResult["source"] }[] = [
    ...(process.env["ANDROID_HOME"]?.trim()
      ? [{ dir: process.env["ANDROID_HOME"].trim(), source: "ANDROID_HOME" as const }]
      : []),
    ...(process.env["ANDROID_SDK_ROOT"]?.trim()
      ? [{ dir: process.env["ANDROID_SDK_ROOT"].trim(), source: "ANDROID_SDK_ROOT" as const }]
      : []),
    ...(homedir()
      ? [{ dir: join(homedir(), "Android", "Sdk"), source: "default_home" as const }]
      : []),
  ];

  const found = candidates.find((c) => existsSync(c.dir));
  if (!found) {
    return {
      present: false,
      sdkDir: null,
      source: "not_found",
      adbPresent: false,
      emulatorPresent: false,
      cmdlineToolsPresent: false,
      buildToolsPresent: false,
      systemImagesPresent: false,
      platforms: [],
    };
  }

  const exeSuffix = process.platform === "win32" ? ".exe" : "";
  const adbPresent = existsSync(join(found.dir, "platform-tools", `adb${exeSuffix}`));
  const emulatorPresent = existsSync(join(found.dir, "emulator", `emulator${exeSuffix}`));
  const cmdlineToolsPresent = existsSync(join(found.dir, "cmdline-tools"));
  const buildToolsPresent = existsSync(join(found.dir, "build-tools"));
  const systemImagesPresent = existsSync(join(found.dir, "system-images"));

  let platforms: string[] = [];
  const platformsDir = join(found.dir, "platforms");
  if (existsSync(platformsDir)) {
    try {
      platforms = readdirSync(platformsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort((a, b) => a.localeCompare(b));
    } catch {
      platforms = [];
    }
  }

  return {
    present: true,
    sdkDir: redactHomePath(found.dir),
    source: found.source,
    adbPresent,
    emulatorPresent,
    cmdlineToolsPresent,
    buildToolsPresent,
    systemImagesPresent,
    platforms,
  };
}

/** Bounded real TCP reachability probe (`node:net`). */
export function probeTcpEndpoint(
  host: string,
  port: number,
  timeoutMs: number = DEFAULT_TCP_TIMEOUT_MS,
): Promise<TcpPortProbeResult> {
  return new Promise((resolveProbe) => {
    const t0 = performance.now();
    let settled = false;
    const socket = netConnect({ host, port });

    const finish = (reachable: boolean, reason: string): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveProbe({
        port,
        reachable,
        latencyMs: Number((performance.now() - t0).toFixed(2)),
        reason,
      });
    };

    socket.setTimeout(timeoutMs, () => finish(false, "timeout"));
    socket.once("connect", () => finish(true, "connected"));
    socket.once("error", (err: NodeJS.ErrnoException) => {
      finish(false, err.code ?? err.message);
    });
  });
}

/** Candid Proxmox LAN reachability probe (never fabricates reachability when offline). */
export async function probeProxmox(options?: {
  host?: string;
  apiPort?: number;
  sshPort?: number;
  timeoutMs?: number;
  skip?: boolean;
}): Promise<ProxmoxProbeResult> {
  const host = options?.host ?? DEFAULT_PROXMOX_HOST;
  if (options?.skip) {
    return { host, status: "skipped", apiPort: null, sshPort: null };
  }
  const apiPortNum = options?.apiPort ?? DEFAULT_PROXMOX_API_PORT;
  const sshPortNum = options?.sshPort ?? DEFAULT_PROXMOX_SSH_PORT;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TCP_TIMEOUT_MS;

  const [apiPort, sshPort] = await Promise.all([
    probeTcpEndpoint(host, apiPortNum, timeoutMs),
    probeTcpEndpoint(host, sshPortNum, timeoutMs),
  ]);

  const status = apiPort.reachable || sshPort.reachable ? "online" : "offline";
  return { host, status, apiPort, sshPort };
}

/** Runs the full `G8.3` automated pre-flight v8 testbed health probe. */
export async function runV8TestbedProbe(
  options: V8TestbedProbeOptions = {},
): Promise<V8TestbedHealthReport> {
  const mlKem768 = probeMlKem768();
  const [tls13HybridLoopback, hardwareSecurity, gpu, toolchains, llamaServer, proxmox] =
    await Promise.all([
      probeTls13HybridLoopback(),
      probeHardwareSecurity(),
      probeGpuVram(),
      probeToolchains(),
      probeLlamaServer({
        explicitBinaryPath: options.llamaBinaryPath,
        liveLlamaUrl: options.liveLlamaUrl,
        timeoutMs: options.tcpTimeoutMs,
      }),
      probeProxmox({
        host: options.proxmoxHost,
        apiPort: options.proxmoxApiPort,
        sshPort: options.proxmoxSshPort,
        timeoutMs: options.tcpTimeoutMs,
        skip: options.skipProxmox,
      }),
    ]);
  const androidSdk = probeAndroidSdk();

  const gaps: string[] = [];
  if (!mlKem768.ok) {
    gaps.push(`ML-KEM-768 encap/decap failed (${mlKem768.error ?? "round-trip mismatch"})`);
  }
  if (!tls13HybridLoopback.ok) {
    gaps.push(
      `TLS 1.3 X25519MLKEM768 loopback failed (protocol=${tls13HybridLoopback.protocol}, group=${tls13HybridLoopback.ephemeralGroup})`,
    );
  }
  if (!hardwareSecurity.tpm.present) {
    gaps.push("Hardware TPM 2.0 device node not present");
  } else if (!hardwareSecurity.tpm.tpmrm0.userReadWrite) {
    gaps.push(
      `TPM 2.0 (${hardwareSecurity.tpm.sysfsDevice ?? "tpm0"}) present but /dev/tpmrm0 not user-accessible (${hardwareSecurity.tpm.tpmrm0.accessError ?? "permission denied"}; requires tss group or daemon helper)`,
    );
  }
  if (
    !hardwareSecurity.fido2.fido2TokenInstalled &&
    hardwareSecurity.fido2.hidrawFidoCandidates.length === 0
  ) {
    gaps.push("No FIDO2 CLI (fido2-token) installed and no FIDO2/U2F USB security key detected");
  }
  if (!gpu.available) {
    gaps.push(`GPU telemetry unavailable (${gpu.error ?? "no nvidia-smi"})`);
  } else if (gpu.strayLlamaServerCount > 0) {
    gaps.push(`GPU has ${gpu.strayLlamaServerCount} active llama-server process(es)`);
  }
  for (const tool of [toolchains.wasmtime, toolchains.bwrap, toolchains.rustc, toolchains.cargo]) {
    if (!tool.installed) gaps.push(`Missing toolchain binary: ${tool.name}`);
  }
  if (!llamaServer.found) {
    gaps.push("llama-server binary not found");
  } else {
    if (!llamaServer.flags.ctxCheckpoints) gaps.push("llama-server missing --ctx-checkpoints");
    if (!llamaServer.flags.specType) gaps.push("llama-server missing --spec-type");
    if (!llamaServer.flags.controlVector) gaps.push("llama-server missing --control-vector");
    if (
      !llamaServer.audioSpeechProbe.binaryRoutePresent &&
      llamaServer.audioSpeechProbe.liveHttp.supported !== true
    ) {
      gaps.push(
        "llama-server build lacks /v1/audio/speech route (required for v8.1 Talker graduation; /v1/audio/transcriptions is present)",
      );
    }
  }
  if (!androidSdk.present) {
    gaps.push("Android SDK not found");
  } else if (!androidSdk.buildToolsPresent) {
    gaps.push("Android SDK present (adb/emulator/platforms) but build-tools directory not installed");
  }
  if (proxmox.status === "offline") {
    gaps.push(
      `Proxmox testbed ${proxmox.host} is offline (api:${proxmox.apiPort?.reason ?? "down"}, ssh:${proxmox.sshPort?.reason ?? "down"})`,
    );
  }

  const coreLocalPqcReady = mlKem768.ok && tls13HybridLoopback.ok;
  const coreLocalToolchainsReady =
    toolchains.wasmtime.installed &&
    toolchains.bwrap.installed &&
    toolchains.rustc.installed &&
    toolchains.cargo.installed &&
    llamaServer.found;

  return {
    schemaVersion: "v8-testbed-health.v1",
    timestamp: new Date().toISOString(),
    host: {
      platform: platform(),
      arch: arch(),
      release: release(),
      nodeVersion: process.version,
      opensslVersion: process.versions.openssl ?? "unknown",
    },
    pqc: {
      mlKem768,
      tls13HybridLoopback,
    },
    hardwareSecurity,
    gpu,
    toolchains,
    llamaServer,
    androidSdk,
    proxmox,
    readinessSummary: {
      coreLocalPqcReady,
      coreLocalToolchainsReady,
      allGatesGreen: gaps.length === 0,
      gaps,
    },
  };
}

function formatHumanReport(report: V8TestbedHealthReport): string {
  const lines: string[] = [
    `Astra Navi v8 Testbed Pre-Flight Health Probe (${report.schemaVersion})`,
    `Host: ${report.host.platform}/${report.host.arch} (Node ${report.host.nodeVersion}, OpenSSL ${report.host.opensslVersion})`,
    `  [PQC] ML-KEM-768: ${report.pqc.mlKem768.ok ? "PASS" : "FAIL"} (ctLen=${report.pqc.mlKem768.ciphertextBytes}, ssLen=${report.pqc.mlKem768.sharedSecretBytes}, match=${report.pqc.mlKem768.roundTripMatch}, ${report.pqc.mlKem768.durationMs} ms)`,
    `  [PQC] TLS 1.3 Loopback: ${report.pqc.tls13HybridLoopback.ok ? "PASS" : "FAIL"} (protocol=${report.pqc.tls13HybridLoopback.protocol}, group=${report.pqc.tls13HybridLoopback.ephemeralGroup}, cipher=${report.pqc.tls13HybridLoopback.cipher}, ${report.pqc.tls13HybridLoopback.durationMs} ms)`,
    `  [HW]  TPM 2.0: present=${report.hardwareSecurity.tpm.present} (v${report.hardwareSecurity.tpm.versionMajor ?? "?"}, dev=${report.hardwareSecurity.tpm.sysfsDevice ?? "n/a"}, /dev/tpmrm0 rw=${report.hardwareSecurity.tpm.tpmrm0.userReadWrite}${report.hardwareSecurity.tpm.tpmrm0.accessError ? ` [${report.hardwareSecurity.tpm.tpmrm0.accessError}]` : ""})`,
    `  [HW]  FIDO2: cli=${report.hardwareSecurity.fido2.fido2TokenInstalled}, tokens=${report.hardwareSecurity.fido2.fido2TokenDevices.length}, hidraw=${report.hardwareSecurity.fido2.hidrawCount} (fidoCandidates=${report.hardwareSecurity.fido2.hidrawFidoCandidates.length})`,
    `  [GPU] ${report.gpu.available ? `${report.gpu.name} (${report.gpu.memoryUsedMiB}/${report.gpu.memoryTotalMiB} MiB, ${report.gpu.pstate}, ${report.gpu.utilizationGpuPct}% util, ${report.gpu.temperatureC}°C, strayLlama=${report.gpu.strayLlamaServerCount})` : `unavailable (${report.gpu.error ?? "n/a"})`}`,
    `  [BIN] wasmtime=${report.toolchains.wasmtime.version ?? "missing"} | bwrap=${report.toolchains.bwrap.version ?? "missing"} | rustc=${report.toolchains.rustc.version ?? "missing"} | cargo=${report.toolchains.cargo.version ?? "missing"}`,
    `  [LLM] llama-server=${report.llamaServer.found ? `${report.llamaServer.binaryPath} (${report.llamaServer.version ?? "unknown"})` : "missing"} | ctx-checkpoints=${report.llamaServer.flags.ctxCheckpoints} spec-type=${report.llamaServer.flags.specType} (${report.llamaServer.flags.specTypes.length} modes) control-vector=${report.llamaServer.flags.controlVector} /v1/audio/speech=${report.llamaServer.audioSpeechProbe.binaryRoutePresent} /v1/audio/transcriptions=${report.llamaServer.audioSpeechProbe.audioTranscriptionsRoutePresent}`,
    `  [SDK] Android SDK: present=${report.androidSdk.present} (${report.androidSdk.sdkDir ?? "n/a"}, adb=${report.androidSdk.adbPresent}, emulator=${report.androidSdk.emulatorPresent}, build-tools=${report.androidSdk.buildToolsPresent}, platforms=[${report.androidSdk.platforms.join(", ")}])`,
    `  [LAN] Proxmox (${report.proxmox.host}): ${report.proxmox.status}${report.proxmox.apiPort ? ` (8006:${report.proxmox.apiPort.reason} ${report.proxmox.apiPort.latencyMs}ms, 22:${report.proxmox.sshPort?.reason ?? "n/a"} ${report.proxmox.sshPort?.latencyMs ?? 0}ms)` : ""}`,
  ];
  if (report.readinessSummary.gaps.length > 0) {
    lines.push(`Gaps (${report.readinessSummary.gaps.length}):`);
    for (const gap of report.readinessSummary.gaps) {
      lines.push(`  - ${gap}`);
    }
  } else {
    lines.push("Gaps (0): All local and testbed gates green.");
  }
  return lines.join("\n");
}

function parseCliArgs(argv: readonly string[]): {
  asJson: boolean;
  strictAll: boolean;
  options: V8TestbedProbeOptions;
} {
  let asJson = false;
  let strictAll = false;
  let proxmoxHost: string | undefined;
  let proxmoxApiPort: number | undefined;
  let proxmoxSshPort: number | undefined;
  let tcpTimeoutMs: number | undefined;
  let skipProxmox = false;
  let llamaBinaryPath: string | undefined;
  let liveLlamaUrl: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      asJson = true;
    } else if (arg === "--strict-all") {
      strictAll = true;
    } else if (arg === "--skip-proxmox") {
      skipProxmox = true;
    } else if (arg === "--proxmox-host" && argv[i + 1]) {
      proxmoxHost = argv[++i];
    } else if (arg === "--proxmox-port" && argv[i + 1]) {
      const next = argv[++i] ?? "";
      const parsed = Number.parseInt(next, 10);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) proxmoxApiPort = parsed;
    } else if (arg === "--proxmox-ssh-port" && argv[i + 1]) {
      const next = argv[++i] ?? "";
      const parsed = Number.parseInt(next, 10);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) proxmoxSshPort = parsed;
    } else if (arg === "--timeout-ms" && argv[i + 1]) {
      const next = argv[++i] ?? "";
      const parsed = Number.parseInt(next, 10);
      if (Number.isInteger(parsed) && parsed >= 100 && parsed <= 30_000) tcpTimeoutMs = parsed;
    } else if (arg === "--llama-bin" && argv[i + 1]) {
      llamaBinaryPath = argv[++i];
    } else if (arg === "--llama-url" && argv[i + 1]) {
      liveLlamaUrl = argv[++i];
    }
  }

  return {
    asJson,
    strictAll,
    options: {
      ...(proxmoxHost ? { proxmoxHost } : {}),
      ...(proxmoxApiPort !== undefined ? { proxmoxApiPort } : {}),
      ...(proxmoxSshPort !== undefined ? { proxmoxSshPort } : {}),
      ...(tcpTimeoutMs !== undefined ? { tcpTimeoutMs } : {}),
      ...(skipProxmox ? { skipProxmox } : {}),
      ...(llamaBinaryPath ? { llamaBinaryPath } : {}),
      ...(liveLlamaUrl ? { liveLlamaUrl } : {}),
    },
  };
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const { asJson, strictAll, options } = parseCliArgs(process.argv.slice(2));
  const report = await runV8TestbedProbe(options);
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatHumanReport(report));
  }
  if (!report.readinessSummary.coreLocalPqcReady || (strictAll && !report.readinessSummary.allGatesGreen)) {
    process.exitCode = 1;
  }
}
