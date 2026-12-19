import { createHash, randomUUID } from "node:crypto";
import { connect as tcpConnect, type AddressInfo } from "node:net";
import { createServer as createTlsServer, type Server as TlsServer, type TLSSocket } from "node:tls";
import {
  ClusterJsonFrameDecoder,
  connectPinnedPqcMtlsSocket,
  encodeClusterJsonFrame,
  HomeClusterFabricError,
  isAllowedHomeClusterAddress,
  PRIMA_CPP_PROTOCOL_VERSION,
  type HomeClusterFabricManager,
  type HomeClusterRejectionCode,
} from "./homeClusterFabric.ts";
import { certDerSha256, fingerprintsEqual } from "./lanOffload.ts";
import { assertPqcTlsHandshake, buildPqcTlsServerOptions, PQC_TLS_HYBRID_GROUP } from "./pqcTls.ts";
import { normalizeCertFingerprintSha256 } from "./tailscaleMesh.ts";

/**
 * Roadmap v8 Phase `v8.2` Track 2 — Zero-Python Home-Cluster Adapter (`src/core/primaClusterAdapter.ts`).
 *
 * 1. **Backends:** `prima.cpp` Pipelined-Ring Parallelism (`prima_cpp_prp`, pure C++) and `llama.cpp`
 *    `rpc-server` (`llama_cpp_rpc`, pure C++) wrapped strictly inside Astra's TLS 1.3 `X25519MLKEM768`
 *    pre-transmit DER SHA-256 pinned-mTLS proxy, plus EXTERNAL bring-your-own pinned-TLS endpoints for
 *    `mlx.distributed` + `JACCL` (`mlx_distributed_byo`) and `exo` (`exo_byo`). Astra NEVER bundles or
 *    spawns Python (`exo` / `mlx`) or any cluster worker process: such configs are refused fail-closed.
 * 2. **Halda-style layer planner:** deterministic capacity-capped proportional layer-window assignment
 *    over the ring (VRAM, compute, thermal derate), validated contiguous `[0, L-1]` with no overlaps.
 * 3. **`rpc-server` framing:** `1`-byte command + `uint64` LE size + payload (`HELLO`,
 *    `GET_DEVICE_MEMORY`) carried through `LlamaRpcTunnelManager.openMtlsTunnel` (PQC pinned mTLS).
 * 4. **Pinned PQC streaming generation** with frame-atomic token / tool-call decoding for the
 *    `clusterFailover.ts` circuit-breaker controller.
 *
 * Purely demand-driven: zero sockets, timers, or subprocesses on import or construction.
 */

export const CLUSTER_BACKEND_KINDS = [
  "prima_cpp_prp",
  "llama_cpp_rpc",
  "mlx_distributed_byo",
  "exo_byo",
] as const;
export type ClusterBackendKind = (typeof CLUSTER_BACKEND_KINDS)[number];

export type ClusterAdapterRejectionCode =
  | HomeClusterRejectionCode
  | "INVALID_BACKEND"
  | "EXO_BUNDLE_REFUSED"
  | "LOCAL_PYTHON_SPAWN_REFUSED"
  | "LOCAL_SPAWN_REFUSED"
  | "INVALID_ENDPOINT_URL"
  | "CIRCUIT_OPEN"
  | "HALDA_PLAN_INVALID"
  | "GGML_RPC_PROTOCOL_ERROR";

export class ClusterAdapterError extends Error {
  readonly code: ClusterAdapterRejectionCode;
  readonly applicationBytesWritten: number;
  constructor(code: ClusterAdapterRejectionCode, message: string, applicationBytesWritten = 0) {
    super(message);
    this.name = "ClusterAdapterError";
    this.code = code;
    this.applicationBytesWritten = applicationBytesWritten;
  }
}

// ─── Backend Config Validation (Zero-Python, SSRF / LAN-only) ─────────────────

export interface ValidatedClusterBackend {
  readonly kind: ClusterBackendKind;
  readonly id: string;
  readonly label: string;
  readonly address: string;
  readonly port: number;
  readonly expectedServerCertSha256: string;
  readonly external: boolean;
  readonly endpointUrl: string | null;
}

export type ClusterBackendValidation =
  | { readonly ok: true; readonly backend: ValidatedClusterBackend; readonly reason: string }
  | { readonly ok: false; readonly code: ClusterAdapterRejectionCode; readonly reason: string };

/** Keys that would make Astra bundle, install, or spawn a local worker runtime (always refused). */
const SPAWN_OR_BUNDLE_KEYS = [
  "bundled",
  "bundle",
  "spawn",
  "command",
  "cmd",
  "args",
  "execPath",
  "binaryPath",
  "pythonPath",
  "python",
  "venv",
  "pip",
  "pipPackages",
  "entrypoint",
  "install",
] as const;

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

function normalizePin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const n = normalizeCertFingerprintSha256(raw);
  return n ? n.toLowerCase() : null;
}

/**
 * Strictly parses an external BYO endpoint URL: `https://<LAN/Tailscale IP literal>:<port>[/path]`.
 * Refuses DNS names (incl. `127.0.0.1.evil.com`), userinfo, public IPs, metadata IPs, and wildcards.
 */
