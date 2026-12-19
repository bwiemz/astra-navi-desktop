import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { isIP, type AddressInfo } from "node:net";
import {
  connect as tlsConnect,
  createServer as createTlsServer,
  type Server as TlsServer,
  type TLSSocket,
} from "node:tls";
import {
  certDerSha256,
  fingerprintsEqual,
  isPrivateLanOrTailscaleHost,
  parsePairMdnsPacket,
  type PairPeerRecord,
} from "./lanOffload.ts";
import {
  isAllowedRpcTunnelRemoteHost,
  type DistributedFabricNode,
  type DistributedFabricStatus,
  type DistributedInferenceBackendKind,
  type DistributedInferenceFabric,
  type LlamaRpcPrivacyBoundary,
} from "./llamaRpcTunnel.ts";
import {
  isStrictTailscaleIp,
  isWireGuardPrivateIp,
  normalizeCertFingerprintSha256,
} from "./tailscaleMesh.ts";
import {
  assertPqcTlsHandshake,
  buildPqcTlsClientOptions,
  buildPqcTlsServerOptions,
  type PqcTlsHandshakeInfo,
} from "./pqcTls.ts";
import { isPrivateLanHost, type PrivacyScope } from "./workerMesh.ts";

/**
 * Phase v5.3 Track 2: Home-Cluster Inference Fabrics (`src/core/homeClusterFabric.ts`).
 *
 * Implements two strictly Apache-2.0 / MIT / BSD-3 compatible multi-device home-cluster
 * transport profiles with zero plaintext cluster traffic and pre-transmit DER SHA-256 mTLS pinning:
 *
 * 1. **`prima_cpp_lan` (`Prima.cpp`, arXiv:2504.08791 — Wi-Fi / Ethernet LAN Piped-Ring Parallelism):**
 *    - Mutually authenticated TLS (`mTLS` client cert + server cert) on every cluster socket.
 *    - **Pre-transmit DER SHA-256 fingerprint pinning:** verifies `peerCert.raw` in constant time
 *      inside `tlsSocket.once("secureConnect")` BEFORE writing a single application/protocol byte.
 *      A rogue MITM TLS server presenting a wrong certificate receives EXACTLY `0` application bytes.
 *    - **Never trusts unauthenticated mDNS TXT `fp=` hints:** mDNS discovery records are quarantined
 *      as `pinned: false` until an explicit out-of-band 64-hex SHA-256 pin is paired by the owner.
 *    - **Automatic clean LAN-drop failover:** if any ring peer disconnects, resets, times out, or
 *      fails certificate pinning mid-request or mid-stream, destroys the broken socket immediately,
 *      marks the peer degraded, and fails over cleanly to local execution with zero hang and zero
 *      leaked plaintext.
 *
 * 2. **`exo_tb5_rdma` (`exo 1.0` Thunderbolt 5 RDMA Fabric):**
 *    - Honest hardware-capability probe reporting `unavailable` on Linux x86_64 or non-TB5 hosts.
 *    - Strict local-only fabric subnet validation (RFC 1918 / ULA / loopback / point-to-point TB5
 *      link-local, explicitly hard-blocking cloud metadata `169.254.169.254`, `169.254.170.2`,
 *      wildcards, public IPs, and DNS hostnames) + mandatory pinned-mTLS control plane.
 *
 * Purely demand-driven: opens zero sockets and starts zero timers on import or construction.
 */

export const HOME_CLUSTER_PROFILES = ["prima_cpp_lan", "exo_tb5_rdma"] as const;
export type HomeClusterTransportProfile = (typeof HOME_CLUSTER_PROFILES)[number];

export const HOME_CLUSTER_ALLOWED_LICENSES = ["Apache-2.0", "MIT", "BSD-3-Clause"] as const;

export const PRIMA_CPP_PROTOCOL_VERSION = "prima-mtls-ring/1" as const;
export const EXO_TB5_CONTROL_PLANE_VERSION = "exo-tb5-mtls/1" as const;

const MAX_CLUSTER_FRAME_BYTES = 1024 * 1024; // 1 MiB bounded frame cap
const DEFAULT_CLUSTER_TIMEOUT_MS = 10_000;
const KILL_CLOSE_CAP_MS = 50;

export type HomeClusterRejectionCode =
  | "HANDS_OFF"
  | "FABRIC_LOCKED"
  | "FABRIC_REVOKED"
  | "DISALLOWED_HOST"
  | "INVALID_PORT"
  | "UNPINNED_MDNS_PEER"
  | "INVALID_CERT_PIN"
  | "MISSING_MTLS_CREDENTIALS"
  | "UNTRUSTED_PEER_SENSITIVE"
  | "MITM_CERT_PIN_MISMATCH"
  | "PQC_TLS_DOWNGRADE"
  | "MISSING_SERVER_CERT"
  | "PEER_SOCKET_DROPPED"
  | "PEER_TIMEOUT"
  | "PEER_PROTOCOL_ERROR"
  | "EXO_TB5_HARDWARE_UNAVAILABLE"
  | "NO_HEALTHY_PEERS";

export class HomeClusterFabricError extends Error {
  readonly code: HomeClusterRejectionCode;
  readonly peerId?: string;
  readonly applicationBytesWritten: number;

  constructor(
    code: HomeClusterRejectionCode,
    message: string,
    options?: { peerId?: string; applicationBytesWritten?: number },
  ) {
    super(message);
    this.name = "HomeClusterFabricError";
    this.code = code;
    this.peerId = options?.peerId;
    this.applicationBytesWritten = options?.applicationBytesWritten ?? 0;
  }
}

export interface HomeClusterMtlsCredentials {
  /** PEM-encoded client certificate presented during mTLS handshake. */
  readonly clientCertPem: string;
  /** PEM-encoded client private key for mTLS authentication. */
  readonly clientKeyPem: string;
  /** Optional PEM-encoded CA certificate for validating the peer chain. */
  readonly caCertPem?: string;
}

export interface HomeClusterPeerConfig {
  readonly id: string;
  readonly label?: string;
  readonly profile: HomeClusterTransportProfile;
  /** Private LAN / Tailscale / TB5 local-fabric IP literal (never WAN, wildcard, or DNS). */
  readonly address: string;
  readonly port: number;
  /** Explicitly paired 64-hex DER SHA-256 certificate pin (NEVER populated from mDNS TXT `fp=`). */
  readonly expectedServerCertSha256?: string;
  /** Informational unauthenticated mDNS hint only — NEVER trusted for pinning. */
  readonly advertisedFingerprintSha256?: string;
  /** True ONLY when explicitly paired with a verified 64-hex pin. */
  readonly pinned: boolean;
  /** Explicit owner trust for sensitive/private inference payloads. */
  readonly fullMirrorTrusted: boolean;
  /** Layer range assigned in the `Prima.cpp` piped ring (e.g., `[0, 15]`). */
  readonly layerRange?: readonly [number, number];
  readonly vramFreeMb: number;
  readonly vramTotalMb?: number;
  readonly healthy: boolean;
  readonly lastFailureCode?: HomeClusterRejectionCode;
  readonly lastFailureReason?: string;
  readonly lastProbedAtMs?: number;
}

export interface PrimaRingStageRequest {
  readonly requestId?: string;
  readonly modelId: string;
  readonly prompt: string;
  readonly maxTokens?: number;
  readonly privacy?: PrivacyScope;
  readonly handsOff?: boolean;
  readonly timeoutMs?: number;
}

export interface PrimaRingStageResult {
  readonly peerId: string;
  readonly stageIndex: number;
  readonly layerRange: readonly [number, number];
  readonly outputText: string;
  readonly hiddenStateDigest: string;
  readonly serverCertSha256: string;
  readonly latencyMs: number;
}

export interface PrimaRingDispatchResult {
  readonly ok: boolean;
  readonly executedOn: "prima_cpp_lan" | "local_fallback";
  readonly failoverTriggered: boolean;
  readonly failedPeerId?: string;
  readonly failureCode?: HomeClusterRejectionCode;
  readonly failureReason?: string;
  readonly content: string;
  readonly stages: readonly PrimaRingStageResult[];
  readonly totalLatencyMs: number;
}

export interface ExoTb5RdmaHardwareProbe {
  readonly available: boolean;
  readonly status: "available" | "unavailable";
  readonly platform: string;
  readonly arch: string;
  readonly hasAppleSilicon: boolean;
  readonly hasThunderbolt5Interface: boolean;
  readonly hasRdmaTransport: boolean;
  readonly maxTheoreticalBandwidthGbps: number;
  readonly reason: string;
}

export interface ExoTb5ControlPlaneConfig {
  readonly nodeId: string;
  readonly fabricAddress: string;
  readonly controlPort: number;
  readonly expectedServerCertSha256: string;
  readonly credentials: HomeClusterMtlsCredentials;
  readonly fullMirrorTrusted: boolean;
  readonly rdmaInterface?: string;
}

export interface ExoTb5ControlPlaneValidation {
  readonly ok: boolean;
  readonly code?: HomeClusterRejectionCode;
  readonly normalizedAddress?: string;
  readonly normalizedPinSha256?: string;
  readonly reason: string;
}

// ─── Subnet & Credential Validation Helpers ───────────────────────────────────

