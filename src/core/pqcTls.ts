import { encapsulate, decapsulate } from "node:crypto";
import { createServer as createTcpServer, connect as tcpConnect, type AddressInfo, type Socket } from "node:net";
import {
  connect as tlsConnect,
  createSecureContext,
  createServer as createTlsServer,
  type TLSSocket,
} from "node:tls";
import { generateSelfSignedCertPem } from "./selfSignedCert.ts";

/**
 * Phase v8.0 Track 1 — Canonical Hybrid Post-Quantum TLS 1.3 (`X25519MLKEM768`) Module.
 *
 * Security Invariants:
 * 1. Enforces `minVersion: "TLSv1.3"` and hybrid NIST FIPS 203 `ecdhCurve: "X25519MLKEM768"` across
 *    all Astra peer-to-peer transports (Station, HomeCluster Fabric, A2A mTLS, PAIR LAN Offload,
 *    and pinned LAN connectors).
 * 2. Fail-closed `assertPqcTlsHandshake(socket)` rejects any TLS < 1.3 or classical-only key
 *    exchange downgrade BEFORE transmitting a single application byte.
 * 3. Preserves pre-transmit DER SHA-256 certificate pinning (never weakens cert pin checks).
 * 4. For unpinned third-party public SaaS HTTPS servers (`allowPublicClassicalFallback: true`),
 *    strictly refuses `< TLSv1.3` while preferring `X25519MLKEM768:X25519:P-256` so public SaaS
 *    connectors never break when an upstream cloud server lacks ML-KEM support.
 * 5. Live fragmented `ClientHello` (`1,300–1,500+ B`) loopback diagnostic verifies wire ClientHello
 *    framing, multi-segment TCP reassembly, and active classical-downgrade refusal without ever
 *    silently downgrading.
 */

export const PQC_TLS_HYBRID_GROUP = "X25519MLKEM768" as const;
export const PQC_TLS_HYBRID_COMPAT_GROUPS = "X25519MLKEM768:X25519:P-256" as const;
export const PQC_TLS_PUBLIC_FALLBACK_GROUPS = "X25519MLKEM768:X25519:P-256" as const;
export const PQC_TLS_MIN_VERSION = "TLSv1.3" as const;
export const PQC_TLS_CLIENT_HELLO_MIN_EXPECTED_BYTES = 1_200;

const TLS_NAMED_GROUP_NAMES: Readonly<Record<number, string>> = Object.freeze({
  0x11ec: "X25519MLKEM768",
  0x001d: "X25519",
  0x0017: "P-256",
  0x0018: "P-384",
  0x0019: "P-521",
});

export type PqcTlsErrorCode =
  | "TLS_VERSION_DOWNGRADE"
  | "PQC_GROUP_DOWNGRADE"
  | "PQC_HANDSHAKE_UNAVAILABLE";

export class PqcTlsDowngradeError extends Error {
  readonly code: PqcTlsErrorCode;
  readonly negotiatedProtocol: string | null;
  readonly negotiatedGroup: string | null;

  constructor(
    code: PqcTlsErrorCode,
    message: string,
    details: { negotiatedProtocol?: string | null; negotiatedGroup?: string | null } = {},
  ) {
    super(message);
    this.name = "PqcTlsDowngradeError";
    this.code = code;
    this.negotiatedProtocol = details.negotiatedProtocol ?? null;
    this.negotiatedGroup = details.negotiatedGroup ?? null;
  }
}

export interface PqcTlsHandshakeInfo {
  readonly protocol: string | null;
  readonly groupName: string | null;
  readonly groupType: string | null;
  readonly cipherName: string | null;
  readonly isTls13: boolean;
  readonly isPqcHybrid: boolean;
}

export interface PqcTlsRuntimeCapabilities {
  readonly nodeVersion: string;
  readonly opensslVersion: string;
  readonly requiredGroup: typeof PQC_TLS_HYBRID_GROUP;
  readonly minVersion: typeof PQC_TLS_MIN_VERSION;
  readonly tlsHybridGroupSupported: boolean;
  readonly fips203MlKem768Supported: boolean;
  readonly error: string | null;
}

