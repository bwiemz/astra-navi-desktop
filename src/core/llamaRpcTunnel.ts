import { execFile } from "node:child_process";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, isIP, type AddressInfo, type Server as NetServer, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import {
  createSessionStateHandle,
  openSemanticContextDelta,
  sealSemanticContextDelta,
  type DistributedFabricNode,
  type DistributedFabricStatus,
  type DistributedInferenceBackendKind,
  type DistributedInferenceFabric,
  type EncryptedSemanticContextDelta,
  type SemanticContextDeltaPayload,
  type SessionStateHandle,
} from "./sentinelFabricSeam.ts";
import {
  isStrictTailscaleIp,
  isWireGuardPrivateIp,
  normalizeCertFingerprintSha256,
} from "./tailscaleMesh.ts";
import { assertPqcTlsHandshake, buildPqcTlsClientOptions } from "./pqcTls.ts";

export {
  createSessionStateHandle,
  openSemanticContextDelta,
  sealSemanticContextDelta,
  type DistributedFabricNode,
  type DistributedFabricStatus,
  type DistributedInferenceBackendKind,
  type DistributedInferenceFabric,
  type EncryptedSemanticContextDelta,
  type SemanticContextDeltaPayload,
  type SessionStateHandle,
};

/**
 * Strictly Tunneled Multi-GPU `llama-rpc` Manager (`P6-1` / `IA-6.1`).
 *
 * Security & CVE-2026-137567 Hardening Invariants:
 * 1. **Hard Loopback-Only Enforcement:** `llama-server --rpc` endpoints MUST be strictly
 *    `127.0.0.1:<port>` or `[::1]:<port>`. Wildcards (`0.0.0.0`, `*`, `::`), LAN IPs,
 *    hostnames (`localhost`, `*.local`, `*.ts.net`), schemes, and non-loopback addresses
 *    are hard-rejected fail-closed.
 * 2. **Minimum `llama.cpp` Build Gate (`>= b12658`):** Parses `llama-server --version` /
 *    build tags (`b<num>`) and fails closed on unparseable or `< 12658` builds to prevent
 *    CVE-2026-137567 remote RPC exploitation.
 * 3. **Trust & Authenticated Tunnel Binding:** Requires explicit `fullMirrorTrusted: true`
 *    AND either:
 *    - `mode: "mtls"` with pre-transmit 64-hex DER SHA-256 server certificate pinning +
 *      client mTLS cert/key + private-LAN or Tailscale overlay remote IP validation, OR
 *    - `mode: "ssh"` with explicit loopback port-forward binding and strict host key checking.
 * 4. **Instant Kill-Switch (`< 100 ms`):** `killAll(reason)` and
 *    `onPrivacyBoundary("hands-off" | "screen-lock" | "revoked")` immediately destroy all
 *    active sockets/listeners/tunnels and refuse any subsequent allocations.
 * 5. **Zero Idle Background Timers:** Purely demand-driven; creates no timers at import or boot.
 */

/** Minimum safe `llama.cpp` build required before permitting any `--rpc` attachment (CVE-2026-137567). */
export const MIN_SAFE_LLAMA_CPP_RPC_BUILD = 12658 as const;

const IPV4_LOOPBACK_ENDPOINT_RE = /^127\.0\.0\.1:([1-9]\d{0,4})$/;
const IPV6_LOOPBACK_ENDPOINT_RE = /^\[::1\]:([1-9]\d{0,4})$/;
const VERSION_COLON_BUILD_RE = /\bversion\s*:\s*b?(\d{4,7})\b/i;
const BUILD_WORD_RE = /\bbuild\s*[:=]?\s*b?(\d{4,7})\b/i;
const B_TAG_RE = /(?:^|[\s(,_-])b(\d{4,7})(?=$|[\s),_-])/i;
const SSH_FINGERPRINT_RE = /^(?:SHA256:[A-Za-z0-9+/=]{32,64}|[0-9a-fA-F]{64})$/;
const SSH_USER_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const VERSION_PROBE_TIMEOUT_MS = 5_000;
const VERSION_PROBE_MAX_BUFFER = 256 * 1024;
const KILL_TEARDOWN_CAP_MS = 50;

export type LlamaRpcRejectionCode =
  | "HANDS_OFF"
  | "TUNNEL_MANAGER_LOCKED"
  | "TUNNEL_MANAGER_REVOKED"
  | "LLAMA_CPP_BUILD_UNPARSEABLE"
  | "LLAMA_CPP_BUILD_TOO_OLD"
  | "EMPTY_TUNNELS"
  | "UNTRUSTED_PEER"
  | "WILDCARD_ENDPOINT"
  | "HOSTNAME_ENDPOINT"
  | "NON_LOOPBACK_ENDPOINT"
  | "INVALID_PORT"
  | "INVALID_FORMAT"
  | "DISALLOWED_REMOTE_HOST"
  | "INVALID_CERT_PIN"
  | "MISSING_MTLS_CREDENTIALS"
  | "INSECURE_SSH_CONFIG"
  | "UNAUTHENTICATED_RPC_ENDPOINT";

export interface LlamaRpcLoopbackEndpoint {
  readonly host: "127.0.0.1" | "::1";
  readonly port: number;
  readonly canonical: string;
}

export type LoopbackEndpointParseResult =
  | { ok: true; endpoint: LlamaRpcLoopbackEndpoint }
  | {
      ok: false;
      code:
        | "WILDCARD_ENDPOINT"
        | "HOSTNAME_ENDPOINT"
        | "NON_LOOPBACK_ENDPOINT"
        | "INVALID_PORT"
        | "INVALID_FORMAT";
      reason: string;
    };

export interface LlamaRpcBuildGateResult {
  ok: boolean;
  buildNumber: number | null;
  minRequiredBuild: number;
  code?: "LLAMA_CPP_BUILD_UNPARSEABLE" | "LLAMA_CPP_BUILD_TOO_OLD";
  reason: string;
}