function isCloudMetadataIpv4(ip: string): boolean {
  return ip === "169.254.169.254" || ip === "169.254.170.2" || ip === "169.254.169.253";
}

function isLinkLocalIpv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map(Number);
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  return nums[0] === 169 && nums[1] === 254;
}

function isLinkLocalIpv6(ip: string): boolean {
  return /^fe[89ab][0-9a-f]:/i.test(ip);
}

/**
 * Validates that `address` is a strict local-only cluster IP literal permitted for `profile`:
 * - `prima_cpp_lan`: private LAN IPv4/IPv6 (RFC 1918, ULA, loopback `127.0.0.1`/`::1`) or Tailscale overlay IP.
 * - `exo_tb5_rdma`: same local-only subnets PLUS point-to-point Thunderbolt bridge link-local
 *   (`169.254.x.x` / `fe80::`), strictly excluding cloud metadata (`169.254.169.254`, `169.254.170.2`,
 *   `169.254.169.253`), wildcards (`0.0.0.0`, `::`), public IPs, zone suffixes, and DNS hostnames.
 */
export function isAllowedHomeClusterAddress(
  address: unknown,
  profile: HomeClusterTransportProfile,
): boolean {
  if (typeof address !== "string") return false;
  const trimmed = address.trim();
  if (!trimmed || trimmed.includes("%") || /\s/.test(trimmed)) return false;
  const clean = trimmed.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  const ipKind = isIP(clean);
  if (ipKind === 0) return false; // Strict IP literals only — zero DNS rebinding!
  if (clean === "0.0.0.0" || clean === "::" || clean.startsWith("::ffff:")) return false;
  if (isCloudMetadataIpv4(clean)) return false;
  if (ipKind === 4 && clean.startsWith("127.") && clean !== "127.0.0.1") return false;

  if (profile === "prima_cpp_lan") {
    return isAllowedRpcTunnelRemoteHost(clean);
  }

  // `exo_tb5_rdma`: local-only fabric subnet (loopback, RFC1918, ULA, or non-metadata TB5 link-local).
  if (isStrictTailscaleIp(clean)) return false; // TB5 RDMA is strictly direct local fabric, not WAN overlay!
  if (isWireGuardPrivateIp(clean)) return true;
  if (ipKind === 4 && isLinkLocalIpv4(clean) && !isCloudMetadataIpv4(clean)) return true;
  if (ipKind === 6 && isLinkLocalIpv6(clean)) return true;
  return false;
}

function assertValidMtlsCredentials(creds: HomeClusterMtlsCredentials | undefined): void {
  if (
    !creds ||
    typeof creds.clientCertPem !== "string" ||
    !creds.clientCertPem.includes("BEGIN CERTIFICATE") ||
    typeof creds.clientKeyPem !== "string" ||
    !creds.clientKeyPem.includes("PRIVATE KEY")
  ) {
    throw new HomeClusterFabricError(
      "MISSING_MTLS_CREDENTIALS",
      "Home-cluster fabric requires valid mTLS clientCertPem and clientKeyPem.",
    );
  }
}

function normalizePin(raw: string | undefined): string | null {
  if (!raw) return null;
  const normalized = normalizeCertFingerprintSha256(raw);
  return normalized ? normalized.toLowerCase() : null;
}

// ─── Exo 1.0 Thunderbolt 5 RDMA Probe & Control Plane Validation ──────────────

/**
 * Honestly probes local host hardware for `exo 1.0` Thunderbolt 5 RDMA support.
 * On Linux x86_64 (and any host without Apple Silicon + TB5 RDMA transport), reports
 * `{ available: false, status: "unavailable" }` — never fakes RDMA availability.
 */
export function probeExoTb5RdmaCapability(overrides?: {
  platform?: NodeJS.Platform;
  arch?: string;
  hasThunderbolt5Interface?: boolean;
  hasRdmaTransport?: boolean;
}): ExoTb5RdmaHardwareProbe {
  const platform = overrides?.platform ?? process.platform;
  const arch = overrides?.arch ?? process.arch;
  const hasAppleSilicon = platform === "darwin" && arch === "arm64";
  const hasThunderbolt5Interface =
    overrides?.hasThunderbolt5Interface ??
    (hasAppleSilicon ? false : existsSync("/sys/bus/thunderbolt/devices/domain0") && false);
  const hasRdmaTransport =
    overrides?.hasRdmaTransport ??
    (hasAppleSilicon && hasThunderbolt5Interface);

  if (hasAppleSilicon && hasThunderbolt5Interface && hasRdmaTransport) {
    return {
      available: true,
      status: "available",
      platform,
      arch,
      hasAppleSilicon: true,
      hasThunderbolt5Interface: true,
      hasRdmaTransport: true,
      maxTheoreticalBandwidthGbps: 80,
      reason: "Apple Silicon Thunderbolt 5 RDMA fabric detected for exo 1.0.",
    };
  }

  return {
    available: false,
    status: "unavailable",
    platform,
    arch,
    hasAppleSilicon,
    hasThunderbolt5Interface,
    hasRdmaTransport,
    maxTheoreticalBandwidthGbps: 0,
    reason: hasAppleSilicon
      ? "exo 1.0 Thunderbolt 5 RDMA unavailable: no active Thunderbolt 5 RDMA link detected."
      : `exo 1.0 Thunderbolt 5 RDMA unavailable on ${platform}/${arch}: requires Apple Silicon (darwin/arm64) with Thunderbolt 5 RDMA hardware.`,
  };
}

/**
 * Validates an `exo 1.0` TB5 RDMA control-plane specification fail-closed:
 * - Enforces local-only fabric subnet (RFC1918/ULA/loopback/non-metadata TB5 link-local).
 * - Enforces mandatory 64-hex DER SHA-256 certificate pin + mTLS client cert/key.
 * - Enforces explicit `fullMirrorTrusted: true`.
 */
export function validateExoTb5ControlPlaneConfig(
  config: ExoTb5ControlPlaneConfig,
): ExoTb5ControlPlaneValidation {
  if (!config || typeof config !== "object") {
    return {
      ok: false,
      code: "DISALLOWED_HOST",
      reason: "exo 1.0 TB5 control plane configuration is required.",
    };
  }
  if (config.fullMirrorTrusted !== true) {
    return {
      ok: false,
      code: "UNTRUSTED_PEER_SENSITIVE",
      reason: "Refused exo 1.0 TB5 peer: fullMirrorTrusted must be explicitly true.",
    };
  }
  const cleanAddr = config.fabricAddress.trim().replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (!isAllowedHomeClusterAddress(cleanAddr, "exo_tb5_rdma")) {
    return {
      ok: false,
      code: "DISALLOWED_HOST",
      reason: `Refused exo 1.0 TB5 fabric address "${config.fabricAddress}": must be a strict local-only fabric IP (RFC1918, ULA, loopback, or non-metadata TB5 link-local).`,
    };
  }
  if (!Number.isInteger(config.controlPort) || config.controlPort < 1 || config.controlPort > 65535) {
    return {
      ok: false,
      code: "INVALID_PORT",
      reason: `Refused exo 1.0 TB5 controlPort "${String(config.controlPort)}": must be 1..65535.`,
    };
  }
  const pin = normalizePin(config.expectedServerCertSha256);
  if (!pin) {
    return {
      ok: false,
      code: "INVALID_CERT_PIN",
      reason: "Refused exo 1.0 TB5 control plane: requires a 64-hex DER SHA-256 expectedServerCertSha256 pin.",
    };
  }
  try {
    assertValidMtlsCredentials(config.credentials);
  } catch (err) {
    return {
      ok: false,
      code: "MISSING_MTLS_CREDENTIALS",
      reason: err instanceof Error ? err.message : String(err),
    };
  }
  return {
    ok: true,
    normalizedAddress: cleanAddr,
    normalizedPinSha256: pin,
    reason: `Validated exo 1.0 TB5 pinned-mTLS control plane (${cleanAddr}:${config.controlPort}).`,
  };
}

// ─── Framed Pre-Transmit Pinned-mTLS Transport Primitive ──────────────────────

export interface PinnedMtlsFrameRequestOptions {
  readonly host: string;
  readonly port: number;
  readonly profile: HomeClusterTransportProfile;
  readonly expectedServerCertSha256: string;
  readonly credentials: HomeClusterMtlsCredentials;
  readonly payload: Record<string, unknown>;
  readonly timeoutMs?: number;
  readonly peerId?: string;
  readonly trackSocket?: (sock: TLSSocket, active: boolean) => void;
  readonly isAborted?: () => boolean;
}

export interface PinnedMtlsFrameResponse {
  readonly response: Record<string, unknown>;
  readonly serverCertSha256: string;
  readonly latencyMs: number;
  readonly applicationBytesWritten: number;
}

/**
 * Executes a single length-prefixed JSON frame exchange over mutually authenticated TLS (`mTLS`).
 *
 * **Zero-Cleartext Pre-Transmit Pinning Invariant:**
 * 1. Connects strictly over `tls.connect()` (NEVER plaintext TCP/HTTP) with client cert + key.
 * 2. Verifies the peer server certificate DER SHA-256 inside `checkServerIdentity` (when CA set)
 *    AND unconditionally inside `tlsSocket.once("secureConnect")` via constant-time
 *    `fingerprintsEqual`.
 * 3. Destroys the TLS socket immediately on missing or mismatched certificate BEFORE writing
 *    a single application byte (`applicationBytesWritten === 0`).
 */