export interface PqcClientHelloDiagnosticOptions {
  readonly segmentSizeBytes?: number;
  readonly segmentDelayMs?: number;
  readonly timeoutMs?: number;
}

export interface PqcClientHelloDiagnosticResult {
  readonly ok: boolean;
  readonly runtimeNodeVersion: string;
  readonly runtimeOpensslVersion: string;
  readonly requiredGroup: typeof PQC_TLS_HYBRID_GROUP;
  readonly negotiatedProtocol: string | null;
  readonly negotiatedGroup: string | null;
  readonly negotiatedCipher: string | null;
  readonly clientHelloBytes: number;
  readonly clientHelloRecordBytes: number;
  readonly tlsRecordType: number | null;
  readonly fragmentedSegmentBytes: number;
  readonly segmentsSent: number;
  readonly fragmentedTraversalOk: boolean;
  readonly classicalDowngradeRejected: boolean;
  readonly classicalDowngradeError: string | null;
  readonly latencyMs: number;
  readonly guidance: string;
  readonly checkedAt: string;
}

export interface PqcTlsServerOptions {
  readonly minVersion: typeof PQC_TLS_MIN_VERSION;
  readonly ecdhCurve: typeof PQC_TLS_HYBRID_GROUP;
}

export interface HybridCompatibleTlsServerOptions {
  readonly minVersion: typeof PQC_TLS_MIN_VERSION;
  readonly ecdhCurve: typeof PQC_TLS_HYBRID_COMPAT_GROUPS;
}

export interface PqcTlsClientOptions {
  readonly minVersion: typeof PQC_TLS_MIN_VERSION;
  readonly ecdhCurve: string;
}

/**
 * Builds canonical fail-closed TLS 1.3 + `X25519MLKEM768` server options.
 * Always overrides `minVersion` and `ecdhCurve` so no caller can silently downgrade a listener.
 * Use for Astra-to-Astra links (`HomeClusterFabric`, `A2aTransport`, `LanOffload`) and opt-in
 * strict-PQC `Station` mode.
 */
export function buildPqcTlsServerOptions<T extends Record<string, unknown> = Record<string, never>>(
  base?: T,
): Omit<T, "minVersion" | "maxVersion" | "ecdhCurve"> & PqcTlsServerOptions {
  const cleaned: Record<string, unknown> = base ? { ...base } : {};
  delete cleaned["maxVersion"];
  return {
    ...(cleaned as Omit<T, "minVersion" | "maxVersion" | "ecdhCurve">),
    minVersion: PQC_TLS_MIN_VERSION,
    ecdhCurve: PQC_TLS_HYBRID_GROUP,
  };
}

/**
 * Builds phone/watch/XR/browser-compatible hybrid PQC TLS 1.3 server options for `Station`.
 * Strictly enforces `minVersion: "TLSv1.3"` and prefers post-quantum hybrid `X25519MLKEM768`
 * FIRST whenever the client offers it, while seamlessly allowing classical TLS 1.3 (`X25519`,
 * `P-256`) mobile/browser clients over DER-pinned TLS 1.3.
 */
export function buildHybridCompatibleTlsServerOptions<
  T extends Record<string, unknown> = Record<string, never>,
>(base?: T): Omit<T, "minVersion" | "maxVersion" | "ecdhCurve"> & HybridCompatibleTlsServerOptions {
  const cleaned: Record<string, unknown> = base ? { ...base } : {};
  delete cleaned["maxVersion"];
  return {
    ...(cleaned as Omit<T, "minVersion" | "maxVersion" | "ecdhCurve">),
    minVersion: PQC_TLS_MIN_VERSION,
    ecdhCurve: PQC_TLS_HYBRID_COMPAT_GROUPS,
  };
}