export interface LlamaRpcMtlsTunnelSpec {
  id?: string;
  mode: "mtls";
  /** Explicit user consent trusting the remote peer for full-mirror inference payloads. */
  fullMirrorTrusted: boolean;
  /** Remote private-LAN (RFC 1918 / ULA / loopback) or Tailscale overlay IP literal. */
  remoteHost: string;
  /** Remote mTLS RPC gateway port (`1..65535`). */
  remotePort: number;
  /**
   * Local loopback listen endpoint (`127.0.0.1:<port>` or `[::1]:<port>`).
   * Required for `buildSafeLlamaRpcArgs()`; optional for `openMtlsTunnel()` (defaults to ephemeral `127.0.0.1`).
   */
  localEndpoint?: string;
  /** Pre-transmit pinned 64-hex DER SHA-256 digest of the remote server's TLS certificate. */
  expectedServerCertSha256: string;
  /** PEM-encoded client certificate for mutual TLS authentication. */
  clientCertPem: string;
  /** PEM-encoded client private key for mutual TLS authentication. */
  clientKeyPem: string;
  /** Optional PEM-encoded CA certificate for validating the remote server's certificate chain. */
  caCertPem?: string;
  /** Outbound TLS connect timeout in ms (default `10_000`). */
  connectTimeoutMs?: number;
}

export interface LlamaRpcSshTunnelSpec {
  id?: string;
  mode: "ssh";
  /** Explicit user consent trusting the remote peer for full-mirror inference payloads. */
  fullMirrorTrusted: boolean;
  /** Remote private-LAN (RFC 1918 / ULA / loopback) or Tailscale overlay IP literal. */
  remoteHost: string;
  /** Remote SSH port (`1..65535`, default `22`). */
  sshPort?: number;
  /** Explicit local loopback port-forward endpoint (`127.0.0.1:<port>` or `[::1]:<port>`). */
  localEndpoint: string;
  /** Explicit remote loopback target (`127.0.0.1:<port>` or `[::1]:<port>`) forwarded over SSH `-L`. */
  remoteLoopbackTarget: string;
  /** Strict SSH host key verification MUST be enabled (never `StrictHostKeyChecking=no`). */
  strictHostKeyChecking: boolean;
  /** Optional pinned SSH host key fingerprint (`SHA256:...` or 64-hex). */
  expectedHostKeyFingerprint?: string;
  /** Optional SSH username. */
  sshUser?: string;
  /** Optional teardown callback invoked immediately on `killAll()` / `onPrivacyBoundary()`. */
  teardown?: () => Promise<void> | void;
}

export type LlamaRpcTunnelSpec = LlamaRpcMtlsTunnelSpec | LlamaRpcSshTunnelSpec;

export type LlamaRpcTunnelValidationResult =
  | {
      ok: true;
      mode: "mtls" | "ssh";
      localEndpoint: LlamaRpcLoopbackEndpoint | null;
      remoteHost: string;
      normalizedCertSha256?: string;
    }
  | {
      ok: false;
      code: LlamaRpcRejectionCode;
      reason: string;
    };

export type LlamaRpcPrivacyBoundary = "hands-off" | "screen-lock" | "revoked";

export interface ActiveLlamaRpcTunnel {
  readonly id: string;
  readonly mode: "mtls" | "ssh";
  readonly localEndpoint: string;
  readonly host: "127.0.0.1" | "::1";
  readonly port: number;
  readonly remoteHost: string;
  readonly remotePort?: number;
  readonly remoteLoopbackTarget?: string;
  readonly expectedServerCertSha256?: string;
  readonly sshArgs?: readonly string[];
  readonly openedAtMs: number;
}

export interface LlamaRpcKillResult {
  readonly killedCount: number;
  readonly durationMs: number;
  readonly reason: string;
  readonly locked: boolean;
  readonly revoked: boolean;
}

export interface BuildSafeLlamaRpcArgsInput {
  /** Raw `llama-server --version` output or parsed integer build number (`>= 12658`). */
  llamaCppBuild: string | number | null | undefined;
  /** Authenticated loopback tunnel specifications (each MUST pass trust, loopback, & crypto gates). */
  tunnels: readonly LlamaRpcTunnelSpec[];
  /** Privacy / Hands-Off latch; when `true`, all `--rpc` allocation is hard-refused. */
  handsOff?: boolean;
  /** Optional tunnel manager verified to be neither locked nor revoked. */
  manager?: LlamaRpcTunnelManager | null;
  /** Optional stricter minimum build floor (cannot be lowered below `MIN_SAFE_LLAMA_CPP_RPC_BUILD`). */
  minBuild?: number;
}

export type BuildSafeLlamaRpcArgsResult =
  | {
      ok: true;
      args: ["--rpc", string];
      endpoints: string[];
      buildNumber: number;
    }
  | {
      ok: false;
      args: [];
      code: LlamaRpcRejectionCode;
      reason: string;
    };

function derSha256Upper(rawDer: Buffer): string {
  return createHash("sha256").update(rawDer).digest("hex").toUpperCase();
}

