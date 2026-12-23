import { execFile, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect as netConnect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  certDerSha256,
  isPrivateLanOrTailscaleHost,
  MIN_VLLM_OMNI_TALKER_VRAM_MB,
  PAIR_MDNS_SERVICE_TYPE,
  PAIR_PEER_BACKEND_KINDS,
  PairMdnsDiscovery,
  PairMtlsClient,
  parseVerifiedPairCapabilities,
  startPairMtlsServer,
} from "../src/core/lanOffload.ts";
import {
  buildSafeLlamaRpcArgs,
  buildSshLoopbackForwardArgs,
  checkLlamaCppRpcBuildGate,
  isAllowedRpcTunnelRemoteHost,
  LlamaRpcTunnelManager,
  MIN_SAFE_LLAMA_CPP_RPC_BUILD,
  parseLlamaCppBuildNumber,
  parseStrictLoopbackRpcEndpoint,
  probeLlamaServerBuildNumber,
  validateLlamaRpcTunnelSpec,
  type LlamaRpcMtlsTunnelSpec,
  type LlamaRpcSshTunnelSpec,
} from "../src/core/llamaRpcTunnel.ts";
import {
  buildManagedLlamaServerArgs,
  checkOmniInferenceModelLicense,
  clearLlamaServerCapabilityCache,
  estimateAsymmetricKvMiB,
  estimateManagedLlamaResourceFootprint,
  ManagedLlamaServerBackend,
  parseLlamaServerHelpOutput,
  QWEN3_OMNI_AUT_ENCODER_SCRATCH_BYTES,
  resolveQwen3OmniThinkerLaunchPlan,
} from "../src/core/llamaServerBackend.ts";
import {
  evaluateQwen3OmniThinkerTierPolicy,
  GIB,
  MIB,
  ResourceGovernor,
} from "../src/core/resourceGovernor.ts";
import {
  buildThermalVramSnapshot,
  DEFAULT_THERMAL_VRAM_THRESHOLDS,
  parseNvidiaSmiTelemetryOutput,
  parseWindowsDxgiTelemetry,
  readLinuxDrmThermalVram,
  readLocalGpuThermalVram,
  ThermalVramArbiter,
  ThermalVramPolicyEvaluator,
} from "../src/core/thermalVramArbiter.ts";
import {
  ALL_OPENAI_SERVER_PRESET_IDS,
  ALL_OPENAI_SERVER_PRESETS,
  buildEnterprisePresetRequestHints,
  ENTERPRISE_OPENAI_SERVER_PRESETS,
  isEnterpriseOpenAiServerPreset,
  MIN_VLLM_OMNI_TALKER_VRAM_GB,
  OPENAI_SERVER_PRESETS,
} from "../src/shared/openaiPresets.ts";

const execFileAsync = promisify(execFile);
const ROOT = resolve(import.meta.dirname, "..");

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  clearLlamaServerCapabilityCache();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

async function makeTempDir(prefix = "astra-p6-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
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
  const certPath = join(dir, `${cn}.crt`);
  const keyPath = join(dir, `${cn}.key`);
  await execFileAsync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-days",
    "1",
    "-nodes",
    "-subj",
    `/CN=${cn}`,
  ]);
  const certPem = readFileSync(certPath, "utf8");
  const keyPem = readFileSync(keyPath, "utf8");
  const { stdout: derB64 } = await execFileAsync("openssl", [
    "x509",
    "-in",
    certPath,
    "-outform",
    "DER",
  ], { encoding: "buffer" } as never);
  const sha256 = certDerSha256(Buffer.isBuffer(derB64) ? derB64 : Buffer.from(derB64));
  return { certPem, keyPem, sha256 };
}

// ============================================================================
// 1. Strictly Tunneled Multi-GPU `llama-rpc` (CVE-2026-137567 Hardening)
// ============================================================================