/**
 * Best-effort RFC 8446 TLS `ClientHello` parser extracting IANA NamedGroup names offered in
 * `supported_groups` (`0x000a`) and `key_share` (`0x0033`) extensions for honest server-side
 * TLS 1.3 telemetry (Node's server `TLSSocket.getEphemeralKeyInfo()` returns `null`).
 */
export function parseClientHelloOfferedGroups(record: Uint8Array): string[] {
  if (record.length < 48 || record[0] !== 0x16 || record[5] !== 0x01) return [];
  const buf = Buffer.isBuffer(record) ? record : Buffer.from(record);
  const recordLen = buf.readUInt16BE(3);
  const end = Math.min(buf.length, 5 + recordLen);
  let off = 9 + 2 + 32; // skip record header (5), handshake header (4), legacy_version (2), random (32)
  if (off + 1 > end) return [];
  const sidLen = buf[off++] ?? 0;
  off += sidLen;
  if (off + 2 > end) return [];
  const csLen = buf.readUInt16BE(off);
  off += 2 + csLen;
  if (off + 1 > end) return [];
  const compLen = buf[off++] ?? 0;
  off += compLen;
  if (off + 2 > end) return [];
  const extTotalLen = buf.readUInt16BE(off);
  off += 2;
  const extEnd = Math.min(end, off + extTotalLen);

  const offered: string[] = [];
  const seen = new Set<string>();
  const addGroup = (id: number): void => {
    const name = TLS_NAMED_GROUP_NAMES[id];
    if (name && !seen.has(name)) {
      seen.add(name);
      offered.push(name);
    }
  };

  while (off + 4 <= extEnd) {
    const extType = buf.readUInt16BE(off);
    const extLen = buf.readUInt16BE(off + 2);
    off += 4;
    const dataEnd = Math.min(extEnd, off + extLen);
    if (extType === 0x000a && off + 2 <= dataEnd) {
      const listLen = buf.readUInt16BE(off);
      let gOff = off + 2;
      const gEnd = Math.min(dataEnd, gOff + listLen);
      while (gOff + 2 <= gEnd) {
        addGroup(buf.readUInt16BE(gOff));
        gOff += 2;
      }
    } else if (extType === 0x0033 && off + 2 <= dataEnd) {
      const ksLen = buf.readUInt16BE(off);
      let kOff = off + 2;
      const kEnd = Math.min(dataEnd, kOff + ksLen);
      while (kOff + 4 <= kEnd) {
        const groupId = buf.readUInt16BE(kOff);
        const keyLen = buf.readUInt16BE(kOff + 2);
        addGroup(groupId);
        kOff += 4 + keyLen;
      }
    }
    off += extLen;
  }
  return offered;
}

/**
 * Resolves the server-selected TLS 1.3 named group given a client's offered `ClientHello` groups
 * and the server's preference order (`X25519MLKEM768` first, then `X25519`, then `P-256`).
 */
export function resolveServerNegotiatedGroup(
  offeredGroups: readonly string[] | undefined,
  strictPqcOnly: boolean,
): string | null {
  if (!offeredGroups || offeredGroups.length === 0) {
    return strictPqcOnly ? PQC_TLS_HYBRID_GROUP : null;
  }
  const offeredSet = new Set(offeredGroups);
  const serverPrefs = strictPqcOnly
    ? [PQC_TLS_HYBRID_GROUP]
    : [PQC_TLS_HYBRID_GROUP, "X25519", "P-256"];
  for (const pref of serverPrefs) {
    if (offeredSet.has(pref)) return pref;
  }
  return offeredGroups[0] ?? null;
}

/**
 * Builds canonical TLS 1.3 + hybrid PQC client options.
 * - Strict Astra peers (default): `ecdhCurve: "X25519MLKEM768"`, refusing classical-only peers.
 * - Public SaaS HTTPS connectors (`allowPublicClassicalFallback: true`): enforces `minVersion: "TLSv1.3"`
 *   and prefers `X25519MLKEM768:X25519:P-256` so arbitrary third-party public SaaS servers remain reachable.
 */