function constantTimePinEqual(actualHex: string, expectedHex: string): boolean {
  const a = normalizeCertFingerprintSha256(actualHex);
  const b = normalizeCertFingerprintSha256(expectedHex);
  if (!a || !b) return false;
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

/**
 * Parses and strictly validates a loopback-only `llama-rpc` endpoint (`127.0.0.1:<port>` or `[::1]:<port>`).
 *
 * Hard-rejects (CVE-2026-137567):
 * - Wildcards: `0.0.0.0:<p>`, `*:<p>`, `[::]:<p>`, `:::<p>`
 * - Hostnames: `localhost:<p>`, `*.local:<p>`, `*.ts.net:<p>`, DNS names
 * - Non-loopback IPs: LAN (`192.168.*`, `10.*`, `172.16.*`), Tailscale (`100.64.*`), public IPs,
 *   IPv4-mapped IPv6 (`[::ffff:127.0.0.1]`), alternate loopback (`127.0.0.2`)
 * - Malformed strings, URL schemes, commas, whitespace, control characters, or invalid ports.
 */
export function parseStrictLoopbackRpcEndpoint(raw: unknown): LoopbackEndpointParseResult {
  if (typeof raw !== "string") {
    return {
      ok: false,
      code: "INVALID_FORMAT",
      reason: "llama-rpc endpoint must be a strict loopback string (127.0.0.1:<port> or [::1]:<port>).",
    };
  }
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed !== raw ||
    /[\s,/\\@#?]|[\p{Cc}]/u.test(trimmed) ||
    trimmed.includes("://")
  ) {
    return {
      ok: false,
      code: "INVALID_FORMAT",
      reason: `Refused malformed llama-rpc endpoint "${raw}": expected exact 127.0.0.1:<port> or [::1]:<port>.`,
    };
  }

  const v4Match = IPV4_LOOPBACK_ENDPOINT_RE.exec(trimmed);
  if (v4Match) {
    const port = Number(v4Match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return {
        ok: false,
        code: "INVALID_PORT",
        reason: `Refused llama-rpc endpoint "${trimmed}": port must be in 1..65535.`,
      };
    }
    return {
      ok: true,
      endpoint: { host: "127.0.0.1", port, canonical: `127.0.0.1:${port}` },
    };
  }

  const v6Match = IPV6_LOOPBACK_ENDPOINT_RE.exec(trimmed);
  if (v6Match) {
    const port = Number(v6Match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return {
        ok: false,
        code: "INVALID_PORT",
        reason: `Refused llama-rpc endpoint "${trimmed}": port must be in 1..65535.`,
      };
    }
    return {
      ok: true,
      endpoint: { host: "::1", port, canonical: `[::1]:${port}` },
    };
  }

  // Classify specific rejection reason for clear security audit logs and deterministic tests.
  const bracketHostMatch = /^\[([^\]]+)\]:(\d+)$/.exec(trimmed);
  const plainHostMatch = /^([^:]+):(\d+)$/.exec(trimmed);
  const hostPart = bracketHostMatch?.[1] ?? plainHostMatch?.[1] ?? trimmed;
  const portPart = bracketHostMatch?.[2] ?? plainHostMatch?.[2] ?? null;
  const lowerHost = hostPart.toLowerCase();

  if (
    lowerHost === "0.0.0.0" ||
    lowerHost === "*" ||
    lowerHost === "::" ||
    lowerHost === "0:0:0:0:0:0:0:0" ||
    trimmed.startsWith(":::")
  ) {
    return {
      ok: false,
      code: "WILDCARD_ENDPOINT",
      reason: `Hard-rejected wildcard llama-rpc endpoint "${trimmed}" (CVE-2026-137567): only 127.0.0.1:<port> or [::1]:<port> is permitted.`,
    };
  }

  if (lowerHost === "127.0.0.1" || lowerHost === "::1") {
    if (portPart !== null) {
      return {
        ok: false,
        code: "INVALID_PORT",
        reason: `Refused llama-rpc endpoint "${trimmed}": port must be a canonical integer in 1..65535.`,
      };
    }
    return {
      ok: false,
      code: "INVALID_FORMAT",
      reason: `Refused llama-rpc endpoint "${trimmed}": missing valid loopback port.`,
    };
  }

  if (isIP(hostPart) !== 0) {
    return {
      ok: false,
      code: "NON_LOOPBACK_ENDPOINT",
      reason: `Hard-rejected non-loopback llama-rpc IP endpoint "${trimmed}" (CVE-2026-137567): only 127.0.0.1:<port> or [::1]:<port> is permitted.`,
    };
  }

  if (plainHostMatch || /^[a-z0-9.-]+$/i.test(hostPart)) {
    return {
      ok: false,
      code: "HOSTNAME_ENDPOINT",
      reason: `Hard-rejected hostname llama-rpc endpoint "${trimmed}" (CVE-2026-137567): hostnames (including localhost) are forbidden; use exact 127.0.0.1:<port> or [::1]:<port>.`,
    };
  }

  return {
    ok: false,
    code: "NON_LOOPBACK_ENDPOINT",
    reason: `Hard-rejected llama-rpc endpoint "${trimmed}" (CVE-2026-137567): only 127.0.0.1:<port> or [::1]:<port> is permitted.`,
  };
}

/**
 * Parses the numeric `llama.cpp` build number from `llama-server --version` output or a `b<num>` tag.
 * Returns `null` (fail-closed) when unparseable.
 */
export function parseLlamaCppBuildNumber(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const exactTag = /^b?(\d{4,7})$/i.exec(trimmed);
  if (exactTag) {
    const parsed = Number.parseInt(exactTag[1] ?? "", 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  }

  for (const re of [VERSION_COLON_BUILD_RE, BUILD_WORD_RE, B_TAG_RE]) {
    const match = re.exec(trimmed);
    if (match?.[1]) {
      const parsed = Number.parseInt(match[1], 10);
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    }
  }
  return null;
}

/**
 * Enforces the minimum `llama.cpp` build gate (`>= b12658`) preventing CVE-2026-137567 exploitation.
 * Always fails closed on unparseable/missing version strings and never allows lowering the floor below `12658`.
 */
export function checkLlamaCppRpcBuildGate(
  versionOrBuild: string | number | null | undefined,
  minBuild: number = MIN_SAFE_LLAMA_CPP_RPC_BUILD,
): LlamaRpcBuildGateResult {
  const effectiveMin = Math.max(
    MIN_SAFE_LLAMA_CPP_RPC_BUILD,
    Number.isInteger(minBuild) ? minBuild : MIN_SAFE_LLAMA_CPP_RPC_BUILD,
  );
  const buildNumber = parseLlamaCppBuildNumber(versionOrBuild);
  if (buildNumber === null) {
    return {
      ok: false,
      buildNumber: null,
      minRequiredBuild: effectiveMin,
      code: "LLAMA_CPP_BUILD_UNPARSEABLE",
      reason: `Refused llama-rpc (CVE-2026-137567): could not parse llama.cpp build number (minimum required: b${effectiveMin}).`,
    };
  }
  if (buildNumber < effectiveMin) {
    return {
      ok: false,
      buildNumber,
      minRequiredBuild: effectiveMin,
      code: "LLAMA_CPP_BUILD_TOO_OLD",
      reason: `Refused llama-rpc (CVE-2026-137567): llama.cpp build b${buildNumber} is below minimum safe build b${effectiveMin}.`,
    };
  }
  return {
    ok: true,
    buildNumber,
    minRequiredBuild: effectiveMin,
    reason: `Verified llama.cpp build b${buildNumber} (>= b${effectiveMin}).`,
  };
}

export type ExecFileVersionFn = (
  binaryPath: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: true },
) => Promise<{ stdout: string; stderr: string }>;

