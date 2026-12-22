import type { ChildProcess } from "node:child_process";
import { X509Certificate } from "node:crypto";
import type { ClientRequest, IncomingMessage, ServerResponse } from "node:http";
import type {
  RequestOptions as HttpsRequestOptions,
  Server as HttpsServer,
  ServerOptions as HttpsServerOptions,
} from "node:https";
import type { AddressInfo, Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import { OWNER_ONLY_TOOLS } from "../household.ts";
import { certDerSha256, fingerprintsEqual } from "../lanOffload.ts";
import { hearOutBytesFor, hearOutRequestBody } from "../listenerSecurity.ts";
import { hashApprovalCommand } from "../missionApproval.ts";
import { isStrictTailscaleIp, normalizeCertFingerprintSha256 } from "../tailscaleMesh.ts";
import { isPrivateLanHost } from "../workerMesh.ts";
import { isAllowedFleetEndpointUrlImpl } from "./cards.ts";
import {
  AAIF_AGENT_CARD_PATH,
  AAIF_FLEET_EXECUTE_PATH,
  DEFAULT_FLEET_STEP_TIMEOUT_MS,
  isAllowedRemoteSocketAddress,
  MAX_FLEET_PAYLOAD_BYTES,
} from "./constants.ts";
import {
  sanitizeFleetTaskPayloadImpl,
  verifyFleetExecutionEnvelope,
} from "./isolation.ts";
import type {
  FleetExecutionEnvelope,
  PinnedMtlsA2aWorkerServerHandle,
  PinnedMtlsA2aWorkerServerOptions,
  PinnedMtlsClientIdentity,
  PinnedMtlsHttpResponse,
} from "./types.ts";

export class PinnedMtlsA2aError extends Error {
  readonly code:
    | "DISALLOWED_ENDPOINT"
    | "INVALID_PIN"
    | "MISSING_SERVER_CERT"
    | "CERT_PIN_MISMATCH"
    | "PEER_DISCONNECTED"
    | "REQUEST_TIMEOUT"
    | "REQUEST_ABORTED";
  readonly applicationBytesWritten: number;

  constructor(
    code: PinnedMtlsA2aError["code"],
    message: string,
    applicationBytesWritten = 0,
  ) {
    super(message);
    this.name = "PinnedMtlsA2aError";
    this.code = code;
    this.applicationBytesWritten = applicationBytesWritten;
  }
}

/**
 * Executes an HTTPS request over mutually authenticated TLS (`mTLS`) with strict **pre-transmit**
 * 64-hex DER SHA-256 certificate pinning on `secureConnect`.
 */
export function sendPinnedMtlsA2aRequestImpl(options: {
  readonly endpointUrl: string;
  readonly path: string;
  readonly method: "GET" | "POST";
  readonly expectedServerCertSha256: string;
  readonly clientIdentity: PinnedMtlsClientIdentity;
  readonly body?: Record<string, unknown>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly openHttpsRequest: (
    reqOptions: HttpsRequestOptions,
    onResponse: (res: IncomingMessage) => void,
  ) => ClientRequest;
}): Promise<PinnedMtlsHttpResponse> {
  const endpointCheck = isAllowedFleetEndpointUrlImpl(options.endpointUrl);
  if (!endpointCheck.ok) {
    return Promise.reject(new PinnedMtlsA2aError("DISALLOWED_ENDPOINT", endpointCheck.reason, 0));
  }
  const expectedPin = normalizeCertFingerprintSha256(options.expectedServerCertSha256)?.toLowerCase();
  if (!expectedPin) {
    return Promise.reject(
      new PinnedMtlsA2aError("INVALID_PIN", "Expected 64-hex DER SHA-256 server certificate pin.", 0),
    );
  }
  const serializedBody =
    options.body !== undefined ? Buffer.from(JSON.stringify(options.body), "utf8") : null;
  const timeoutMs = Math.max(500, Math.min(120_000, options.timeoutMs ?? DEFAULT_FLEET_STEP_TIMEOUT_MS));

  return new Promise((resolve, reject) => {
    let settled = false;
    let bytesWritten = 0;
    let peerCertSha256 = "";

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", onAbort);
      reject(err);
    };

    if (options.signal?.aborted) {
      fail(new PinnedMtlsA2aError("REQUEST_ABORTED", "Fleet request aborted before connect.", 0));
      return;
    }

    const req = options.openHttpsRequest(
      {
        hostname: endpointCheck.hostname,
        port: endpointCheck.port,
        path: options.path,
        method: options.method,
        key: options.clientIdentity.clientKeyPem,
        cert: options.clientIdentity.clientCertPem,
        agent: false,
        timeout: timeoutMs,
        headers: {
          Accept: "application/json",
          ...(serializedBody
            ? {
                "Content-Type": "application/json; charset=utf-8",
                "Content-Length": serializedBody.byteLength,
              }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        const maxResp = 512 * 1024;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > maxResp) {
            const err = new PinnedMtlsA2aError(
              "PEER_DISCONNECTED",
              "Fleet peer response exceeded 512 KiB limit.",
              bytesWritten,
            );
            req.destroy(err);
            fail(err);
            return;
          }
          chunks.push(chunk);
        });
        res.on("aborted", () => {
          fail(
            new PinnedMtlsA2aError(
              "PEER_DISCONNECTED",
              "Fleet peer disconnected mid-response.",
              bytesWritten,
            ),
          );
        });
        res.on("close", () => {
          if (!res.complete && !settled) {
            fail(
              new PinnedMtlsA2aError(
                "PEER_DISCONNECTED",
                "Fleet peer closed connection before completing response.",
                bytesWritten,
              ),
            );
          }
        });
        res.on("error", (err) => {
          fail(
            new PinnedMtlsA2aError(
              "PEER_DISCONNECTED",
              `Fleet peer response stream error: ${err.message}`,
              bytesWritten,
            ),
          );
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          options.signal?.removeEventListener("abort", onAbort);
          const rawText = Buffer.concat(chunks).toString("utf8");
          let parsedBody: Record<string, unknown> = {};
          try {
            const parsed: unknown = rawText ? JSON.parse(rawText) : {};
            if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
              parsedBody = parsed as Record<string, unknown>;
            }
          } catch {
            // non-JSON reply
          }
          resolve({
            status: res.statusCode ?? 0,
            peerCertSha256,
            body: parsedBody,
            applicationBytesWritten: bytesWritten,
          });
        });
      },
    );

    const onAbort = (): void => {
      const err = new PinnedMtlsA2aError("REQUEST_ABORTED", "Fleet request aborted by Owner.", bytesWritten);
      req.destroy(err);
      fail(err);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const attachSocket = (socket: Socket): void => {
      socket.once("secureConnect", () => {
        const tlsSocket = socket as TLSSocket;
        if (!isAllowedRemoteSocketAddress(tlsSocket.remoteAddress)) {
          const err = new PinnedMtlsA2aError(
            "DISALLOWED_ENDPOINT",
            `Refused fleet peer connected to non-LAN/Tailscale address "${tlsSocket.remoteAddress ?? "unknown"}".`,
            0,
          );
          req.destroy(err);
          fail(err);
          return;
        }
        const peerCert = tlsSocket.getPeerCertificate(false);
        if (!peerCert?.raw || !Buffer.isBuffer(peerCert.raw) || peerCert.raw.byteLength === 0) {
          const err = new PinnedMtlsA2aError(
            "MISSING_SERVER_CERT",
            "Fleet peer presented no TLS certificate.",
            0,
          );
          req.destroy(err);
          fail(err);
          return;
        }
        const actualSha256 = certDerSha256(peerCert.raw).toLowerCase();
        if (!fingerprintsEqual(actualSha256, expectedPin)) {
          const err = new PinnedMtlsA2aError(
            "CERT_PIN_MISMATCH",
            `Pre-transmit mTLS DER SHA-256 mismatch (got ${actualSha256.slice(0, 12)}…, expected ${expectedPin.slice(0, 12)}…).`,
            0,
          );
          req.destroy(err);
          fail(err);
          return;
        }
        peerCertSha256 = actualSha256;
        // Write request body strictly AFTER remote IP AND DER SHA-256 pin verification succeed!
        if (serializedBody) {
          bytesWritten = serializedBody.byteLength;
          req.write(serializedBody);
        }
        req.end();
      });
    };

    if (req.socket) {
      attachSocket(req.socket);
    } else {
      req.once("socket", attachSocket);
    }

    req.on("timeout", () => {
      const err = new PinnedMtlsA2aError(
        "REQUEST_TIMEOUT",
        `Fleet request to ${endpointCheck.normalizedUrl}${options.path} timed out after ${timeoutMs}ms.`,
        bytesWritten,
      );
      req.destroy(err);
      fail(err);
    });

    req.on("error", (err) => {
      if (err instanceof PinnedMtlsA2aError) {
        fail(err);
        return;
      }
      fail(
        new PinnedMtlsA2aError(
          "PEER_DISCONNECTED",
          `Fleet peer connection failed: ${err.message}`,
          bytesWritten,
        ),
      );
    });
  });
}