export function parseByoClusterEndpointUrl(
  raw: unknown,
): { ok: true; host: string; port: number; url: string } | { ok: false; reason: string } {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 512) {
    return { ok: false, reason: "Endpoint URL must be a non-empty string up to 512 chars." };
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, reason: `Malformed endpoint URL "${raw.slice(0, 80)}".` };
  }
  if (url.protocol !== "https:") {
    return { ok: false, reason: "External cluster endpoints must use https:// (pinned TLS 1.3 only)." };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "Endpoint URLs must not carry userinfo credentials." };
  }
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (!isAllowedHomeClusterAddress(host, "prima_cpp_lan")) {
    return {
      ok: false,
      reason: `Refused endpoint host "${url.hostname}": must be a private-LAN / Tailscale IP literal (no DNS names, public IPs, or metadata addresses).`,
    };
  }
  const port = url.port ? Number(url.port) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, reason: "Endpoint port must be 1..65535." };
  }
  return { ok: true, host, port, url: url.toString() };
}

/**
 * Validates one cluster backend configuration fail-closed. `exo` / `mlx.distributed` are accepted
 * ONLY as external opt-in pinned-TLS endpoints; any bundle / spawn / Python runtime key is refused.
 */
export function validateClusterBackendConfig(raw: unknown): ClusterBackendValidation {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, code: "INVALID_BACKEND", reason: "Cluster backend config must be an object." };
  }
  const cfg = raw as Record<string, unknown>;
  const kind = cfg["kind"];
  if (typeof kind !== "string" || !(CLUSTER_BACKEND_KINDS as readonly string[]).includes(kind)) {
    return { ok: false, code: "INVALID_BACKEND", reason: `Unknown cluster backend kind "${String(kind)}".` };
  }
  const typedKind = kind as ClusterBackendKind;
  const external = typedKind === "mlx_distributed_byo" || typedKind === "exo_byo";
  const spawnKey = SPAWN_OR_BUNDLE_KEYS.find((k) => cfg[k] !== undefined && cfg[k] !== false && cfg[k] !== null);
  if (spawnKey) {
    if (typedKind === "exo_byo") {
      return {
        ok: false,
        code: spawnKey === "bundled" || spawnKey === "bundle" ? "EXO_BUNDLE_REFUSED" : "LOCAL_PYTHON_SPAWN_REFUSED",
        reason: `Refused exo config key "${spawnKey}": exo is Python and is NEVER bundled or spawned by Astra — point to an external pinned-TLS endpoint you run yourself.`,
      };
    }
    if (typedKind === "mlx_distributed_byo") {
      return {
        ok: false,
        code: "LOCAL_PYTHON_SPAWN_REFUSED",
        reason: `Refused mlx.distributed config key "${spawnKey}": mlx.distributed + JACCL is accepted only as an external pinned-TLS endpoint.`,
      };
    }
    return {
      ok: false,
      code: "LOCAL_SPAWN_REFUSED",
      reason: `Refused ${typedKind} config key "${spawnKey}": Astra never spawns cluster workers; run prima.cpp / rpc-server yourself behind its pinned-mTLS terminator.`,
    };
  }
  const id = typeof cfg["id"] === "string" ? cfg["id"].trim() : "";
  if (!SAFE_ID_RE.test(id)) {
    return { ok: false, code: "INVALID_BACKEND", reason: "Backend id must match [a-zA-Z0-9._-]{1,64}." };
  }
  const pin = normalizePin(cfg["expectedServerCertSha256"]);
  if (!pin) {
    return {
      ok: false,
      code: "INVALID_CERT_PIN",
      reason: `Refused ${typedKind} "${id}": requires an explicit 64-hex DER SHA-256 expectedServerCertSha256 pin (mDNS fp= hints are never trusted).`,
    };
  }
  let address: string;
  let port: number;
  let endpointUrl: string | null = null;
  if (external) {
    const parsed = parseByoClusterEndpointUrl(cfg["endpoint"]);
    if (!parsed.ok) return { ok: false, code: "INVALID_ENDPOINT_URL", reason: parsed.reason };
    address = parsed.host;
    port = parsed.port;
    endpointUrl = parsed.url;
  } else {
    const addrRaw = typeof cfg["address"] === "string" ? cfg["address"].trim() : "";
    const clean = addrRaw.replace(/^\[(.*)\]$/, "$1").toLowerCase();
    if (!isAllowedHomeClusterAddress(clean, "prima_cpp_lan")) {
      return {
        ok: false,
        code: "DISALLOWED_HOST",
        reason: `Refused ${typedKind} "${id}" address "${addrRaw.slice(0, 80)}": must be a private-LAN / Tailscale IP literal.`,
      };
    }
    address = clean;
    port = Number(cfg["port"]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, code: "INVALID_PORT", reason: `Refused ${typedKind} "${id}": invalid port.` };
    }
  }
  const label = typeof cfg["label"] === "string" ? cfg["label"].trim().slice(0, 80) : "";
  return {
    ok: true,
    backend: {
      kind: typedKind,
      id,
      label: label || id,
      address,
      port,
      expectedServerCertSha256: pin,
      external,
      endpointUrl,
    },
    reason: `Validated ${typedKind} "${id}" at ${address}:${port} (pinned TLS 1.3 ${PQC_TLS_HYBRID_GROUP}).`,
  };
}