function defaultExecFileVersion(
  binaryPath: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: true },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(binaryPath, [...args], { ...options, encoding: "utf8" }, (err, stdout, stderr) => {
      const out = typeof stdout === "string" ? stdout : "";
      const errText = typeof stderr === "string" ? stderr : "";
      if (!err) {
        resolve({ stdout: out, stderr: errText });
        return;
      }
      const combined = `${out}\n${errText}`;
      if (parseLlamaCppBuildNumber(combined) !== null) {
        resolve({ stdout: out, stderr: errText });
        return;
      }
      reject(err);
    });
  });
}

/**
 * Probes `llama-server --version` using `execFile` (zero shell interpolation) and returns the
 * parsed build number, or `null` (fail-closed) if probing or parsing fails.
 */
export async function probeLlamaServerBuildNumber(
  binaryPath: string,
  options?: {
    timeoutMs?: number;
    execFileImpl?: ExecFileVersionFn;
  },
): Promise<number | null> {
  const timeout = Math.max(
    250,
    Math.min(10_000, Math.trunc(options?.timeoutMs ?? VERSION_PROBE_TIMEOUT_MS)),
  );
  const runner = options?.execFileImpl ?? defaultExecFileVersion;
  try {
    const { stdout, stderr } = await runner(binaryPath, ["--version"], {
      timeout,
      maxBuffer: VERSION_PROBE_MAX_BUFFER,
      windowsHide: true,
    });
    return parseLlamaCppBuildNumber(`${stdout}\n${stderr}`);
  } catch {
    return null;
  }
}

/**
 * Returns `true` ONLY when `host` is a strict private-LAN IP literal (RFC 1918, RFC 4193 ULA,
 * or exact loopback `127.0.0.1` / `::1`) OR a strict Tailscale overlay IP (`100.64.0.0/10` or
 * `fd7a:115c:a1e0::/48`).
 *
 * Strictly rejects public IPs, wildcards (`0.0.0.0`, `::`), cloud metadata (`169.254.169.254`),
 * link-local (`fe80::/10`), multicast, zone suffixes (`%`), and all DNS hostnames (zero DNS rebinding).
 */
export function isAllowedRpcTunnelRemoteHost(host: unknown): boolean {
  if (typeof host !== "string") return false;
  const trimmed = host.trim();
  if (!trimmed || trimmed.includes("%") || /\s/.test(trimmed)) return false;
  const clean = trimmed.replace(/^\[(.*)\]$/, "$1");
  const kind = isIP(clean);
  if (kind === 0) return false;
  if (clean === "0.0.0.0" || clean === "::") return false;
  if (isStrictTailscaleIp(clean)) return true;
  if (kind === 4 && clean.startsWith("127.") && clean !== "127.0.0.1") return false;
  return isWireGuardPrivateIp(clean);
}

/**
 * Validates a tunnel specification (`mtls` or `ssh`) fail-closed:
 * - Enforces `fullMirrorTrusted === true`.
 * - Enforces private-LAN or Tailscale overlay IP literal `remoteHost`.
 * - Enforces strict loopback `localEndpoint` (when present or required).
 * - For `mtls`: enforces pre-transmit 64-hex DER SHA-256 cert pin + client PEM cert/key + valid remotePort.
 * - For `ssh`: enforces `strictHostKeyChecking === true`, strict loopback `remoteLoopbackTarget`, valid `sshPort`,
 *   and safe optional username / host key fingerprint.
 */