describe("P6-1.1: Strictly Tunneled Multi-GPU llama-rpc (llamaRpcTunnel.ts)", () => {
  it("enforces hard loopback-only endpoints (127.0.0.1:<port> or [::1]:<port>) and rejects wildcards, LAN IPs, and hostnames", () => {
    expect(parseStrictLoopbackRpcEndpoint("127.0.0.1:50052")).toEqual({
      ok: true,
      endpoint: { host: "127.0.0.1", port: 50052, canonical: "127.0.0.1:50052" },
    });
    expect(parseStrictLoopbackRpcEndpoint("[::1]:50053")).toEqual({
      ok: true,
      endpoint: { host: "::1", port: 50053, canonical: "[::1]:50053" },
    });

    const forbidden = [
      "0.0.0.0:50052",
      "*:50052",
      "[::]:50052",
      ":::50052",
      "localhost:50052",
      "gpu-rig.local:50052",
      "gpu.tail1234.ts.net:50052",
      "192.168.1.25:50052",
      "10.0.0.8:50052",
      "100.64.1.9:50052",
      "8.8.8.8:50052",
      "127.0.0.2:50052",
      "[::ffff:127.0.0.1]:50052",
      "[fe80::1]:50052",
      "[fd7a:115c:a1e0::1]:50052",
      "127.0.0.1:0",
      "127.0.0.1:65536",
      "127.0.0.1:050052",
      "http://127.0.0.1:50052",
      "127.0.0.1:50052,192.168.1.20:50052",
      " 127.0.0.1:50052",
      "",
    ];
    for (const bad of forbidden) {
      const parsed = parseStrictLoopbackRpcEndpoint(bad);
      expect(parsed.ok, `Expected hard rejection for "${bad}"`).toBe(false);
    }
  });

  it("enforces minimum llama.cpp build >= b12658 (CVE-2026-137567) and fails closed on old or unparseable versions", async () => {
    expect(MIN_SAFE_LLAMA_CPP_RPC_BUILD).toBe(12658);
    expect(parseLlamaCppBuildNumber("version: 12658 (deadbeef)\nbuilt with cc 14.2")).toBe(12658);
    expect(parseLlamaCppBuildNumber("llama-server b12701")).toBe(12701);
    expect(parseLlamaCppBuildNumber("b12657")).toBe(12657);
    expect(parseLlamaCppBuildNumber("garbage without build")).toBeNull();
    expect(parseLlamaCppBuildNumber("")).toBeNull();

    expect(checkLlamaCppRpcBuildGate("version: 12658 (a1b2c3d4)").ok).toBe(true);
    expect(checkLlamaCppRpcBuildGate(12658).ok).toBe(true);
    expect(checkLlamaCppRpcBuildGate("b12657")).toMatchObject({
      ok: false,
      code: "LLAMA_CPP_BUILD_TOO_OLD",
    });
    expect(checkLlamaCppRpcBuildGate("unknown")).toMatchObject({
      ok: false,
      code: "LLAMA_CPP_BUILD_UNPARSEABLE",
    });
    // Cannot weaken floor below MIN_SAFE_LLAMA_CPP_RPC_BUILD!
    expect(checkLlamaCppRpcBuildGate(12000, 10000).ok).toBe(false);

    const probedOk = await probeLlamaServerBuildNumber("/fake/llama-server", {
      execFileImpl: async () => ({ stdout: "version: 12690 (abcdef12)\n", stderr: "" }),
    });
    expect(probedOk).toBe(12690);
    const probedFail = await probeLlamaServerBuildNumber("/fake/llama-server", {
      execFileImpl: async () => {
        throw new Error("ENOENT");
      },
    });
    expect(probedFail).toBeNull();
  });

  it("validates trust, private-LAN/Tailscale target IPs, mTLS cert pins, SSH loopback forwards, and buildSafeLlamaRpcArgs", () => {
    expect(isAllowedRpcTunnelRemoteHost("192.168.10.22")).toBe(true);
    expect(isAllowedRpcTunnelRemoteHost("10.0.1.5")).toBe(true);
    expect(isAllowedRpcTunnelRemoteHost("100.88.12.34")).toBe(true);
    expect(isAllowedRpcTunnelRemoteHost("fd7a:115c:a1e0::42")).toBe(true);
    expect(isAllowedRpcTunnelRemoteHost("127.0.0.1")).toBe(true);
    expect(isAllowedRpcTunnelRemoteHost("8.8.8.8")).toBe(false);
    expect(isAllowedRpcTunnelRemoteHost("169.254.169.254")).toBe(false);
    expect(isAllowedRpcTunnelRemoteHost("0.0.0.0")).toBe(false);
    expect(isAllowedRpcTunnelRemoteHost("fe80::1")).toBe(false);
    expect(isAllowedRpcTunnelRemoteHost("evil.example.com")).toBe(false);

    const fakePin = "a".repeat(64);
    const validMtls: LlamaRpcMtlsTunnelSpec = {
      mode: "mtls",
      fullMirrorTrusted: true,
      remoteHost: "192.168.10.22",
      remotePort: 50443,
      localEndpoint: "127.0.0.1:50052",
      expectedServerCertSha256: fakePin,
      clientCertPem: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----",
      clientKeyPem: "-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----",
    };
    const validSsh: LlamaRpcSshTunnelSpec = {
      mode: "ssh",
      fullMirrorTrusted: true,
      remoteHost: "100.88.12.34",
      localEndpoint: "127.0.0.1:50053",
      remoteLoopbackTarget: "127.0.0.1:50052",
      strictHostKeyChecking: true,
    };

    const okArgs = buildSafeLlamaRpcArgs({
      llamaCppBuild: "version: 12658 (beefcafe)",
      tunnels: [validMtls, validSsh],
    });
    expect(okArgs).toEqual({
      ok: true,
      args: ["--rpc", "127.0.0.1:50052,127.0.0.1:50053"],
      endpoints: ["127.0.0.1:50052", "127.0.0.1:50053"],
      buildNumber: 12658,
    });

    // Hardened SSH CLI args enforce BatchMode=yes, StrictHostKeyChecking=yes, GatewayPorts=no
    const sshArgs = buildSshLoopbackForwardArgs(validSsh);
    expect(sshArgs).toContain("StrictHostKeyChecking=yes");
    expect(sshArgs).toContain("GatewayPorts=no");
    expect(sshArgs).toContain("127.0.0.1:50053:127.0.0.1:50052");

    // Reject untrusted peer
    expect(
      buildSafeLlamaRpcArgs({
        llamaCppBuild: 12658,
        tunnels: [{ ...validMtls, fullMirrorTrusted: false }],
      }),
    ).toMatchObject({ ok: false, code: "UNTRUSTED_PEER", args: [] });

    // Reject missing/short cert pin
    expect(
      buildSafeLlamaRpcArgs({
        llamaCppBuild: 12658,
        tunnels: [{ ...validMtls, expectedServerCertSha256: "deadbeef" }],
      }),
    ).toMatchObject({ ok: false, code: "INVALID_CERT_PIN", args: [] });

    // Reject public remote target
    expect(
      buildSafeLlamaRpcArgs({
        llamaCppBuild: 12658,
        tunnels: [{ ...validMtls, remoteHost: "1.1.1.1" }],
      }),
    ).toMatchObject({ ok: false, code: "DISALLOWED_REMOTE_HOST", args: [] });

    // Reject StrictHostKeyChecking=false on SSH
    expect(
      validateLlamaRpcTunnelSpec({ ...validSsh, strictHostKeyChecking: false }),
    ).toMatchObject({ ok: false, code: "INSECURE_SSH_CONFIG" });

    // Reject under handsOff
    expect(
      buildSafeLlamaRpcArgs({
        llamaCppBuild: 12658,
        tunnels: [validMtls],
        handsOff: true,
      }),
    ).toMatchObject({ ok: false, code: "HANDS_OFF", args: [] });
  });

  it("proxies real loopback mTLS traffic with pre-transmit cert pinning and tears down in < 100 ms on killAll / onPrivacyBoundary", async () => {
    const dir = await makeTempDir("astra-p6-rpc-mtls-");
    const goodServerCert = await generateSelfSignedCert(dir, "rpc-good");
    const mitmServerCert = await generateSelfSignedCert(dir, "rpc-mitm");
    const clientCert = await generateSelfSignedCert(dir, "rpc-client");

    // Real mTLS echo server simulating a remote llama-rpc worker behind an mTLS gateway
    const remoteServer = createTlsServer(
      {
        cert: goodServerCert.certPem,
        key: goodServerCert.keyPem,
        requestCert: true,
        rejectUnauthorized: false,
      },
      (sock) => {
        sock.on("data", (chunk: Buffer | string) =>
          sock.write(Buffer.concat([Buffer.from("ACK:"), Buffer.from(chunk)])),
        );
      },
    );
    await new Promise<void>((r) => remoteServer.listen(0, "127.0.0.1", r));
    const remotePort = (remoteServer.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((r) => remoteServer.close(() => r())));

    // Rogue MITM server presenting wrong cert — must receive ZERO application bytes!
    let mitmReceivedBytes = 0;
    const mitmServer = createTlsServer(
      { cert: mitmServerCert.certPem, key: mitmServerCert.keyPem, requestCert: false },
      (sock) => {
        sock.on("data", (chunk: Buffer | string) => {
          mitmReceivedBytes += Buffer.byteLength(chunk);
        });
      },
    );
    await new Promise<void>((r) => mitmServer.listen(0, "127.0.0.1", r));
    const mitmPort = (mitmServer.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((r) => mitmServer.close(() => r())));

    const manager = new LlamaRpcTunnelManager();
    cleanups.push(async () => {
      await manager.killAll("test-cleanup");
    });

    // 1. Valid pinned mTLS tunnel forwards bytes cleanly over 127.0.0.1:<ephemeral>
    const goodTunnel = await manager.openMtlsTunnel({
      mode: "mtls",
      fullMirrorTrusted: true,
      remoteHost: "127.0.0.1",
      remotePort,
      expectedServerCertSha256: goodServerCert.sha256,
      clientCertPem: clientCert.certPem,
      clientKeyPem: clientCert.keyPem,
    });
    expect(goodTunnel.localEndpoint).toMatch(/^127\.0\.0\.1:\d+$/);

    const echoed = await new Promise<string>((resolveEcho, rejectEcho) => {
      const sock = netConnect(goodTunnel.port, "127.0.0.1", () => {
        sock.write("rpc-ping");
      });
      sock.once("data", (chunk) => {
        sock.destroy();
        resolveEcho(chunk.toString("utf8"));
      });
      sock.once("error", rejectEcho);
    });
    expect(echoed).toBe("ACK:rpc-ping");

    // 2. Mismatched cert pin destroys tunnel pre-transmit (0 bytes received by MITM server!)
    const mitmTunnel = await manager.openMtlsTunnel({
      mode: "mtls",
      fullMirrorTrusted: true,
      remoteHost: "127.0.0.1",
      remotePort: mitmPort,
      expectedServerCertSha256: goodServerCert.sha256,
      clientCertPem: clientCert.certPem,
      clientKeyPem: clientCert.keyPem,
    });
    await new Promise<void>((resolveClosed) => {
      const sock = netConnect(mitmTunnel.port, "127.0.0.1", () => {
        sock.write("TOP-SECRET-TENSOR-BYTES");
      });
      sock.once("close", () => resolveClosed());
      sock.once("error", () => resolveClosed());
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(mitmReceivedBytes).toBe(0);

    // 3. Also register an SSH tunnel teardown hook and keep a live TCP connection open
    let sshKilled = false;
    manager.registerSshTunnel({
      mode: "ssh",
      fullMirrorTrusted: true,
      remoteHost: "100.64.10.5",
      localEndpoint: "127.0.0.1:50155",
      remoteLoopbackTarget: "127.0.0.1:50052",
      strictHostKeyChecking: true,
      teardown: () => {
        sshKilled = true;
      },
    });
    const lingeringClient = netConnect(goodTunnel.port, "127.0.0.1");
    lingeringClient.on("error", () => undefined);
    await vi.waitFor(() => {
      expect(manager.activeTunnelCount()).toBe(3);
    });

    // 4. Instant kill-switch via onPrivacyBoundary("hands-off") completes promptly & refuses new allocations
    const killResult = await manager.onPrivacyBoundary("hands-off");
    expect(killResult.killedCount).toBe(3);
    const killBudgetMs = process.env["CI"] || process.platform === "win32" ? 400 : 100;
    expect(killResult.durationMs).toBeLessThan(killBudgetMs);
    expect(killResult.locked).toBe(true);
    expect(sshKilled).toBe(true);
    expect(manager.activeTunnelCount()).toBe(0);

    await expect(
      manager.openMtlsTunnel({
        mode: "mtls",
        fullMirrorTrusted: true,
        remoteHost: "127.0.0.1",
        remotePort,
        expectedServerCertSha256: goodServerCert.sha256,
        clientCertPem: clientCert.certPem,
        clientKeyPem: clientCert.keyPem,
      }),
    ).rejects.toThrow(/kill-switch|privacy boundary/i);

    expect(
      buildSafeLlamaRpcArgs({
        llamaCppBuild: 12658,
        tunnels: [
          {
            mode: "ssh",
            fullMirrorTrusted: true,
            remoteHost: "100.64.10.5",
            localEndpoint: "127.0.0.1:50155",
            remoteLoopbackTarget: "127.0.0.1:50052",
            strictHostKeyChecking: true,
          },
        ],
        manager,
      }),
    ).toMatchObject({ ok: false, code: "TUNNEL_MANAGER_LOCKED" });

    // Permanent revocation cannot be unlocked
    const revResult = await manager.onPrivacyBoundary("revoked");
    expect(revResult.revoked).toBe(true);
    expect(revResult.durationMs).toBeLessThan(100);
    expect(manager.releasePrivacyBoundary()).toBe(false);
    expect(manager.isRevoked()).toBe(true);
  });
});

// ============================================================================
// 2. Continuous NVML / DXGI / DRM Thermal & VRAM Arbiter + ResourceGovernor
// ============================================================================

describe("P6-1.2: Continuous NVML / DXGI / DRM Thermal & VRAM Arbiter", () => {
  it("parses Linux NVIDIA NVML (incl. fractional Blackwell temps), AMD/Intel Linux DRM sysfs (0 subprocesses), and Windows DXGI telemetry", async () => {
    // 1. NVML parser (matching live RTX PRO 4500 Blackwell output + [N/A] resilience)
    const nvReadings = parseNvidiaSmiTelemetryOutput(
      "40.86, 3544, 32623, 6, 40.98\n83, 22000, 24576, 98, [N/A]\n",
      1_000,
    );
    expect(nvReadings).toHaveLength(2);
    expect(nvReadings[0]).toMatchObject({
      source: "nvml",
      temperatureC: 40.86,
      vramUsedMiB: 3544,
      vramTotalMiB: 32623,
      gpuUtilizationPct: 6,
      powerDrawWatts: 40.98,
    });
    expect(nvReadings[1]).toMatchObject({
      source: "nvml",
      temperatureC: 83,
      powerDrawWatts: null,
    });

    // 2. Linux AMD/Intel DRM sysfs reader (`0` subprocesses!)
    const drmRoot = await makeTempDir("astra-p6-drm-");
    const cardDev = join(drmRoot, "card0", "device");
    const hwmon = join(cardDev, "hwmon", "hwmon1");
    await mkdir(hwmon, { recursive: true });
    await writeFile(join(cardDev, "mem_info_vram_total"), String(16 * GIB));
    await writeFile(join(cardDev, "mem_info_vram_used"), String(Math.round(14.8 * GIB)));
    await writeFile(join(cardDev, "gpu_busy_percent"), "87\n");
    await writeFile(join(cardDev, "product_name"), "AMD Radeon RX 9070 XT\n");
    await writeFile(join(hwmon, "temp1_input"), "82500\n"); // 82.5°C in millidegrees
    await writeFile(join(hwmon, "power1_average"), "245000000\n"); // 245 W in microwatts

    const drmReadings = await readLinuxDrmThermalVram({ drmRoot, now: () => 2_000 });
    expect(drmReadings).toHaveLength(1);
    expect(drmReadings[0]).toMatchObject({
      source: "linux-drm",
      name: "AMD Radeon RX 9070 XT",
      temperatureC: 82.5,
      vramTotalMiB: 16384,
      vramUtilizationPct: 92.5,
      gpuUtilizationPct: 87,
      powerDrawWatts: 245,
    });

    // 3. Windows DXGI / WMI telemetry adapter parity
    const dxgiReadings = parseWindowsDxgiTelemetry(
      JSON.stringify({
        adapters: [
          {
            name: "NVIDIA GeForce RTX 4090 (DXGI)",
            dedicatedUsageBytes: Math.round(23.1 * GIB),
            dedicatedLimitBytes: 24 * GIB,
            temperatureC: 86.4,
            utilizationPct: 96,
            powerDrawWatts: 380,
          },
        ],
      }),
      3_000,
    );
    expect(dxgiReadings).toHaveLength(1);
    expect(dxgiReadings[0]).toMatchObject({
      source: "windows-dxgi",
      name: "NVIDIA GeForce RTX 4090 (DXGI)",
      temperatureC: 86.4,
      vramTotalMiB: 24576,
      vramUtilizationPct: 96.25,
    });

    // Windows cross-OS dispatch falls back to DXGI provider when nvidia-smi is absent
    const winSnap = await readLocalGpuThermalVram({
      platform: "win32",
      nvidiaSmiCommand: null,
      windowsDxgiProvider: () => ({
        name: "Intel Arc B580 (DXGI)",
        vramUsedMiB: 10_240,
        vramTotalMiB: 12_288,
        temperatureC: 76,
      }),
      now: () => 4_000,
    });
    expect(winSnap.source).toBe("windows-dxgi");
    expect(winSnap.maxTemperatureC).toBe(76);
  });

  it("enforces hysteresis-debounced 5-state transitions (nominal -> warm -> throttle -> yield_stage -> emergency_pause) with >= 5C / >= 5% cooldown recovery margin (zero flapping)", () => {
    const evaluator = new ThermalVramPolicyEvaluator();
    expect(DEFAULT_THERMAL_VRAM_THRESHOLDS.tempHysteresisC).toBe(5);
    expect(DEFAULT_THERMAL_VRAM_THRESHOLDS.vramHysteresisPct).toBe(5);

    const evalPoint = (tempC: number, vramPct: number, ts: number) =>
      evaluator.evaluate(
        buildThermalVramSnapshot(
          [
            {
              gpuIndex: 0,
              name: "Test GPU",
              source: "nvml",
              temperatureC: tempC,
              vramUsedMiB: Math.round((vramPct / 100) * 32768),
              vramTotalMiB: 32768,
              vramUtilizationPct: vramPct,
              gpuUtilizationPct: 50,
              powerDrawWatts: 120,
              sampledAtMs: ts,
            },
          ],
          ts,
        ),
      );

    expect(evalPoint(55, 40, 1).state).toBe("nominal");
    expect(evalPoint(75, 40, 2)).toMatchObject({ state: "warm", changed: true, batchScale: 1.0 });
    // Cooling to 72°C is within 5°C hysteresis of 75°C (75 - 5 = 70°C) -> MUST NOT flap back to nominal!
    expect(evalPoint(72, 40, 3)).toMatchObject({ state: "warm", changed: false });
    // Escalate to throttle at 82°C
    expect(evalPoint(82, 50, 4)).toMatchObject({
      state: "throttle",
      changed: true,
      batchScale: 0.5,
      yieldAuxiliaryOnnxAndVision: true,
      yieldStageTo2d: false,
    });
    // Dip to 79°C (above 82 - 5 = 77°C) -> stays throttle (zero flapping!)
    expect(evalPoint(79, 50, 5)).toMatchObject({ state: "throttle", changed: false });
    // Escalate to yield_stage via VRAM >= 95%
    expect(evalPoint(74, 95.5, 6)).toMatchObject({
      state: "yield_stage",
      changed: true,
      yieldStageTo2d: true,
      pauseDreamingAndMissions: false,
    });
    // Drop VRAM to 92% (above 95 - 5 = 90%) -> stays yield_stage!
    expect(evalPoint(74, 92, 7)).toMatchObject({ state: "yield_stage", changed: false });
    // Escalate to emergency_pause via temp >= 90°C
    expect(evalPoint(90, 92, 8)).toMatchObject({
      state: "emergency_pause",
      changed: true,
      batchScale: 0,
      yieldStageTo2d: true,
      pauseDreamingAndMissions: true,
      yieldGpuInference: true,
    });
    // Cool to 86°C / 92% (above 90 - 5 = 85°C) -> stays emergency_pause!
    expect(evalPoint(86, 92, 9)).toMatchObject({ state: "emergency_pause", changed: false });
    // Cool to 84°C / 88% (below 85°C & 93%, clears emergency_pause & yield_stage 90% VRAM; 84°C > 81°C yield_stage cooldown -> steps down to yield_stage)
    expect(evalPoint(84, 88, 10).state).toBe("yield_stage");
    // Cool to 65°C / 70% -> clears all cooldown margins -> recovers cleanly to nominal!
    expect(evalPoint(65, 70, 11)).toMatchObject({
      state: "nominal",
      changed: true,
      batchScale: 1.0,
      yieldStageTo2d: false,
      pauseDreamingAndMissions: false,
    });
  });

  it("stays strictly lazy at construction/boot (0 timers) and wires into ResourceGovernor stage yield, ONNX eviction, and emergency pause", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const arbiter = new ThermalVramArbiter({
      pollIntervalMs: 200,
      customProvider: () =>
        buildThermalVramSnapshot([
          {
            gpuIndex: 0,
            name: "Synthetic GPU",
            source: "custom",
            temperatureC: 50,
            vramUsedMiB: 4096,
            vramTotalMiB: 32768,
            vramUtilizationPct: 12.5,
            gpuUtilizationPct: 10,
            powerDrawWatts: 30,
            sampledAtMs: Date.now(),
          },
        ]),
    });
    expect(arbiter.isRunning()).toBe(false);
    expect(setIntervalSpy).not.toHaveBeenCalled();

    // Explicit start() creates a single unref'd timer; stop() clears it immediately
    arbiter.start();
    expect(arbiter.isRunning()).toBe(true);
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    arbiter.stop();
    expect(arbiter.isRunning()).toBe(false);
    setIntervalSpy.mockRestore();

    // Wire snapshots into ResourceGovernor
    const stageEvents: string[] = [];
    const emergencyEvents: string[] = [];
    let visionEvicted = false;
    let onnxDisposed = false;

    const gov = new ResourceGovernor({
      hardwareProfile: {
        gpuName: "RTX 32GB",
        totalVramBytes: 32 * GIB,
        freeVramBytes: 24 * GIB,
        systemRamBytes: 64 * GIB,
        cpuThreads: 16,
        activeGameOrRender: false,
      },
      onStageYield: (req) => {
        stageEvents.push(`yield:${req.mode}`);
        return { yielded: true, mode: req.mode, freedVramBytes: GIB };
      },
      onStageRestore: () => {
        stageEvents.push("restore");
      },
      onThermalEmergencyPause: (dir) => {
        emergencyEvents.push(dir.state);
      },
    });
    cleanups.push(() => gov.dispose());

    gov.registerSlot({
      id: "vision",
      kind: "vision",
      label: "Aux Vision",
      vramBytes: 2 * GIB,
      ramBytes: 512 * MIB,
      priority: 60,
      evictable: true,
      onEvict: () => {
        visionEvicted = true;
      },
    });
    gov.onnxPool.register({
      id: "sight:aux",
      label: "Aux ONNX",
      executionProvider: "cuda",
      estimatedRamBytes: 256 * MIB,
      estimatedVramBytes: 512 * MIB,
      dispose: () => {
        onnxDisposed = true;
      },
    });

    expect(gov.getThermalVramState().state).toBe("nominal");

    // 1. Throttle (83°C) -> evicts auxiliary ONNX & vision slot without touching stage yet
    const throttleDir = await gov.applyThermalVramSnapshot(
      buildThermalVramSnapshot([
        {
          gpuIndex: 0,
          name: "RTX 32GB",
          source: "nvml",
          temperatureC: 83,
          vramUsedMiB: 20000,
          vramTotalMiB: 32768,
          vramUtilizationPct: 61,
          gpuUtilizationPct: 90,
          powerDrawWatts: 280,
          sampledAtMs: 100,
        },
      ]),
    );
    expect(throttleDir.state).toBe("throttle");
    expect(visionEvicted).toBe(true);
    expect(onnxDisposed).toBe(true);
    expect(stageEvents).toEqual([]);

    // 2. Yield stage (87°C) -> drops 3D Stage to 2D portrait
    const yieldDir = await gov.applyThermalVramSnapshot(
      buildThermalVramSnapshot([
        {
          gpuIndex: 0,
          name: "RTX 32GB",
          source: "nvml",
          temperatureC: 87,
          vramUsedMiB: 31200,
          vramTotalMiB: 32768,
          vramUtilizationPct: 95.2,
          gpuUtilizationPct: 99,
          powerDrawWatts: 310,
          sampledAtMs: 200,
        },
      ]),
    );
    expect(yieldDir.state).toBe("yield_stage");
    expect(stageEvents).toEqual(["yield:2d-fallback"]);

    // 3. Emergency pause (91°C) -> triggers emergency callback
    const emergDir = await gov.applyThermalVramSnapshot(
      buildThermalVramSnapshot([
        {
          gpuIndex: 0,
          name: "RTX 32GB",
          source: "nvml",
          temperatureC: 91,
          vramUsedMiB: 32200,
          vramTotalMiB: 32768,
          vramUtilizationPct: 98.3,
          gpuUtilizationPct: 100,
          powerDrawWatts: 330,
          sampledAtMs: 300,
        },
      ]),
    );
    expect(emergDir.state).toBe("emergency_pause");
    expect(emergencyEvents).toEqual(["emergency_pause"]);
    expect(gov.getSnapshot().thermalVramState).toBe("emergency_pause");

    // 4. Cool down cleanly (60°C, 40% VRAM) -> restores 3D stage
    const coolDir = await gov.applyThermalVramSnapshot(
      buildThermalVramSnapshot([
        {
          gpuIndex: 0,
          name: "RTX 32GB",
          source: "nvml",
          temperatureC: 60,
          vramUsedMiB: 13107,
          vramTotalMiB: 32768,
          vramUtilizationPct: 40,
          gpuUtilizationPct: 20,
          powerDrawWatts: 65,
          sampledAtMs: 400,
        },
      ]),
    );
    expect(coolDir.state).toBe("nominal");
    expect(stageEvents).toEqual(["yield:2d-fallback", "restore"]);
  });
});

// ============================================================================
// 3. Asymmetric KV (64k–128k), Qwen3-Omni-30B-A3B-Thinker, & --rpc Backend Wiring
// ============================================================================

describe("P6-1.3: Asymmetric KV, Qwen3-Omni-30B-A3B-Thinker Profile, & Tunneled --rpc Backend", () => {
  it("probes -ctk/-ctv/-fa for 64k–128k asymmetric KV (-ctk q8_0 -ctv q4_0 -fa on), falls back safely when absent, and reports MiB savings", () => {
    const modernHelp = `
      -c, --ctx-size N
      -fa, --flash-attn [on|off|auto]
      -ctk, --cache-type-k TYPE
      -ctv, --cache-type-v TYPE
      --cache-ram N
      --rpc SERVERS
      --host HOST
    `;
    const legacyHelp = `
      -c, --ctx-size N
      --cache-ram N
      --host HOST
    `;

    const modernCaps = parseLlamaServerHelpOutput(modernHelp, "/bin/llama-server", 1);
    expect(modernCaps.supportsAsymmetricKv).toBe(true);
    expect(modernCaps.supportsRpc).toBe(true);

    const legacyCaps = parseLlamaServerHelpOutput(legacyHelp, "/bin/llama-server-old", 1);
    expect(legacyCaps.supportsAsymmetricKv).toBe(false);
    expect(legacyCaps.supportsRpc).toBe(false);

    // 64k mission auto-enables asymmetric KV when probed supported
    const built64k = buildManagedLlamaServerArgs({
      config: {
        enabled: true,
        modelPath: "/models/Qwen3.5-9B-Q4_K_M.gguf",
        modelId: "qwen3.5-9b",
        contextSize: 65_536,
      },
      port: 18100,
      apiKey: "tok",
      capabilities: modernCaps,
    });
    expect(built64k.asymmetricKvActive).toBe(true);
    expect(built64k.kvKeyPrecision).toBe("q8_0");
    expect(built64k.kvValuePrecision).toBe("q4_0");
    expect(built64k.args[built64k.args.indexOf("-ctk") + 1]).toBe("q8_0");
    expect(built64k.args[built64k.args.indexOf("-ctv") + 1]).toBe("q4_0");
    expect(built64k.args[built64k.args.indexOf("-fa") + 1]).toBe("on");

    // 128k mission on legacy binary lacking -ctk/-ctv/-fa falls back safely without crashing flags
    const builtLegacy = buildManagedLlamaServerArgs({
      config: {
        enabled: true,
        modelPath: "/models/Qwen3.5-9B-Q4_K_M.gguf",
        modelId: "qwen3.5-9b",
        contextSize: 131_072,
      },
      port: 18101,
      apiKey: "tok",
      capabilities: legacyCaps,
    });
    expect(builtLegacy.asymmetricKvActive).toBe(false);
    expect(builtLegacy.kvKeyPrecision).toBe("f16");
    expect(builtLegacy.kvValuePrecision).toBe("f16");
    expect(builtLegacy.args).not.toContain("-ctk");
    expect(builtLegacy.args).not.toContain("-ctv");
    expect(builtLegacy.args).not.toContain("-fa");

    // estimateAsymmetricKvMiB shows measurable VRAM savings vs uniform q8_0
    const est64k = estimateAsymmetricKvMiB({
      contextSize: 65_536,
      modelId: "Qwen3-Omni-30B-A3B-Thinker",
    });
    const est128k = estimateAsymmetricKvMiB({
      contextSize: 131_072,
      modelId: "Qwen3-Omni-30B-A3B-Thinker",
    });
    expect(est64k.asymmetricQ8K_Q4VMiB).toBeLessThan(est64k.uniformQ8MiB);
    expect(est64k.savedMiB).toBeGreaterThan(500);
    expect(est64k.savingsPct).toBeGreaterThan(20);
    expect(est128k.savedMiB).toBeGreaterThan(est64k.savedMiB);
  });

  it("enforces Qwen3-Omni-30B-A3B-Thinker tier policy (<=16 GB refused, 24 GB >=32 GB RAM + --n-cpu-moe 6..8, 32 GB full GPU decoupled TTS), license guardrails, and resource slot accounting", () => {
    // 1. Hard-block Qwen2.5-Omni-3B (non-commercial) & Gemma 3n (non-Apache-2.0)
    expect(checkOmniInferenceModelLicense("Qwen2.5-Omni-3B-Q4_K_M.gguf")).toMatchObject({
      allowed: false,
      blockedModelId: "qwen2.5-omni-3b",
      category: "non-commercial",
    });
    expect(checkOmniInferenceModelLicense("gemma-3n-e4b-it.gguf")).toMatchObject({
      allowed: false,
      blockedModelId: "gemma-3n",
      category: "non-apache-2.0",
    });
    expect(checkOmniInferenceModelLicense("Qwen3-Omni-30B-A3B-Thinker-Q4_K_M.gguf").allowed).toBe(
      true,
    );

    // 2. Opt-in gate & Talker hard refusal locally
    expect(
      resolveQwen3OmniThinkerLaunchPlan({
        totalVramBytes: 32 * GIB,
        hostRamBytes: 64 * GIB,
        userOptIn: false,
      }),
    ).toMatchObject({ allowed: false, code: "OPT_IN_REQUIRED", talkerEnabled: false });

    expect(
      resolveQwen3OmniThinkerLaunchPlan({
        totalVramBytes: 32 * GIB,
        hostRamBytes: 64 * GIB,
        userOptIn: true,
        enableTalker: true,
      }),
    ).toMatchObject({ allowed: false, code: "TALKER_DISABLED_LOCALLY", talkerEnabled: false });

    // 3. <= 16 GB VRAM: REFUSED locally, recommends Gemma 4 E4B or BYO pinned-mTLS LAN vLLM-Omni
    const plan16 = resolveQwen3OmniThinkerLaunchPlan({
      totalVramBytes: 16 * GIB,
      hostRamBytes: 32 * GIB,
      userOptIn: true,
    });
    expect(plan16).toMatchObject({
      allowed: false,
      code: "INSUFFICIENT_VRAM",
      recommendedAlternatives: ["gemma-4-e4b-omni", "vllm-omni"],
    });
    expect(plan16.reason).toMatch(/Gemma 4 E4B/i);
    expect(plan16.reason).toMatch(/vLLM-Omni/i);

    // 4. 24 GB VRAM with < 32 GB host RAM -> REFUSED
    const plan24LowRam = resolveQwen3OmniThinkerLaunchPlan({
      totalVramBytes: 24 * GIB,
      hostRamBytes: 16 * GIB,
      userOptIn: true,
    });
    expect(plan24LowRam).toMatchObject({ allowed: false, code: "INSUFFICIENT_HOST_RAM" });

    // 5. 24 GB VRAM with >= 32 GB host RAM -> --n-cpu-moe 6..8, 0-VRAM CPU TTS, ~21.5 GiB peak VRAM, Talker disabled
    const plan24 = resolveQwen3OmniThinkerLaunchPlan({
      totalVramBytes: 24 * GIB,
      hostRamBytes: 32 * GIB,
      userOptIn: true,
      wantGpuTts: true, // forced to 0-VRAM CPU TTS on 24 GB!
    });
    expect(plan24.allowed).toBe(true);
    if (!plan24.allowed) throw new Error("Expected 24 GB plan to succeed");
    expect(plan24.nCpuMoe).toBeGreaterThanOrEqual(6);
    expect(plan24.nCpuMoe).toBeLessThanOrEqual(8);
    expect(plan24.ttsMode).toBe("cpu-0-vram");
    expect(plan24.talkerEnabled).toBe(false);
    expect(plan24.estimatedPeakVramGb).toBeGreaterThan(20.0);
    expect(plan24.estimatedPeakVramGb).toBeLessThan(23.0);
    expect(plan24.footprint.breakdown.audioEncoderScratchBytes).toBe(
      QWEN3_OMNI_AUT_ENCODER_SCRATCH_BYTES,
    );
    expect(plan24.footprint.breakdown.moeCpuSpillBytes).toBeGreaterThan(2 * GIB);
    expect(plan24.footprint.breakdown.cacheRamBytes).toBe(2048 * MIB);

    // 6. 32 GB VRAM -> full GPU (--n-cpu-moe 0) + optional Qwen3-TTS-0.6B decoupled TTS, Talker disabled!
    const plan32 = resolveQwen3OmniThinkerLaunchPlan({
      totalVramBytes: 32 * GIB,
      hostRamBytes: 64 * GIB,
      userOptIn: true,
      wantGpuTts: true,
    });
    expect(plan32.allowed).toBe(true);
    if (!plan32.allowed) throw new Error("Expected 32 GB plan to succeed");
    expect(plan32.nCpuMoe).toBe(0);
    expect(plan32.ttsMode).toBe("qwen3-tts-0.6b-gpu");
    expect(plan32.talkerEnabled).toBe(false);
    expect(plan32.footprint.breakdown.moeCpuSpillBytes).toBe(0);
    expect(plan32.footprint.breakdown.audioEncoderScratchBytes).toBe(
      QWEN3_OMNI_AUT_ENCODER_SCRATCH_BYTES,
    );

    // ResourceGovernor tier helper parity
    const gov32 = new ResourceGovernor({
      hardwareProfile: {
        gpuName: "RTX PRO 4500",
        totalVramBytes: 32 * GIB,
        freeVramBytes: 29 * GIB,
        systemRamBytes: 64 * GIB,
        cpuThreads: 16,
        activeGameOrRender: false,
      },
    });
    expect(gov32.evaluateQwen3OmniThinkerPolicy({ wantGpuTts: true })).toMatchObject({
      allowed: true,
      tier: "32gb",
      recommendedNCpuMoe: 0,
      talkerAllowed: false,
      ttsPolicy: "optional-qwen3-tts-0.6b-decoupled",
    });
    expect(
      evaluateQwen3OmniThinkerTierPolicy({
        totalVramBytes: 16 * GIB,
        systemRamBytes: 32 * GIB,
      }),
    ).toMatchObject({ allowed: false, code: "INSUFFICIENT_VRAM" });
  });

  it("wires tunneled --rpc into ManagedLlamaServerBackend, accounts Qwen3-Omni footprint in ResourceGovernor, and kills RPC tunnels on stop() & onPrivacyBoundary()", async () => {
    const dir = await makeTempDir("astra-p6-backend-rpc-");
    const modelPath = join(dir, "Qwen3-Omni-30B-A3B-Thinker-Q4_K_M.gguf");
    const mmprojPath = join(dir, "Qwen3-Omni-30B-A3B-Thinker-mmproj-F16.gguf");
    const fakeBin = join(dir, "llama-server");
    await writeFile(modelPath, "gguf-stub");
    await writeFile(mmprojPath, "mmproj-stub");
    await writeFile(fakeBin, "#!/bin/sh\n");

    // Mock loopback health endpoint
    const healthSrv = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"status":"ok"}');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => healthSrv.listen(0, "127.0.0.1", r));
    const healthPort = (healthSrv.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((r) => healthSrv.close(() => r())));

    const rpcManager = new LlamaRpcTunnelManager();
    let sshTornDown = false;
    rpcManager.registerSshTunnel({
      mode: "ssh",
      fullMirrorTrusted: true,
      remoteHost: "192.168.50.10",
      localEndpoint: "127.0.0.1:50052",
      remoteLoopbackTarget: "127.0.0.1:50052",
      strictHostKeyChecking: true,
      teardown: () => {
        sshTornDown = true;
      },
    });

    const gov = new ResourceGovernor({
      hardwareProfile: {
        gpuName: "RTX PRO 4500",
        totalVramBytes: 32 * GIB,
        freeVramBytes: 30 * GIB,
        systemRamBytes: 64 * GIB,
        cpuThreads: 16,
        activeGameOrRender: false,
      },
    });
    cleanups.push(() => gov.dispose());

    const spawnedArgs: string[][] = [];
    let currentBuild = 12658;
    let currentHandsOff = false;

    const backend = new ManagedLlamaServerBackend({
      config: () => ({
        enabled: true,
        binaryPath: fakeBin,
        modelPath,
        modelId: "Qwen3-Omni-30B-A3B-Thinker",
        mmprojPath,
        contextSize: 65_536,
        port: healthPort,
        handsOff: currentHandsOff,
        rpcTunnels: [
          {
            mode: "ssh",
            fullMirrorTrusted: true,
            remoteHost: "192.168.50.10",
            localEndpoint: "127.0.0.1:50052",
            remoteLoopbackTarget: "127.0.0.1:50052",
            strictHostKeyChecking: true,
          },
        ],
      }),
      resourceGovernor: gov,
      rpcTunnelManager: rpcManager,
      probeCapabilities: async (bin) =>
        parseLlamaServerHelpOutput(
          "-c, --ctx-size N\n-fa, --flash-attn\n-ctk TYPE\n-ctv TYPE\n--cache-ram N\n--rpc SERVERS\n--mmproj FILE\n--audio-min-tokens N\n",
          bin,
          1,
        ),
      probeBuildNumber: async () => currentBuild,
      spawnImpl: (_cmd, args) => {
        spawnedArgs.push([...args]);
        return new FakeLlamaChild() as unknown as ChildProcess;
      },
    });
    cleanups.push(() => backend.dispose());

    // 1. Fails closed when build < b12658
    currentBuild = 12657;
    await expect(backend.ensureStarted()).rejects.toThrow(/b12658|CVE-2026-137567/i);

    // 2. Fails closed when handsOff === true
    currentBuild = 12658;
    currentHandsOff = true;
    await expect(backend.ensureStarted()).rejects.toThrow(/Hands-Off/i);

    // 3. Succeeds when >= b12658, trusted loopback SSH tunnel, and handsOff === false
    currentHandsOff = false;
    await backend.ensureStarted();
    expect(spawnedArgs).toHaveLength(1);
    const args = spawnedArgs[0] ?? [];
    expect(args[args.indexOf("--rpc") + 1]).toBe("127.0.0.1:50052");
    expect(args[args.indexOf("-ctk") + 1]).toBe("q8_0");
    expect(args[args.indexOf("-ctv") + 1]).toBe("q4_0");
    expect(args[args.indexOf("-fa") + 1]).toBe("on");
    expect(backend.status().asymmetricKvActive).toBe(true);
    expect(backend.status().rpcEndpoints).toEqual(["127.0.0.1:50052"]);

    // Verify ResourceGovernor slot accurately registered AuT scratch + KV + cache-ram
    const llmSlot = gov.getSnapshot().slots.find((s) => s.id === "llm");
    expect(llmSlot).toBeDefined();
    expect(llmSlot?.label).toContain("Qwen3-Omni-30B-A3B-Thinker");
    const expectedFp = estimateManagedLlamaResourceFootprint({
      modelPath,
      mmprojPath,
      modelId: "Qwen3-Omni-30B-A3B-Thinker",
      gpuLayers: "99",
      contextSize: 65_536,
      kvKeyPrecision: "q8_0",
      kvValuePrecision: "q4_0",
      parallelSlots: 2,
      kvUnified: false,
      mtpEnabled: false,
      cpuMoeLayers: null,
      cacheRamMb: 4096,
      audioInputActive: true,
    });
    expect(llmSlot?.vramBytes).toBe(expectedFp.vramBytes);
    expect(expectedFp.breakdown.audioEncoderScratchBytes).toBe(QWEN3_OMNI_AUT_ENCODER_SCRATCH_BYTES);

    // 4. onPrivacyBoundary("hands-off") tears down RPC tunnels immediately (< 100ms) and stops server
    await backend.onPrivacyBoundary("hands-off");
    expect(sshTornDown).toBe(true);
    expect(rpcManager.activeTunnelCount()).toBe(0);
    expect(rpcManager.isLocked()).toBe(true);
    expect(backend.status().running).toBe(false);

    // 5. Raw unauthenticated rpcEndpoints without rpcTunnels are rejected fail-closed
    expect(() =>
      buildManagedLlamaServerArgs({
        config: {
          enabled: true,
          modelPath,
          rpcEndpoints: ["127.0.0.1:50052"],
        },
        port: 18109,
        apiKey: "tok",
        llamaCppBuild: 12658,
      }),
    ).toThrow(/authenticated rpcTunnels/i);

    // 6. License-blocked model (Qwen2.5-Omni-3B / Gemma 3n) hard-refused in buildManagedLlamaServerArgs
    expect(() =>
      buildManagedLlamaServerArgs({
        config: {
          enabled: true,
          modelPath: "/models/Qwen2.5-Omni-3B-Q4_K_M.gguf",
        },
        port: 18110,
        apiKey: "tok",
      }),
    ).toThrow(/Qwen2\.5-Omni-3B|non-commercial/i);
  });
});