/**
 * Starts a real pinned-mTLS HTTPS worker server exposing `GET /.well-known/aaif-agent.json`
 * and `POST /a2a/fleet/execute` with mutual TLS client cert pinning, Ed25519 envelope
 * verification, anti-replay nonces, and mid-flight client disconnect cancellation.
 */
export async function createPinnedMtlsA2aWorkerServerImpl(
  options: PinnedMtlsA2aWorkerServerOptions,
  createHttpsServer: (
    serverOptions: HttpsServerOptions,
    onRequest: (req: IncomingMessage, res: ServerResponse) => void,
  ) => HttpsServer,
): Promise<PinnedMtlsA2aWorkerServerHandle> {
  const host = (options.host ?? "127.0.0.1").trim();
  if (!isPrivateLanHost(host) && !isStrictTailscaleIp(host)) {
    throw new Error(`Refused non-LAN/Tailscale worker bind host "${host}".`);
  }
  const serverCertSha256 = certDerSha256(new X509Certificate(options.tlsCertPem).raw).toLowerCase();
  const allowedPins = options.allowedClientCertSha256
    .map((p) => normalizeCertFingerprintSha256(p)?.toLowerCase())
    .filter((p): p is string => Boolean(p));
  const seenNonces = new Set<string>();
  let executeRequests = 0;
  let executeBytes = 0;
  let cardRequests = 0;

  const sendJson = (
    res: ServerResponse,
    status: number,
    body: Record<string, unknown>,
    close = false,
  ): void => {
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...(close ? { connection: "close" } : {}),
    });
    res.end(JSON.stringify(body));
  };

  const server: HttpsServer = createHttpsServer(
    {
      key: options.tlsKeyPem,
      cert: options.tlsCertPem,
      requestCert: true,
    },
    (req: IncomingMessage, res: ServerResponse) => {
      const tlsSocket = req.socket as TLSSocket;
      if (!isAllowedRemoteSocketAddress(tlsSocket.remoteAddress)) {
        sendJson(res, 403, { ok: false, error: "Only private LAN/Tailscale/loopback peers allowed." }, true);
        return;
      }

      // Enforce mutual TLS client cert pinning on every endpoint.
      const clientCert = tlsSocket.getPeerCertificate(false);
      if (!clientCert?.raw || !Buffer.isBuffer(clientCert.raw) || clientCert.raw.byteLength === 0) {
        sendJson(res, 401, { ok: false, error: "Client mTLS certificate is required." }, true);
        return;
      }
      const clientPin = certDerSha256(clientCert.raw).toLowerCase();
      const clientPinned =
        allowedPins.length > 0 && allowedPins.some((pin) => fingerprintsEqual(clientPin, pin));
      if (!clientPinned) {
        sendJson(res, 403, { ok: false, error: "Client mTLS certificate fingerprint is not pinned." }, true);
        return;
      }

      const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
      if (req.method === "GET" && urlPath === AAIF_AGENT_CARD_PATH) {
        cardRequests += 1;
        sendJson(res, 200, options.getAgentCard() as unknown as Record<string, unknown>);
        return;
      }

      if (req.method === "POST" && urlPath === AAIF_FLEET_EXECUTE_PATH) {
        const chunks: Buffer[] = [];
        let total = 0;
        let aborted = false;
        const onData = (chunk: Buffer): void => {
          total += chunk.byteLength;
          if (total > MAX_FLEET_PAYLOAD_BYTES) {
            aborted = true;
            req.off("data", onData);
            void hearOutRequestBody(req, hearOutBytesFor(MAX_FLEET_PAYLOAD_BYTES)).then((whole) => {
              sendJson(res, 413, { ok: false, error: "Fleet execute payload too large." }, true);
              if (!whole) res.once("finish", () => req.socket.destroy());
            });
            return;
          }
          chunks.push(chunk);
        };
        req.on("data", onData);
        req.on("end", () => {
          if (aborted) return;
          const rawBuf = Buffer.concat(chunks);
          executeRequests += 1;
          executeBytes += rawBuf.byteLength;
          options.onMetrics?.({ executeRequests, executeBytes });

          let envelope: FleetExecutionEnvelope;
          try {
            envelope = JSON.parse(rawBuf.toString("utf8")) as FleetExecutionEnvelope;
          } catch {
            sendJson(res, 400, { ok: false, error: "Malformed JSON execution envelope." });
            return;
          }
          const senderPubKey = options.trustedClientPublicKeys[envelope.senderNodeId];
          if (!senderPubKey) {
            sendJson(res, 403, {
              ok: false,
              error: `Unknown fleet orchestrator "${envelope.senderNodeId}".`,
            });
            return;
          }
          const sigCheck = verifyFleetExecutionEnvelope(envelope, senderPubKey, { seenNonces });
          if (!sigCheck.ok) {
            sendJson(res, 403, { ok: false, error: sigCheck.reason });
            return;
          }
          const isolationCheck = sanitizeFleetTaskPayloadImpl(envelope.payload);
          if (!isolationCheck.ok) {
            sendJson(res, 403, { ok: false, error: isolationCheck.reason });
            return;
          }
          const workerCard = options.getAgentCard();
          if (envelope.targetNodeId !== workerCard.nodeId) {
            sendJson(res, 403, {
              ok: false,
              error: `Refused cross-node envelope replay: targetNodeId "${envelope.targetNodeId}" does not match worker "${workerCard.nodeId}".`,
            });
            return;
          }
          if (OWNER_ONLY_TOOLS.has(envelope.skill)) {
            sendJson(res, 403, {
              ok: false,
              error: `Refused owner-only privileged tool "${envelope.skill}" over remote A2A.`,
            });
            return;
          }
          const advertisedCap = workerCard.capabilities.find((c) => c.id === envelope.skill);
          if (!advertisedCap) {
            sendJson(res, 403, {
              ok: false,
              error: `Skill "${envelope.skill}" is not advertised on worker "${workerCard.nodeId}" Agent Card.`,
            });
            return;
          }
          const requiresOwnerApproval =
            envelope.accessClass === "write_or_destructive" ||
            advertisedCap.accessClass === "write_or_destructive";
          if (requiresOwnerApproval) {
            const expectedDigest = hashApprovalCommand(
              `a2a-fleet:${envelope.missionId}:${envelope.stepId}:${workerCard.nodeId}:${envelope.skill}`,
            );
            if (
              typeof envelope.ownerApprovalDigest !== "string" ||
              !/^[0-9a-f]{64}$/i.test(envelope.ownerApprovalDigest) ||
              !fingerprintsEqual(envelope.ownerApprovalDigest, expectedDigest)
            ) {
              sendJson(res, 403, {
                ok: false,
                error:
                  "Write or destructive remote step refused without valid step-bound Owner approval digest.",
              });
              return;
            }
          }

          const abortCtrl = new AbortController();
          const onClose = (): void => abortCtrl.abort();
          req.once("close", onClose);
          void options
            .onExecute(envelope, abortCtrl.signal)
            .then((result) => {
              req.off("close", onClose);
              sendJson(res, result.ok ? 200 : 422, result as unknown as Record<string, unknown>);
            })
            .catch((err: unknown) => {
              req.off("close", onClose);
              sendJson(res, 500, {
                ok: false,
                outputSummary: "",
                error: err instanceof Error ? err.message : String(err),
              });
            });
        });
        return;
      }

      sendJson(res, 404, { ok: false, error: "Not found." });
    },
  );

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return {
    url: `https://${formattedHost}:${addr.port}`,
    port: addr.port,
    certSha256: serverCertSha256,
    stats: () => ({ executeRequests, executeBytes, cardRequests }),
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function reapChildProcess(child: ChildProcess, graceMs = 250): Promise<number | null> {
  const pid = child.pid ?? null;
  if (pid === null) return null;
  if (child.exitCode !== null || child.signalCode !== null || !isPidAlive(pid)) {
    return pid;
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(escalateTimer);
      clearTimeout(hardTimer);
      resolve();
    };
    child.once("exit", finish);
    try {
      child.kill("SIGTERM");
    } catch {
      finish();
      return;
    }
    const escalateTimer = setTimeout(() => {
      if (child.exitCode === null && isPidAlive(pid)) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore already exited
        }
      }
    }, graceMs);
    const hardTimer = setTimeout(finish, graceMs + 750);
  });
  return pid;
}