export function validateLlamaRpcTunnelSpec(
  spec: LlamaRpcTunnelSpec,
  options: { requireLocalEndpoint?: boolean } = {},
): LlamaRpcTunnelValidationResult {
  if (!spec || typeof spec !== "object") {
    return {
      ok: false,
      code: "UNAUTHENTICATED_RPC_ENDPOINT",
      reason: "llama-rpc tunnel specification is required; unencrypted/unauthenticated RPC is forbidden.",
    };
  }

  if (spec.fullMirrorTrusted !== true) {
    return {
      ok: false,
      code: "UNTRUSTED_PEER",
      reason: "Refused llama-rpc tunnel: peer MUST have explicit fullMirrorTrusted: true.",
    };
  }

  const remoteHost = typeof spec.remoteHost === "string" ? spec.remoteHost.trim().replace(/^\[(.*)\]$/, "$1") : "";
  if (!isAllowedRpcTunnelRemoteHost(remoteHost)) {
    return {
      ok: false,
      code: "DISALLOWED_REMOTE_HOST",
      reason: `Refused llama-rpc tunnel target "${String(spec.remoteHost)}": only private-LAN or Tailscale overlay IP literals are permitted.`,
    };
  }

  let parsedLocal: LlamaRpcLoopbackEndpoint | null = null;
  if (spec.localEndpoint !== undefined) {
    const ep = parseStrictLoopbackRpcEndpoint(spec.localEndpoint);
    if (!ep.ok) {
      return { ok: false, code: ep.code, reason: ep.reason };
    }
    parsedLocal = ep.endpoint;
  } else if (options.requireLocalEndpoint || spec.mode === "ssh") {
    return {
      ok: false,
      code: "INVALID_FORMAT",
      reason: "llama-rpc tunnel requires an explicit loopback localEndpoint (127.0.0.1:<port> or [::1]:<port>).",
    };
  }

  if (spec.mode === "mtls") {
    if (!Number.isInteger(spec.remotePort) || spec.remotePort < 1 || spec.remotePort > 65535) {
      return {
        ok: false,
        code: "INVALID_PORT",
        reason: `Refused mTLS llama-rpc tunnel: invalid remotePort ${String(spec.remotePort)}.`,
      };
    }
    const pin = normalizeCertFingerprintSha256(spec.expectedServerCertSha256);
    if (!pin) {
      return {
        ok: false,
        code: "INVALID_CERT_PIN",
        reason: "Refused mTLS llama-rpc tunnel: requires a valid 64-hex DER SHA-256 expectedServerCertSha256 pin.",
      };
    }
    if (
      typeof spec.clientCertPem !== "string" ||
      !spec.clientCertPem.includes("BEGIN CERTIFICATE") ||
      typeof spec.clientKeyPem !== "string" ||
      !spec.clientKeyPem.includes("PRIVATE KEY")
    ) {
      return {
        ok: false,
        code: "MISSING_MTLS_CREDENTIALS",
        reason: "Refused mTLS llama-rpc tunnel: valid clientCertPem and clientKeyPem are required.",
      };
    }
    return {
      ok: true,
      mode: "mtls",
      localEndpoint: parsedLocal,
      remoteHost,
      normalizedCertSha256: pin,
    };
  }

  if (spec.mode === "ssh") {
    if (spec.strictHostKeyChecking !== true) {
      return {
        ok: false,
        code: "INSECURE_SSH_CONFIG",
        reason: "Refused SSH llama-rpc tunnel: strictHostKeyChecking must be strictly true.",
      };
    }
    const sshPort = spec.sshPort ?? 22;
    if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) {
      return {
        ok: false,
        code: "INVALID_PORT",
        reason: `Refused SSH llama-rpc tunnel: invalid sshPort ${String(sshPort)}.`,
      };
    }
    const remoteTarget = parseStrictLoopbackRpcEndpoint(spec.remoteLoopbackTarget);
    if (!remoteTarget.ok) {
      return {
        ok: false,
        code: remoteTarget.code,
        reason: `Refused SSH llama-rpc tunnel remoteLoopbackTarget: ${remoteTarget.reason}`,
      };
    }
    if (spec.sshUser !== undefined && !SSH_USER_RE.test(spec.sshUser)) {
      return {
        ok: false,
        code: "INSECURE_SSH_CONFIG",
        reason: `Refused SSH llama-rpc tunnel: invalid sshUser "${spec.sshUser}".`,
      };
    }
    if (
      spec.expectedHostKeyFingerprint !== undefined &&
      !SSH_FINGERPRINT_RE.test(spec.expectedHostKeyFingerprint.trim())
    ) {
      return {
        ok: false,
        code: "INSECURE_SSH_CONFIG",
        reason: "Refused SSH llama-rpc tunnel: expectedHostKeyFingerprint must be SHA256:<base64> or 64-hex.",
      };
    }
    return {
      ok: true,
      mode: "ssh",
      localEndpoint: parsedLocal,
      remoteHost,
    };
  }

  return {
    ok: false,
    code: "UNAUTHENTICATED_RPC_ENDPOINT",
    reason: `Refused unsupported llama-rpc tunnel mode "${String((spec as { mode?: unknown }).mode)}": only "mtls" or "ssh" is permitted.`,
  };
}

/**
 * Builds hardened `ssh` CLI arguments for a loopback-only `-L` port forward (`BatchMode=yes`,
 * `StrictHostKeyChecking=yes`, `ExitOnForwardFailure=yes`, `GatewayPorts=no`).
 */
export function buildSshLoopbackForwardArgs(spec: LlamaRpcSshTunnelSpec): string[] {
  const checked = validateLlamaRpcTunnelSpec(spec, { requireLocalEndpoint: true });
  if (!checked.ok || !checked.localEndpoint) {
    throw new Error(checked.ok ? "Missing local loopback endpoint." : checked.reason);
  }
  const remoteLoop = parseStrictLoopbackRpcEndpoint(spec.remoteLoopbackTarget);
  if (!remoteLoop.ok) {
    throw new Error(remoteLoop.reason);
  }
  const sshPort = spec.sshPort ?? 22;
  const hostTarget = spec.sshUser ? `${spec.sshUser}@${checked.remoteHost}` : checked.remoteHost;
  return [
    "-N",
    "-T",
    "-p",
    String(sshPort),
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "GatewayPorts=no",
    "-L",
    `${checked.localEndpoint.canonical}:${remoteLoop.endpoint.canonical}`,
    hostTarget,
  ];
}

interface InternalTunnelEntry {
  readonly record: ActiveLlamaRpcTunnel;
  readonly server?: NetServer;
  readonly localSockets: Set<Socket>;
  readonly remoteSockets: Set<TLSSocket>;
  readonly teardown?: () => Promise<void> | void;
  readonly stats?: LlamaRpcTunnelStats;
}

/** v8.2: live per-tunnel pre-transmit pin / PQC counters (mTLS tunnels only). */
export interface LlamaRpcTunnelStats {
  connections: number;
  pinnedConnections: number;
  rejectedConnections: number;
  bytesForwardedToRemote: number;
  lastNegotiatedGroup: string | null;
  lastNegotiatedProtocol: string | null;
  lastRejectReason: string | null;
}

/**
 * Manages authenticated loopback-only `llama-rpc` tunnels (`mTLS` pre-transmit-pinned proxy
 * or validated `SSH` loopback port-forward) with an instant `< 100 ms` privacy kill-switch.
 *
 * Strictly lazy: zero timers created on construction or while idle.
 */
export class LlamaRpcTunnelManager {
  private readonly tunnels = new Map<string, InternalTunnelEntry>();
  private readonly now: () => number;
  private locked = false;
  private revoked = false;
  private lockReason: string | null = null;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  isLocked(): boolean {
    return this.locked || this.revoked;
  }

  isRevoked(): boolean {
    return this.revoked;
  }

  getLockReason(): string | null {
    return this.lockReason;
  }

  activeTunnelCount(): number {
    return this.tunnels.size;
  }

  listTunnels(): ActiveLlamaRpcTunnel[] {
    return [...this.tunnels.values()].map((entry) => ({ ...entry.record }));
  }