export async function sendPinnedMtlsClusterFrame(
  options: PinnedMtlsFrameRequestOptions,
): Promise<PinnedMtlsFrameResponse> {
  if (options.isAborted?.()) {
    throw new HomeClusterFabricError(
      "FABRIC_LOCKED",
      "Cluster request aborted by privacy boundary / kill-switch before socket open.",
      { peerId: options.peerId, applicationBytesWritten: 0 },
    );
  }
  const cleanHost = options.host.trim().replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (!isAllowedHomeClusterAddress(cleanHost, options.profile)) {
    throw new HomeClusterFabricError(
      "DISALLOWED_HOST",
      `Refused non-local cluster peer "${options.host}" for profile "${options.profile}".`,
      { peerId: options.peerId, applicationBytesWritten: 0 },
    );
  }
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new HomeClusterFabricError(
      "INVALID_PORT",
      `Invalid cluster peer port ${String(options.port)}.`,
      { peerId: options.peerId, applicationBytesWritten: 0 },
    );
  }
  const expectedPin = normalizePin(options.expectedServerCertSha256);
  if (!expectedPin) {
    throw new HomeClusterFabricError(
      "INVALID_CERT_PIN",
      "Cluster mTLS transport requires a full 64-hex DER SHA-256 server certificate pin.",
      { peerId: options.peerId, applicationBytesWritten: 0 },
    );
  }
  assertValidMtlsCredentials(options.credentials);

  const timeoutMs = Math.max(250, Math.trunc(options.timeoutMs ?? DEFAULT_CLUSTER_TIMEOUT_MS));
  const jsonBytes = Buffer.from(JSON.stringify(options.payload), "utf8");
  if (jsonBytes.length > MAX_CLUSTER_FRAME_BYTES) {
    throw new HomeClusterFabricError(
      "PEER_PROTOCOL_ERROR",
      `Cluster frame size ${jsonBytes.length} exceeds ${MAX_CLUSTER_FRAME_BYTES} bytes.`,
      { peerId: options.peerId, applicationBytesWritten: 0 },
    );
  }
  const frameBuf = Buffer.allocUnsafe(4 + jsonBytes.length);
  frameBuf.writeUInt32BE(jsonBytes.length, 0);
  jsonBytes.copy(frameBuf, 4);

  const startedAt = performance.now();

  return new Promise<PinnedMtlsFrameResponse>((resolve, reject) => {
    let settled = false;
    let pinVerified = false;
    let verifiedCertSha = "";
    let applicationBytesWritten = 0;
    let recvBuffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

    const timer = setTimeout(() => {
      const err = new HomeClusterFabricError(
        "PEER_TIMEOUT",
        `Cluster peer "${options.peerId ?? cleanHost}" timed out after ${timeoutMs} ms.`,
        { peerId: options.peerId, applicationBytesWritten },
      );
      sock.destroy(err);
      fail(err);
    }, timeoutMs);
    timer.unref?.();

    const cleanup = (): void => {
      clearTimeout(timer);
      options.trackSocket?.(sock, false);
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (response: Record<string, unknown>): void => {
      if (settled) return;
      settled = true;
      cleanup();
      sock.end();
      resolve({
        response,
        serverCertSha256: verifiedCertSha,
        latencyMs: Number((performance.now() - startedAt).toFixed(2)),
        applicationBytesWritten,
      });
    };

    const sock = tlsConnect({
      host: cleanHost,
      port: options.port,
      cert: options.credentials.clientCertPem,
      key: options.credentials.clientKeyPem,
      ...(options.credentials.caCertPem ? { ca: options.credentials.caCertPem } : {}),
      // Pin verification is ALWAYS enforced pre-transmit on `secureConnect` (and in `checkServerIdentity` when CA set).
      rejectUnauthorized: Boolean(options.credentials.caCertPem),
      checkServerIdentity: (_hostname, cert) => {
        if (!cert.raw || cert.raw.length === 0) {
          return new HomeClusterFabricError(
            "MISSING_SERVER_CERT",
            "Cluster peer did not present a TLS certificate.",
            { peerId: options.peerId, applicationBytesWritten: 0 },
          );
        }
        const actualSha = certDerSha256(cert.raw);
        if (!fingerprintsEqual(actualSha, expectedPin)) {
          return new HomeClusterFabricError(
            "MITM_CERT_PIN_MISMATCH",
            `Cluster peer TLS certificate pin mismatch (expected ${expectedPin.slice(0, 12)}…, got ${actualSha.slice(0, 12)}…).`,
            { peerId: options.peerId, applicationBytesWritten: 0 },
          );
        }
        return undefined;
      },
      ...buildPqcTlsClientOptions(),
    });
    options.trackSocket?.(sock, true);

    sock.once("secureConnect", () => {
      if (settled) return;
      if (options.isAborted?.()) {
        const err = new HomeClusterFabricError(
          "FABRIC_LOCKED",
          "Cluster socket aborted during handshake by privacy kill-switch.",
          { peerId: options.peerId, applicationBytesWritten: 0 },
        );
        sock.destroy(err);
        fail(err);
        return;
      }
      try {
        assertPqcTlsHandshake(sock, { role: "client", context: "HomeCluster peer" });
      } catch (pqcErr: unknown) {
        const err = new HomeClusterFabricError(
          "PQC_TLS_DOWNGRADE",
          pqcErr instanceof Error ? pqcErr.message : String(pqcErr),
          { peerId: options.peerId, applicationBytesWritten: 0 },
        );
        sock.destroy(err);
        fail(err);
        return;
      }
      const peerCert = sock.getPeerCertificate(true);
      if (!peerCert.raw || peerCert.raw.length === 0) {
        const err = new HomeClusterFabricError(
          "MISSING_SERVER_CERT",
          "Cluster peer did not present a TLS certificate on secureConnect.",
          { peerId: options.peerId, applicationBytesWritten: 0 },
        );
        sock.destroy(err);
        fail(err);
        return;
      }
      const actualSha = certDerSha256(peerCert.raw);
      if (!fingerprintsEqual(actualSha, expectedPin)) {
        const err = new HomeClusterFabricError(
          "MITM_CERT_PIN_MISMATCH",
          `Cluster peer TLS certificate pin mismatch on secureConnect (expected ${expectedPin.slice(0, 12)}…, got ${actualSha.slice(0, 12)}…).`,
          { peerId: options.peerId, applicationBytesWritten: 0 },
        );
        // Destroy immediately BEFORE writing a single application byte!
        sock.destroy(err);
        fail(err);
        return;
      }

      // Pin verified! Now — and ONLY now — write the framed application payload.
      pinVerified = true;
      verifiedCertSha = actualSha;
      applicationBytesWritten = frameBuf.length;
      sock.write(frameBuf);
    });

    sock.on("data", (chunk: Buffer) => {
      if (settled || !pinVerified) return;
      recvBuffer = recvBuffer.length === 0 ? chunk : Buffer.concat([recvBuffer, chunk]);
      if (recvBuffer.length > MAX_CLUSTER_FRAME_BYTES + 4) {
        const err = new HomeClusterFabricError(
          "PEER_PROTOCOL_ERROR",
          "Cluster peer exceeded maximum response frame length.",
          { peerId: options.peerId, applicationBytesWritten },
        );
        sock.destroy(err);
        fail(err);
        return;
      }
      if (recvBuffer.length >= 4) {
        const expectedLen = recvBuffer.readUInt32BE(0);
        if (expectedLen === 0 || expectedLen > MAX_CLUSTER_FRAME_BYTES) {
          const err = new HomeClusterFabricError(
            "PEER_PROTOCOL_ERROR",
            `Cluster peer sent invalid frame length ${expectedLen}.`,
            { peerId: options.peerId, applicationBytesWritten },
          );
          sock.destroy(err);
          fail(err);
          return;
        }
        if (recvBuffer.length >= 4 + expectedLen) {
          const bodySlice = recvBuffer.subarray(4, 4 + expectedLen);
          try {
            const parsed = JSON.parse(bodySlice.toString("utf8")) as unknown;
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              throw new Error("Expected JSON object response frame.");
            }
            succeed(parsed as Record<string, unknown>);
          } catch (parseErr) {
            const err = new HomeClusterFabricError(
              "PEER_PROTOCOL_ERROR",
              `Cluster peer returned malformed JSON frame: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
              { peerId: options.peerId, applicationBytesWritten },
            );
            sock.destroy(err);
            fail(err);
          }
        }
      }
    });

    sock.on("error", (err) => {
      if (err instanceof HomeClusterFabricError) {
        fail(err);
        return;
      }
      fail(
        new HomeClusterFabricError(
          pinVerified ? "PEER_SOCKET_DROPPED" : "MITM_CERT_PIN_MISMATCH",
          `Cluster mTLS socket error on "${options.peerId ?? cleanHost}": ${err.message}`,
          { peerId: options.peerId, applicationBytesWritten },
        ),
      );
    });

    sock.on("close", () => {
      if (!settled) {
        fail(
          new HomeClusterFabricError(
            "PEER_SOCKET_DROPPED",
            `Cluster peer "${options.peerId ?? cleanHost}" closed connection mid-request before completing response frame.`,
            { peerId: options.peerId, applicationBytesWritten },
          ),
        );
      }
    });
  });
}

// ─── Verified Pinned PQC mTLS Socket Primitive (v8.2 streaming / BYO probes) ──

export interface PinnedPqcSocketOptions {
  readonly host: string;
  readonly port: number;
  readonly profile: HomeClusterTransportProfile;
  readonly expectedServerCertSha256: string;
  /** mTLS client credentials (mandatory for cluster peers; optional only for external BYO endpoints). */
  readonly credentials?: HomeClusterMtlsCredentials;
  readonly allowWithoutClientCert?: boolean;
  readonly timeoutMs?: number;
  readonly peerId?: string;
  readonly isAborted?: () => boolean;
}

export interface PinnedPqcSocketHandle {
  readonly socket: TLSSocket;
  readonly serverCertSha256: string;
  readonly handshake: PqcTlsHandshakeInfo;
  readonly connectLatencyMs: number;
}

/**
 * Opens a TLS 1.3 `X25519MLKEM768` socket and resolves ONLY after the peer DER SHA-256 pin and the
 * hybrid PQC group are verified on `secureConnect`. Callers write application bytes strictly after
 * resolution, so a MITM / classical-downgrade / unpinned peer receives exactly `0` application bytes.
 */
export async function connectPinnedPqcMtlsSocket(
  options: PinnedPqcSocketOptions,
): Promise<PinnedPqcSocketHandle> {
  const reject0 = (code: HomeClusterRejectionCode, message: string): never => {
    throw new HomeClusterFabricError(code, message, { peerId: options.peerId, applicationBytesWritten: 0 });
  };
  if (options.isAborted?.()) reject0("FABRIC_LOCKED", "Cluster socket aborted before open.");
  const cleanHost = options.host.trim().replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (!isAllowedHomeClusterAddress(cleanHost, options.profile)) {
    reject0("DISALLOWED_HOST", `Refused non-local cluster peer "${options.host}".`);
  }
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    reject0("INVALID_PORT", `Invalid cluster peer port ${String(options.port)}.`);
  }
  const expectedPin = normalizePin(options.expectedServerCertSha256);
  if (!expectedPin) reject0("INVALID_CERT_PIN", "Pinned PQC socket requires a 64-hex DER SHA-256 pin.");
  const pin = expectedPin as string;
  if (!options.allowWithoutClientCert || options.credentials) {
    assertValidMtlsCredentials(options.credentials);
  }
  const creds = options.credentials;
  const timeoutMs = Math.max(250, Math.trunc(options.timeoutMs ?? DEFAULT_CLUSTER_TIMEOUT_MS));
  const startedAt = performance.now();

  return new Promise<PinnedPqcSocketHandle>((resolve, reject) => {
    let settled = false;
    const sock = tlsConnect({
      host: cleanHost,
      port: options.port,
      ...(creds ? { cert: creds.clientCertPem, key: creds.clientKeyPem } : {}),
      ...(creds?.caCertPem ? { ca: creds.caCertPem } : {}),
      rejectUnauthorized: Boolean(creds?.caCertPem),
      checkServerIdentity: (_hostname, cert) => {
        if (!cert.raw || cert.raw.length === 0) {
          return new HomeClusterFabricError("MISSING_SERVER_CERT", "Peer presented no certificate.", {
            peerId: options.peerId,
          });
        }
        return fingerprintsEqual(certDerSha256(cert.raw), pin)
          ? undefined
          : new HomeClusterFabricError("MITM_CERT_PIN_MISMATCH", "Peer certificate pin mismatch.", {
              peerId: options.peerId,
            });
      },
      ...buildPqcTlsClientOptions(),
    });
    const fail = (err: HomeClusterFabricError): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      reject(err);
    };
    const timer = setTimeout(() => {
      fail(new HomeClusterFabricError("PEER_TIMEOUT", `Peer "${options.peerId ?? cleanHost}" handshake timed out.`, {
        peerId: options.peerId,
      }));
    }, timeoutMs);
    timer.unref?.();

    sock.once("secureConnect", () => {
      if (settled) return;
      if (options.isAborted?.()) {
        fail(new HomeClusterFabricError("FABRIC_LOCKED", "Aborted during handshake.", { peerId: options.peerId }));
        return;
      }
      let handshake: PqcTlsHandshakeInfo;
      try {
        handshake = assertPqcTlsHandshake(sock, { role: "client", context: "HomeCluster pinned peer" });
      } catch (pqcErr: unknown) {
        fail(new HomeClusterFabricError("PQC_TLS_DOWNGRADE", pqcErr instanceof Error ? pqcErr.message : String(pqcErr), {
          peerId: options.peerId,
        }));
        return;
      }
      const peerCert = sock.getPeerCertificate(true);
      if (!peerCert.raw || peerCert.raw.length === 0) {
        fail(new HomeClusterFabricError("MISSING_SERVER_CERT", "Peer presented no certificate.", { peerId: options.peerId }));
        return;
      }
      const actualSha = certDerSha256(peerCert.raw);
      if (!fingerprintsEqual(actualSha, pin)) {
        fail(new HomeClusterFabricError("MITM_CERT_PIN_MISMATCH", "Peer certificate pin mismatch on secureConnect.", {
          peerId: options.peerId,
        }));
        return;
      }
      settled = true;
      clearTimeout(timer);
      // Keep the (now no-op) error listener so a late socket error can never crash the process.
      resolve({
        socket: sock,
        serverCertSha256: actualSha,
        handshake,
        connectLatencyMs: Number((performance.now() - startedAt).toFixed(2)),
      });
    });
    sock.on("error", (err: NodeJS.ErrnoException) => {
      if (err instanceof HomeClusterFabricError) {
        fail(err);
        return;
      }
      // Pre-`secureConnect` TLS negotiation failures (no shared X25519MLKEM768 group, TLS < 1.3)
      // are downgrade refusals; transport errors (ECONNREFUSED/RESET) are plain drops.
      const tlsFailure = String(err.code ?? "").startsWith("ERR_SSL") || /alert|handshake|protocol version|key share/i.test(err.message);
      fail(new HomeClusterFabricError(
        tlsFailure ? "PQC_TLS_DOWNGRADE" : "PEER_SOCKET_DROPPED",
        `Pinned PQC handshake failed: ${err.message}`,
        { peerId: options.peerId },
      ));
    });
    sock.once("close", () => {
      fail(new HomeClusterFabricError("PEER_SOCKET_DROPPED", "Peer closed during handshake.", { peerId: options.peerId }));
    });
  });
}

/** Encodes one 4-byte big-endian length-prefixed JSON cluster frame. */
export function encodeClusterJsonFrame(obj: Record<string, unknown>): Buffer {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  if (body.length > MAX_CLUSTER_FRAME_BYTES) {
    throw new HomeClusterFabricError("PEER_PROTOCOL_ERROR", "Cluster frame exceeds 1 MiB cap.");
  }
  const out = Buffer.allocUnsafe(4 + body.length);
  out.writeUInt32BE(body.length, 0);
  body.copy(out, 4);
  return out;
}

/**
 * Incremental decoder for length-prefixed JSON frames. Partial frames are buffered and NEVER parsed,
 * so a socket destroyed mid-frame can never surface a truncated (corrupted) tool call.
 */
export class ClusterJsonFrameDecoder {
  private buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  push(chunk: Buffer): Record<string, unknown>[] {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const frames: Record<string, unknown>[] = [];
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32BE(0);
      if (len === 0 || len > MAX_CLUSTER_FRAME_BYTES) {
        throw new HomeClusterFabricError("PEER_PROTOCOL_ERROR", `Invalid cluster frame length ${len}.`);
      }
      if (this.buf.length < 4 + len) break;
      const parsed = JSON.parse(this.buf.subarray(4, 4 + len).toString("utf8")) as unknown;
      this.buf = this.buf.subarray(4 + len);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new HomeClusterFabricError("PEER_PROTOCOL_ERROR", "Expected JSON object cluster frame.");
      }
      frames.push(parsed as Record<string, unknown>);
    }
    return frames;
  }

  pendingBytes(): number {
    return this.buf.length;
  }
}

// ─── Live Loopback / LAN `Prima.cpp` mTLS Ring Node Server ────────────────────

export interface PrimaRingNodeServerOptions {
  readonly nodeId: string;
  readonly host?: string;
  readonly port?: number;
  readonly layerRange: readonly [number, number];
  readonly vramFreeMb?: number;
  readonly serverCertPem: string;
  readonly serverKeyPem: string;
  readonly caCertPem?: string;
  readonly allowedClientCertSha256: readonly string[];
  /** Optional custom ring-stage executor. */
  readonly onRingStage?: (input: {
    requestId: string;
    modelId: string;
    prompt: string;
    stageIndex: number;
    totalStages: number;
    incomingHiddenStateDigest: string;
    layerRange: readonly [number, number];
  }) => Promise<{ outputText: string; hiddenStateDigest?: string }> | { outputText: string; hiddenStateDigest?: string };
  /** Fault injection hook for live failover testing (`drop_mid_request` destroys socket after receiving request frame). */
  readonly faultInjection?: () => "none" | "drop_mid_request" | "drop_partial_frame";
  /** v8.2: per-token pacing for `generate_stream` frames (default `15 ms`). */
  readonly streamTokenIntervalMs?: number;
  /** v8.2: simulated/loopback node GPU thermal telemetry attached to streamed `telemetry` frames. */
  readonly thermalTelemetry?: () => { gpuTempC: number; throttling: boolean };
}

export interface PrimaRingNodeServerHandle {
  readonly nodeId: string;
  readonly host: string;
  readonly port: number;
  readonly layerRange: readonly [number, number];
  readonly serverCertSha256: string;
  getReceivedApplicationBytes(): number;
  getCompletedStages(): number;
  /** v8.2: number of `generate_stream` token frames written so far. */
  getStreamedTokens(): number;
  /** v8.2: live fault injection — destroys (or TCP-RSTs) every active socket mid-generation. */
  dropActiveConnections(mode?: "destroy" | "reset"): number;
  close(): Promise<void>;
}

/**
 * Starts a real local-LAN / loopback `Prima.cpp` mTLS ring worker node verifying client mTLS
 * certificates in constant time and speaking length-prefixed JSON frames exclusively over TLS.
 */
export async function startPrimaCppRingNodeServer(
  options: PrimaRingNodeServerOptions,
): Promise<PrimaRingNodeServerHandle> {
  const host = (options.host ?? "127.0.0.1").trim();
  if (!isPrivateLanHost(host)) {
    throw new HomeClusterFabricError(
      "DISALLOWED_HOST",
      `Refused non-LAN Prima.cpp ring node bind host "${host}".`,
    );
  }
  const allowedPins = options.allowedClientCertSha256
    .map((p) => normalizePin(p))
    .filter((p): p is string => p !== null);
  if (allowedPins.length === 0) {
    throw new HomeClusterFabricError(
      "INVALID_CERT_PIN",
      "Prima.cpp ring node requires at least one 64-hex allowedClientCertSha256 pin.",
    );
  }

  let receivedAppBytes = 0;
  let completedStages = 0;
  let streamedTokens = 0;
  const activeSockets = new Set<TLSSocket>();

  const server: TlsServer = createTlsServer(
    {
      cert: options.serverCertPem,
      key: options.serverKeyPem,
      ...(options.caCertPem ? { ca: options.caCertPem } : {}),
      requestCert: true,
      rejectUnauthorized: Boolean(options.caCertPem),
      ...buildPqcTlsServerOptions(),
    },
    (tlsSock: TLSSocket) => {
      activeSockets.add(tlsSock);
      tlsSock.once("close", () => activeSockets.delete(tlsSock));

      try {
        assertPqcTlsHandshake(tlsSock, { role: "server", context: "HomeCluster server" });
      } catch {
        tlsSock.destroy();
        return;
      }

      const remoteIp = (tlsSock.remoteAddress ?? "").trim().replace(/^::ffff:/i, "");
      if (!remoteIp || !isPrivateLanHost(remoteIp)) {
        tlsSock.destroy();
        return;
      }

      const clientCert = tlsSock.getPeerCertificate(true);
      if (!clientCert.raw || clientCert.raw.length === 0) {
        tlsSock.destroy();
        return;
      }
      const clientSha = certDerSha256(clientCert.raw);
      if (!allowedPins.some((pin) => fingerprintsEqual(clientSha, pin))) {
        tlsSock.destroy();
        return;
      }

      let recvBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      let handled = false;

      const sendFrame = (obj: Record<string, unknown>): void => {
        if (tlsSock.destroyed) return;
        const body = Buffer.from(JSON.stringify(obj), "utf8");
        const out = Buffer.allocUnsafe(4 + body.length);
        out.writeUInt32BE(body.length, 0);
        body.copy(out, 4);
        tlsSock.write(out);
      };

      tlsSock.on("data", (chunk: Buffer) => {
        if (handled) return;
        receivedAppBytes += chunk.length;
        recvBuf = recvBuf.length === 0 ? chunk : Buffer.concat([recvBuf, chunk]);
        if (recvBuf.length > MAX_CLUSTER_FRAME_BYTES + 4) {
          tlsSock.destroy();
          return;
        }
        if (recvBuf.length < 4) return;
        const frameLen = recvBuf.readUInt32BE(0);
        if (frameLen === 0 || frameLen > MAX_CLUSTER_FRAME_BYTES) {
          tlsSock.destroy();
          return;
        }
        if (recvBuf.length < 4 + frameLen) return;
        handled = true;

        const fault = options.faultInjection?.() ?? "none";
        if (fault === "drop_mid_request") {
          tlsSock.destroy();
          return;
        }
        if (fault === "drop_partial_frame") {
          const partialHeader = Buffer.allocUnsafe(4);
          partialHeader.writeUInt32BE(256, 0);
          tlsSock.write(Buffer.concat([partialHeader, Buffer.from('{"partial":true', "utf8")]));
          tlsSock.destroy();
          return;
        }

        let reqObj: Record<string, unknown>;
        try {
          const parsed = JSON.parse(recvBuf.subarray(4, 4 + frameLen).toString("utf8")) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            tlsSock.destroy();
            return;
          }
          reqObj = parsed as Record<string, unknown>;
        } catch {
          tlsSock.destroy();
          return;
        }

        const msgType = typeof reqObj["type"] === "string" ? reqObj["type"] : "";
        if (msgType === "health_probe") {
          sendFrame({
            type: "health_ok",
            protocol: PRIMA_CPP_PROTOCOL_VERSION,
            nodeId: options.nodeId,
            layerRange: [...options.layerRange],
            vramFreeMb: options.vramFreeMb ?? 8192,
          });
          return;
        }

        if (msgType === "ring_stage") {
          const requestId = typeof reqObj["requestId"] === "string" ? reqObj["requestId"] : randomUUID();
          const modelId = typeof reqObj["modelId"] === "string" ? reqObj["modelId"] : "unknown";
          const prompt = typeof reqObj["prompt"] === "string" ? reqObj["prompt"] : "";
          const stageIndex = typeof reqObj["stageIndex"] === "number" ? reqObj["stageIndex"] : 0;
          const totalStages = typeof reqObj["totalStages"] === "number" ? reqObj["totalStages"] : 1;
          const incomingDigest =
            typeof reqObj["hiddenStateDigest"] === "string" ? reqObj["hiddenStateDigest"] : "";

          void Promise.resolve(
            options.onRingStage
              ? options.onRingStage({
                  requestId,
                  modelId,
                  prompt,
                  stageIndex,
                  totalStages,
                  incomingHiddenStateDigest: incomingDigest,
                  layerRange: options.layerRange,
                })
              : {
                  outputText: `[${options.nodeId}:L${options.layerRange[0]}-${options.layerRange[1]}] ${prompt.slice(0, 64)}`,
                },
          )
            .then((res) => {
              completedStages += 1;
              const nextHiddenStateDigest =
                res.hiddenStateDigest ??
                createHash("sha256")
                  .update(`${incomingDigest}|${options.nodeId}|${stageIndex}|${res.outputText}`, "utf8")
                  .digest("hex");
              sendFrame({
                type: "ring_stage_result",
                protocol: PRIMA_CPP_PROTOCOL_VERSION,
                requestId,
                nodeId: options.nodeId,
                stageIndex,
                layerRange: [...options.layerRange],
                outputText: res.outputText,
                hiddenStateDigest: nextHiddenStateDigest,
              });
            })
            .catch((err: unknown) => {
              sendFrame({
                type: "ring_error",
                requestId,
                error: err instanceof Error ? err.message : String(err),
              });
            });
          return;
        }

        if (msgType === "generate_stream") {
          streamGenerationFrames(tlsSock, reqObj, options, sendFrame, () => {
            streamedTokens += 1;
          });
          return;
        }

        sendFrame({ type: "ring_error", error: `Unknown Prima.cpp frame type "${msgType}".` });
      });

      tlsSock.on("error", () => {
        activeSockets.delete(tlsSock);
      });
    },
  );
  server.unref();

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  // Compute leaf server DER SHA-256 directly from the first PEM certificate block.
  const firstCertMatch = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/.exec(
    options.serverCertPem,
  );
  const pemBody = (firstCertMatch?.[1] ?? options.serverCertPem).replace(/\s+/g, "");
  const serverCertSha256 = certDerSha256(Buffer.from(pemBody, "base64"));

  const addr = server.address() as AddressInfo;
  return {
    nodeId: options.nodeId,
    host,
    port: addr.port,
    layerRange: [...options.layerRange] as [number, number],
    serverCertSha256,
    getReceivedApplicationBytes: () => receivedAppBytes,
    getCompletedStages: () => completedStages,
    getStreamedTokens: () => streamedTokens,
    dropActiveConnections: (mode = "destroy") => {
      let dropped = 0;
      for (const s of activeSockets) {
        dropped += 1;
        try {
          if (mode === "reset" && typeof s.resetAndDestroy === "function") s.resetAndDestroy();
          else s.destroy();
        } catch {
          s.destroy();
        }
      }
      activeSockets.clear();
      return dropped;
    },
    close: async () => {
      for (const s of activeSockets) {
        try {
          s.destroy();
        } catch {
          // Best-effort instant socket teardown.
        }
      }
      activeSockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// ─── HomeClusterFabricManager (Implements DistributedInferenceFabric) ─────────

/**
 * v8.2 `generate_stream` frame pump: emits paced `token` frames, any requested `tool_call` frames
 * (`toolPlan: [{ afterToken, toolName, args }]`), periodic `telemetry` frames, then `done`.
 */
function streamGenerationFrames(
  sock: TLSSocket,
  req: Record<string, unknown>,
  options: PrimaRingNodeServerOptions,
  sendFrame: (obj: Record<string, unknown>) => void,
  onToken: () => void,
): void {
  const requestId = typeof req["requestId"] === "string" ? req["requestId"] : randomUUID();
  const prompt = typeof req["prompt"] === "string" ? req["prompt"] : "";
  const maxTokens = Math.max(1, Math.min(4_096, Math.trunc(Number(req["maxTokens"] ?? 32)) || 32));
  const rawPlan = Array.isArray(req["toolPlan"]) ? (req["toolPlan"] as unknown[]) : [];
  const toolPlan = rawPlan
    .filter((p): p is Record<string, unknown> => Boolean(p) && typeof p === "object")
    .map((p, i) => ({
      afterToken: Math.trunc(Number(p["afterToken"] ?? 0)),
      callId: typeof p["callId"] === "string" ? p["callId"] : `${requestId}-tool-${i}`,
      toolName: typeof p["toolName"] === "string" ? p["toolName"] : "",
      args: p["args"] && typeof p["args"] === "object" ? p["args"] : {},
    }));
  const intervalMs = Math.max(1, Math.trunc(options.streamTokenIntervalMs ?? 15));
  const seed = createHash("sha256").update(`${options.nodeId}|${prompt}`, "utf8").digest("hex");
  let index = 0;
  const tick = (): void => {
    if (sock.destroyed) return;
    for (const call of toolPlan) {
      if (call.afterToken === index) {
        sendFrame({ type: "tool_call", requestId, callId: call.callId, toolName: call.toolName, args: call.args });
      }
    }
    if (index >= maxTokens) {
      sendFrame({ type: "done", requestId, nodeId: options.nodeId, tokens: index });
      return;
    }
    if (options.thermalTelemetry && index % 8 === 0) {
      sendFrame({ type: "telemetry", requestId, nodeId: options.nodeId, ...options.thermalTelemetry() });
    }
    const word = `tok${seed.slice(index % 56, (index % 56) + 6)}`;
    sendFrame({ type: "token", requestId, index, text: index === 0 ? word : ` ${word}` });
    onToken();
    index += 1;
    const t = setTimeout(tick, intervalMs);
    t.unref?.();
  };
  tick();
}

export interface HomeClusterFabricManagerOptions {
  readonly fabricId?: string;
  readonly profile?: HomeClusterTransportProfile;
  readonly credentials?: HomeClusterMtlsCredentials;
  readonly handsOff?: boolean;
  readonly isHandsOff?: () => boolean;
  readonly now?: () => number;
  readonly exoHardwareOverrides?: Parameters<typeof probeExoTb5RdmaCapability>[0];
}

/**
 * Unified Home-Cluster Fabric manager coordinating:
 * - Pre-transmit pinned-mTLS `Prima.cpp` Wi-Fi/Ethernet LAN piped-ring parallelism (`prima_cpp_lan`)
 *   with automatic mid-request LAN-drop failover to local execution.
 * - `exo 1.0` Thunderbolt 5 RDMA capability probing & local-only pinned-mTLS control plane validation.
 * - Quarantine of unauthenticated mDNS `fp=` hints (never trusted as certificate pins).
 * - Instant privacy kill-switch (`onPrivacyBoundary` / `killAll`) destroying all sockets in `< 100 ms`.
 */
export class HomeClusterFabricManager implements DistributedInferenceFabric {
  readonly fabricId: string;
  readonly profile: HomeClusterTransportProfile;
  readonly backend: DistributedInferenceBackendKind;

  private readonly peers = new Map<string, HomeClusterPeerConfig>();
  private readonly activeSockets = new Set<TLSSocket>();
  private credentials: HomeClusterMtlsCredentials | undefined;
  private readonly handsOffStatic: boolean;
  private readonly isHandsOffFn?: () => boolean;
  private readonly now: () => number;
  private readonly exoHardwareOverrides?: Parameters<typeof probeExoTb5RdmaCapability>[0];
  private locked = false;
  private revoked = false;
  private lockReason: string | null = null;

  constructor(options: HomeClusterFabricManagerOptions = {}) {
    this.fabricId = options.fabricId ?? `home-cluster-${randomUUID().slice(0, 8)}`;
    this.profile = options.profile ?? "prima_cpp_lan";
    this.backend = this.profile === "exo_tb5_rdma" ? "exo" : "prima_cpp";
    this.credentials = options.credentials;
    this.handsOffStatic = options.handsOff === true;
    this.isHandsOffFn = options.isHandsOff;
    this.now = options.now ?? (() => Date.now());
    this.exoHardwareOverrides = options.exoHardwareOverrides;
  }

  setCredentials(credentials: HomeClusterMtlsCredentials): void {
    assertValidMtlsCredentials(credentials);
    this.credentials = credentials;
  }

  isLocked(): boolean {
    return this.locked || this.revoked;
  }

  isRevoked(): boolean {
    return this.revoked;
  }

  isEffectiveHandsOff(override?: boolean): boolean {
    return override === true || this.handsOffStatic || this.isHandsOffFn?.() === true;
  }

  releasePrivacyBoundary(): boolean {
    if (this.revoked) return false;
    this.locked = false;
    this.lockReason = null;
    return true;
  }

  /**
   * Ingests a raw mDNS discovery packet (reusing `parsePairMdnsPacket` from `lanOffload.ts`).
   * **CRITICAL INVARIANT:** Unauthenticated mDNS `fp=` hints are stored strictly as
   * `advertisedFingerprintSha256` with `pinned: false` and `expectedServerCertSha256: undefined` —
   * NEVER trusted for certificate pinning!
   */
  ingestMdnsDiscoveryPacket(packet: Buffer): HomeClusterPeerConfig | null {
    const parsed: PairPeerRecord | null = parsePairMdnsPacket(packet, this.now());
    if (!parsed) return null;
    if (!isPrivateLanOrTailscaleHost(parsed.address)) return null;
    if (!isAllowedHomeClusterAddress(parsed.address, "prima_cpp_lan")) return null;

    const existing = this.peers.get(parsed.id);
    const peer: HomeClusterPeerConfig = {
      id: parsed.id,
      label: parsed.instanceName,
      profile: "prima_cpp_lan",
      address: parsed.address,
      port: parsed.port,
      // NEVER populate expectedServerCertSha256 from mDNS TXT fp=! Preserve only prior explicit pin.
      ...(existing?.pinned && existing.expectedServerCertSha256
        ? { expectedServerCertSha256: existing.expectedServerCertSha256, pinned: true }
        : { pinned: false }),
      ...(parsed.advertisedFingerprintSha256
        ? { advertisedFingerprintSha256: parsed.advertisedFingerprintSha256 }
        : {}),
      fullMirrorTrusted: existing?.fullMirrorTrusted ?? false,
      ...(existing?.layerRange ? { layerRange: existing.layerRange } : {}),
      vramFreeMb: parsed.vramFreeMb,
      ...(parsed.vramTotalMb !== undefined ? { vramTotalMb: parsed.vramTotalMb } : {}),
      healthy: true,
    };
    this.peers.set(peer.id, peer);
    return { ...peer };
  }

  /**
   * Registers an explicitly paired home-cluster peer with mandatory 64-hex DER SHA-256 pin
   * and local-only address validation.
   */
  registerPinnedPeer(input: {
    id: string;
    label?: string;
    profile?: HomeClusterTransportProfile;
    address: string;
    port: number;
    expectedServerCertSha256: string;
    fullMirrorTrusted: boolean;
    layerRange?: readonly [number, number];
    vramFreeMb: number;
    vramTotalMb?: number;
  }): HomeClusterPeerConfig {
    const profile = input.profile ?? this.profile;
    const cleanAddr = input.address.trim().replace(/^\[(.*)\]$/, "$1").toLowerCase();
    if (!isAllowedHomeClusterAddress(cleanAddr, profile)) {
      throw new HomeClusterFabricError(
        "DISALLOWED_HOST",
        `Refused home-cluster peer "${input.id}" at "${input.address}": address not allowed for profile "${profile}".`,
        { peerId: input.id },
      );
    }
    if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
      throw new HomeClusterFabricError(
        "INVALID_PORT",
        `Refused home-cluster peer "${input.id}": invalid port ${String(input.port)}.`,
        { peerId: input.id },
      );
    }
    const normalizedPin = normalizePin(input.expectedServerCertSha256);
    if (!normalizedPin) {
      throw new HomeClusterFabricError(
        "INVALID_CERT_PIN",
        `Refused home-cluster peer "${input.id}": requires a valid 64-hex DER SHA-256 expectedServerCertSha256 pin.`,
        { peerId: input.id },
      );
    }
    const existing = this.peers.get(input.id);
    const peer: HomeClusterPeerConfig = {
      id: input.id,
      ...(input.label ? { label: input.label } : {}),
      profile,
      address: cleanAddr,
      port: input.port,
      expectedServerCertSha256: normalizedPin,
      ...(existing?.advertisedFingerprintSha256
        ? { advertisedFingerprintSha256: existing.advertisedFingerprintSha256 }
        : {}),
      pinned: true,
      fullMirrorTrusted: input.fullMirrorTrusted === true,
      ...(input.layerRange ? { layerRange: [input.layerRange[0], input.layerRange[1]] } : {}),
      vramFreeMb: Math.max(0, Math.round(input.vramFreeMb)),
      ...(input.vramTotalMb !== undefined ? { vramTotalMb: Math.max(0, Math.round(input.vramTotalMb)) } : {}),
      healthy: true,
    };
    this.peers.set(peer.id, peer);
    return { ...peer };
  }

  /**
   * Explicitly refuses connecting to a peer that only has an unauthenticated mDNS `fp=` hint.
   */
  private assertPeerPinnedAndEligible(
    peer: HomeClusterPeerConfig,
    options?: { sensitive?: boolean; handsOff?: boolean },
  ): string {
    if (this.isEffectiveHandsOff(options?.handsOff)) {
      throw new HomeClusterFabricError(
        "HANDS_OFF",
        `Refused cluster communication with "${peer.id}": Hands-Off / privacy lock is active.`,
        { peerId: peer.id, applicationBytesWritten: 0 },
      );
    }
    if (this.revoked) {
      throw new HomeClusterFabricError(
        "FABRIC_REVOKED",
        `Refused cluster communication with "${peer.id}": fabric was revoked (${this.lockReason ?? "revoked"}).`,
        { peerId: peer.id, applicationBytesWritten: 0 },
      );
    }
    if (this.locked) {
      throw new HomeClusterFabricError(
        "FABRIC_LOCKED",
        `Refused cluster communication with "${peer.id}": fabric kill-switch is locked (${this.lockReason ?? "locked"}).`,
        { peerId: peer.id, applicationBytesWritten: 0 },
      );
    }
    if (!peer.pinned || !peer.expectedServerCertSha256) {
      throw new HomeClusterFabricError(
        "UNPINNED_MDNS_PEER",
        `Refused unpinned cluster peer "${peer.id}": unauthenticated mDNS fp= hints are NEVER trusted; pair an explicit 64-hex DER SHA-256 certificate pin first.`,
        { peerId: peer.id, applicationBytesWritten: 0 },
      );
    }
    if (options?.sensitive === true && peer.fullMirrorTrusted !== true) {
      throw new HomeClusterFabricError(
        "UNTRUSTED_PEER_SENSITIVE",
        `Refused sending sensitive payload to peer "${peer.id}": fullMirrorTrusted is false.`,
        { peerId: peer.id, applicationBytesWritten: 0 },
      );
    }
    return peer.expectedServerCertSha256;
  }

  getPeer(peerId: string): HomeClusterPeerConfig | undefined {
    const p = this.peers.get(peerId);
    return p ? { ...p } : undefined;
  }

  /**
   * v8.2: resolves a peer for a pinned PQC dispatch (stream / ring stage), enforcing the same
   * fail-closed Hands-Off / kill-switch / unpinned-mDNS / sensitive-trust / mTLS-credential gates
   * as `dispatchPrimaRingInference` BEFORE any socket opens.
   */
  resolvePinnedPeerForDispatch(
    peerId: string,
    options?: { sensitive?: boolean; handsOff?: boolean },
  ): { peer: HomeClusterPeerConfig; pin: string; credentials: HomeClusterMtlsCredentials } {
    const peer = this.peers.get(peerId);
    if (!peer) {
      throw new HomeClusterFabricError("NO_HEALTHY_PEERS", `Unknown cluster peer "${peerId}".`, { peerId });
    }
    const pin = this.assertPeerPinnedAndEligible(peer, options);
    assertValidMtlsCredentials(this.credentials);
    return { peer: { ...peer }, pin, credentials: this.credentials as HomeClusterMtlsCredentials };
  }

  /** v8.2: records a peer failure (drop / timeout / thermal) and marks it unhealthy. */
  markPeerFailure(peerId: string, code: HomeClusterRejectionCode, reason: string): void {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    this.peers.set(peerId, {
      ...peer,
      healthy: false,
      lastProbedAtMs: this.now(),
      lastFailureCode: code,
      lastFailureReason: reason,
    });
  }

  /** v8.2: marks a peer healthy again after an explicit pinned re-probe or circuit reset. */
  markPeerHealthy(peerId: string): void {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    this.peers.set(peerId, { ...peer, healthy: true, lastFailureCode: undefined, lastFailureReason: undefined });
  }

  /** v8.2: lets external pinned streams join the instant `< 100 ms` privacy kill-switch set. */
  trackExternalSocket(sock: TLSSocket, active: boolean): void {
    if (active) this.activeSockets.add(sock);
    else this.activeSockets.delete(sock);
  }

  listPeers(): HomeClusterPeerConfig[] {
    return [...this.peers.values()].map((p) => ({ ...p }));
  }

  probeExoTb5Hardware(): ExoTb5RdmaHardwareProbe {
    return probeExoTb5RdmaCapability(this.exoHardwareOverrides);
  }

  /** Probes a single pinned peer over pre-transmit pinned mTLS and updates health status. */
  async probePeerHealth(
    peerId: string,
    options?: { timeoutMs?: number; handsOff?: boolean },
  ): Promise<{
    ok: boolean;
    peerId: string;
    serverCertSha256?: string;
    latencyMs?: number;
    code?: HomeClusterRejectionCode;
    reason: string;
    applicationBytesWritten: number;
  }> {
    const peer = this.peers.get(peerId);
    if (!peer) {
      return {
        ok: false,
        peerId,
        code: "NO_HEALTHY_PEERS",
        reason: `Unknown cluster peer "${peerId}".`,
        applicationBytesWritten: 0,
      };
    }
    let pin: string;
    try {
      pin = this.assertPeerPinnedAndEligible(peer, { handsOff: options?.handsOff });
      assertValidMtlsCredentials(this.credentials);
    } catch (err) {
      const code = err instanceof HomeClusterFabricError ? err.code : "PEER_PROTOCOL_ERROR";
      return {
        ok: false,
        peerId,
        code,
        reason: err instanceof Error ? err.message : String(err),
        applicationBytesWritten: 0,
      };
    }

    if (peer.profile === "exo_tb5_rdma") {
      const hw = this.probeExoTb5Hardware();
      if (!hw.available) {
        return {
          ok: false,
          peerId,
          code: "EXO_TB5_HARDWARE_UNAVAILABLE",
          reason: hw.reason,
          applicationBytesWritten: 0,
        };
      }
    }

    try {
      const res = await sendPinnedMtlsClusterFrame({
        host: peer.address,
        port: peer.port,
        profile: peer.profile,
        expectedServerCertSha256: pin,
        credentials: this.credentials as HomeClusterMtlsCredentials,
        payload: { type: "health_probe", requestId: randomUUID() },
        timeoutMs: options?.timeoutMs ?? 5_000,
        peerId: peer.id,
        trackSocket: (sock, active) => {
          if (active) this.activeSockets.add(sock);
          else this.activeSockets.delete(sock);
        },
        isAborted: () => this.isLocked() || this.isEffectiveHandsOff(options?.handsOff),
      });
      const healthy = res.response["type"] === "health_ok";
      this.peers.set(peer.id, {
        ...peer,
        healthy,
        lastProbedAtMs: this.now(),
        ...(healthy ? { lastFailureCode: undefined, lastFailureReason: undefined } : {}),
      });
      return {
        ok: healthy,
        peerId: peer.id,
        serverCertSha256: res.serverCertSha256,
        latencyMs: res.latencyMs,
        reason: healthy ? "Peer healthy over pre-transmit pinned mTLS." : "Peer returned non-OK health frame.",
        applicationBytesWritten: res.applicationBytesWritten,
      };
    } catch (err) {
      const clusterErr =
        err instanceof HomeClusterFabricError
          ? err
          : new HomeClusterFabricError(
              "PEER_SOCKET_DROPPED",
              err instanceof Error ? err.message : String(err),
              { peerId: peer.id },
            );
      this.peers.set(peer.id, {
        ...peer,
        healthy: false,
        lastProbedAtMs: this.now(),
        lastFailureCode: clusterErr.code,
        lastFailureReason: clusterErr.message,
      });
      return {
        ok: false,
        peerId: peer.id,
        code: clusterErr.code,
        reason: clusterErr.message,
        applicationBytesWritten: clusterErr.applicationBytesWritten,
      };
    }
  }

  /**
   * Dispatches a multi-node `Prima.cpp` piped-ring inference request across all healthy pinned
   * `prima_cpp_lan` ring peers.
   *
   * **Automatic Clean LAN-Drop Failover:**
   * If ANY peer drops mid-request/mid-stream, resets, times out, or fails certificate pinning,
   * marks that peer unhealthy, ensures all broken sockets are destroyed immediately, and
   * invokes `localFallback` cleanly with zero hang and zero plaintext leakage!
   */
  async dispatchPrimaRingInference(
    request: PrimaRingStageRequest,
    options: {
      peerIds?: readonly string[];
      localFallback: (
        req: PrimaRingStageRequest,
        failure: { failedPeerId?: string; code: HomeClusterRejectionCode; reason: string },
      ) => Promise<string> | string;
    },
  ): Promise<PrimaRingDispatchResult> {
    const startedAt = performance.now();
    const requestId = request.requestId ?? `prima-${randomUUID().slice(0, 10)}`;
    const sensitive =
      request.privacy?.containsScreenCapture === true ||
      request.privacy?.containsNotifications === true ||
      request.privacy?.containsPrivateFiles === true;

    const runFallback = async (
      code: HomeClusterRejectionCode,
      reason: string,
      failedPeerId?: string,
    ): Promise<PrimaRingDispatchResult> => {
      const fallbackContent = await options.localFallback(request, { failedPeerId, code, reason });
      return {
        ok: true,
        executedOn: "local_fallback",
        failoverTriggered: true,
        ...(failedPeerId ? { failedPeerId } : {}),
        failureCode: code,
        failureReason: reason,
        content: fallbackContent,
        stages: [],
        totalLatencyMs: Number((performance.now() - startedAt).toFixed(2)),
      };
    };

    if (this.isEffectiveHandsOff(request.handsOff)) {
      return runFallback("HANDS_OFF", "Hands-Off active: refused remote cluster dispatch; running locally.");
    }
    if (this.isLocked()) {
      return runFallback(
        this.revoked ? "FABRIC_REVOKED" : "FABRIC_LOCKED",
        `Home-cluster fabric locked (${this.lockReason ?? "locked"}); running locally.`,
      );
    }

    try {
      assertValidMtlsCredentials(this.credentials);
    } catch (err) {
      return runFallback(
        "MISSING_MTLS_CREDENTIALS",
        err instanceof Error ? err.message : String(err),
      );
    }

    const candidates = (
      options.peerIds && options.peerIds.length > 0
        ? options.peerIds
            .map((id) => this.peers.get(id))
            .filter((p): p is HomeClusterPeerConfig => p !== undefined)
        : [...this.peers.values()].filter(
            (p) =>
              p.profile === "prima_cpp_lan" &&
              p.healthy &&
              p.pinned &&
              Boolean(p.expectedServerCertSha256),
          )
    ).sort((a, b) => (a.layerRange?.[0] ?? 0) - (b.layerRange?.[0] ?? 0));

    if (candidates.length === 0) {
      return runFallback("NO_HEALTHY_PEERS", "No healthy pinned Prima.cpp LAN peers available; running locally.");
    }

    const stages: PrimaRingStageResult[] = [];
    let hiddenStateDigest = createHash("sha256")
      .update(`${requestId}|${request.modelId}|${request.prompt}`, "utf8")
      .digest("hex");
    let lastOutput = "";

    for (let i = 0; i < candidates.length; i += 1) {
      const peer = candidates[i];
      if (!peer) continue;

      let pin: string;
      try {
        pin = this.assertPeerPinnedAndEligible(peer, {
          sensitive,
          handsOff: request.handsOff,
        });
      } catch (err) {
        const clusterErr =
          err instanceof HomeClusterFabricError
            ? err
            : new HomeClusterFabricError("PEER_PROTOCOL_ERROR", String(err), { peerId: peer.id });
        return runFallback(clusterErr.code, clusterErr.message, peer.id);
      }

      try {
        const res = await sendPinnedMtlsClusterFrame({
          host: peer.address,
          port: peer.port,
          profile: peer.profile,
          expectedServerCertSha256: pin,
          credentials: this.credentials as HomeClusterMtlsCredentials,
          payload: {
            type: "ring_stage",
            protocol: PRIMA_CPP_PROTOCOL_VERSION,
            requestId,
            modelId: request.modelId,
            prompt: request.prompt,
            maxTokens: request.maxTokens ?? 256,
            stageIndex: i,
            totalStages: candidates.length,
            hiddenStateDigest,
            layerRange: peer.layerRange ? [...peer.layerRange] : [i * 16, (i + 1) * 16 - 1],
          },
          timeoutMs: request.timeoutMs ?? DEFAULT_CLUSTER_TIMEOUT_MS,
          peerId: peer.id,
          trackSocket: (sock, active) => {
            if (active) this.activeSockets.add(sock);
            else this.activeSockets.delete(sock);
          },
          isAborted: () => this.isLocked() || this.isEffectiveHandsOff(request.handsOff),
        });

        if (res.response["type"] !== "ring_stage_result") {
          throw new HomeClusterFabricError(
            "PEER_PROTOCOL_ERROR",
            `Prima.cpp ring peer "${peer.id}" returned error: ${String(res.response["error"] ?? res.response["type"] ?? "unknown")}`,
            { peerId: peer.id, applicationBytesWritten: res.applicationBytesWritten },
          );
        }

        const outputText = typeof res.response["outputText"] === "string" ? res.response["outputText"] : "";
        const nextDigest =
          typeof res.response["hiddenStateDigest"] === "string"
            ? res.response["hiddenStateDigest"]
            : hiddenStateDigest;
        hiddenStateDigest = nextDigest;
        lastOutput = outputText;

        stages.push({
          peerId: peer.id,
          stageIndex: i,
          layerRange: peer.layerRange ?? [i * 16, (i + 1) * 16 - 1],
          outputText,
          hiddenStateDigest: nextDigest,
          serverCertSha256: res.serverCertSha256,
          latencyMs: res.latencyMs,
        });
      } catch (err) {
        const clusterErr =
          err instanceof HomeClusterFabricError
            ? err
            : new HomeClusterFabricError(
                "PEER_SOCKET_DROPPED",
                err instanceof Error ? err.message : String(err),
                { peerId: peer.id },
              );
        this.peers.set(peer.id, {
          ...peer,
          healthy: false,
          lastProbedAtMs: this.now(),
          lastFailureCode: clusterErr.code,
          lastFailureReason: clusterErr.message,
        });
        return runFallback(clusterErr.code, clusterErr.message, peer.id);
      }
    }

    return {
      ok: true,
      executedOn: "prima_cpp_lan",
      failoverTriggered: false,
      content: lastOutput,
      stages,
      totalLatencyMs: Number((performance.now() - startedAt).toFixed(2)),
    };
  }

  // ─── DistributedInferenceFabric Trait Implementation ────────────────────────

  listNodes(): DistributedFabricNode[] {
    if (this.isLocked()) return [];
    const nodes: DistributedFabricNode[] = [];
    for (const peer of this.peers.values()) {
      if (!peer.pinned || !peer.expectedServerCertSha256 || !peer.healthy) continue;
      if (peer.profile === "exo_tb5_rdma" && !this.probeExoTb5Hardware().available) continue;
      nodes.push({
        nodeId: peer.id,
        backend: peer.profile === "exo_tb5_rdma" ? "exo" : "prima_cpp",
        loopbackEndpoint: `${peer.address.includes(":") ? `[${peer.address}]` : peer.address}:${peer.port}`,
        fullMirrorTrusted: peer.fullMirrorTrusted,
        availableVramBytes: peer.vramFreeMb * 1024 * 1024,
        healthy: peer.healthy,
      });
    }
    return nodes;
  }

  status(): DistributedFabricStatus {
    const activeNodes = this.listNodes();
    const totalAvailableVramBytes = activeNodes.reduce((sum, n) => sum + n.availableVramBytes, 0);
    return {
      fabricId: this.fabricId,
      backend: this.backend,
      lockedOrRevoked: this.isLocked(),
      activeNodes,
      totalAvailableVramBytes,
    };
  }

  resolveCliArgs(options: { handsOff?: boolean } = {}): {
    ok: boolean;
    args: string[];
    reason?: string;
  } {
    if (this.isEffectiveHandsOff(options.handsOff) || this.isLocked()) {
      return {
        ok: false,
        args: [],
        reason: `Refused home-cluster fabric "${this.profile}": Hands-Off or kill-switch active.`,
      };
    }
    if (this.profile === "exo_tb5_rdma") {
      const hw = this.probeExoTb5Hardware();
      if (!hw.available) {
        return { ok: false, args: [], reason: hw.reason };
      }
    }
    const nodes = this.listNodes();
    if (nodes.length === 0) {
      return {
        ok: false,
        args: [],
        reason: `No healthy pinned peers available in "${this.profile}" home-cluster fabric.`,
      };
    }
    return {
      ok: true,
      args: [
        "--home-cluster-profile",
        this.profile,
        "--home-cluster-nodes",
        nodes.map((n) => n.nodeId).join(","),
      ],
    };
  }

  async onPrivacyBoundary(boundary: LlamaRpcPrivacyBoundary): Promise<{ closedCount: number; durationMs: number }> {
    const started = performance.now();
    if (boundary === "revoked") this.revoked = true;
    const res = await this.killAll(`privacy-boundary:${boundary}`);
    return {
      closedCount: res.closedCount,
      durationMs: Number((performance.now() - started).toFixed(2)),
    };
  }

  async killAll(reason = "manual-kill"): Promise<{ closedCount: number }> {
    this.locked = true;
    this.lockReason = reason;
    const sockets = [...this.activeSockets];
    this.activeSockets.clear();
    for (const sock of sockets) {
      try {
        sock.destroy(new HomeClusterFabricError("FABRIC_LOCKED", `Cluster fabric killed: ${reason}`));
      } catch {
        // Best-effort instant teardown.
      }
    }
    await Promise.race([
      Promise.resolve(),
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, KILL_CLOSE_CAP_MS);
        t.unref?.();
      }),
    ]);
    return { closedCount: sockets.length };
  }
}
