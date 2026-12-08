import { execFile } from "node:child_process";
import { isIP } from "node:net";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import type {
  PrivateMeshDiscoveryResult,
  PrivateMeshEndpointInput,
  PrivateMeshInterface,
  PrivateMeshKind,
  PrivateMeshRecommendedEndpoint,
  PrivateMeshValidationCode,
  PrivateMeshValidationResult,
} from "../shared/tailscaleMesh.ts";
import { encodeQrMatrix, type QrMatrix } from "./qrCode.ts";
import { parseIpv6Groups } from "./workerMesh.ts";

/**
 * Tailscale & WireGuard Private Mesh discovery, strict pre-transmit certificate-pinning
 * validation (zero raw-subnet trust), and `astranavi://pair-mesh?...` deep-link builder.
 */

const SHA256_HEX_64_RE = /^[0-9A-Fa-f]{64}$/;
const SHA256_COLON_RE = /^[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){31}$/;
const TAILSCALE_MAGICDNS_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/i;
const PAIRING_TOKEN_RE = /^[A-Za-z0-9_-]{6,64}$/;
const WIREGUARD_IFACE_RE = /^(?:wg\d*|wireguard[\w-]*)$/i;
const TAILSCALE_PROBE_TIMEOUT_MS = 3_000;
const TAILSCALE_PROBE_MAX_BYTES = 512 * 1024;

export interface TailscaleStatusProbeResult {
  installed: boolean;
  running: boolean;
  backendState: string | null;
  magicDnsHost: string | null;
  tailscaleIps: string[];
}

export interface DiscoverPrivateMeshOptions {
  stationPort?: number | null;
  stationRunning?: boolean;
  certFingerprintSha256?: string | null;
  /** Injectable for deterministic unit tests (defaults to `os.networkInterfaces()`). */
  getNetworkInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  /** Injectable read-only `tailscale status --json` probe override for unit tests. */
  probeTailscaleStatus?: () => Promise<TailscaleStatusProbeResult>;
}

/** True when `ip` is a valid IPv4 address in RFC 6598 CGNAT space (`100.64.0.0/10`, used by Tailscale). */
export function isTailscaleCgnatIpv4(ip: string): boolean {
  const clean = ip.trim();
  if (isIP(clean) !== 4) return false;
  const parts = clean.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a = -1, b = -1] = parts;
  return a === 100 && b >= 64 && b <= 127;
}

/** True when `ip` is a valid Tailscale IPv6 ULA address (`fd7a:115c:a1e0::/48`). */
export function isTailscaleIpv6(ip: string): boolean {
  const clean = ip.trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(clean) !== 6) return false;
  const groups = parseIpv6Groups(clean);
  return (
    groups !== null &&
    groups[0] === 0xfd7a &&
    groups[1] === 0x115c &&
    groups[2] === 0xa1e0
  );
}

/** True when `ip` is a valid RFC 4193 IPv6 Unique Local Address (`fc00::/7`, excluding link-local `fe80::/10` and multicast `ff00::/8`). */
export function isPrivateUlaIpv6(ip: string): boolean {
  const clean = ip.trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(clean) !== 6) return false;
  const groups = parseIpv6Groups(clean);
  return groups !== null && ((groups[0] ?? 0) & 0xfe00) === 0xfc00;
}

/** True when `host` is a syntactically valid Tailscale MagicDNS hostname (`*.ts.net`). */
export function isTailscaleMagicDnsHost(host: string): boolean {
  const clean = host.trim().replace(/\.$/, "");
  if (!clean || clean.length > 253) return false;
  return TAILSCALE_MAGICDNS_RE.test(clean);
}

/**
 * True when `ip` is a private WireGuard / VPN / loopback address reachable by Station
 * (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `127.0.0.0/8`,
 * `::1`, or RFC 4193 ULA `fc00::/7` including Tailscale `fd7a:115c:a1e0::/48`).
 * Strictly rejects IPv4 link-local (`169.254/16`), IPv6 link-local (`fe80::/10`),
 * multicast (`ff00::/8`), and public addresses.
 */
export function isWireGuardPrivateIp(ip: string): boolean {
  const clean = ip.trim().replace(/^\[|\]$/g, "");
  const kind = isIP(clean);
  if (kind === 4) {
    const parts = clean.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return false;
    }
    const [a = -1, b = -1] = parts;
    return (
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a === 127
    );
  }
  if (kind === 6) {
    const groups = parseIpv6Groups(clean);
    if (!groups) return false;
    const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) {
      return true;
    }
    return (g0 & 0xfe00) === 0xfc00;
  }
  return false;
}