  /** v8.2: live pre-transmit pin / `X25519MLKEM768` counters for an mTLS tunnel. */
  getTunnelStats(id: string): LlamaRpcTunnelStats | null {
    const stats = this.tunnels.get(id)?.stats;
    return stats ? { ...stats } : null;
  }

  /**
   * Explicitly releases a transient `"hands-off"` or `"screen-lock"` lock.
   * Refuses if the manager was permanently `"revoked"` via `onPrivacyBoundary("revoked")`.
   */
  releasePrivacyBoundary(): boolean {
    if (this.revoked) return false;
    this.locked = false;
    this.lockReason = null;
    return true;
  }

  private assertNotLocked(): void {
    if (this.revoked) {
      throw new Error(
        `Refused llama-rpc tunnel allocation: tunnel manager was permanently revoked (${this.lockReason ?? "revoked"}).`,
      );
    }
    if (this.locked) {
      throw new Error(
        `Refused llama-rpc tunnel allocation: kill-switch / privacy boundary active (${this.lockReason ?? "locked"}).`,
      );
    }
  }

  /**
   * Opens a real local loopback TCP proxy (`127.0.0.1:<port>` or `[::1]:<port>`) forwarding
   * exclusively over mutually authenticated TLS (`mTLS`) to a private-LAN / Tailscale remote IP.
   *
   * Pre-transmit pinning invariant: the local TCP socket stays paused until `tlsSocket` emits
   * `secureConnect` AND `peerCert.raw` matches `expectedServerCertSha256` in constant time.
   * Zero application bytes are transmitted to an unpinned or mismatched peer!
   */
  async openMtlsTunnel(spec: LlamaRpcMtlsTunnelSpec): Promise<ActiveLlamaRpcTunnel> {
    this.assertNotLocked();
    const check = validateLlamaRpcTunnelSpec(spec, { requireLocalEndpoint: false });
    if (!check.ok || !check.normalizedCertSha256) {
      throw new Error(check.ok ? "Missing normalized SHA-256 certificate pin." : check.reason);
    }

    const listenHost: "127.0.0.1" | "::1" = check.localEndpoint?.host ?? "127.0.0.1";
    const listenPort = check.localEndpoint?.port ?? 0;
    const expectedPin = check.normalizedCertSha256;
    const connectTimeoutMs = Math.max(500, Math.trunc(spec.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS));
    const localSockets = new Set<Socket>();
    const remoteSockets = new Set<TLSSocket>();
    const id = spec.id?.trim() || `rpc-mtls-${randomUUID().slice(0, 8)}`;
    const stats: LlamaRpcTunnelStats = {
      connections: 0,
      pinnedConnections: 0,
      rejectedConnections: 0,
      bytesForwardedToRemote: 0,
      lastNegotiatedGroup: null,
      lastNegotiatedProtocol: null,
      lastRejectReason: null,
    };

    const server = createServer((localSock) => {
      if (this.isLocked()) {
        localSock.destroy();
        return;
      }
      stats.connections += 1;
      // Pause incoming client bytes until peer TLS DER SHA-256 pin is verified (pre-transmit!).
      localSock.pause();
      localSockets.add(localSock);

      let pinVerified = false;
      const tlsSock = tlsConnect({
        host: check.remoteHost,
        port: spec.remotePort,
        cert: spec.clientCertPem,
        key: spec.clientKeyPem,
        ...(spec.caCertPem ? { ca: spec.caCertPem } : {}),
        rejectUnauthorized: Boolean(spec.caCertPem),
        checkServerIdentity: (_host, cert) => {
          if (!cert.raw || cert.raw.length === 0) {
            return new Error("Remote llama-rpc mTLS peer presented no certificate.");
          }
          const actual = derSha256Upper(cert.raw);
          if (!constantTimePinEqual(actual, expectedPin)) {
            return new Error(
              `Remote llama-rpc mTLS certificate fingerprint mismatch (expected ${expectedPin.slice(0, 12)}…, got ${actual.slice(0, 12)}…).`,
            );
          }
          return undefined;
        },
        timeout: connectTimeoutMs,
        // v8.2: llama.cpp `rpc-server` traffic rides strictly inside TLS 1.3 `X25519MLKEM768`.
        ...buildPqcTlsClientOptions(),
      });
      remoteSockets.add(tlsSock);

      const reject = (reason: string): void => {
        stats.rejectedConnections += 1;
        stats.lastRejectReason = reason;
        cleanupBoth();
      };

      const cleanupBoth = (): void => {
        localSockets.delete(localSock);
        remoteSockets.delete(tlsSock);
        if (!localSock.destroyed) localSock.destroy();
        if (!tlsSock.destroyed) tlsSock.destroy();
      };

      tlsSock.once("secureConnect", () => {
        if (this.isLocked()) {
          cleanupBoth();
          return;
        }
        try {
          const info = assertPqcTlsHandshake(tlsSock, { role: "client", context: "llama-rpc tunnel" });
          stats.lastNegotiatedGroup = info.groupName;
          stats.lastNegotiatedProtocol = info.protocol;
        } catch (err) {
          reject(err instanceof Error ? err.message : String(err));
          return;
        }
        const peerCert = tlsSock.getPeerCertificate(true);
        if (!peerCert.raw || peerCert.raw.length === 0) {
          reject("Remote llama-rpc mTLS peer presented no certificate.");
          return;
        }
        const actualSha = derSha256Upper(peerCert.raw);
        if (!constantTimePinEqual(actualSha, expectedPin)) {
          reject("Remote llama-rpc mTLS certificate fingerprint mismatch.");
          return;
        }
        pinVerified = true;
        stats.pinnedConnections += 1;
        localSock.on("data", (chunk: Buffer) => {
          stats.bytesForwardedToRemote += chunk.length;
        });
        localSock.pipe(tlsSock);
        tlsSock.pipe(localSock);
        localSock.resume();
      });

      tlsSock.on("timeout", () => reject("Remote llama-rpc mTLS connect timed out."));
      tlsSock.on("error", (err) => {
        if (!pinVerified) reject(err.message);
        else cleanupBoth();
      });
      tlsSock.on("close", () => {
        remoteSockets.delete(tlsSock);
        if (!localSock.destroyed) localSock.destroy();
      });
      localSock.on("error", cleanupBoth);
      localSock.on("close", () => {
        localSockets.delete(localSock);
        if (!pinVerified || !tlsSock.destroyed) tlsSock.destroy();
      });
    });
    server.unref();

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(listenPort, listenHost, () => {
        server.off("error", reject);
        resolve();
      });
    });

    // Guard against concurrent killAll() raced while server.listen() was pending.
    if (this.isLocked()) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      this.assertNotLocked();
    }

    const addr = server.address() as AddressInfo;
    const canonical =
      listenHost === "::1" ? `[::1]:${addr.port}` : `127.0.0.1:${addr.port}`;
    const record: ActiveLlamaRpcTunnel = {
      id,
      mode: "mtls",
      localEndpoint: canonical,
      host: listenHost,
      port: addr.port,
      remoteHost: check.remoteHost,
      remotePort: spec.remotePort,
      expectedServerCertSha256: expectedPin,
      openedAtMs: this.now(),
    };
    this.tunnels.set(id, { record, server, localSockets, remoteSockets, stats });
    return { ...record };
  }

  /**
   * Registers an explicit SSH loopback port-forward tunnel after validating trust,
   * strict host key checking, private-LAN/Tailscale target IP, and loopback endpoints.
   */
  registerSshTunnel(spec: LlamaRpcSshTunnelSpec): ActiveLlamaRpcTunnel {
    this.assertNotLocked();
    const check = validateLlamaRpcTunnelSpec(spec, { requireLocalEndpoint: true });
    if (!check.ok || !check.localEndpoint) {
      throw new Error(check.ok ? "Missing local loopback endpoint." : check.reason);
    }
    const sshArgs = buildSshLoopbackForwardArgs(spec);
    const id = spec.id?.trim() || `rpc-ssh-${randomUUID().slice(0, 8)}`;
    const record: ActiveLlamaRpcTunnel = {
      id,
      mode: "ssh",
      localEndpoint: check.localEndpoint.canonical,
      host: check.localEndpoint.host,
      port: check.localEndpoint.port,
      remoteHost: check.remoteHost,
      remoteLoopbackTarget: spec.remoteLoopbackTarget,
      sshArgs,
      openedAtMs: this.now(),
    };
    this.tunnels.set(id, {
      record,
      localSockets: new Set(),
      remoteSockets: new Set(),
      teardown: spec.teardown,
    });
    return { ...record };
  }

  /**
   * Instant Kill-Switch: immediately destroys all active local/remote sockets, closes all
   * loopback tunnel listeners, runs SSH teardown hooks, and (by default) locks the manager
   * against any new tunnel allocations. Guaranteed to finish in `< 100 ms`.
   */
  async killAll(
    reason = "manual-kill",
    options: { lock?: boolean; revoke?: boolean } = {},
  ): Promise<LlamaRpcKillResult> {
    const startedAt = performance.now();
    const shouldRevoke = options.revoke === true;
    const shouldLock = shouldRevoke || options.lock !== false;
    if (shouldRevoke) {
      this.revoked = true;
    }
    if (shouldLock) {
      this.locked = true;
      this.lockReason = reason;
    }

    const entries = [...this.tunnels.values()];
    this.tunnels.clear();

    const teardownPromises: Promise<void>[] = [];
    for (const entry of entries) {
      for (const sock of entry.localSockets) {
        try {
          sock.destroy();
        } catch {
          // Best-effort instant socket destroy.
        }
      }
      entry.localSockets.clear();
      for (const tlsSock of entry.remoteSockets) {
        try {
          tlsSock.destroy();
        } catch {
          // Best-effort instant TLS socket destroy.
        }
      }
      entry.remoteSockets.clear();

      if (entry.server) {
        const srv = entry.server;
        teardownPromises.push(
          new Promise<void>((resolve) => {
            try {
              srv.close(() => resolve());
            } catch {
              resolve();
            }
          }),
        );
      }

      if (entry.teardown) {
        const fn = entry.teardown;
        teardownPromises.push(
          Promise.resolve()
            .then(() => fn())
            .catch(() => undefined),
        );
      }
    }

    if (teardownPromises.length > 0) {
      await Promise.race([
        Promise.all(teardownPromises).then(() => undefined),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, KILL_TEARDOWN_CAP_MS);
          timer.unref?.();
        }),
      ]);
    }

    return {
      killedCount: entries.length,
      durationMs: Number((performance.now() - startedAt).toFixed(2)),
      reason,
      locked: this.locked,
      revoked: this.revoked,
    };
  }

  /**
   * Privacy-boundary kill-switch (`hands-off` | `screen-lock` | `revoked`):
   * tears down every active RPC tunnel and immediately refuses new allocations in `< 100 ms`.
   */
  async onPrivacyBoundary(boundary: LlamaRpcPrivacyBoundary): Promise<LlamaRpcKillResult> {
    return this.killAll(`privacy-boundary:${boundary}`, {
      lock: true,
      revoke: boundary === "revoked",
    });
  }
}