// ─── Halda-Style Ring Layer Planner ───────────────────────────────────────────

export interface HaldaNodeInput {
  readonly id: string;
  readonly vramFreeMb: number;
  /** Relative compute throughput (e.g. FP16 TFLOPS); defaults to `1`. */
  readonly computeTflops?: number;
  readonly thermalThrottling?: boolean;
  readonly quarantined?: boolean;
}

export interface HaldaModelInput {
  readonly modelId: string;
  readonly totalLayers: number;
  readonly layerSizeMb: number;
  readonly kvPerLayerMb?: number;
  /** Fraction of free VRAM usable for weights + KV (default `0.9`). */
  readonly vramHeadroom?: number;
}

export interface HaldaLayerWindow {
  readonly nodeId: string;
  readonly ringIndex: number;
  readonly layerStart: number;
  readonly layerEnd: number;
  readonly layerCount: number;
  readonly capacityLayers: number;
  readonly estimatedVramMb: number;
}

export interface HaldaLayerPlan {
  readonly ok: boolean;
  readonly modelId: string;
  readonly totalLayers: number;
  readonly ringRounds: number;
  readonly windows: readonly HaldaLayerWindow[];
  readonly excludedNodeIds: readonly string[];
  readonly bottleneckNodeId: string | null;
  readonly reason: string;
}

/**
 * Plans contiguous per-node layer windows around the ring. Each node's share is proportional to its
 * thermally-derated compute, water-filled under its VRAM capacity cap; quarantined nodes are excluded.
 */
export function planHaldaLayerAssignment(nodes: readonly HaldaNodeInput[], model: HaldaModelInput): HaldaLayerPlan {
  const L = Math.trunc(model.totalLayers);
  const perLayer = Math.max(1, model.layerSizeMb + (model.kvPerLayerMb ?? 0));
  const headroom = Math.min(1, Math.max(0.1, model.vramHeadroom ?? 0.9));
  const excluded = nodes.filter((n) => n.quarantined === true).map((n) => n.id);
  const eligible = nodes.filter((n) => n.quarantined !== true && SAFE_ID_RE.test(n.id));
  const fail = (reason: string): HaldaLayerPlan => ({
    ok: false,
    modelId: model.modelId,
    totalLayers: L,
    ringRounds: 0,
    windows: [],
    excludedNodeIds: excluded,
    bottleneckNodeId: null,
    reason,
  });
  if (!Number.isInteger(L) || L < 1 || L > 4_096) return fail("totalLayers must be an integer in 1..4096.");
  if (eligible.length === 0) return fail("No eligible (non-quarantined) ring nodes.");
  const caps = eligible.map((n) => Math.max(0, Math.floor((Math.max(0, n.vramFreeMb) * headroom) / perLayer)));
  const totalCap = caps.reduce((a, b) => a + b, 0);
  if (totalCap < L) {
    return fail(`Insufficient pooled VRAM: capacity ${totalCap} layers < required ${L} layers.`);
  }
  const weights = eligible.map((n) => Math.max(0.01, n.computeTflops ?? 1) * (n.thermalThrottling ? 0.5 : 1));
  const counts = new Array<number>(eligible.length).fill(0);
  let remaining = L;
  const open = new Set(eligible.map((_, i) => i));
  // Water-fill: distribute proportionally, clamp at capacity, redistribute the overflow.
  while (remaining > 0 && open.size > 0) {
    const wSum = [...open].reduce((s, i) => s + (weights[i] ?? 0), 0);
    const shares = [...open].map((i) => ({ i, exact: (remaining * (weights[i] ?? 0)) / wSum }));
    let assigned = 0;
    for (const s of shares) {
      const room = (caps[s.i] ?? 0) - (counts[s.i] ?? 0);
      const take = Math.min(room, Math.floor(s.exact));
      counts[s.i] = (counts[s.i] ?? 0) + take;
      assigned += take;
    }
    remaining -= assigned;
    // Largest-remainder top-up one layer at a time to nodes with room.
    const byRemainder = shares
      .filter((s) => (counts[s.i] ?? 0) < (caps[s.i] ?? 0))
      .sort((a, b) => b.exact - Math.floor(b.exact) - (a.exact - Math.floor(a.exact)) || (weights[b.i] ?? 0) - (weights[a.i] ?? 0));
    for (const s of byRemainder) {
      if (remaining <= 0) break;
      counts[s.i] = (counts[s.i] ?? 0) + 1;
      remaining -= 1;
    }
    for (const i of [...open]) if ((counts[i] ?? 0) >= (caps[i] ?? 0)) open.delete(i);
    if (assigned === 0 && byRemainder.length === 0) break;
  }
  if (remaining > 0) return fail(`Planner could not place ${remaining} layers under capacity caps.`);
  const windows: HaldaLayerWindow[] = [];
  let cursor = 0;
  let bottleneck: { id: string; cost: number } | null = null;
  eligible.forEach((n, i) => {
    const c = counts[i] ?? 0;
    if (c === 0) return;
    windows.push({
      nodeId: n.id,
      ringIndex: windows.length,
      layerStart: cursor,
      layerEnd: cursor + c - 1,
      layerCount: c,
      capacityLayers: caps[i] ?? 0,
      estimatedVramMb: Math.round(c * perLayer),
    });
    const cost = c / (weights[i] ?? 1);
    if (!bottleneck || cost > bottleneck.cost) bottleneck = { id: n.id, cost };
    cursor += c;
  });
  const plan: HaldaLayerPlan = {
    ok: true,
    modelId: model.modelId,
    totalLayers: L,
    ringRounds: 1,
    windows,
    excludedNodeIds: excluded,
    bottleneckNodeId: (bottleneck as { id: string } | null)?.id ?? null,
    reason: `Planned ${L} layers across ${windows.length} ring node(s).`,
  };
  const check = validateHaldaLayerPlan(plan);
  return check.ok ? plan : fail(check.reason);
}