function isValidOneTimePairingToken(token: string): boolean {
  return (
    PAIRING_TOKEN_RE.test(token) &&
    !/^bearer(?:[\s:_-]|$)/i.test(token) &&
    !token.startsWith("astra_tok_")
  );
}

/**
 * Validates and normalizes a DER SHA-256 certificate fingerprint to 64 uppercase hex characters.
 * Accepts either continuous 64-hex or 32 colon-separated hex octets; returns `null` otherwise.
 */
export function normalizeCertFingerprintSha256(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (SHA256_HEX_64_RE.test(trimmed)) {
    return trimmed.toUpperCase();
  }
  if (SHA256_COLON_RE.test(trimmed)) {
    return trimmed.replaceAll(":", "").toUpperCase();
  }
  return null;
}

/**
 * Strict fail-closed validator for Private Mesh endpoints.
 * Enforces HTTPS, private mesh host ranges (`100.64.0.0/10`, `*.ts.net`, RFC 1918 / ULA / loopback),
 * AND a full 64-hex DER SHA-256 certificate fingerprint (ZERO raw-subnet trust).
 */
export function validatePrivateMeshEndpoint(
  input: PrivateMeshEndpointInput,
): PrivateMeshValidationResult {
  const rawAddr = typeof input.addr === "string" ? input.addr.trim() : "";
  if (!rawAddr || rawAddr.length > 512) {
    return {
      ok: false,
      code: "invalid-url",
      reason: "Enter a valid HTTPS Private Mesh Station address (e.g. https://100.x.y.z:47821).",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawAddr);
  } catch {
    return {
      ok: false,
      code: "invalid-url",
      reason: "Enter a valid HTTPS Private Mesh Station address (e.g. https://100.x.y.z:47821).",
    };
  }

  if (parsed.protocol !== "https:") {
    return {
      ok: false,
      code: "insecure-scheme",
      reason: "Private mesh Station addresses must use https:// with TLS certificate pinning.",
    };
  }

  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname && parsed.pathname !== "/")
  ) {
    return {
      ok: false,
      code: "forbidden-url-parts",
      reason: "Station mesh address must contain only https://host:port with no credentials, path, or query.",
    };
  }

  const rawPort = parsed.port;
  const port = rawPort ? Number(rawPort) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      ok: false,
      code: "invalid-port",
      reason: "Station mesh port must be between 1 and 65535.",
    };
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const isCgnat = isTailscaleCgnatIpv4(host);
  const isTsIpv6 = isTailscaleIpv6(host);
  const isMagicDns = isTailscaleMagicDnsHost(host);
  const isWgPrivate = isWireGuardPrivateIp(host);
  const isLoopback = host === "127.0.0.1" || host === "::1";

  const requestedMesh = input.mesh;
  if (
    requestedMesh !== undefined &&
    requestedMesh !== "tailscale" &&
    requestedMesh !== "wireguard"
  ) {
    return {
      ok: false,
      code: "invalid-mesh-kind",
      reason: 'Private mesh type must be "tailscale" or "wireguard".',
    };
  }

  let mesh: PrivateMeshKind;
  if (requestedMesh === "tailscale") {
    if (!isCgnat && !isTsIpv6 && !isMagicDns && !isLoopback) {
      return {
        ok: false,
        code: "disallowed-host",
        reason:
          "Tailscale endpoints must use a 100.64.0.0/10 Tailscale IPv4, fd7a:115c:a1e0::/48 Tailscale IPv6, or *.ts.net MagicDNS hostname.",
      };
    }
    mesh = "tailscale";
  } else if (requestedMesh === "wireguard") {
    if (!isWgPrivate) {
      return {
        ok: false,
        code: "disallowed-host",
        reason:
          "WireGuard endpoints must use a private tunnel IPv4 (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10), RFC 4193 IPv6 ULA (fc00::/7), or loopback.",
      };
    }
    mesh = "wireguard";
  } else {
    if (isCgnat || isTsIpv6 || isMagicDns) {
      mesh = "tailscale";
    } else if (isWgPrivate) {
      mesh = "wireguard";
    } else {
      return {
        ok: false,
        code: "disallowed-host",
        reason:
          "Refused public or unrecognized endpoint. Use a Tailscale (100.64.0.0/10, fd7a:115c:a1e0::/48, or *.ts.net) or private WireGuard address.",
      };
    }
  }

  // Zero raw-subnet trust: EVERY private mesh endpoint (including 100.64.0.0/10 and *.ts.net)
  // MUST carry a full 64-hex DER SHA-256 certificate fingerprint for pre-transmit TLS pinning.
  const rawFp = input.certFingerprintSha256;
  if (typeof rawFp !== "string" || !rawFp.trim()) {
    return {
      ok: false,
      code: "missing-cert-fingerprint",
      reason:
        "Private mesh endpoints (including 100.64.0.0/10 and *.ts.net) strictly require a 64-hex SHA-256 TLS certificate fingerprint; raw-subnet trust is never allowed.",
    };
  }
  const normalizedFp = normalizeCertFingerprintSha256(rawFp);
  if (!normalizedFp) {
    return {
      ok: false,
      code: "invalid-cert-fingerprint",
      reason:
        "Certificate fingerprint must be a full 64-character SHA-256 hex digest (pre-transmit TLS pin).",
    };
  }

  const hostPart = isIP(host) === 6 ? `[${host}]` : host.toLowerCase();
  const normalizedAddr = `https://${hostPart}:${port}`;
  return {
    ok: true,
    normalizedAddr,
    host: host.toLowerCase(),
    port,
    mesh,
    certFingerprintSha256: normalizedFp,
    isMagicDns,
  };
}