/**
 * Builds `["--rpc", "127.0.0.1:<p1>,127.0.0.1:<p2>"]` ONLY when EVERY security gate passes:
 * 1. `handsOff !== true` and `manager` is neither locked nor revoked.
 * 2. `llamaCppBuild >= b12658` (CVE-2026-137567 build floor).
 * 3. Every tunnel passes `validateLlamaRpcTunnelSpec` (`fullMirrorTrusted: true`, private-LAN /
 *    Tailscale remote IP, strict loopback `127.0.0.1:<port>` or `[::1]:<port>` local endpoint,
 *    and pre-transmit 64-hex mTLS cert pin OR strict-host-key SSH loopback forward).
 */
export function buildSafeLlamaRpcArgs(
  input: BuildSafeLlamaRpcArgsInput,
): BuildSafeLlamaRpcArgsResult {
  if (input.handsOff === true) {
    return {
      ok: false,
      args: [],
      code: "HANDS_OFF",
      reason: "Refused llama-rpc (--rpc): Hands-Off / privacy lock is active.",
    };
  }
  if (input.manager?.isRevoked()) {
    return {
      ok: false,
      args: [],
      code: "TUNNEL_MANAGER_REVOKED",
      reason: `Refused llama-rpc (--rpc): tunnel manager was revoked (${input.manager.getLockReason() ?? "revoked"}).`,
    };
  }
  if (input.manager?.isLocked()) {
    return {
      ok: false,
      args: [],
      code: "TUNNEL_MANAGER_LOCKED",
      reason: `Refused llama-rpc (--rpc): tunnel manager kill-switch is active (${input.manager.getLockReason() ?? "locked"}).`,
    };
  }

  const buildCheck = checkLlamaCppRpcBuildGate(input.llamaCppBuild, input.minBuild);
  if (!buildCheck.ok || buildCheck.buildNumber === null) {
    return {
      ok: false,
      args: [],
      code: buildCheck.code ?? "LLAMA_CPP_BUILD_UNPARSEABLE",
      reason: buildCheck.reason,
    };
  }

  if (!Array.isArray(input.tunnels) || input.tunnels.length === 0) {
    return {
      ok: false,
      args: [],
      code: "EMPTY_TUNNELS",
      reason: "Refused llama-rpc (--rpc): at least one authenticated loopback tunnel is required.",
    };
  }

  const endpoints: string[] = [];
  const seen = new Set<string>();
  for (const tunnel of input.tunnels) {
    const check = validateLlamaRpcTunnelSpec(tunnel, { requireLocalEndpoint: true });
    if (!check.ok || !check.localEndpoint) {
      return {
        ok: false,
        args: [],
        code: check.ok ? "INVALID_FORMAT" : check.code,
        reason: check.ok ? "Missing loopback localEndpoint." : check.reason,
      };
    }
    if (!seen.has(check.localEndpoint.canonical)) {
      seen.add(check.localEndpoint.canonical);
      endpoints.push(check.localEndpoint.canonical);
    }
  }

  return {
    ok: true,
    args: ["--rpc", endpoints.join(",")],
    endpoints,
    buildNumber: buildCheck.buildNumber,
  };
}