export function buildPqcTlsClientOptions<T extends Record<string, unknown> = Record<string, never>>(
  base?: T,
  options: { allowPublicClassicalFallback?: boolean } = {},
): Omit<T, "minVersion" | "maxVersion" | "ecdhCurve"> & PqcTlsClientOptions {
  const cleaned: Record<string, unknown> = base ? { ...base } : {};
  delete cleaned["maxVersion"];
  return {
    ...(cleaned as Omit<T, "minVersion" | "maxVersion" | "ecdhCurve">),
    minVersion: PQC_TLS_MIN_VERSION,
    ecdhCurve: options.allowPublicClassicalFallback
      ? PQC_TLS_PUBLIC_FALLBACK_GROUPS
      : PQC_TLS_HYBRID_GROUP,
  };
}

/**
 * Extracts negotiated TLS protocol, cipher, and ephemeral key-exchange group from a connected `TLSSocket`.
 */
export function inspectPqcTlsSocket(socket: TLSSocket): PqcTlsHandshakeInfo {
  if (socket.destroyed || socket.connecting) {
    return {
      protocol: null,
      groupName: null,
      groupType: null,
      cipherName: null,
      isTls13: false,
      isPqcHybrid: false,
    };
  }
  const protocol = typeof socket.getProtocol === "function" ? socket.getProtocol() : null;
  const cipher = typeof socket.getCipher === "function" ? socket.getCipher() : null;
  const rawEphemeral =
    typeof socket.getEphemeralKeyInfo === "function"
      ? (socket.getEphemeralKeyInfo() as { type?: unknown; name?: unknown } | null | undefined)
      : null;
  const groupName =
    rawEphemeral && typeof rawEphemeral.name === "string" && rawEphemeral.name.length > 0
      ? rawEphemeral.name
      : null;
  const groupType =
    rawEphemeral && typeof rawEphemeral.type === "string" && rawEphemeral.type.length > 0
      ? rawEphemeral.type
      : null;
  const isTls13 = protocol === PQC_TLS_MIN_VERSION;
  const isPqcHybrid = isTls13 && groupName === PQC_TLS_HYBRID_GROUP;
  return {
    protocol,
    groupName,
    groupType,
    cipherName: cipher && typeof cipher.name === "string" ? cipher.name : null,
    isTls13,
    isPqcHybrid,
  };
}

/**
 * Fail-closed assertion invoked on `secureConnect` / `secureConnection` BEFORE any application
 * payload bytes are written or processed.
 *
 * Note: Node.js populates `getEphemeralKeyInfo()` on client TLS sockets (returning `null` on server
 * sockets, where OpenSSL/BoringSSL enforces `ecdhCurve: "X25519MLKEM768"` during the handshake).
 */
export function assertPqcTlsHandshake(
  socket: TLSSocket,
  options: {
    role?: "client" | "server";
    requireHybridGroup?: boolean;
    context?: string;
  } = {},
): PqcTlsHandshakeInfo {
  const role = options.role ?? "client";
  const requireHybridGroup = options.requireHybridGroup !== false;
  const label = options.context ? `${options.context}: ` : "";
  const info = inspectPqcTlsSocket(socket);

  if (!info.isTls13) {
    throw new PqcTlsDowngradeError(
      "TLS_VERSION_DOWNGRADE",
      `${label}Refused TLS downgrade: negotiated "${info.protocol ?? "unknown"}", required "${PQC_TLS_MIN_VERSION}".`,
      { negotiatedProtocol: info.protocol, negotiatedGroup: info.groupName },
    );
  }

  if (requireHybridGroup) {
    if (role === "client") {
      if (info.groupName !== PQC_TLS_HYBRID_GROUP) {
        throw new PqcTlsDowngradeError(
          "PQC_GROUP_DOWNGRADE",
          `${label}Refused classical-only TLS key exchange: negotiated group "${info.groupName ?? "unknown"}", required hybrid "${PQC_TLS_HYBRID_GROUP}".`,
          { negotiatedProtocol: info.protocol, negotiatedGroup: info.groupName },
        );
      }
    } else if (info.groupName !== null && info.groupName !== PQC_TLS_HYBRID_GROUP) {
      throw new PqcTlsDowngradeError(
        "PQC_GROUP_DOWNGRADE",
        `${label}Refused classical-only client TLS group "${info.groupName}", required hybrid "${PQC_TLS_HYBRID_GROUP}".`,
        { negotiatedProtocol: info.protocol, negotiatedGroup: info.groupName },
      );
    }
  }

  return info;
}