export interface BuildMeshPairingDeepLinkInput {
  addr: string;
  certFingerprintSha256: string | null | undefined;
  token: string;
  mesh: PrivateMeshKind;
}

export type BuildMeshPairingDeepLinkResult =
  | {
      ok: true;
      deepLink: string;
      qrMatrix: QrMatrix;
      normalizedAddr: string;
      certFingerprintSha256: string;
      mesh: PrivateMeshKind;
      token: string;
    }
  | {
      ok: false;
      code: PrivateMeshValidationCode;
      reason: string;
    };

/**
 * Builds a pinned `astranavi://pair-mesh?...` pairing deep link & QR matrix using a short-lived
 * one-time pairing code (never a long-lived Bearer token) and a mandatory 64-hex TLS fingerprint.
 */
export function buildMeshPairingDeepLink(
  input: BuildMeshPairingDeepLinkInput,
): BuildMeshPairingDeepLinkResult {
  const checked = validatePrivateMeshEndpoint({
    addr: input.addr,
    certFingerprintSha256: input.certFingerprintSha256,
    mesh: input.mesh,
  });
  if (!checked.ok) return checked;

  const cleanToken = typeof input.token === "string" ? input.token.trim() : "";
  if (!isValidOneTimePairingToken(cleanToken)) {
    return {
      ok: false,
      code: "invalid-token",
      reason: "Pairing token must be a short-lived one-time pairing code (6-64 URL-safe characters).",
    };
  }

  const deepLink =
    `astranavi://pair-mesh?addr=${encodeURIComponent(checked.normalizedAddr)}` +
    `&fp=${encodeURIComponent(checked.certFingerprintSha256)}` +
    `&token=${encodeURIComponent(cleanToken)}` +
    `&mesh=${encodeURIComponent(checked.mesh)}`;

  const qrMatrix = encodeQrMatrix(deepLink);
  return {
    ok: true,
    deepLink,
    qrMatrix,
    normalizedAddr: checked.normalizedAddr,
    certFingerprintSha256: checked.certFingerprintSha256,
    mesh: checked.mesh,
    token: cleanToken,
  };
}

export type ParseMeshPairingDeepLinkResult =
  | {
      ok: true;
      addr: string;
      host: string;
      port: number;
      fp: string;
      token: string;
      mesh: PrivateMeshKind;
      isMagicDns: boolean;
    }
  | {
      ok: false;
      code: PrivateMeshValidationCode;
      reason: string;
    };