/**
 * H3 Seam 5: `DistributedInferenceFabric` implementation backed by `LlamaRpcTunnelManager`
 * and `buildSafeLlamaRpcArgs` (`llama-rpc` today, drop-in compatible with `Prima.cpp` and `exo`
 * tomorrow while inheriting CVE-2026-137567 build gating, loopback-only tunnels, and `<100 ms`
 * kill-switch teardown).
 */
export class LlamaRpcDistributedFabric implements DistributedInferenceFabric {
  readonly fabricId: string;
  readonly backend: DistributedInferenceBackendKind;
  private readonly manager: LlamaRpcTunnelManager;
  private readonly tunnels: readonly LlamaRpcTunnelSpec[];
  private readonly llamaCppBuild: string | number | null;
  private readonly vramByTunnelId: ReadonlyMap<string, number>;

  constructor(options: {
    fabricId?: string;
    backend?: DistributedInferenceBackendKind;
    manager: LlamaRpcTunnelManager;
    tunnels: readonly LlamaRpcTunnelSpec[];
    llamaCppBuild?: string | number | null;
    vramByTunnelId?: ReadonlyMap<string, number>;
  }) {
    this.fabricId = options.fabricId ?? `fabric-${randomUUID().slice(0, 8)}`;
    this.backend = options.backend ?? "llama-rpc";
    this.manager = options.manager;
    this.tunnels = [...options.tunnels];
    this.llamaCppBuild = options.llamaCppBuild ?? null;
    this.vramByTunnelId = options.vramByTunnelId ?? new Map();
  }

  listNodes(): DistributedFabricNode[] {
    if (this.manager.isLocked() || this.manager.isRevoked()) return [];
    const nodes: DistributedFabricNode[] = [];
    for (let i = 0; i < this.tunnels.length; i += 1) {
      const t = this.tunnels[i];
      if (!t) continue;
      const check = validateLlamaRpcTunnelSpec(t, { requireLocalEndpoint: true });
      if (!check.ok || !check.localEndpoint) continue;
      const nodeId = t.id ?? `node-${i + 1}`;
      nodes.push({
        nodeId,
        backend: this.backend,
        loopbackEndpoint: check.localEndpoint.canonical,
        fullMirrorTrusted: t.fullMirrorTrusted,
        availableVramBytes: this.vramByTunnelId.get(nodeId) ?? 0,
        healthy: true,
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
      lockedOrRevoked: this.manager.isLocked() || this.manager.isRevoked(),
      activeNodes,
      totalAvailableVramBytes,
    };
  }

  resolveCliArgs(options: { handsOff?: boolean } = {}): {
    ok: boolean;
    args: string[];
    reason?: string;
  } {
    if (this.backend !== "llama-rpc") {
      if (options.handsOff === true || this.manager.isLocked() || this.manager.isRevoked()) {
        return {
          ok: false,
          args: [],
          reason: `Refused distributed fabric "${this.backend}": Hands-Off or kill-switch active.`,
        };
      }
      const nodes = this.listNodes();
      if (nodes.length === 0) {
        return { ok: false, args: [], reason: `No healthy trusted nodes in "${this.backend}" fabric.` };
      }
      return {
        ok: true,
        args: ["--distributed-fabric", this.backend, "--fabric-nodes", nodes.map((n) => n.loopbackEndpoint).join(",")],
      };
    }
    const res = buildSafeLlamaRpcArgs({
      tunnels: this.tunnels,
      llamaCppBuild: this.llamaCppBuild,
      manager: this.manager,
      handsOff: options.handsOff,
    });
    return res.ok
      ? { ok: true, args: res.args }
      : { ok: false, args: [], reason: res.reason };
  }

  async killAll(reason: string): Promise<{ closedCount: number }> {
    const res = await this.manager.killAll(reason, { lock: true });
    return { closedCount: res.killedCount };
  }
}