// ============================================================================
// 4. BYO Enterprise Pinned-mTLS LAN `vLLM-Omni` Preset & Capability Probe
// ============================================================================

describe("P6-1.4: BYO Enterprise Pinned-mTLS LAN vLLM-Omni (openaiPresets.ts + lanOffload.ts)", () => {
  it("keeps src/shared/openaiPresets.ts pure browser-safe and exposes vllm-omni enterprise metadata & gated hints", () => {
    const src = readFileSync(join(ROOT, "src", "shared", "openaiPresets.ts"), "utf8");
    expect(src).not.toMatch(/from\s+["']node:/);
    expect(src).not.toMatch(/from\s+["']electron["']/);
    expect(src).not.toMatch(/require\s*\(/);

    expect(MIN_VLLM_OMNI_TALKER_VRAM_GB).toBe(48);
    expect(ALL_OPENAI_SERVER_PRESET_IDS).toContain("vllm-omni");
    expect(isEnterpriseOpenAiServerPreset("vllm-omni")).toBe(true);
    expect(OPENAI_SERVER_PRESETS["vllm-omni"].defaultUrl).toContain("https://");
    expect(ENTERPRISE_OPENAI_SERVER_PRESETS["vllm-omni"]).toMatchObject({
      id: "vllm-omni",
      enterprise: true,
      requiresPinnedMtlsOnLan: true,
      features: {
        supportsThinkerAudioIn: true,
        supportsTalkerAudioOut: true,
        minTalkerVramGb: 48,
      },
    });
    expect(ALL_OPENAI_SERVER_PRESETS["vllm-omni"].requiresPinnedMtlsOnLan).toBe(true);

    // Hints gate Talker audio output strictly on >= 48 GB AND handsOff !== true
    expect(
      buildEnterprisePresetRequestHints("vllm-omni", {
        remoteVramGb: 32,
        requestTalkerAudioOut: true,
      }),
    ).toMatchObject({ modalities: ["text"] });
    expect(
      buildEnterprisePresetRequestHints("vllm-omni", {
        remoteVramGb: 80,
        requestTalkerAudioOut: true,
        handsOff: true,
      }),
    ).toMatchObject({ modalities: ["text"] });
    expect(
      buildEnterprisePresetRequestHints("vllm-omni", {
        remoteVramGb: 80,
        requestTalkerAudioOut: true,
        handsOff: false,
      }),
    ).toMatchObject({ modalities: ["text", "audio"] });
  });

  it("detects vllm-omni capabilities over pre-transmit pinned mTLS, gates talker_audio_out strictly on >= 48 GB, enforces handsOff, and accepts private-LAN & Tailscale hosts only", async () => {
    expect(PAIR_PEER_BACKEND_KINDS).toContain("vllm-omni");
    expect(MIN_VLLM_OMNI_TALKER_VRAM_MB).toBe(48_000);
    expect(isPrivateLanOrTailscaleHost("192.168.1.40")).toBe(true);
    expect(isPrivateLanOrTailscaleHost("100.100.10.20")).toBe(true);
    expect(isPrivateLanOrTailscaleHost("fd7a:115c:a1e0::1")).toBe(true);
    expect(isPrivateLanOrTailscaleHost("gpu.tail1234.ts.net")).toBe(true);
    expect(isPrivateLanOrTailscaleHost("8.8.8.8")).toBe(false);
    expect(isPrivateLanOrTailscaleHost("api.openai.com")).toBe(false);

    const dir = await makeTempDir("astra-p6-vllm-omni-");
    const srv32Cert = await generateSelfSignedCert(dir, "vllm-omni-32g");
    const srv80Cert = await generateSelfSignedCert(dir, "vllm-omni-80g");
    const clientCert = await generateSelfSignedCert(dir, "vllm-omni-client");

    // 1. 32 GB vllm-omni server claiming talker_audio_out: true -> MUST force talkerAudioOut: false!
    const srv32 = await startPairMtlsServer({
      host: "127.0.0.1",
      port: 0,
      serverCertPem: srv32Cert.certPem,
      serverKeyPem: srv32Cert.keyPem,
      allowedClientCertSha256: [clientCert.sha256],
      models: ["Qwen/Qwen3-Omni-30B-A3B-Instruct"],
      capabilities: {
        backend: "vllm-omni",
        supportsVision: true,
        supportsAudioInput: true,
        thinker_audio_in: true,
        talker_audio_out: true,
        vram_total_mb: 32_768,
        supportsMtp: true,
        supportsPrefixCache: true,
      },
      onChatCompletion: async () => "omni-32g-ok",
    });
    cleanups.push(() => srv32.close());

    // 2. 80 GB enterprise vllm-omni server -> permits thinker_audio_in AND talker_audio_out!
    const srv80 = await startPairMtlsServer({
      host: "127.0.0.1",
      port: 0,
      serverCertPem: srv80Cert.certPem,
      serverKeyPem: srv80Cert.keyPem,
      allowedClientCertSha256: [clientCert.sha256],
      models: ["Qwen/Qwen3-Omni-30B-A3B-Instruct"],
      capabilities: {
        backend: "vllm-omni",
        supportsVision: true,
        supportsAudioInput: true,
        thinker_audio_in: true,
        talker_audio_out: true,
        vram_total_mb: 81_920,
        supportsMtp: true,
        supportsPrefixCache: true,
      },
      onChatCompletion: async () => "omni-80g-ok",
    });
    cleanups.push(() => srv80.close());

    const client32 = new PairMtlsClient({
      clientCertPem: clientCert.certPem,
      clientKeyPem: clientCert.keyPem,
      expectedServerCertSha256: srv32Cert.sha256,
    });
    const probe32 = await client32.probeVllmOmniPeer({
      address: "127.0.0.1",
      port: srv32.port,
      certFingerprintSha256: srv32Cert.sha256,
    });
    expect(probe32.ok).toBe(true);
    expect(probe32.isVllmOmni).toBe(true);
    expect(probe32.thinkerAudioIn).toBe(true);
    expect(probe32.talkerAudioOut).toBe(false);
    expect(probe32.talkerBlockedReason).toMatch(/>= 48 GB/i);

    const client80 = new PairMtlsClient({
      clientCertPem: clientCert.certPem,
      clientKeyPem: clientCert.keyPem,
      expectedServerCertSha256: srv80Cert.sha256,
    });
    const probe80 = await client80.probeVllmOmniPeer({
      address: "127.0.0.1",
      port: srv80.port,
      certFingerprintSha256: srv80Cert.sha256,
    });
    expect(probe80.ok).toBe(true);
    expect(probe80.isVllmOmni).toBe(true);
    expect(probe80.thinkerAudioIn).toBe(true);
    expect(probe80.talkerAudioOut).toBe(true);
    expect(probe80.talkerBlockedReason).toBeNull();
    expect(probe80.remoteVramTotalMb).toBe(81_920);

    // 3. Hands-Off hard gate blocks probe & offload BEFORE touching network
    await expect(
      client80.probeVllmOmniPeer(
        { address: "127.0.0.1", port: srv80.port, certFingerprintSha256: srv80Cert.sha256 },
        { handsOff: true },
      ),
    ).rejects.toThrow(/Hands-Off/i);

    // 4. Pre-transmit pin mismatch blocks MITM server before sending any HTTP bytes
    let mitmHits = 0;
    const mitmSrv = createHttpsServer(
      { cert: srv32Cert.certPem, key: srv32Cert.keyPem, requestCert: false },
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
      client80.probeVllmOmniPeer({ address: "127.0.0.1", port: mitmPort }),
    ).rejects.toThrow(/fingerprint mismatch/i);
    await new Promise((r) => setTimeout(r, 30));
    expect(mitmHits).toBe(0);

    // 5. Discovery selects 80 GB peer for talker_audio_out, never 32 GB peer, and returns null under handsOff
    const discovery = new PairMdnsDiscovery({ now: () => 10_000 });
    discovery.registerPeer({
      id: "omni-32g",
      instanceName: "Omni 32G",
      hostName: "omni32.local",
      address: "127.0.0.1",
      port: srv32.port,
      serviceType: PAIR_MDNS_SERVICE_TYPE,
      protocol: "mtls",
      apiFormat: "openai",
      models: ["Qwen/Qwen3-Omni-30B-A3B-Instruct"],
      vramFreeMb: 28_000,
      vramTotalMb: 32_768,
      certFingerprintSha256: srv32Cert.sha256,
      fullMirrorTrusted: true,
      healthy: true,
      discoveredAtMs: 10_000,
      ttlSeconds: 120,
    });
    discovery.registerPeer({
      id: "omni-80g",
      instanceName: "Omni 80G",
      hostName: "omni80.local",
      address: "127.0.0.1",
      port: srv80.port,
      serviceType: PAIR_MDNS_SERVICE_TYPE,
      protocol: "mtls",
      apiFormat: "openai",
      models: ["Qwen/Qwen3-Omni-30B-A3B-Instruct"],
      vramFreeMb: 72_000,
      vramTotalMb: 81_920,
      certFingerprintSha256: srv80Cert.sha256,
      fullMirrorTrusted: true,
      healthy: true,
      discoveredAtMs: 10_000,
      ttlSeconds: 120,
    });
    if (!probe32.capabilities || !probe80.capabilities) {
      throw new Error("Expected verified vllm-omni capabilities");
    }
    expect(discovery.recordVerifiedCapabilities("omni-32g", probe32.capabilities)).toBe(true);
    expect(discovery.recordVerifiedCapabilities("omni-80g", probe80.capabilities)).toBe(true);

    expect(discovery.selectBestPeer({ requireTalkerAudioOut: true })?.id).toBe("omni-80g");
    expect(discovery.selectBestPeer({ requireThinkerAudioIn: true, handsOff: true })).toBeNull();

    // Direct parser unit guard: talker_audio_out forced false when VRAM < 48 GB
    const capped = parseVerifiedPairCapabilities(
      {
        backend: "vllm-omni",
        supportsVision: true,
        supportsAudioInput: true,
        thinker_audio_in: true,
        talker_audio_out: true,
        vram_total_mb: 40_960,
        supportsMtp: false,
        supportsPrefixCache: true,
      },
      srv32Cert.sha256,
    );
    expect(capped?.thinkerAudioIn).toBe(true);
    expect(capped?.talkerAudioOut).toBe(false);
  });
});