/**
 * Synchronously probes whether the current Node.js / Electron runtime supports native
 * `X25519MLKEM768` TLS 1.3 named groups and NIST FIPS 203 `ml-kem-768` encapsulation.
 */
export function getPqcTlsRuntimeCapabilities(): PqcTlsRuntimeCapabilities {
  let tlsHybridGroupSupported = false;
  let error: string | null = null;
  try {
    const ctx = createSecureContext({
      minVersion: PQC_TLS_MIN_VERSION,
      ecdhCurve: PQC_TLS_HYBRID_GROUP,
    });
    tlsHybridGroupSupported = Boolean(ctx);
  } catch (err: unknown) {
    error = err instanceof Error ? err.message : String(err);
  }
  const fips203MlKem768Supported =
    typeof encapsulate === "function" && typeof decapsulate === "function";
  return {
    nodeVersion: process.version,
    opensslVersion: process.versions.openssl ?? "unknown",
    requiredGroup: PQC_TLS_HYBRID_GROUP,
    minVersion: PQC_TLS_MIN_VERSION,
    tlsHybridGroupSupported,
    fips203MlKem768Supported,
    error,
  };
}

/**
 * Runs a live loopback fragmented `ClientHello` (`1,300–1,500+ B`) diagnostic + active classical
 * downgrade rejection check on `127.0.0.1` without touching any external network host.
 *
 * Explicitly splits the captured raw TLS `ClientHello` across multiple TCP segments (default
 * `700 B` per segment) to exercise multi-segment reassembly and verify that hybrid PQC handshakes
 * succeed while classical-only (`X25519`) clients fail closed with 0 application bytes delivered.
 */