/** Verifies a plan is contiguous over `[0, L-1]`, non-overlapping, and within every node's capacity. */
export function validateHaldaLayerPlan(plan: HaldaLayerPlan): { ok: boolean; reason: string } {
  if (!plan.ok || plan.windows.length === 0) return { ok: false, reason: plan.reason || "Empty plan." };
  let expected = 0;
  const seen = new Set<string>();
  for (const w of plan.windows) {
    if (seen.has(w.nodeId)) return { ok: false, reason: `Node "${w.nodeId}" appears twice in the ring.` };
    seen.add(w.nodeId);
    if (plan.excludedNodeIds.includes(w.nodeId)) {
      return { ok: false, reason: `Quarantined node "${w.nodeId}" must not hold layers.` };
    }
    if (w.layerStart !== expected) return { ok: false, reason: `Gap/overlap at layer ${expected}.` };
    if (w.layerEnd < w.layerStart || w.layerCount !== w.layerEnd - w.layerStart + 1) {
      return { ok: false, reason: `Malformed window on "${w.nodeId}".` };
    }
    if (w.layerCount > w.capacityLayers) return { ok: false, reason: `Window exceeds capacity on "${w.nodeId}".` };
    expected = w.layerEnd + 1;
  }
  if (expected !== plan.totalLayers) return { ok: false, reason: `Plan covers ${expected}/${plan.totalLayers} layers.` };
  return { ok: true, reason: "Valid contiguous Halda layer plan." };
}

// ─── llama.cpp `rpc-server` Framing (through the PQC pinned-mTLS tunnel) ─────

/** Subset of the upstream `ggml-rpc` command enum used for the handshake/probe. */
export const GGML_RPC_CMD = { GET_DEVICE_MEMORY: 11, HELLO: 14 } as const;
export const GGML_RPC_PROTO_VERSION = { major: 3, minor: 0, patch: 0 } as const;
const GGML_RPC_MAX_PAYLOAD = 64 * 1024;

/** Encodes a request: `1` command byte + `uint64` little-endian payload size + payload. */
export function encodeGgmlRpcRequest(cmd: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const out = Buffer.alloc(9 + payload.length);
  out.writeUInt8(cmd & 0xff, 0);
  out.writeBigUInt64LE(BigInt(payload.length), 1);
  payload.copy(out, 9);
  return out;
}

/** Encodes a response: `uint64` little-endian size + payload. */
export function encodeGgmlRpcResponse(payload: Buffer): Buffer {
  const out = Buffer.alloc(8 + payload.length);
  out.writeBigUInt64LE(BigInt(payload.length), 0);
  payload.copy(out, 8);
  return out;
}

export interface GgmlRpcNodeServerOptions {
  readonly nodeId: string;
  readonly serverCertPem: string;
  readonly serverKeyPem: string;
  readonly allowedClientCertSha256: readonly string[];
  readonly freeMemBytes?: number;
  readonly totalMemBytes?: number;
}

export interface GgmlRpcNodeServerHandle {
  readonly nodeId: string;
  readonly host: string;
  readonly port: number;
  readonly serverCertSha256: string;
  getReceivedApplicationBytes(): number;
  getHandledCommands(): number;
  close(): Promise<void>;
}

/**
 * Loopback `rpc-server`-framing endpoint behind a TLS 1.3 `X25519MLKEM768` mTLS terminator (client
 * cert DER SHA-256 allowlist). Stands in for a compiled `llama.cpp` `rpc-server` binary, which is not
 * installed on single-host CI; it answers `HELLO` and `GET_DEVICE_MEMORY` with upstream wire layout.
 */