/** Fail-closed parser & validator for `astranavi://pair-mesh?...` deep links. */
export function parseMeshPairingDeepLink(uri: string): ParseMeshPairingDeepLinkResult {
  let parsed: URL;
  try {
    parsed = new URL(uri.trim());
  } catch {
    return { ok: false, code: "invalid-url", reason: "Malformed mesh pairing URI." };
  }
  if (parsed.protocol !== "astranavi:" || parsed.hostname !== "pair-mesh") {
    return {
      ok: false,
      code: "invalid-url",
      reason: `Unsupported mesh pairing scheme/host "${parsed.protocol}//${parsed.hostname}".`,
    };
  }
  if (
    parsed.username ||
    parsed.password ||
    parsed.port ||
    parsed.hash ||
    (parsed.pathname && parsed.pathname !== "/")
  ) {
    return {
      ok: false,
      code: "forbidden-url-parts",
      reason: "Mesh pairing URI must not include credentials, port, path, or fragment.",
    };
  }
  const rawAddr = parsed.searchParams.get("addr") ?? "";
  const rawFp = parsed.searchParams.get("fp") ?? "";
  const rawToken = (parsed.searchParams.get("token") ?? "").trim();
  const rawMesh = (parsed.searchParams.get("mesh") ?? "").trim().toLowerCase();
  if (rawMesh !== "tailscale" && rawMesh !== "wireguard") {
    return {
      ok: false,
      code: "invalid-mesh-kind",
      reason: 'Mesh pairing URI must specify mesh="tailscale" or mesh="wireguard".',
    };
  }
  const checked = validatePrivateMeshEndpoint({
    addr: rawAddr,
    certFingerprintSha256: rawFp,
    mesh: rawMesh,
  });
  if (!checked.ok) return checked;

  if (!isValidOneTimePairingToken(rawToken)) {
    return {
      ok: false,
      code: "invalid-token",
      reason: "Mesh pairing URI contains an invalid or long-lived pairing token.",
    };
  }

  return {
    ok: true,
    addr: checked.normalizedAddr,
    host: checked.host,
    port: checked.port,
    fp: checked.certFingerprintSha256,
    token: rawToken,
    mesh: checked.mesh,
    isMagicDns: checked.isMagicDns,
  };
}

/**
 * Safe, read-only `tailscale status --json` probe using `execFile` (zero shell interpolation)
 * with graceful fallback when Tailscale is absent or not running.
 */
export async function probeLocalTailscaleStatus(): Promise<TailscaleStatusProbeResult> {
  return new Promise((resolve) => {
    execFile(
      "tailscale",
      ["status", "--json"],
      {
        timeout: TAILSCALE_PROBE_TIMEOUT_MS,
        maxBuffer: TAILSCALE_PROBE_MAX_BYTES,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT") {
            resolve({
              installed: false,
              running: false,
              backendState: null,
              magicDnsHost: null,
              tailscaleIps: [],
            });
            return;
          }
          // Tailscale installed but stopped/logged out or non-zero exit: try parsing stdout anyway.
        }
        try {
          const raw = JSON.parse(stdout || "{}") as {
            BackendState?: unknown;
            Self?: { DNSName?: unknown; TailscaleIPs?: unknown };
          };
          const backendState = typeof raw.BackendState === "string" ? raw.BackendState : null;
          const rawDns =
            typeof raw.Self?.DNSName === "string"
              ? raw.Self.DNSName.trim().replace(/\.$/, "")
              : "";
          const magicDnsHost = isTailscaleMagicDnsHost(rawDns) ? rawDns.toLowerCase() : null;
          const tailscaleIps = Array.isArray(raw.Self?.TailscaleIPs)
            ? raw.Self.TailscaleIPs.filter(
                (entry): entry is string =>
                  typeof entry === "string" &&
                  (isTailscaleCgnatIpv4(entry.trim()) || isTailscaleIpv6(entry.trim())),
              ).map((entry) => entry.trim())
            : [];
          resolve({
            installed: true,
            running: backendState === "Running",
            backendState,
            magicDnsHost,
            tailscaleIps,
          });
        } catch {
          resolve({
            installed: true,
            running: false,
            backendState: null,
            magicDnsHost: null,
            tailscaleIps: [],
          });
        }
      },
    );
  });
}