export async function runPqcClientHelloDiagnostic(
  options: PqcClientHelloDiagnosticOptions = {},
): Promise<PqcClientHelloDiagnosticResult> {
  const startedAt = performance.now();
  const checkedAt = new Date().toISOString();
  const segmentSizeBytes = Math.max(256, Math.min(1_200, Math.trunc(options.segmentSizeBytes ?? 700)));
  const segmentDelayMs = Math.max(0, Math.min(25, Math.trunc(options.segmentDelayMs ?? 1)));
  const timeoutMs = Math.max(2_000, Math.min(20_000, Math.trunc(options.timeoutMs ?? 8_000)));
  const runtimeNodeVersion = process.version;
  const runtimeOpensslVersion = process.versions.openssl ?? "unknown";

  const { certPem, keyPem } = generateSelfSignedCertPem({
    commonName: "astra-pqc-diag.local",
    ipAddresses: ["127.0.0.1"],
    days: 1,
  });

  const activeSockets = new Set<Socket>();
  const tlsServer = createTlsServer(
    buildPqcTlsServerOptions({
      cert: certPem,
      key: keyPem,
      handshakeTimeout: timeoutMs,
    }),
    (sock: TLSSocket) => {
      activeSockets.add(sock);
      sock.once("close", () => activeSockets.delete(sock));
      try {
        assertPqcTlsHandshake(sock, { role: "server", context: "PQC diagnostic server" });
      } catch {
        sock.destroy();
        return;
      }
      sock.on("data", (chunk: Buffer) => {
        if (chunk.toString("utf8").includes("ASTRA_PQC_DIAG_PING")) {
          sock.end("ASTRA_PQC_DIAG_PONG");
        }
      });
    },
  );
  tlsServer.unref();

  let clientHelloBytes = 0;
  let clientHelloRecordBytes = 0;
  let tlsRecordType: number | null = null;
  let segmentsSent = 0;
  let capturedFirstClientRecord = false;

  const fragmentProxy = createTcpServer((clientSock: Socket) => {
    activeSockets.add(clientSock);
    clientSock.once("close", () => activeSockets.delete(clientSock));

    const tlsAddr = tlsServer.address() as AddressInfo | null;
    if (!tlsAddr) {
      clientSock.destroy();
      return;
    }
    const upstream = tcpConnect(tlsAddr.port, "127.0.0.1");
    activeSockets.add(upstream);
    upstream.once("close", () => activeSockets.delete(upstream));

    clientSock.on("data", (chunk: Buffer) => {
      if (!capturedFirstClientRecord && chunk.length >= 5 && chunk[0] === 0x16) {
        capturedFirstClientRecord = true;
        clientHelloBytes = chunk.length;
        tlsRecordType = chunk[0] ?? null;
        clientHelloRecordBytes = chunk.readUInt16BE(3);

        // Fragment the large hybrid ClientHello into multiple TCP segments to verify reassembly.
        let offset = 0;
        const slices: Buffer[] = [];
        while (offset < chunk.length) {
          slices.push(chunk.subarray(offset, Math.min(chunk.length, offset + segmentSizeBytes)));
          offset += segmentSizeBytes;
        }
        segmentsSent = slices.length;
        let idx = 0;
        const pumpNext = (): void => {
          if (upstream.destroyed) return;
          const part = slices[idx++];
          if (!part) return;
          upstream.write(part);
          if (idx < slices.length) {
            if (segmentDelayMs > 0) {
              const t = setTimeout(pumpNext, segmentDelayMs);
              t.unref?.();
            } else {
              setImmediate(pumpNext);
            }
          }
        };
        pumpNext();
        return;
      }
      if (!upstream.destroyed) upstream.write(chunk);
    });
    upstream.on("data", (chunk: Buffer) => {
      if (!clientSock.destroyed) clientSock.write(chunk);
    });
    clientSock.on("error", () => upstream.destroy());
    upstream.on("error", () => clientSock.destroy());
    clientSock.on("end", () => upstream.end());
    upstream.on("end", () => clientSock.end());
  });
  fragmentProxy.unref();

  try {
    await new Promise<void>((resolve, reject) => {
      tlsServer.once("error", reject);
      tlsServer.listen(0, "127.0.0.1", () => {
        tlsServer.off("error", reject);
        resolve();
      });
    });
    await new Promise<void>((resolve, reject) => {
      fragmentProxy.once("error", reject);
      fragmentProxy.listen(0, "127.0.0.1", () => {
        fragmentProxy.off("error", reject);
        resolve();
      });
    });

    const tlsPort = (tlsServer.address() as AddressInfo).port;
    const proxyPort = (fragmentProxy.address() as AddressInfo).port;

    // 1. Live fragmented hybrid PQC ClientHello probe
    let handshakeInfo: PqcTlsHandshakeInfo | null = null;
    let fragmentedTraversalOk = false;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          sock.destroy();
          reject(new Error(`Fragmented PQC ClientHello probe timed out after ${timeoutMs} ms.`));
        }
      }, timeoutMs);
      timer.unref?.();

      const sock = tlsConnect(
        buildPqcTlsClientOptions({
          host: "127.0.0.1",
          port: proxyPort,
          rejectUnauthorized: false,
        }),
      );
      activeSockets.add(sock);
      sock.once("close", () => activeSockets.delete(sock));

      let recv = "";
      sock.once("secureConnect", () => {
        try {
          handshakeInfo = assertPqcTlsHandshake(sock, {
            role: "client",
            context: "PQC diagnostic client",
          });
          sock.write("ASTRA_PQC_DIAG_PING");
        } catch (err: unknown) {
          clearTimeout(timer);
          sock.destroy();
          if (!settled) {
            settled = true;
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        }
      });
      sock.on("data", (chunk: Buffer) => {
        recv += chunk.toString("utf8");
        if (recv.includes("ASTRA_PQC_DIAG_PONG")) {
          fragmentedTraversalOk = true;
          clearTimeout(timer);
          sock.end();
          if (!settled) {
            settled = true;
            resolve();
          }
        }
      });
      sock.once("error", (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
    });

    // 2. Active classical-only downgrade probe (MUST fail closed)
    let classicalDowngradeRejected = false;
    let classicalDowngradeError: string | null = null;
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          classicalSock.destroy();
          reject(new Error("Classical downgrade probe timed out."));
        }, timeoutMs);
        timer.unref?.();
        const classicalSock = tlsConnect({
          host: "127.0.0.1",
          port: tlsPort,
          minVersion: "TLSv1.3",
          ecdhCurve: "X25519",
          rejectUnauthorized: false,
        });
        activeSockets.add(classicalSock);
        classicalSock.once("close", () => activeSockets.delete(classicalSock));
        classicalSock.once("secureConnect", () => {
          clearTimeout(timer);
          classicalSock.destroy();
          resolve();
        });
        classicalSock.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
    } catch (err: unknown) {
      classicalDowngradeRejected = true;
      classicalDowngradeError = err instanceof Error ? err.message : String(err);
    }

    const negotiated = handshakeInfo as PqcTlsHandshakeInfo | null;
    const ok =
      fragmentedTraversalOk &&
      classicalDowngradeRejected &&
      negotiated?.isPqcHybrid === true &&
      clientHelloBytes >= PQC_TLS_CLIENT_HELLO_MIN_EXPECTED_BYTES &&
      segmentsSent >= 2;

    const guidance = ok
      ? `Verified live ${PQC_TLS_HYBRID_GROUP} TLS 1.3 handshake (${clientHelloBytes} B ClientHello across ${segmentsSent} × ${segmentSizeBytes} B TCP segments) and confirmed classical-only X25519 downgrade is rejected fail-closed. If a remote LAN peer fails handshakes behind a consumer NAT router or enterprise DPI middlebox that drops >1,200 B fragmented ClientHellos, inspect router MTU/MSS clamping or allowlist Astra's private LAN port — Astra will never silently downgrade to classical TLS.`
      : `Post-quantum TLS 1.3 diagnostic failed (protocol=${negotiated?.protocol ?? "none"}, group=${negotiated?.groupName ?? "none"}, ClientHello=${clientHelloBytes} B, downgradeRejected=${String(classicalDowngradeRejected)}). Verify OpenSSL 3.5+ / BoringSSL ML-KEM support and ensure no middlebox drops fragmented 1,300–1,500 B ClientHello packets.`;

    return {
      ok,
      runtimeNodeVersion,
      runtimeOpensslVersion,
      requiredGroup: PQC_TLS_HYBRID_GROUP,
      negotiatedProtocol: negotiated?.protocol ?? null,
      negotiatedGroup: negotiated?.groupName ?? null,
      negotiatedCipher: negotiated?.cipherName ?? null,
      clientHelloBytes,
      clientHelloRecordBytes,
      tlsRecordType,
      fragmentedSegmentBytes: segmentSizeBytes,
      segmentsSent,
      fragmentedTraversalOk,
      classicalDowngradeRejected,
      classicalDowngradeError,
      latencyMs: Number((performance.now() - startedAt).toFixed(2)),
      guidance,
      checkedAt,
    };
  } finally {
    for (const sock of activeSockets) {
      try {
        sock.destroy();
      } catch {
        // Best-effort cleanup
      }
    }
    activeSockets.clear();
    await Promise.all([
      new Promise<void>((r) => fragmentProxy.close(() => r())),
      new Promise<void>((r) => tlsServer.close(() => r())),
    ]);
  }
}