export async function startGgmlRpcPinnedNodeServer(options: GgmlRpcNodeServerOptions): Promise<GgmlRpcNodeServerHandle> {
  const allowed = options.allowedClientCertSha256.map((p) => normalizePin(p)).filter((p): p is string => p !== null);
  if (allowed.length === 0) throw new ClusterAdapterError("INVALID_CERT_PIN", "rpc node requires a client pin.");
  let received = 0;
  let handled = 0;
  const sockets = new Set<TLSSocket>();
  const server: TlsServer = createTlsServer(
    {
      cert: options.serverCertPem,
      key: options.serverKeyPem,
      requestCert: true,
      rejectUnauthorized: false,
      ...buildPqcTlsServerOptions(),
    },
    (sock) => {
      sockets.add(sock);
      sock.once("close", () => sockets.delete(sock));
      sock.on("error", () => sockets.delete(sock));
      try {
        assertPqcTlsHandshake(sock, { role: "server", context: "ggml-rpc node" });
      } catch {
        sock.destroy();
        return;
      }
      const cert = sock.getPeerCertificate(true);
      if (!cert.raw || !allowed.some((p) => fingerprintsEqual(certDerSha256(cert.raw), p))) {
        sock.destroy();
        return;
      }
      let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      let helloDone = false;
      sock.on("data", (chunk: Buffer) => {
        received += chunk.length;
        buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
        while (buf.length >= 9) {
          const cmd = buf.readUInt8(0);
          const size = Number(buf.readBigUInt64LE(1));
          if (size > GGML_RPC_MAX_PAYLOAD) {
            sock.destroy();
            return;
          }
          if (buf.length < 9 + size) return;
          buf = buf.subarray(9 + size);
          // Upstream rpc-server requires HELLO as the first command.
          if (!helloDone && cmd !== GGML_RPC_CMD.HELLO) {
            sock.destroy();
            return;
          }
          handled += 1;
          if (cmd === GGML_RPC_CMD.HELLO) {
            helloDone = true;
            const v = GGML_RPC_PROTO_VERSION;
            sock.write(encodeGgmlRpcResponse(Buffer.from([v.major, v.minor, v.patch])));
          } else if (cmd === GGML_RPC_CMD.GET_DEVICE_MEMORY) {
            const mem = Buffer.alloc(16);
            mem.writeBigUInt64LE(BigInt(options.freeMemBytes ?? 12 * 1024 ** 3), 0);
            mem.writeBigUInt64LE(BigInt(options.totalMemBytes ?? 16 * 1024 ** 3), 8);
            sock.write(encodeGgmlRpcResponse(mem));
          } else {
            sock.destroy();
            return;
          }
        }
      });
    },
  );
  server.unref();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const match = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/.exec(options.serverCertPem);
  const serverCertSha256 = certDerSha256(Buffer.from((match?.[1] ?? "").replace(/\s/g, ""), "base64"));
  return {
    nodeId: options.nodeId,
    host: "127.0.0.1",
    port: (server.address() as AddressInfo).port,
    serverCertSha256,
    getReceivedApplicationBytes: () => received,
    getHandledCommands: () => handled,
    close: async () => {
      for (const s of sockets) s.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export interface GgmlRpcProbeResult {
  readonly ok: boolean;
  readonly protoVersion: string | null;
  readonly freeMemBytes: number | null;
  readonly totalMemBytes: number | null;
  readonly reason: string;
}

/**
 * Speaks `rpc-server` framing exactly as `llama-server --rpc 127.0.0.1:<port>` would: plain TCP to the
 * LOCAL loopback end of an `X25519MLKEM768` pinned-mTLS tunnel (never directly to a LAN host).
 */
export async function probeGgmlRpcViaLoopbackTunnel(
  localEndpoint: { host: "127.0.0.1" | "::1"; port: number },
  timeoutMs = 3_000,
): Promise<GgmlRpcProbeResult> {
  return new Promise<GgmlRpcProbeResult>((resolve) => {
    const sock = tcpConnect({ host: localEndpoint.host, port: localEndpoint.port });
    let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let stage: "hello" | "mem" = "hello";
    let protoVersion: string | null = null;
    let settled = false;
    const done = (res: GgmlRpcProbeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(res);
    };
    const failRes = (reason: string): GgmlRpcProbeResult => ({
      ok: false,
      protoVersion,
      freeMemBytes: null,
      totalMemBytes: null,
      reason,
    });
    const timer = setTimeout(() => done(failRes("rpc probe timed out (tunnel refused or peer silent).")), timeoutMs);
    timer.unref?.();
    sock.once("connect", () => sock.write(encodeGgmlRpcRequest(GGML_RPC_CMD.HELLO)));
    sock.on("data", (chunk: Buffer) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      if (buf.length < 8) return;
      const size = Number(buf.readBigUInt64LE(0));
      if (size > GGML_RPC_MAX_PAYLOAD) {
        done(failRes("rpc response too large."));
        return;
      }
      if (buf.length < 8 + size) return;
      const payload = buf.subarray(8, 8 + size);
      buf = buf.subarray(8 + size);
      if (stage === "hello") {
        if (payload.length !== 3) {
          done(failRes("Malformed rpc HELLO response."));
          return;
        }
        protoVersion = `${payload[0]}.${payload[1]}.${payload[2]}`;
        stage = "mem";
        sock.write(encodeGgmlRpcRequest(GGML_RPC_CMD.GET_DEVICE_MEMORY));
        return;
      }
      if (payload.length !== 16) {
        done(failRes("Malformed rpc GET_DEVICE_MEMORY response."));
        return;
      }
      done({
        ok: true,
        protoVersion,
        freeMemBytes: Number(payload.readBigUInt64LE(0)),
        totalMemBytes: Number(payload.readBigUInt64LE(8)),
        reason: "rpc-server HELLO + GET_DEVICE_MEMORY completed over the PQC pinned-mTLS tunnel.",
      });
    });
    sock.on("error", (err) => done(failRes(`rpc tunnel socket error: ${err.message}`)));
    sock.on("close", () => done(failRes("rpc tunnel closed before response (pin/PQC verification refused).")));
  });
}

// ─── Pinned PQC Ring Dispatch & Streaming Generation ──────────────────────────

export interface PinnedRingStage {
  readonly peerId: string;
  readonly stageIndex: number;
  readonly layerRange: readonly [number, number];
  readonly outputText: string;
  readonly hiddenStateDigest: string;
  readonly serverCertSha256: string;
  readonly tlsProtocol: string | null;
  readonly negotiatedGroup: string | null;
  readonly latencyMs: number;
}

export interface PinnedRingResult {
  readonly ok: boolean;
  readonly stages: readonly PinnedRingStage[];
  readonly content: string;
  readonly totalLatencyMs: number;
  readonly failedPeerId?: string;
  readonly failureCode?: ClusterAdapterRejectionCode;
  readonly failureReason?: string;
}

export interface ClusterStreamToolCall {
  readonly callId: string;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
}

export interface ClusterStreamHooks {
  readonly onToken: (text: string, index: number) => void;
  readonly onToolCall?: (call: ClusterStreamToolCall) => void;
  readonly onTelemetry?: (t: { gpuTempC: number; throttling: boolean }) => void;
  readonly signal?: AbortSignal;
  /** Stall detector: no frame within this window counts as a peer timeout (default `1_200 ms`). */
  readonly idleTimeoutMs?: number;
}

export interface ClusterStreamRequest {
  readonly requestId?: string;
  readonly modelId: string;
  readonly prompt: string;
  readonly maxTokens?: number;
  readonly toolPlan?: readonly { afterToken: number; callId?: string; toolName: string; args: Record<string, unknown> }[];
  readonly sensitive?: boolean;
  readonly handsOff?: boolean;
}

export interface ClusterStreamResult {
  readonly tokens: number;
  readonly serverCertSha256: string;
  readonly negotiatedGroup: string | null;
}

const TOOL_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_.:-]{0,127}$/;

function toAdapterError(err: unknown, fallback: ClusterAdapterRejectionCode): ClusterAdapterError {
  if (err instanceof ClusterAdapterError) return err;
  if (err instanceof HomeClusterFabricError) return new ClusterAdapterError(err.code, err.message, err.applicationBytesWritten);
  return new ClusterAdapterError(fallback, err instanceof Error ? err.message : String(err));
}

export interface PrimaPrpClusterAdapterOptions {
  readonly fabric: HomeClusterFabricManager;
  /** Circuit-breaker routing gate (from `ClusterFailoverController.isNodeRoutable`). */
  readonly isNodeRoutable?: (nodeId: string) => boolean;
}

/** Coordinates pinned PQC ring dispatch + streaming generation over a `HomeClusterFabricManager`. */
export class PrimaPrpClusterAdapter {
  readonly fabric: HomeClusterFabricManager;
  private readonly isNodeRoutable: (nodeId: string) => boolean;

  constructor(options: PrimaPrpClusterAdapterOptions) {
    this.fabric = options.fabric;
    this.isNodeRoutable = options.isNodeRoutable ?? (() => true);
  }

  private assertRoutable(peerId: string): void {
    if (!this.isNodeRoutable(peerId)) {
      throw new ClusterAdapterError(
        "CIRCUIT_OPEN",
        `Refused routing to "${peerId}": node is quarantined_circuit_open (thermal/drop circuit breaker).`,
      );
    }
  }

  /** Runs one pipelined-ring pass across `plan.windows` in ring order over pinned PQC mTLS. */
  async runPinnedRing(
    request: { modelId: string; prompt: string; requestId?: string; sensitive?: boolean; handsOff?: boolean },
    plan: HaldaLayerPlan,
    timeoutMs = 5_000,
  ): Promise<PinnedRingResult> {
    const startedAt = performance.now();
    const requestId = request.requestId ?? `prp-${randomUUID().slice(0, 10)}`;
    const planCheck = validateHaldaLayerPlan(plan);
    if (!planCheck.ok) {
      return { ok: false, stages: [], content: "", totalLatencyMs: 0, failureCode: "HALDA_PLAN_INVALID", failureReason: planCheck.reason };
    }
    let digest = createHash("sha256").update(`${requestId}|${request.modelId}|${request.prompt}`, "utf8").digest("hex");
    const stages: PinnedRingStage[] = [];
    for (const w of plan.windows) {
      try {
        this.assertRoutable(w.nodeId);
        const { peer, pin, credentials } = this.fabric.resolvePinnedPeerForDispatch(w.nodeId, request);
        const stageStart = performance.now();
        const handle = await connectPinnedPqcMtlsSocket({
          host: peer.address,
          port: peer.port,
          profile: peer.profile,
          expectedServerCertSha256: pin,
          credentials,
          timeoutMs,
          peerId: peer.id,
          isAborted: () => this.fabric.isLocked(),
        });
        const res = await exchangeOneFrame(handle.socket, {
          type: "ring_stage",
          protocol: PRIMA_CPP_PROTOCOL_VERSION,
          requestId,
          modelId: request.modelId,
          prompt: request.prompt,
          stageIndex: w.ringIndex,
          totalStages: plan.windows.length,
          hiddenStateDigest: digest,
          layerRange: [w.layerStart, w.layerEnd],
        }, timeoutMs);
        if (res["type"] !== "ring_stage_result") {
          throw new ClusterAdapterError("PEER_PROTOCOL_ERROR", `Ring peer "${w.nodeId}" returned ${String(res["type"])}.`);
        }
        digest = typeof res["hiddenStateDigest"] === "string" ? res["hiddenStateDigest"] : digest;
        stages.push({
          peerId: w.nodeId,
          stageIndex: w.ringIndex,
          layerRange: [w.layerStart, w.layerEnd],
          outputText: typeof res["outputText"] === "string" ? res["outputText"] : "",
          hiddenStateDigest: digest,
          serverCertSha256: handle.serverCertSha256,
          tlsProtocol: handle.handshake.protocol,
          negotiatedGroup: handle.handshake.groupName,
          latencyMs: Number((performance.now() - stageStart).toFixed(2)),
        });
      } catch (err) {
        const e = toAdapterError(err, "PEER_SOCKET_DROPPED");
        if (e.code !== "CIRCUIT_OPEN") this.fabric.markPeerFailure(w.nodeId, "PEER_SOCKET_DROPPED", e.message);
        return {
          ok: false,
          stages,
          content: "",
          totalLatencyMs: Number((performance.now() - startedAt).toFixed(2)),
          failedPeerId: w.nodeId,
          failureCode: e.code,
          failureReason: e.message,
        };
      }
    }
    return {
      ok: true,
      stages,
      content: stages.at(-1)?.outputText ?? "",
      totalLatencyMs: Number((performance.now() - startedAt).toFixed(2)),
    };
  }

  /**
   * Streams generation from one pinned PQC peer. Tokens / tool calls surface only from complete
   * frames. Rejects with `PEER_SOCKET_DROPPED` / `PEER_TIMEOUT` / `ABORTED` on mid-stream failure.
   */
  async streamGeneration(peerId: string, request: ClusterStreamRequest, hooks: ClusterStreamHooks): Promise<ClusterStreamResult> {
    this.assertRoutable(peerId);
    const { peer, pin, credentials } = this.fabric.resolvePinnedPeerForDispatch(peerId, request);
    const handle = await connectPinnedPqcMtlsSocket({
      host: peer.address,
      port: peer.port,
      profile: peer.profile,
      expectedServerCertSha256: pin,
      credentials,
      timeoutMs: 3_000,
      peerId,
      isAborted: () => this.fabric.isLocked() || hooks.signal?.aborted === true,
    });
    const sock = handle.socket;
    this.fabric.trackExternalSocket(sock, true);
    const idleMs = Math.max(100, Math.trunc(hooks.idleTimeoutMs ?? 1_200));
    return new Promise<ClusterStreamResult>((resolve, reject) => {
      let settled = false;
      let tokens = 0;
      const decoder = new ClusterJsonFrameDecoder();
      let idle: NodeJS.Timeout | undefined;
      const finish = (err: ClusterAdapterError | null): void => {
        if (settled) return;
        settled = true;
        if (idle) clearTimeout(idle);
        hooks.signal?.removeEventListener("abort", onAbort);
        this.fabric.trackExternalSocket(sock, false);
        if (err) {
          sock.destroy();
          reject(err);
        } else {
          sock.end();
          resolve({ tokens, serverCertSha256: handle.serverCertSha256, negotiatedGroup: handle.handshake.groupName });
        }
      };
      const armIdle = (): void => {
        if (idle) clearTimeout(idle);
        idle = setTimeout(() => finish(new ClusterAdapterError("PEER_TIMEOUT", `Peer "${peerId}" stalled > ${idleMs} ms.`)), idleMs);
        idle.unref?.();
      };
      const onAbort = (): void => finish(new ClusterAdapterError("FABRIC_LOCKED", "Cluster stream aborted by controller."));
      hooks.signal?.addEventListener("abort", onAbort, { once: true });
      sock.on("data", (chunk: Buffer) => {
        if (settled) return;
        armIdle();
        let frames: Record<string, unknown>[];
        try {
          frames = decoder.push(chunk);
        } catch (err) {
          finish(toAdapterError(err, "PEER_PROTOCOL_ERROR"));
          return;
        }
        for (const f of frames) {
          if (settled) return;
          const type = f["type"];
          if (type === "token" && typeof f["text"] === "string") {
            hooks.onToken(f["text"], tokens);
            tokens += 1;
          } else if (type === "tool_call") {
            const toolName = typeof f["toolName"] === "string" ? f["toolName"] : "";
            const args = f["args"] && typeof f["args"] === "object" && !Array.isArray(f["args"]) ? (f["args"] as Record<string, unknown>) : null;
            if (!TOOL_NAME_RE.test(toolName) || !args) {
              finish(new ClusterAdapterError("PEER_PROTOCOL_ERROR", "Peer sent malformed tool_call frame."));
              return;
            }
            const callId = typeof f["callId"] === "string" ? f["callId"].slice(0, 128) : randomUUID();
            hooks.onToolCall?.({ callId, toolName, args });
          } else if (type === "telemetry") {
            hooks.onTelemetry?.({ gpuTempC: Number(f["gpuTempC"] ?? 0), throttling: f["throttling"] === true });
          } else if (type === "done") {
            finish(null);
            return;
          } else if (type === "ring_error") {
            finish(new ClusterAdapterError("PEER_PROTOCOL_ERROR", String(f["error"] ?? "peer error")));
            return;
          }
        }
      });
      sock.on("error", (err) => finish(new ClusterAdapterError("PEER_SOCKET_DROPPED", `Peer "${peerId}" socket error: ${err.message}`)));
      sock.on("close", () => finish(new ClusterAdapterError("PEER_SOCKET_DROPPED", `Peer "${peerId}" dropped mid-generation (TCP close/RST).`)));
      armIdle();
      sock.write(encodeClusterJsonFrame({
        type: "generate_stream",
        protocol: PRIMA_CPP_PROTOCOL_VERSION,
        requestId: request.requestId ?? `gen-${randomUUID().slice(0, 10)}`,
        modelId: request.modelId,
        prompt: request.prompt,
        maxTokens: request.maxTokens ?? 32,
        toolPlan: request.toolPlan ?? [],
      }));
    });
  }

  /**
   * Probes an EXTERNAL BYO endpoint (`mlx.distributed` / `exo`) over pinned TLS 1.3 `X25519MLKEM768`
   * (client cert optional) with a single `GET /v1/models`, written ONLY after pin + PQC verification.
   */
  async probeByoEndpoint(
    backend: ValidatedClusterBackend,
    timeoutMs = 3_000,
  ): Promise<{ ok: boolean; statusLine: string; negotiatedGroup: string | null; reason: string }> {
    if (!backend.external) return { ok: false, statusLine: "", negotiatedGroup: null, reason: "Not an external BYO endpoint." };
    try {
      this.assertRoutable(backend.id);
      const handle = await connectPinnedPqcMtlsSocket({
        host: backend.address,
        port: backend.port,
        profile: "prima_cpp_lan",
        expectedServerCertSha256: backend.expectedServerCertSha256,
        allowWithoutClientCert: true,
        timeoutMs,
        peerId: backend.id,
      });
      const statusLine = await new Promise<string>((resolve) => {
        let text = "";
        const t = setTimeout(() => resolve(text.split("\r\n")[0] ?? ""), timeoutMs);
        t.unref?.();
        handle.socket.on("data", (c: Buffer) => {
          text += c.toString("latin1");
          if (text.includes("\r\n")) {
            clearTimeout(t);
            resolve(text.split("\r\n")[0] ?? "");
          }
        });
        handle.socket.on("close", () => resolve(text.split("\r\n")[0] ?? ""));
        handle.socket.write(`GET /v1/models HTTP/1.1\r\nHost: ${backend.address}\r\nConnection: close\r\n\r\n`);
      });
      handle.socket.destroy();
      const ok = /^HTTP\/1\.[01] 2\d\d/.test(statusLine);
      return { ok, statusLine, negotiatedGroup: handle.handshake.groupName, reason: ok ? "External endpoint healthy." : "Non-2xx response." };
    } catch (err) {
      const e = toAdapterError(err, "PEER_SOCKET_DROPPED");
      return { ok: false, statusLine: "", negotiatedGroup: null, reason: `${e.code}: ${e.message}` };
    }
  }
}

async function exchangeOneFrame(sock: TLSSocket, payload: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const decoder = new ClusterJsonFrameDecoder();
    let settled = false;
    const finish = (err: Error | null, frame?: Record<string, unknown>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      if (err) {
        sock.destroy();
        reject(err);
      } else {
        sock.end();
        resolve(frame ?? {});
      }
    };
    const t = setTimeout(() => finish(new ClusterAdapterError("PEER_TIMEOUT", "Ring stage timed out.")), timeoutMs);
    t.unref?.();
    sock.on("data", (chunk: Buffer) => {
      try {
        const frames = decoder.push(chunk);
        if (frames[0]) finish(null, frames[0]);
      } catch (err) {
        finish(toAdapterError(err, "PEER_PROTOCOL_ERROR"));
      }
    });
    sock.on("error", (err) => finish(new ClusterAdapterError("PEER_SOCKET_DROPPED", err.message)));
    sock.on("close", () => finish(new ClusterAdapterError("PEER_SOCKET_DROPPED", "Ring peer closed mid-stage.")));
    sock.write(encodeClusterJsonFrame(payload));
  });
}
