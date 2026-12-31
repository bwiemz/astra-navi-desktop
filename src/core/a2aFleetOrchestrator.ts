import type { ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID, X509Certificate } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  createServer as createHttpsServer,
  request as httpsRequest,
  type Server as HttpsServer,
} from "node:https";
import type { AddressInfo, Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import type {
  A2aFleetActionResult,
  A2aFleetApproveStepRequest,
  A2aFleetDispatchRequest,
  A2aFleetEnrollRequest,
  A2aFleetMissionView,
  A2aFleetNodeView,
  A2aFleetSnapshot,
  FleetCardVerificationStatus,
  MissionDagTaintLabel,
  SignedAaifAgentCard,
} from "../shared/v64A2aFleetIpc.ts";
import type { FourDeviceLeaseLedger } from "./continuity.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { OWNER_ONLY_TOOLS } from "./household.ts";
import { certDerSha256, fingerprintsEqual } from "./lanOffload.ts";
import { hearOutBytesFor, hearOutRequestBody } from "./listenerSecurity.ts";
import { isStrictTailscaleIp, normalizeCertFingerprintSha256 } from "./tailscaleMesh.ts";
import { isPrivateLanHost } from "./workerMesh.ts";
import {
  hashApprovalCommand,
  verifyCrossDeviceApprovalTokenDetailed,
} from "./missionApproval.ts";
import { withoutSecrets } from "./secrets.ts";
import type { PairedDevice } from "./station.ts";
import type { QueuedActionResolutionEvent, StationContinuityHub } from "./stationContinuityWs.ts";
import {
  generateEphemeralLocalIdentity,
  isAllowedFleetEndpointUrlImpl,
  signAaifAgentCardImpl,
  verifySignedAaifAgentCardImpl,
} from "./a2aFleetOrchestrator/cards.ts";
import {
  AAIF_AGENT_CARD_PATH,
  AAIF_FLEET_EXECUTE_PATH,
  DEFAULT_FLEET_STEP_TIMEOUT_MS,
  isAllowedRemoteSocketAddress,
  MAX_FLEET_CARD_SKEW_MS,
  MAX_FLEET_ENVELOPE_SKEW_MS,
  MAX_FLEET_PAYLOAD_BYTES,
} from "./a2aFleetOrchestrator/constants.ts";
import {
  buildMissionView,
  buildNodeView,
  cancelDownstreamSteps,
  recomputeMissionStatus,
  validateMissionDagTopology,
} from "./a2aFleetOrchestrator/dag.ts";
import {
  sanitizeFleetTaskPayloadImpl,
  signFleetExecutionEnvelope,
  verifyFleetExecutionEnvelope,
} from "./a2aFleetOrchestrator/isolation.ts";
import {
  applyPersistedA2aFleetState, findMissionAndStepByApprovalId,
  buildPersistedA2aFleetState, missionHasActiveWork,
  probePersistedA2aFleetFileStatus, readPersistedA2aFleetState,
} from "./a2aFleetOrchestrator/persistence.ts";
import {
  PinnedMtlsA2aError,
  reapChildProcess,
} from "./a2aFleetOrchestrator/transport.ts";
import type {
  A2aFleetOrchestratorOptions,
  FleetExecutionEnvelope,
  FleetPayloadSanitizeResult,
  InternalEnrolledNode,
  InternalMissionState,
  InternalStepState,
  LocalFleetIdentity,
  PersistedA2aFleetState,
  PinnedMtlsClientIdentity,
  PinnedMtlsHttpResponse,
  SignedCardVerificationResult,
  UnsignedAaifAgentCard,
} from "./a2aFleetOrchestrator/types.ts";

/**
 * Phase v6.4 Track 2: Cross-Machine AAIF A2A + MCP Personal Fleet Orchestrator
 * (`src/core/a2aFleetOrchestrator.ts`).
 *
 * Security & Runtime Invariants:
 * - Signed Ed25519 AAIF v1.0 Agent Cards (`GET /.well-known/aaif-agent.json`) are verified
 *   fail-closed (signature, expiry, DER SHA-256 TLS pin, private/Tailscale/loopback endpoint)
 *   before negotiating ANY task (`0` task payload bytes sent on verification failure).
 * - Pre-transmit DER SHA-256 certificate pinning on `tlsSocket.once("secureConnect")` holds
 *   all HTTP body bytes until BOTH remote socket address AND peer DER SHA-256 pin pass.
 * - Cross-node fail-closed isolation blocks `owner_vault`, `private_memory`, raw conversation
 *   history, credentials, and secret canaries from ever leaving the local orchestrator.
 * - Any `write_or_destructive` (or secret/filesystem-touching) remote DAG edge halts fail-closed
 *   in `"awaiting_owner_approval"` until verified local Owner confirmation OR a valid,
 *   non-replayed `CrossDeviceApprovalToken` from a paired Phone/Watch is presented.
 * - Crash / peer disconnect (`SIGKILL`) / timeout / Owner abort cancels all downstream DAG edges,
 *   dismisses Station approval leases, and reaps any tracked helper subprocesses (`0` orphans).
 * - Purely demand-driven (`CLM-60`): opens zero sockets, spawns zero processes, and writes zero
 *   files on import or construction.
 */

export {
  AAIF_AGENT_CARD_PATH,
  AAIF_FLEET_EXECUTE_PATH,
  MAX_FLEET_CARD_SKEW_MS,
  MAX_FLEET_ENVELOPE_SKEW_MS,
  MAX_FLEET_PAYLOAD_BYTES,
  DEFAULT_FLEET_STEP_TIMEOUT_MS,
  signFleetExecutionEnvelope,
  verifyFleetExecutionEnvelope,
  PinnedMtlsA2aError,
};
export type {
  UnsignedAaifAgentCard,
  SignedCardVerificationResult,
  FleetPayloadSanitizeResult,
  FleetExecutionEnvelope,
  PinnedMtlsClientIdentity,
  PinnedMtlsHttpResponse,
  LocalFleetIdentity,
  A2aFleetOrchestratorOptions,
};

export const A2A_FLEET_SEALED_FILE = "a2a-fleet.enc" as const;

/**
 * Validates that a fleet peer endpoint is strictly `https://` on loopback, RFC 1918 LAN,
 * IPv6 ULA, or Tailscale (`100.64.0.0/10` / `*.ts.net`), hard-rejecting public WAN IPs,
 * cloud metadata addresses, wildcards, plain HTTP, and embedded credentials.
 */
export function isAllowedFleetEndpointUrl(
  rawUrl: unknown,
):
  | {
      readonly ok: true;
      readonly url: URL;
      readonly hostname: string;
      readonly port: number;
      readonly normalizedUrl: string;
    }
  | { readonly ok: false; readonly reason: string } {
  return isAllowedFleetEndpointUrlImpl(rawUrl);
}

/** Signs an AAIF v1.0 Agent Card using this node's Ed25519 private key PEM. */
export function signAaifAgentCard(
  unsigned: UnsignedAaifAgentCard,
  privateKeyPem: string,
): SignedAaifAgentCard {
  return signAaifAgentCardImpl(unsigned, privateKeyPem);
}

/**
 * Verifies a peer's cryptographically signed Ed25519 AAIF Agent Card fail-closed:
 * - Schema & Ed25519 public key format
 * - Strict private/Tailscale/loopback HTTPS endpoint (blocks WAN / cloud metadata / plain HTTP)
 * - 64-hex DER SHA-256 `pinnedCertSha256` & constant-time match against `expectedCertSha256`
 * - Zero `OWNER_ONLY_TOOLS` exposure & zero credential leaks
 * - Valid `issuedAt` / `expiresAt` window (expired cards rejected)
 * - Authentic Ed25519 signature over canonical JSON bytes
 */
export function verifySignedAaifAgentCard(
  rawCard: unknown,
  options: {
    readonly expectedCertSha256?: string;
    readonly expectedNodeId?: string;
    readonly nowMs?: number;
  } = {},
): SignedCardVerificationResult {
  return verifySignedAaifAgentCardImpl(rawCard, options);
}

/**
 * Strictly declassifies and validates an outbound task-scoped payload before cross-node wire
 * serialization. Hard-blocks `owner_vault`, `private_memory`, `untrusted_external` taint labels,
 * raw conversation history keys, credentials, and explicit secret canaries.
 */
export function sanitizeFleetTaskPayload(
  payload: Readonly<Record<string, unknown>> | undefined,
  options: {
    readonly taintLabel?: MissionDagTaintLabel;
    readonly secretCanaries?: readonly string[];
    readonly maxPayloadBytes?: number;
  } = {},
): FleetPayloadSanitizeResult {
  return sanitizeFleetTaskPayloadImpl(payload, options);
}

/**
 * Executes an HTTPS request over mutually authenticated TLS (`mTLS`) with strict **pre-transmit**
 * 64-hex DER SHA-256 certificate pinning on `secureConnect`:
 * - Zero HTTP body bytes are written until BOTH private/Tailscale/loopback remote socket IP
 *   AND constant-time DER SHA-256 peer cert pin pass.
 * - Never follows HTTP redirects.
 */
export function sendPinnedMtlsA2aRequest(options: {
  readonly endpointUrl: string;
  readonly path: string;
  readonly method: "GET" | "POST";
  readonly expectedServerCertSha256: string;
  readonly clientIdentity: PinnedMtlsClientIdentity;
  readonly body?: Record<string, unknown>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<PinnedMtlsHttpResponse> {
  const endpointCheck = isAllowedFleetEndpointUrl(options.endpointUrl);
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

    const req = httpsRequest(
      {
        hostname: endpointCheck.hostname,
        port: endpointCheck.port,
        path: options.path,
        method: options.method,
        key: options.clientIdentity.clientKeyPem,
        cert: options.clientIdentity.clientCertPem,
        rejectUnauthorized: false,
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

// ─── Pinned-mTLS Worker Server Helper (Used by Standalone Worker Node & Tests) ──

export interface FleetWorkerExecutionResult {
  readonly ok: boolean;
  readonly outputSummary: string;
  readonly vramUsedMb?: number;
  readonly costUsd?: number;
  readonly artifactName?: string;
  readonly artifactBase64?: string;
  readonly artifactSha256?: string;
  readonly error?: string;
}

export interface PinnedMtlsA2aWorkerServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly tlsKeyPem: string;
  readonly tlsCertPem: string;
  readonly getAgentCard: () => SignedAaifAgentCard;
  readonly allowedClientCertSha256: readonly string[];
  readonly trustedClientPublicKeys: Readonly<Record<string, string>>;
  readonly onExecute: (
    envelope: FleetExecutionEnvelope,
    signal: AbortSignal,
  ) => Promise<FleetWorkerExecutionResult>;
  readonly onMetrics?: (metrics: { executeRequests: number; executeBytes: number }) => void;
}

export interface PinnedMtlsA2aWorkerServerHandle {
  readonly url: string;
  readonly port: number;
  readonly certSha256: string;
  readonly stats: () => { executeRequests: number; executeBytes: number; cardRequests: number };
  close(): Promise<void>;
}

/**
 * Starts a real pinned-mTLS HTTPS worker server exposing `GET /.well-known/aaif-agent.json`
 * and `POST /a2a/fleet/execute` with mutual TLS client cert pinning, Ed25519 envelope
 * verification, anti-replay nonces, and mid-flight client disconnect cancellation.
 */
export async function createPinnedMtlsA2aWorkerServer(
  options: PinnedMtlsA2aWorkerServerOptions,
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

  const sendJson = (res: ServerResponse, status: number, body: Record<string, unknown>, close = false): void => {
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
      rejectUnauthorized: false,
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
            sendJson(res, 403, { ok: false, error: `Unknown fleet orchestrator "${envelope.senderNodeId}".` });
            return;
          }
          const sigCheck = verifyFleetExecutionEnvelope(envelope, senderPubKey, { seenNonces });
          if (!sigCheck.ok) {
            sendJson(res, 403, { ok: false, error: sigCheck.reason });
            return;
          }
          const isolationCheck = sanitizeFleetTaskPayload(envelope.payload);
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
                error: "Write or destructive remote step refused without valid step-bound Owner approval digest.",
              });
              return;
            }
          }

          const abortCtrl = new AbortController();
          // Of the answer: the request itself closes as soon as it was read.
          const onClose = (): void => abortCtrl.abort();
          res.once("close", onClose);
          void options
            .onExecute(envelope, abortCtrl.signal)
            .then((result) => {
              res.off("close", onClose);
              sendJson(res, result.ok ? 200 : 422, result as unknown as Record<string, unknown>);
            })
            .catch((err: unknown) => {
              res.off("close", onClose);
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


export class A2aFleetOrchestrator {
  private readonly options: A2aFleetOrchestratorOptions;
  private readonly now: () => number;
  private readonly approvalSecret: Buffer;
  private readonly seenApprovalTokenIds = new Map<string, number>();
  private readonly nodes = new Map<string, InternalEnrolledNode>();
  private readonly revokedCertPins = new Set<string>();
  private readonly revokedPublicKeys = new Set<string>();
  private readonly missions = new Map<string, InternalMissionState>();
  private readonly inFlightMissions = new Map<string, InternalMissionState>();
  private readonly secretCanaries = new Set<string>();
  private localIdentity: LocalFleetIdentity | null;
  private lastUpdatedAtMs: number;
  private hydrated = false;
  private hydrating = false;
  private lastReadUnavailable = false;
  private pendingUnlockPersist = false;
  private handlingDirectApprovalId: string | null = null;
  private persistChain: Promise<void> = Promise.resolve();
  private persistDirty = false;

  constructor(options: A2aFleetOrchestratorOptions = {}) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    this.localIdentity = options.localIdentity ?? null;
    this.approvalSecret =
      options.approvalSecret !== undefined
        ? Buffer.isBuffer(options.approvalSecret)
          ? options.approvalSecret
          : Buffer.from(options.approvalSecret, "utf8")
        : randomBytes(32);
    this.lastUpdatedAtMs = this.now();
  }

  /** Lazily resolves or generates this orchestrator's Ed25519 + mTLS identity (zero cold-boot work). */
  getLocalIdentity(): LocalFleetIdentity {
    if (!this.localIdentity) {
      this.localIdentity = generateEphemeralLocalIdentity(
        this.options.localDisplayName ?? "Astra Desktop Orchestrator",
      );
    }
    return this.localIdentity;
  }

  /** Registers an in-memory secret canary string that MUST NEVER serialize onto the wire. */
  registerSecretCanary(canary: string): void {
    const clean = canary.trim();
    if (clean.length >= 4) {
      this.secretCanaries.add(clean);
    }
  }

  private collectActiveCanaries(): string[] {
    const fromProvider = this.options.getSecretCanaries?.() ?? [];
    return [...new Set([...this.secretCanaries, ...fromProvider])];
  }

  private getLeaseLedger(): FourDeviceLeaseLedger | null {
    return (
      this.options.getStationContinuityHub?.()?.leaseLedger ??
      this.options.getLeaseLedger?.() ??
      null
    );
  }

  private resolveEncryptedStore(): EncryptedStore | null {
    return this.options.getEncryptedStore?.() ?? this.options.encryptedStore ?? null;
  }

  private buildPersistedState(): PersistedA2aFleetState {
    return buildPersistedA2aFleetState({
      localIdentity: this.localIdentity,
      nodes: this.nodes,
      revokedCertPins: this.revokedCertPins,
      revokedPublicKeys: this.revokedPublicKeys,
      missions: this.missions,
    });
  }

  private schedulePersist(): void {
    if (this.hydrating || this.options.isVaultLocked?.()) {
      if (this.options.isVaultLocked?.() && !this.hydrating) this.pendingUnlockPersist = true;
      return;
    }
    if (this.lastReadUnavailable) return;
    if (!this.resolveEncryptedStore()) return;
    this.persistDirty = true;
    const next = this.persistChain.then(async () => {
      if (!this.persistDirty || this.options.isVaultLocked?.() || this.lastReadUnavailable) return;
      const enc = this.resolveEncryptedStore();
      if (!enc) return;
      if (!this.hydrated) {
        const probe = await readPersistedA2aFleetState({
          sealedFile: A2A_FLEET_SEALED_FILE,
          dataDir: this.options.dataDir,
          encryptedStore: enc,
          isVaultLocked: this.options.isVaultLocked,
        });
        if (probe.kind !== "missing") {
          this.lastReadUnavailable = probe.kind === "unavailable";
          this.persistDirty = false;
          return;
        }
        this.hydrated = true;
      }
      this.persistDirty = false;
      const payload = Buffer.from(JSON.stringify(this.buildPersistedState()), "utf8");
      try {
        await enc.writeEncrypted(A2A_FLEET_SEALED_FILE, payload);
      } finally {
        payload.fill(0);
      }
    });
    this.persistChain = next.catch(() => undefined);
  }

  /** Waits for any queued encrypted persistence write to finish. */
  async flushPersistence(): Promise<void> {
    if (
      this.persistDirty &&
      !this.lastReadUnavailable &&
      !this.options.isVaultLocked?.() &&
      this.resolveEncryptedStore()
    ) {
      this.schedulePersist();
    }
    await this.persistChain;
  }

  /** Drops idle in-memory fleet caches on lock while keeping active remote missions tracked until unlock/completion. */
  releaseLockedCaches(): void {
    for (const mission of this.missions.values()) {
      if (missionHasActiveWork(mission)) {
        this.inFlightMissions.set(mission.missionId, mission);
      }
    }
    this.nodes.clear();
    this.missions.clear();
    this.revokedCertPins.clear();
    this.revokedPublicKeys.clear();
    this.seenApprovalTokenIds.clear();
    this.localIdentity = null;
    this.hydrated = false;
    this.persistDirty = false;
  }

  private syncPendingApprovalsToHub(): void {
    const hub = this.options.getStationContinuityHub?.();
    if (!hub) return;
    for (const mission of this.missions.values()) {
      for (const step of mission.steps.values()) {
        if (
          step.status === "awaiting_owner_approval" &&
          step.approvalId &&
          step.approvalCommand &&
          !hub.getQueuedAction(step.approvalId)
        ) {
          hub.queueAction({
            actionId: step.approvalId,
            approvalId: step.approvalId,
            title: "Fleet approval needed",
            command: step.approvalCommand,
            pcOnly: false,
            sourceEndpoint: "desktop",
            onResolve: (ev) => this.handleVerifiedStationApproval(ev),
          });
        }
      }
    }
  }

  private reconcileInFlightAfterHydrate(): void {
    if (this.inFlightMissions.size === 0) return;
    const stepsToLaunch: Array<{ mission: InternalMissionState; step: InternalStepState }> = [];
    const reconciled: InternalMissionState[] = [];
    for (const mission of this.inFlightMissions.values()) {
      this.missions.set(mission.missionId, mission);
      reconciled.push(mission);
      if (mission.status === "cancelled" || mission.abortController.signal.aborted) {
        continue;
      }
      for (const step of mission.steps.values()) {
        if (step.status === "ready" && step.approvedBy && !step.startedAtMs) {
          stepsToLaunch.push({ mission, step });
        }
      }
      recomputeMissionStatus(mission, this.now());
    }
    this.inFlightMissions.clear();
    for (const { mission, step } of stepsToLaunch) {
      if (mission.status === "cancelled" || mission.abortController.signal.aborted) continue;
      if (step.outputSummary?.startsWith("Approved while PC locked;")) {
        step.outputSummary = undefined;
      }
      this.launchStep(mission, step);
    }
    for (const mission of reconciled) {
      if (mission.status === "cancelled" || mission.abortController.signal.aborted) continue;
      this.scheduleReadySteps(mission);
    }
    this.pendingUnlockPersist = true;
  }

  private fleetStateUnavailableResult(): A2aFleetActionResult {
    return {
      ok: false,
      code: "FLEET_STATE_UNAVAILABLE",
      message:
        "Fleet state could not be read from disk; refusing to modify enrolled or revoked peers until it can be loaded.",
    };
  }

  private checkStateAvailableBeforeMutation(): A2aFleetActionResult | null {
    if (this.lastReadUnavailable) return this.fleetStateUnavailableResult();
    if (!this.hydrated && this.resolveEncryptedStore()) {
      const status = probePersistedA2aFleetFileStatus({
        sealedFile: A2A_FLEET_SEALED_FILE,
        dataDir: this.options.dataDir,
      });
      if (status === "present" || status === "unavailable") {
        return this.fleetStateUnavailableResult();
      }
    }
    return null;
  }

  /**
   * Restores enrolled fleet nodes, sticky revocations, local identity, and mission DAG state
   * from `a2a-fleet.enc` ONLY when already present on disk and unlocked (zero cold-boot writes).
   */
  async hydrateIfPersisted(): Promise<boolean> {
    if (this.hydrated) {
      this.syncPendingApprovalsToHub();
      return true;
    }
    if (this.options.isVaultLocked?.()) return false;
    const enc = this.resolveEncryptedStore();
    if (!enc) return false;
    const loaded = await readPersistedA2aFleetState({
      sealedFile: A2A_FLEET_SEALED_FILE,
      dataDir: this.options.dataDir,
      encryptedStore: enc,
      isVaultLocked: this.options.isVaultLocked,
    });
    if (loaded.kind === "missing") {
      this.lastReadUnavailable = false;
      this.hydrated = true;
      this.reconcileInFlightAfterHydrate();
      if (this.pendingUnlockPersist) {
        this.pendingUnlockPersist = false;
        this.schedulePersist();
      }
      return false;
    }
    if (loaded.kind !== "loaded") {
      this.lastReadUnavailable = true;
      return false;
    }
    this.lastReadUnavailable = false;
    this.hydrating = true;
    try {
      applyPersistedA2aFleetState(loaded.state, {
        setLocalIdentity: (identity) => {
          this.localIdentity = identity;
        },
        nodes: this.nodes,
        revokedCertPins: this.revokedCertPins,
        revokedPublicKeys: this.revokedPublicKeys,
        missions: this.missions,
        activeInFlightMissions: this.inFlightMissions,
        leaseLedger: this.getLeaseLedger(),
        nowMs: this.now(),
      });
      this.hydrated = true;
      this.reconcileInFlightAfterHydrate();
      this.syncPendingApprovalsToHub();
      this.lastUpdatedAtMs = this.now();
    } finally {
      this.hydrating = false;
    }
    if (this.pendingUnlockPersist) {
      this.pendingUnlockPersist = false;
      this.schedulePersist();
    }
    return true;
  }

  /**
   * Handles a verified Phone/Watch approval decision delivered from `StationContinuityHub`
   * (`POST /api/continuity/approve`, WS `/api/continuity/stream`, or `POST /approve`).
   */
  handleVerifiedStationApproval(event: QueuedActionResolutionEvent): A2aFleetActionResult {
    if (this.handlingDirectApprovalId === event.approvalId) {
      return { ok: true, message: "Handled by active direct approval call." };
    }
    const found = findMissionAndStepByApprovalId(
      [this.missions, this.inFlightMissions],
      event.approvalId,
    );
    if (!found) {
      if (event.command.startsWith("a2a-fleet:")) {
        return {
          ok: false,
          code: "ACTION_NOT_FOUND",
          message: "Fleet approval step is not available or no longer awaiting approval.",
        };
      }
      return { ok: true, message: "Not a fleet approval." };
    }
    const { mission: matchedMission, step: matchedStep } = found;
    if (matchedMission.status === "cancelled" || matchedMission.abortController.signal.aborted) {
      return {
        ok: false,
        code: "INVALID_STEP_STATE",
        message: `Fleet mission "${matchedMission.missionId}" was already aborted.`,
      };
    }
    if (event.allow && this.options.isHandsOff?.()) {
      return {
        ok: false,
        code: "HANDS_OFF",
        message: "Hands-off mode is active; refusing to approve remote write step.",
      };
    }
    if (event.endpoint === "xr_hud") {
      return {
        ok: false,
        code: "PC_ONLY_ACTION_REJECTED",
        message: "Remote fleet write edges cannot be approved from XR glasses.",
      };
    }
    if (matchedStep.status !== "awaiting_owner_approval" || !matchedStep.approvalCommand) {
      return {
        ok: false,
        code: "INVALID_STEP_STATE",
        message: `Step "${matchedStep.input.id}" is not awaiting Owner approval (status=${matchedStep.status}).`,
      };
    }
    const decidedBy = event.endpoint === "watch" ? "watch_token" : "phone_token";
    if (!event.allow) {
      matchedStep.status = "rejected";
      matchedStep.error = `Remote write denied by Owner (${decidedBy}).`;
      matchedStep.finishedAtMs = this.now();
      cancelDownstreamSteps(
        matchedMission,
        matchedStep.input.id,
        `Cancelled because prerequisite "${matchedStep.input.id}" was denied by Owner.`,
        this.getLeaseLedger(),
        this.now(),
      );
      recomputeMissionStatus(matchedMission, this.now());
      this.touchAndNotify();
      return {
        ok: true,
        message: this.options.isVaultLocked?.()
          ? `Denied remote write step "${matchedStep.input.id}" via ${decidedBy}; queued to persist on unlock.`
          : `Denied remote write step "${matchedStep.input.id}" and cancelled dependent edges.`,
        mission: buildMissionView(matchedMission),
      };
    }
    matchedStep.approvedBy = decidedBy;
    matchedStep.approvalTokenId = event.tokenId;
    matchedStep.approvalDigestForWire =
      matchedStep.approvalActionDigest ?? hashApprovalCommand(matchedStep.approvalCommand);
    matchedStep.status = "ready";
    matchedMission.updatedAtMs = this.now();
    if (this.options.isVaultLocked?.()) {
      matchedStep.outputSummary = "Approved while PC locked; queued for dispatch on unlock.";
      this.inFlightMissions.set(matchedMission.missionId, matchedMission);
      this.pendingUnlockPersist = true;
      recomputeMissionStatus(matchedMission, this.now());
      this.touchAndNotify();
      return {
        ok: true,
        message: `Approved remote write step "${matchedStep.input.id}" via ${decidedBy}; queued for dispatch when the PC unlocks.`,
        mission: buildMissionView(matchedMission),
      };
    }
    this.launchStep(matchedMission, matchedStep);
    recomputeMissionStatus(matchedMission, this.now());
    this.touchAndNotify();
    return {
      ok: true,
      message: `Approved remote write step "${matchedStep.input.id}" via ${decidedBy}.`,
      mission: buildMissionView(matchedMission),
    };
  }

  private touchAndNotify(): void {
    this.lastUpdatedAtMs = this.now();
    this.schedulePersist();
    this.options.onSnapshotChanged?.(this.snapshot());
  }

  private allTrackedMissions(): InternalMissionState[] {
    const merged = new Map<string, InternalMissionState>();
    for (const [id, m] of this.inFlightMissions) merged.set(id, m);
    for (const [id, m] of this.missions) merged.set(id, m);
    return [...merged.values()];
  }

  /** Builds a safe, scrubbed snapshot for Desktop Workbench *Personal Fleet DAG* UI. */
  snapshot(): A2aFleetSnapshot {
    const nowMs = this.now();
    const id = this.localIdentity;
    const nodeViews: A2aFleetNodeView[] = [...this.nodes.values()].map((entry) =>
      buildNodeView(entry, nowMs),
    );
    const missionViews: A2aFleetMissionView[] = this.allTrackedMissions()
      .sort((a, b) => b.createdAtMs - a.createdAtMs)
      .map((m) => buildMissionView(m));
    const hub = this.options.getStationContinuityHub?.();
    return {
      localNodeId: id?.nodeId ?? "astra-fleet-uninitialized",
      localDisplayName: id?.displayName ?? this.options.localDisplayName ?? "Astra Desktop Orchestrator",
      localCertSha256: id?.certSha256 ?? "",
      localEndpoint: null,
      mtlsPinningRequired: true,
      handsOff: this.options.isHandsOff?.() === true,
      vaultLocked: this.options.isVaultLocked?.() === true,
      stationConnectedClients: hub ? hub.snapshot().connectedWsClients : 0,
      nodes: nodeViews,
      missions: missionViews,
      lastUpdatedAtMs: this.lastUpdatedAtMs,
    };
  }

  /** Verifies a signed Ed25519 AAIF Agent Card fail-closed and enrolls the peer node. */
  enrollNode(request: A2aFleetEnrollRequest): A2aFleetActionResult {
    const unavail = this.checkStateAvailableBeforeMutation();
    if (unavail) return unavail;
    if (this.options.isHandsOff?.()) {
      return {
        ok: false,
        code: "HANDS_OFF",
        message: "Hands-off mode is active; refusing to enroll fleet peer.",
      };
    }
    const verified = verifySignedAaifAgentCard(request.card, {
      ...(request.expectedCertSha256 ? { expectedCertSha256: request.expectedCertSha256 } : {}),
      nowMs: this.now(),
    });
    if (!verified.ok || !verified.card) {
      return {
        ok: false,
        code: verified.status.toUpperCase(),
        message: verified.reason,
      };
    }
    const localId = this.getLocalIdentity();
    if (verified.card.nodeId === localId.nodeId) {
      return {
        ok: false,
        code: "SELF_ENROLL_REFUSED",
        message: "Orchestrator cannot enroll itself as a remote fleet peer.",
      };
    }
    if (
      this.revokedCertPins.has(verified.card.pinnedCertSha256.toLowerCase()) ||
      this.revokedPublicKeys.has(verified.card.signingPublicKeyPem.trim())
    ) {
      return {
        ok: false,
        code: "REVOKED_KEY_REJECTED",
        message:
          "Refused re-enrollment using a previously revoked Ed25519 key or TLS certificate pin. Rotate credentials before re-enrolling.",
      };
    }
    const entry: InternalEnrolledNode = {
      card: verified.card,
      cardStatus: "verified",
      enrolledAt: new Date(this.now()).toISOString(),
      revoked: false,
    };
    this.nodes.set(verified.card.nodeId, entry);
    this.touchAndNotify();
    return {
      ok: true,
      message: `Enrolled verified fleet peer "${verified.card.displayName}" (${verified.card.nodeId}).`,
      node: buildNodeView(entry, this.now()),
    };
  }

  /**
   * Sticky revocation: immediately revokes a fleet peer, records its Ed25519 public key and
   * TLS cert pin permanently so revoked credentials cannot be re-enrolled, and halts/cancels
   * any active or waiting mission DAG steps targeting the revoked peer (0 orphans).
   */
  revokeNode(nodeId: string): A2aFleetActionResult {
    const unavail = this.checkStateAvailableBeforeMutation();
    if (unavail) return unavail;
    const cleanId = nodeId.trim();
    const entry = this.nodes.get(cleanId);
    if (!entry) {
      return {
        ok: false,
        code: "NODE_NOT_FOUND",
        message: `No enrolled fleet node "${cleanId}".`,
      };
    }
    entry.revoked = true;
    entry.cardStatus = "revoked";
    entry.cardError = "Revoked by Owner.";
    this.revokedCertPins.add(entry.card.pinnedCertSha256.toLowerCase());
    this.revokedPublicKeys.add(entry.card.signingPublicKeyPem.trim());

    const ledger = this.getLeaseLedger();
    for (const mission of this.allTrackedMissions()) {
      let missionAffected = false;
      let hadRunningStepOnPeer = false;
      for (const step of mission.steps.values()) {
        if (step.input.targetNodeId !== cleanId) continue;
        if (
          step.status === "pending" ||
          step.status === "ready" ||
          step.status === "running" ||
          step.status === "awaiting_owner_approval"
        ) {
          if (step.status === "running") {
            hadRunningStepOnPeer = true;
          }
          if (step.approvalId) {
            ledger?.dismissNotification(step.approvalId, "desktop", this.now());
          }
          step.status = "cancelled";
          step.error = `Peer "${cleanId}" revoked by Owner.`;
          step.finishedAtMs = this.now();
          cancelDownstreamSteps(
            mission,
            step.input.id,
            `Cancelled because peer "${cleanId}" was revoked by Owner.`,
            ledger,
            this.now(),
          );
          missionAffected = true;
        }
      }
      if (missionAffected) {
        if (hadRunningStepOnPeer) {
          mission.abortController.abort();
        }
        void this.reapMissionSubprocesses(mission);
        recomputeMissionStatus(mission, this.now());
      }
    }

    this.touchAndNotify();
    return {
      ok: true,
      message: `Revoked fleet peer "${entry.card.displayName}" (${cleanId}).`,
      node: buildNodeView(entry, this.now()),
    };
  }

  /** Tracks a local helper subprocess tied to a mission so disconnect/abort leaves 0 orphans. */
  trackMissionSubprocess(missionId: string, child: ChildProcess): void {
    const mission = this.missions.get(missionId);
    if (!mission) {
      void reapChildProcess(child);
      return;
    }
    mission.trackedSubprocesses.add(child);
    child.once("exit", () => {
      mission.trackedSubprocesses.delete(child);
      this.touchAndNotify();
    });
  }

  /**
   * Performs a live pinned-mTLS Agent Card handshake (`GET /.well-known/aaif-agent.json`)
   * verifying the peer's live TLS DER SHA-256 fingerprint AND live Ed25519 Agent Card signature
   * & expiry BEFORE negotiating any task (writes `0` task bytes on failure!).
   */
  async verifyLivePeerCardHandshake(
    nodeId: string,
    signal?: AbortSignal,
  ): Promise<SignedCardVerificationResult & { readonly peerCertSha256?: string }> {
    const entry = this.nodes.get(nodeId);
    if (!entry) {
      return { ok: false, status: "forged", reason: `Fleet peer "${nodeId}" is not enrolled.` };
    }
    if (entry.revoked) {
      return { ok: false, status: "revoked", reason: `Fleet peer "${nodeId}" has been revoked.` };
    }
    // Check stored card validity before opening any socket.
    const preCheck = verifySignedAaifAgentCard(entry.card, {
      expectedCertSha256: entry.card.pinnedCertSha256,
      expectedNodeId: nodeId,
      nowMs: this.now(),
    });
    if (!preCheck.ok) {
      entry.cardStatus = preCheck.status;
      entry.cardError = preCheck.reason;
      this.touchAndNotify();
      return preCheck;
    }

    const identity = this.getLocalIdentity();
    let resp: PinnedMtlsHttpResponse;
    try {
      resp = await sendPinnedMtlsA2aRequest({
        endpointUrl: entry.card.endpoint,
        path: AAIF_AGENT_CARD_PATH,
        method: "GET",
        expectedServerCertSha256: entry.card.pinnedCertSha256,
        clientIdentity: {
          clientCertPem: identity.tlsCertPem,
          clientKeyPem: identity.tlsKeyPem,
        },
        timeoutMs: 8_000,
        signal,
      });
    } catch (err) {
      const code = err instanceof PinnedMtlsA2aError ? err.code : "PEER_DISCONNECTED";
      const status: FleetCardVerificationStatus =
        code === "CERT_PIN_MISMATCH" || code === "MISSING_SERVER_CERT" ? "pin_mismatch" : "forged";
      return {
        ok: false,
        status,
        reason: err instanceof Error ? err.message : String(err),
      };
    }

    if (resp.status !== 200) {
      return {
        ok: false,
        status: "forged",
        reason: `Peer "${nodeId}" Agent Card handshake returned HTTP ${resp.status}.`,
        peerCertSha256: resp.peerCertSha256,
      };
    }

    const liveCheck = verifySignedAaifAgentCard(resp.body, {
      expectedCertSha256: resp.peerCertSha256,
      expectedNodeId: nodeId,
      nowMs: this.now(),
    });
    if (!liveCheck.ok || !liveCheck.card) {
      entry.cardStatus = liveCheck.status;
      entry.cardError = liveCheck.reason;
      this.touchAndNotify();
      return { ...liveCheck, peerCertSha256: resp.peerCertSha256 };
    }
    if (!fingerprintsEqual(liveCheck.card.pinnedCertSha256, entry.card.pinnedCertSha256)) {
      const reason = `Peer "${nodeId}" live card pin disagrees with enrolled pin.`;
      entry.cardStatus = "pin_mismatch";
      entry.cardError = reason;
      this.touchAndNotify();
      return { ok: false, status: "pin_mismatch", reason, peerCertSha256: resp.peerCertSha256 };
    }
    if (liveCheck.card.signingPublicKeyPem !== entry.card.signingPublicKeyPem) {
      const reason = `Peer "${nodeId}" live card signing key disagrees with enrolled Ed25519 key.`;
      entry.cardStatus = "forged";
      entry.cardError = reason;
      this.touchAndNotify();
      return { ok: false, status: "forged", reason, peerCertSha256: resp.peerCertSha256 };
    }

    entry.card = liveCheck.card;
    entry.cardStatus = "verified";
    entry.cardError = undefined;
    entry.lastSeenAt = new Date(this.now()).toISOString();
    this.touchAndNotify();
    return { ...liveCheck, peerCertSha256: resp.peerCertSha256 };
  }

  /**
   * Plans and dispatches a cross-machine Mission DAG across enrolled verified fleet peers.
   * Returns immediately once the DAG is validated & initial ready steps are launched;
   * write/destructive steps halt cleanly in `"awaiting_owner_approval"`.
   */
  dispatchMission(request: A2aFleetDispatchRequest): A2aFleetActionResult {
    const unavail = this.checkStateAvailableBeforeMutation();
    if (unavail) return unavail;
    if (this.options.isHandsOff?.()) {
      return {
        ok: false,
        code: "HANDS_OFF",
        message: "Hands-off mode is active; refusing to dispatch fleet mission DAG.",
      };
    }
    const title = withoutSecrets(request.title ?? "").trim().slice(0, 120);
    if (!title) {
      return { ok: false, code: "INVALID_TITLE", message: "Mission title is required." };
    }
    const topo = validateMissionDagTopology(request.nodes);
    if (!topo.ok) {
      return { ok: false, code: "INVALID_DAG", message: topo.reason };
    }

    const canaries = this.collectActiveCanaries();
    const steps = new Map<string, InternalStepState>();
    const stepOrder: string[] = [];

    for (const node of request.nodes) {
      const target = this.nodes.get(node.targetNodeId);
      if (!target || target.revoked) {
        return {
          ok: false,
          code: "UNTRUSTED_TARGET_NODE",
          message: `Step "${node.id}" targets unknown or revoked fleet peer "${node.targetNodeId}".`,
        };
      }
      const skillMeta = target.card.capabilities.find((c) => c.id === node.skill);
      if (!skillMeta) {
        return {
          ok: false,
          code: "SKILL_NOT_ADVERTISED",
          message: `Step "${node.id}" requests skill "${node.skill}" not advertised on "${node.targetNodeId}" Agent Card.`,
        };
      }
      // Fail-closed cross-node isolation check BEFORE accepting the mission!
      const iso = sanitizeFleetTaskPayload(node.taskScopedPayload, {
        taintLabel: node.taintLabel,
        secretCanaries: canaries,
      });
      if (!iso.ok) {
        return {
          ok: false,
          code: iso.code ?? "TAINTED_PAYLOAD_BLOCKED",
          message: `Step "${node.id}" blocked by cross-node isolation: ${iso.reason}`,
        };
      }

      const effectiveWrite =
        node.accessClass === "write_or_destructive" ||
        node.touchesSecretsOrFs === true ||
        skillMeta.accessClass === "write_or_destructive";

      stepOrder.push(node.id);
      steps.set(node.id, {
        input: {
          ...node,
          accessClass: effectiveWrite ? "write_or_destructive" : "read_only",
          taskScopedPayload: iso.sanitizedPayload ?? {},
        },
        dependsOn: [...(node.dependsOn ?? [])],
        requiresOwnerApproval: effectiveWrite,
        status: "pending",
      });
    }

    const missionId = request.missionId?.trim() || `fleet_dag_${randomUUID().slice(0, 8)}`;
    const nowMs = this.now();
    const mission: InternalMissionState = {
      missionId,
      title,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      status: "running",
      steps,
      stepOrder,
      abortController: new AbortController(),
      trackedSubprocesses: new Set(),
      runningPromises: new Set(),
    };
    this.missions.set(missionId, mission);
    this.scheduleReadySteps(mission);
    this.touchAndNotify();

    return {
      ok: true,
      message: `Dispatched Personal Fleet Mission DAG "${title}" (${missionId}).`,
      mission: buildMissionView(mission),
    };
  }

  /**
   * Settles a halted `write_or_destructive` step via EITHER:
   * 1. Verified local Desktop Owner confirmation (`ownerConfirmed === true`, `byEndpoint === "desktop"`), OR
   * 2. Cryptographically verified non-replayed `CrossDeviceApprovalToken` from a paired Phone/Watch!
   * Remote worker peers can NEVER self-approve or forge tokens.
   */
  approveStep(
    request: A2aFleetApproveStepRequest,
    context: {
      readonly trustedLocalOwner?: boolean;
      readonly pairedDevice?: PairedDevice;
      readonly isOwnerDevice?: boolean;
    } = {},
  ): A2aFleetActionResult {
    const unavail = this.checkStateAvailableBeforeMutation();
    if (unavail) return unavail;
    if (this.options.isHandsOff?.() && request.allow) {
      return {
        ok: false,
        code: "HANDS_OFF",
        message: "Hands-off mode is active; refusing to approve remote write step.",
      };
    }
    const mission = this.missions.get(request.missionId);
    if (!mission) {
      return { ok: false, code: "MISSION_NOT_FOUND", message: `Unknown fleet mission "${request.missionId}".` };
    }
    const step = mission.steps.get(request.stepId);
    if (!step) {
      return { ok: false, code: "STEP_NOT_FOUND", message: `Unknown step "${request.stepId}".` };
    }
    if (step.status !== "awaiting_owner_approval" || !step.approvalId || !step.approvalCommand) {
      return {
        ok: false,
        code: "STEP_NOT_AWAITING_APPROVAL",
        message: `Step "${request.stepId}" is not awaiting Owner approval (status=${step.status}).`,
      };
    }

    let approvedBy: "desktop_owner" | "phone_token" | "watch_token";
    let approvalTokenId: string | undefined;

    if (request.approvalToken !== undefined) {
      // Cryptographic Phone/Watch CrossDeviceApprovalToken verification!
      const deviceId = request.deviceId?.trim() || context.pairedDevice?.id || "";
      if (!deviceId) {
        return {
          ok: false,
          code: "DEVICE_ID_REQUIRED",
          message: "CrossDeviceApprovalToken verification requires paired owner deviceId.",
        };
      }
      if (context.isOwnerDevice === false) {
        return {
          ok: false,
          code: "OWNER_REQUIRED",
          message: "Only an owner-paired device may approve remote fleet write edges.",
        };
      }
      const hub = this.options.getStationContinuityHub?.();
      if (hub && context.pairedDevice) {
        this.handlingDirectApprovalId = step.approvalId;
        let exec: ReturnType<StationContinuityHub["verifyAndExecuteTokenApproval"]>;
        try {
          exec = hub.verifyAndExecuteTokenApproval({
            id: step.approvalId,
            allow: request.allow,
            approvalToken: request.approvalToken,
            device: context.pairedDevice,
            isOwner: true,
            byEndpoint: request.byEndpoint === "watch" ? "watch" : "phone",
          });
        } finally {
          this.handlingDirectApprovalId = null;
        }
        if (!exec.ok) {
          return {
            ok: false,
            code: exec.code ?? "TOKEN_VERIFICATION_FAILED",
            message: exec.reason,
          };
        }
        approvalTokenId = exec.tokenId;
      } else {
        const verified = verifyCrossDeviceApprovalTokenDetailed(request.approvalToken, {
          expectedApprovalId: step.approvalId,
          expectedActionId: step.approvalId,
          expectedActionDigest: step.approvalActionDigest ?? hashApprovalCommand(step.approvalCommand),
          expectedDeviceId: deviceId,
          pcOnly: false,
          secret: this.approvalSecret,
          seenTokenIds: this.seenApprovalTokenIds,
          consume: true,
          now: this.now(),
        });
        if (!verified.ok) {
          return {
            ok: false,
            code: verified.code,
            message: verified.reason,
          };
        }
        approvalTokenId = verified.token.tokenId;
      }
      approvedBy = request.byEndpoint === "watch" ? "watch_token" : "phone_token";
    } else if (request.ownerConfirmed === true && context.trustedLocalOwner === true) {
      approvedBy = "desktop_owner";
    } else {
      return {
        ok: false,
        code: "OWNER_CRYPTO_APPROVAL_REQUIRED",
        message:
          "Refused remote write step approval: requires verified local Desktop Owner confirmation OR a valid non-replayed CrossDeviceApprovalToken.",
      };
    }

    // Dismiss Station notification lease cleanly so Watch/Phone clear the card.
    const dismissBy =
      approvedBy === "desktop_owner"
        ? "desktop"
        : approvedBy === "watch_token"
          ? "watch"
          : "phone";
    this.getLeaseLedger()?.dismissNotification(step.approvalId, dismissBy, this.now());

    if (!request.allow) {
      step.status = "rejected";
      step.error = `Denied by Owner (${approvedBy}).`;
      step.finishedAtMs = this.now();
      cancelDownstreamSteps(
        mission,
        step.input.id,
        `Cancelled because prerequisite "${step.input.id}" was denied by Owner.`,
        this.getLeaseLedger(),
        this.now(),
      );
      recomputeMissionStatus(mission, this.now());
      this.touchAndNotify();
      return {
        ok: true,
        message: `Denied remote write step "${step.input.id}" and cancelled dependent edges.`,
        mission: buildMissionView(mission),
      };
    }

    step.approvedBy = approvedBy;
    step.approvalTokenId = approvalTokenId;
    step.approvalDigestForWire = step.approvalActionDigest ?? hashApprovalCommand(step.approvalCommand);
    step.status = "ready";
    mission.updatedAtMs = this.now();
    this.launchStep(mission, step);
    recomputeMissionStatus(mission, this.now());
    this.touchAndNotify();
    return {
      ok: true,
      message: `Approved remote write step "${step.input.id}" via ${approvedBy}.`,
      mission: buildMissionView(mission),
    };
  }

  /**
   * Aborts a running/waiting mission, cancels all pending/downstream edges, dismisses
   * pending Station notifications, and reaps any tracked helper subprocesses (`0` orphans).
   */
  async abortMission(missionId: string, reason = "Aborted by Owner."): Promise<A2aFleetActionResult> {
    const mission = this.missions.get(missionId) ?? this.inFlightMissions.get(missionId);
    if (!mission) {
      return { ok: false, code: "MISSION_NOT_FOUND", message: `Unknown fleet mission "${missionId}".` };
    }
    mission.abortController.abort();
    const ledger = this.getLeaseLedger();
    for (const step of mission.steps.values()) {
      if (step.approvalId) {
        ledger?.dismissNotification(step.approvalId, "desktop", this.now());
      }
      if (
        step.status === "pending" ||
        step.status === "ready" ||
        step.status === "awaiting_owner_approval" ||
        step.status === "running"
      ) {
        step.status = "cancelled";
        step.error = reason;
        step.finishedAtMs = this.now();
      }
    }
    mission.status = "cancelled";
    mission.error = reason;
    mission.updatedAtMs = this.now();
    if (this.options.isVaultLocked?.()) {
      // Keep the aborted mission tracked across lock so unlock reconciles and persists cancellation
      // rather than re-launching any previously queued approval.
      this.inFlightMissions.set(mission.missionId, mission);
      this.pendingUnlockPersist = true;
    }

    const reapedPids = await this.reapMissionSubprocesses(mission);
    await Promise.allSettled([...mission.runningPromises]);
    this.touchAndNotify();
    return {
      ok: true,
      message: `Aborted fleet mission "${mission.title}" (reaped ${reapedPids.length} subprocess(es)).`,
      mission: buildMissionView(mission),
      reapedPids,
    };
  }

  /** Waits until a mission enters a terminal state (`completed`/`failed`/`cancelled`) or pauses on Owner approval. */
  async waitForMissionSettledOrAwaitingApproval(
    missionId: string,
    timeoutMs = 30_000,
  ): Promise<A2aFleetMissionView | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const mission = this.missions.get(missionId) ?? this.inFlightMissions.get(missionId);
      if (!mission) return null;
      const anyRunning = [...mission.steps.values()].some(
        (s) => s.status === "running" || s.status === "ready",
      );
      if (
        !anyRunning &&
        (mission.status === "completed" ||
          mission.status === "failed" ||
          mission.status === "cancelled" ||
          mission.status === "awaiting_owner_approval")
      ) {
        return buildMissionView(mission);
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    const mission = this.missions.get(missionId) ?? this.inFlightMissions.get(missionId);
    return mission ? buildMissionView(mission) : null;
  }

  /** Cleanly aborts active running missions, reaps subprocesses, and flushes sealed state. */
  async dispose(): Promise<void> {
    const allMissions = new Map<string, InternalMissionState>([
      ...this.inFlightMissions.entries(),
      ...this.missions.entries(),
    ]);
    for (const mission of allMissions.values()) {
      this.missions.set(mission.missionId, mission);
      if (mission.status === "running") {
        await this.abortMission(mission.missionId, "Orchestrator shutting down.");
      } else if (mission.trackedSubprocesses.size > 0) {
        await this.reapMissionSubprocesses(mission);
      }
    }
    this.inFlightMissions.clear();
    await this.flushPersistence();
  }

  private async reapMissionSubprocesses(mission: InternalMissionState): Promise<number[]> {
    const children = [...mission.trackedSubprocesses];
    const reaped: number[] = [];
    for (const child of children) {
      const pid = await reapChildProcess(child);
      if (pid !== null) reaped.push(pid);
      mission.trackedSubprocesses.delete(child);
    }
    return reaped;
  }

  private scheduleReadySteps(mission: InternalMissionState): void {
    if (mission.abortController.signal.aborted) return;
    if (this.options.isVaultLocked?.()) {
      this.pendingUnlockPersist = true;
      recomputeMissionStatus(mission, this.now());
      return;
    }
    for (const stepId of mission.stepOrder) {
      const step = mission.steps.get(stepId);
      if (!step || step.status !== "pending") continue;
      const depsReady = step.dependsOn.every((depId) => {
        const dep = mission.steps.get(depId);
        return dep?.status === "completed";
      });
      if (!depsReady) continue;

      if (step.requiresOwnerApproval && !step.approvedBy) {
        this.enterApprovalGate(mission, step);
        continue;
      }
      step.status = "ready";
      this.launchStep(mission, step);
    }
    recomputeMissionStatus(mission, this.now());
  }

  private enterApprovalGate(mission: InternalMissionState, step: InternalStepState): void {
    const approvalId = `a2afleet_${randomBytes(8).toString("base64url")}`;
    const command = `a2a-fleet:${mission.missionId}:${step.input.id}:${step.input.targetNodeId}:${step.input.skill}`;
    const actionDigest = hashApprovalCommand(command);
    step.status = "awaiting_owner_approval";
    step.approvalId = approvalId;
    step.approvalCommand = command;
    step.approvalActionDigest = actionDigest;

    // Publish safe non-prose approval card into Station Continuity Hub / 4-Device Lease Ledger!
    // Watch & Room Voice PE strictly receive non-prose `"Approval needed"` (`proseOmitted: true`).
    const hub = this.options.getStationContinuityHub?.();
    if (hub) {
      hub.queueAction({
        actionId: approvalId,
        approvalId,
        title: "Fleet approval needed",
        command,
        pcOnly: false,
        sourceEndpoint: "desktop",
        onResolve: (ev) => this.handleVerifiedStationApproval(ev),
      });
    }
    const ledger = this.getLeaseLedger();
    if (ledger) {
      ledger.issueLease({
        notificationId: approvalId,
        category: "mission_approval",
        urgency: "critical",
        title: "Fleet approval needed",
        body: `Step ${step.input.id} -> ${step.input.targetNodeId} (${step.input.skill})`,
      });
    }
  }

  private emitStationStepProgress(mission: InternalMissionState, step: InternalStepState): void {
    const ledger = this.getLeaseLedger();
    if (!ledger) return;
    ledger.issueLease({
      notificationId: `a2aprog_${mission.missionId}_${step.input.id}_${step.status}`,
      category: "mission",
      urgency: step.status === "failed" ? "timely" : "digestible",
      title: `Fleet step ${step.status}`,
      body: `${step.input.id} on ${step.input.targetNodeId}: ${step.status}`,
    });
  }

  private launchStep(mission: InternalMissionState, step: InternalStepState): void {
    const promise = this.executeStep(mission, step).finally(() => {
      mission.runningPromises.delete(promise);
    });
    mission.runningPromises.add(promise);
  }

  private async executeStep(mission: InternalMissionState, step: InternalStepState): Promise<void> {
    if (mission.abortController.signal.aborted) {
      step.status = "cancelled";
      step.error = "Mission aborted.";
      recomputeMissionStatus(mission, this.now());
      this.touchAndNotify();
      return;
    }

    if (this.options.isHandsOff?.()) {
      step.status = "failed";
      step.error = "Hands-off mode engaged before remote dispatch.";
      cancelDownstreamSteps(
        mission,
        step.input.id,
        "Cancelled because hands-off mode halted upstream step.",
        this.getLeaseLedger(),
        this.now(),
      );
      recomputeMissionStatus(mission, this.now());
      this.touchAndNotify();
      return;
    }

    if (step.requiresOwnerApproval && !step.approvedBy) {
      // Defense-in-depth: never dispatch a write_or_destructive edge without verified Owner approval.
      this.enterApprovalGate(mission, step);
      recomputeMissionStatus(mission, this.now());
      this.touchAndNotify();
      return;
    }

    step.status = "running";
    step.startedAtMs = this.now();
    this.touchAndNotify();

    // 1. Live signed AAIF Agent Card handshake over pinned mTLS BEFORE sending ANY task bytes!
    const handshake = await this.verifyLivePeerCardHandshake(
      step.input.targetNodeId,
      mission.abortController.signal,
    );
    if (!handshake.ok || !handshake.card) {
      step.status = mission.abortController.signal.aborted ? "cancelled" : "failed";
      step.error = `Agent Card handshake failed closed (0 task bytes sent): ${handshake.reason}`;
      step.finishedAtMs = this.now();
      step.durationMs = step.finishedAtMs - (step.startedAtMs ?? step.finishedAtMs);
      cancelDownstreamSteps(
        mission,
        step.input.id,
        `Cancelled because upstream step "${step.input.id}" failed Agent Card verification.`,
        this.getLeaseLedger(),
        this.now(),
      );
      await this.reapMissionSubprocesses(mission);
      recomputeMissionStatus(mission, this.now());
      this.touchAndNotify();
      return;
    }

    if (this.nodes.get(step.input.targetNodeId)?.revoked || mission.abortController.signal.aborted) {
      step.status = "cancelled";
      step.error = `Peer "${step.input.targetNodeId}" revoked or mission aborted before dispatch.`;
      step.finishedAtMs = this.now();
      cancelDownstreamSteps(mission, step.input.id, step.error, this.getLeaseLedger(), this.now());
      await this.reapMissionSubprocesses(mission);
      recomputeMissionStatus(mission, this.now());
      this.touchAndNotify();
      return;
    }

    // 2. Re-run fail-closed cross-node isolation immediately before wire serialization.
    const iso = sanitizeFleetTaskPayload(step.input.taskScopedPayload, {
      taintLabel: step.input.taintLabel,
      secretCanaries: this.collectActiveCanaries(),
    });
    if (!iso.ok || !iso.sanitizedPayload) {
      step.status = "failed";
      step.error = iso.reason;
      step.finishedAtMs = this.now();
      step.durationMs = step.finishedAtMs - (step.startedAtMs ?? step.finishedAtMs);
      cancelDownstreamSteps(
        mission,
        step.input.id,
        `Cancelled because "${step.input.id}" failed isolation check.`,
        this.getLeaseLedger(),
        this.now(),
      );
      recomputeMissionStatus(mission, this.now());
      this.touchAndNotify();
      return;
    }

    const identity = this.getLocalIdentity();
    const envelope = signFleetExecutionEnvelope(
      {
        senderNodeId: identity.nodeId,
        targetNodeId: handshake.card.nodeId,
        missionId: mission.missionId,
        stepId: step.input.id,
        skill: step.input.skill,
        accessClass: step.input.accessClass,
        issuedAtMs: this.now(),
        nonce: randomBytes(16).toString("hex"),
        payload: iso.sanitizedPayload,
        ...(step.approvalDigestForWire ? { ownerApprovalDigest: step.approvalDigestForWire } : {}),
        ...(step.approvedBy ? { approvalProofKind: step.approvedBy } : {}),
      },
      identity.signingPrivateKeyPem,
    );

    // 3. Execute step over pre-transmit pinned-mTLS HTTPS!
    let resp: PinnedMtlsHttpResponse;
    try {
      resp = await sendPinnedMtlsA2aRequest({
        endpointUrl: handshake.card.endpoint,
        path: AAIF_FLEET_EXECUTE_PATH,
        method: "POST",
        expectedServerCertSha256: handshake.card.pinnedCertSha256,
        clientIdentity: {
          clientCertPem: identity.tlsCertPem,
          clientKeyPem: identity.tlsKeyPem,
        },
        body: envelope as unknown as Record<string, unknown>,
        timeoutMs: step.input.timeoutMs ?? DEFAULT_FLEET_STEP_TIMEOUT_MS,
        signal: mission.abortController.signal,
      });
    } catch (err) {
      step.status = mission.abortController.signal.aborted ? "cancelled" : "failed";
      step.error = err instanceof Error ? err.message : String(err);
      step.finishedAtMs = this.now();
      step.durationMs = step.finishedAtMs - (step.startedAtMs ?? step.finishedAtMs);
      cancelDownstreamSteps(
        mission,
        step.input.id,
        `Cancelled after peer crash/disconnect on "${step.input.id}".`,
        this.getLeaseLedger(),
        this.now(),
      );
      await this.reapMissionSubprocesses(mission);
      recomputeMissionStatus(mission, this.now());
      this.emitStationStepProgress(mission, step);
      this.touchAndNotify();
      return;
    }

    const finishedAtMs = this.now();
    step.finishedAtMs = finishedAtMs;
    step.durationMs = finishedAtMs - (step.startedAtMs ?? finishedAtMs);

    if (mission.abortController.signal.aborted) {
      // Cancelled just as the answer came: it stays cancelled, whatever the answer says.
      step.status = "cancelled";
      step.error ??= "Mission aborted.";
      recomputeMissionStatus(mission, finishedAtMs);
      this.touchAndNotify();
      return;
    }

    const body = resp.body as Partial<FleetWorkerExecutionResult>;
    if (resp.status !== 200 || body.ok !== true) {
      step.status = "failed";
      step.error =
        typeof body.error === "string" && body.error
          ? body.error
          : `Peer returned HTTP ${resp.status}.`;
      cancelDownstreamSteps(
        mission,
        step.input.id,
        `Cancelled because upstream step "${step.input.id}" failed on peer.`,
        this.getLeaseLedger(),
        this.now(),
      );
      await this.reapMissionSubprocesses(mission);
      recomputeMissionStatus(mission, this.now());
      this.emitStationStepProgress(mission, step);
      this.touchAndNotify();
      return;
    }

    // 4. Verify returned SHA-256 artifact integrity fail-closed!
    if (typeof body.artifactBase64 === "string" && body.artifactBase64.length > 0) {
      const artifactBytes = Buffer.from(body.artifactBase64, "base64");
      const actualDigest = createHash("sha256").update(artifactBytes).digest("hex");
      const claimedDigest =
        typeof body.artifactSha256 === "string" ? body.artifactSha256.trim().toLowerCase() : "";
      if (!claimedDigest || !fingerprintsEqual(actualDigest, claimedDigest)) {
        step.status = "failed";
        step.error = `Artifact SHA-256 mismatch (actual=${actualDigest.slice(0, 12)}…, claimed=${claimedDigest.slice(0, 12)}…).`;
        cancelDownstreamSteps(
          mission,
          step.input.id,
          "Cancelled after artifact SHA-256 integrity mismatch.",
          this.getLeaseLedger(),
          this.now(),
        );
        recomputeMissionStatus(mission, this.now());
        this.touchAndNotify();
        return;
      }
      step.artifactSha256 = actualDigest;
      step.artifactBytes = artifactBytes.byteLength;
      if (typeof body.artifactName === "string") {
        step.artifactName = withoutSecrets(body.artifactName).trim().slice(0, 120);
      }
    } else if (typeof body.artifactSha256 === "string" && /^[0-9a-f]{64}$/i.test(body.artifactSha256)) {
      step.artifactSha256 = body.artifactSha256.toLowerCase();
    }

    if (typeof body.vramUsedMb === "number" && Number.isFinite(body.vramUsedMb) && body.vramUsedMb >= 0) {
      step.vramUsedMb = Math.trunc(body.vramUsedMb);
    }
    if (typeof body.costUsd === "number" && Number.isFinite(body.costUsd) && body.costUsd >= 0) {
      step.costUsd = Number(body.costUsd.toFixed(6));
    }
    if (typeof body.outputSummary === "string") {
      step.outputSummary = withoutSecrets(body.outputSummary).trim().slice(0, 400);
    }

    step.status = "completed";
    if (this.options.isVaultLocked?.()) {
      this.pendingUnlockPersist = true;
    }
    this.emitStationStepProgress(mission, step);
    this.scheduleReadySteps(mission);
    recomputeMissionStatus(mission, this.now());
    this.touchAndNotify();
  }
}