/** Inspects local OS interfaces for Tailscale (`100.64.0.0/10` / `tailscale*`) & WireGuard (`wg*`). */
export function inspectPrivateMeshInterfaces(
  rawInterfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): PrivateMeshInterface[] {
  const found: PrivateMeshInterface[] = [];
  const seen = new Set<string>();

  for (const [name, entries] of Object.entries(rawInterfaces)) {
    for (const info of entries ?? []) {
      if (info.internal) continue;
      const addr = info.address.trim();
      const family: "IPv4" | "IPv6" | null =
        info.family === "IPv4" || info.family === "IPv6" ? info.family : null;
      if (!family) continue;

      let mesh: PrivateMeshKind | null = null;
      if (family === "IPv4" && isTailscaleCgnatIpv4(addr)) {
        mesh = WIREGUARD_IFACE_RE.test(name) ? "wireguard" : "tailscale";
      } else if (family === "IPv6" && isTailscaleIpv6(addr)) {
        mesh = WIREGUARD_IFACE_RE.test(name) ? "wireguard" : "tailscale";
      } else if (WIREGUARD_IFACE_RE.test(name) && isWireGuardPrivateIp(addr)) {
        mesh = "wireguard";
      }

      if (!mesh) continue;
      const key = `${mesh}:${name}:${addr}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({
        name,
        mesh,
        address: addr,
        family,
        ...(info.cidr ? { cidr: info.cidr } : {}),
      });
    }
  }

  return found;
}

/**
 * Runs a complete read-only Private Mesh discovery pass combining local interface inspection
 * and optional read-only `tailscale status --json` status with clean fallback.
 */
export async function discoverPrivateMesh(
  options: DiscoverPrivateMeshOptions = {},
): Promise<PrivateMeshDiscoveryResult> {
  const port =
    typeof options.stationPort === "number" &&
    Number.isInteger(options.stationPort) &&
    options.stationPort >= 1 &&
    options.stationPort <= 65535
      ? options.stationPort
      : 47821;
  const stationRunning = options.stationRunning ?? Boolean(options.stationPort);
  const certFingerprintSha256 = normalizeCertFingerprintSha256(options.certFingerprintSha256);

  const interfaces = inspectPrivateMeshInterfaces(
    options.getNetworkInterfaces ? options.getNetworkInterfaces() : networkInterfaces(),
  );
  const tsProbe = await (options.probeTailscaleStatus ?? probeLocalTailscaleStatus)();

  // Merge any Tailscale IPv4/IPv6 addresses returned by `tailscale status --json` not yet in interfaces.
  for (const ip of tsProbe.tailscaleIps) {
    if (!interfaces.some((entry) => entry.address === ip)) {
      interfaces.push({
        name: "tailscale0",
        mesh: "tailscale",
        address: ip,
        family: isIP(ip) === 6 ? "IPv6" : "IPv4",
      });
    }
  }

  const recommendedEndpoints: PrivateMeshRecommendedEndpoint[] = [];
  const seenAddr = new Set<string>();
  const addRec = (rec: PrivateMeshRecommendedEndpoint): void => {
    if (seenAddr.has(rec.addr)) return;
    seenAddr.add(rec.addr);
    recommendedEndpoints.push(rec);
  };

  if (tsProbe.magicDnsHost) {
    addRec({
      mesh: "tailscale",
      label: `Tailscale MagicDNS (${tsProbe.magicDnsHost})`,
      addr: `https://${tsProbe.magicDnsHost}:${port}`,
      host: tsProbe.magicDnsHost,
      port,
      isMagicDns: true,
    });
  }
  for (const iface of interfaces) {
    const hostPart = iface.family === "IPv6" ? `[${iface.address}]` : iface.address;
    addRec({
      mesh: iface.mesh,
      label:
        iface.mesh === "tailscale"
          ? `Tailscale (${iface.name}: ${iface.address})`
          : `WireGuard (${iface.name}: ${iface.address})`,
      addr: `https://${hostPart}:${port}`,
      host: iface.address,
      port,
      isMagicDns: false,
    });
  }

  const detected = recommendedEndpoints.length > 0;
  const guidanceSteps = detected
    ? [
        "Confirm Tailscale or WireGuard is connected on both this PC and your phone.",
        `Verify your firewall allows TCP port ${port} only on your private mesh interface (never public WAN).`,
        "Generate a pinned mesh QR/link below: Astra strictly pins your PC's 64-hex SHA-256 TLS certificate fingerprint before transmitting any token.",
        "Scan or open the astranavi://pair-mesh link on your phone and confirm the fingerprint prompt.",
      ]
    : [
        "Install Tailscale (recommended) or configure a private WireGuard tunnel on both this PC and your phone.",
        "Sign both devices into the same tailnet or WireGuard peer mesh so this PC gets a 100.64.0.0/10 or private wg* tunnel address.",
        "Click Scan mesh interfaces again, then generate a certificate-pinned astranavi://pair-mesh link.",
      ];

  return {
    detected,
    tailscaleInstalled: tsProbe.installed,
    tailscaleRunning: tsProbe.running,
    tailscaleBackendState: tsProbe.backendState,
    magicDnsHost: tsProbe.magicDnsHost,
    stationRunning,
    stationPort: stationRunning ? port : null,
    certFingerprintSha256,
    interfaces,
    recommendedEndpoints,
    guidanceSteps,
  };
}
