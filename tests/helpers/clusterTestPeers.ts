import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createServer as createTlsServer, type Server as TlsServer, type TLSSocket } from "node:tls";
import {
  HomeClusterFabricError,
  PRIMA_CPP_PROTOCOL_VERSION,
} from "../../src/core/homeClusterFabric.ts";
import { certDerSha256, fingerprintsEqual } from "../../src/core/lanOffload.ts";
import { assertPqcTlsHandshake, buildPqcTlsServerOptions } from "../../src/core/pqcTls.ts";
import {
  ClusterAdapterError,
  encodeGgmlRpcResponse,
  GGML_RPC_CMD,
  GGML_RPC_PROTO_VERSION,
} from "../../src/core/primaClusterAdapter.ts";
import { normalizeCertFingerprintSha256 } from "../../src/core/tailscaleMesh.ts";
import { isPrivateLanHost } from "../../src/core/workerMesh.ts";

/**
 * Test-only loopback TLS 1.3 `X25519MLKEM768` peer servers (`tests/helpers/clusterTestPeers.ts`).
 *
 * Kept STRICTLY inside `tests/` so production `src/` contains zero fake loopback rings,
 * zero simulated telemetry generators, and zero synthetic token emitters.
 */

const MAX_CLUSTER_FRAME_BYTES = 1024 * 1024;
const GGML_RPC_MAX_PAYLOAD = 64 * 1024;

function normalizePin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const n = normalizeCertFingerprintSha256(raw);
  return n ? n.toLowerCase() : null;
}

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
  readonly onRingStage?: (input: {
    requestId: string;
    modelId: string;
    prompt: string;
    stageIndex: number;
    totalStages: number;
    incomingHiddenStateDigest: string;
    layerRange: readonly [number, number];
  }) => Promise<{ outputText: string; hiddenStateDigest?: string }> | { outputText: string; hiddenStateDigest?: string };
  readonly faultInjection?: () => "none" | "drop_mid_request" | "drop_partial_frame";
  readonly streamTokenIntervalMs?: number;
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
  getStreamedTokens(): number;
  dropActiveConnections(mode?: "destroy" | "reset"): number;
  close(): Promise<void>;
}

function streamTestGenerationFrames(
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

/** Test-only loopback `Prima.cpp` mTLS ring node server. */
export async function startPrimaCppRingNodeServer(
  options: PrimaRingNodeServerOptions,
): Promise<PrimaRingNodeServerHandle> {
  const host = (options.host ?? "127.0.0.1").trim();
  if (!isPrivateLanHost(host)) {
    throw new HomeClusterFabricError("DISALLOWED_HOST", `Refused non-LAN Prima.cpp ring node bind host "${host}".`);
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
        assertPqcTlsHandshake(tlsSock, { role: "server", context: "HomeCluster test server" });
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
          const incomingDigest = typeof reqObj["hiddenStateDigest"] === "string" ? reqObj["hiddenStateDigest"] : "";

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
          streamTestGenerationFrames(tlsSock, reqObj, options, sendFrame, () => {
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

  const firstCertMatch = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/.exec(options.serverCertPem);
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

/** Test-only loopback `ggml-rpc` framing peer behind an `X25519MLKEM768` pinned mTLS terminator. */
export async function startGgmlRpcPinnedNodeServer(
  options: GgmlRpcNodeServerOptions,
): Promise<GgmlRpcNodeServerHandle> {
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
        assertPqcTlsHandshake(sock, { role: "server", context: "ggml-rpc test node" });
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

export interface OpenAiPinnedPqcTestPeerOptions {
  readonly serverCertPem: string;
  readonly serverKeyPem: string;
  readonly models?: readonly string[];
  /** Custom SSE chunks to emit for `/v1/chat/completions`. */
  readonly onChatCompletion?: (
    body: Record<string, unknown>,
    socket: TLSSocket,
  ) => Promise<void> | void;
}

export interface OpenAiPinnedPqcTestPeerHandle {
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly serverCertSha256: string;
  getReceivedApplicationBytes(): number;
  dropActiveConnections(mode?: "destroy" | "reset"): number;
  close(): Promise<void>;
}

/**
 * Test-only loopback OpenAI-compatible HTTPS server behind TLS 1.3 `X25519MLKEM768`
 * answering `GET /v1/models` and streaming SSE `POST /v1/chat/completions`.
 */
export async function startOpenAiPinnedPqcTestPeer(
  options: OpenAiPinnedPqcTestPeerOptions,
): Promise<OpenAiPinnedPqcTestPeerHandle> {
  let received = 0;
  const sockets = new Set<TLSSocket>();
  const server: TlsServer = createTlsServer(
    {
      cert: options.serverCertPem,
      key: options.serverKeyPem,
      ...buildPqcTlsServerOptions(),
    },
    (sock) => {
      sockets.add(sock);
      sock.once("close", () => sockets.delete(sock));
      sock.on("error", () => sockets.delete(sock));
      try {
        assertPqcTlsHandshake(sock, { role: "server", context: "OpenAI PQC test peer" });
      } catch {
        sock.destroy();
        return;
      }
      let raw: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      let handled = false;
      sock.on("data", (chunk: Buffer) => {
        if (handled) return;
        received += chunk.length;
        raw = raw.length === 0 ? chunk : Buffer.concat([raw, chunk]);
        const headerEnd = raw.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const headStr = raw.subarray(0, headerEnd).toString("latin1");
        const lines = headStr.split("\r\n");
        const [method = "", path = ""] = (lines[0] ?? "").split(" ");
        let contentLength = 0;
        for (const line of lines.slice(1)) {
          const idx = line.indexOf(":");
          if (idx > 0 && line.slice(0, idx).trim().toLowerCase() === "content-length") {
            contentLength = Number.parseInt(line.slice(idx + 1).trim(), 10) || 0;
          }
        }
        const bodyStart = headerEnd + 4;
        if (raw.length < bodyStart + contentLength) return;
        handled = true;

        if (method === "GET" && path.startsWith("/v1/models")) {
          const payload = JSON.stringify({
            object: "list",
            data: (options.models ?? ["qwen3.5-9b"]).map((id) => ({ id, object: "model" })),
          });
          sock.end(
            `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n${payload}`,
          );
          return;
        }
        if (method === "POST" && path.startsWith("/v1/chat/completions")) {
          let parsed: Record<string, unknown>;
          try {
            const txt = raw.subarray(bodyStart, bodyStart + contentLength).toString("utf8");
            parsed = txt ? (JSON.parse(txt) as Record<string, unknown>) : {};
          } catch {
            sock.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            return;
          }
          if (options.onChatCompletion) {
            void Promise.resolve(options.onChatCompletion(parsed, sock)).catch(() => {
              if (!sock.destroyed) sock.destroy();
            });
            return;
          }
          const sse = [
            `data: ${JSON.stringify({ choices: [{ delta: { content: "Cluster " }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ delta: { content: "reply." }, finish_reason: "stop" }] })}\n\n`,
            "data: [DONE]\n\n",
          ].join("");
          sock.end(
            `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n${sse}`,
          );
          return;
        }
        sock.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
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
    host: "127.0.0.1",
    port: (server.address() as AddressInfo).port,
    serverCertSha256,
    getReceivedApplicationBytes: () => received,
    dropActiveConnections: (mode = "destroy") => {
      let dropped = 0;
      for (const s of sockets) {
        dropped += 1;
        try {
          if (mode === "reset" && typeof s.resetAndDestroy === "function") s.resetAndDestroy();
          else s.destroy();
        } catch {
          s.destroy();
        }
      }
      sockets.clear();
      return dropped;
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
