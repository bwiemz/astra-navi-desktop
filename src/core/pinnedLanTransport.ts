import { request as httpsRequest } from "node:https";
import type { TLSSocket } from "node:tls";
import { certDerSha256, fingerprintsEqual } from "./lanOffload.ts";
import {
  classifyInferenceEndpoint,
  type ChatSessionLike,
  type OpenAiServerPreset,
} from "./openaiBackend.ts";
import { OpenAiAdapter } from "./providers/openai.ts";
import {
  assertProviderClassificationAllowed,
  type DataClassification,
  type ModelSpec,
  type ProviderAdapter,
  type ProviderCompletionRequest,
  type ProviderResponse,
} from "./providers/types.ts";
import { isPrivateLanHost } from "./workerMesh.ts";

/**
 * Optional Game-Mode LAN GPU Failover configuration (`R-7`).
 * Strictly OFF by default (`enabled: false`), requires `https://` on a private LAN host
 * (`isPrivateLanHost`) plus a 64-hex DER SHA-256 TLS certificate pin enforced pre-transmit on
 * `secureConnect`, and always honors `modelCallGate`, `sessionReadLocalOnly`, `DataRoutingPolicy`,
 * and `ExclusionPolicy` (never silent egress).
 */
export interface GameModeLanFailoverConfig {
  /** Strictly OFF by default. */
  enabled: boolean;
  /** Private LAN HTTPS OpenAI-compatible server URL (e.g. `https://192.168.1.50:8443/v1`). */
  baseUrl: string;
  /** Model ID served by the LAN GPU host. */
  modelId: string;
  /** Mandatory 64-hex SHA-256 digest of the peer server certificate DER, checked on `secureConnect`. */
  tlsCertSha256: string;
  /** Optional bearer token / API key for the LAN inference server. */
  apiKey?: string;
  preset?: OpenAiServerPreset;
  /** Optional mTLS client certificate / key / CA PEMs. */
  clientCertPem?: string;
  clientKeyPem?: string;
  caCertPem?: string;
  timeoutMs?: number;
}

export interface PinnedLanTargetConfig {
  baseUrl: string;
  tlsCertSha256: string;
  clientCertPem?: string;
  clientKeyPem?: string;
  caCertPem?: string;
  timeoutMs?: number;
}

export interface ValidatedPinnedLanTarget {
  origin: string;
  apiBaseUrl: string;
  hostname: string;
  port: number;
  expectedPinSha256: string;
}

function normalizePinSha256(raw: string): string {
  return raw.replace(/[^0-9a-fA-F]/g, "").toLowerCase();
}

/**
 * Validates that a LAN inference failover/escalation target uses `https://` on a verified
 * private LAN host (`isPrivateLanHost`), carries no embedded credentials, and specifies a
 * full 64-hex DER SHA-256 TLS certificate pin.
 */
export function validatePinnedLanTarget(
  rawUrl: string,
  tlsCertSha256: string,
): ValidatedPinnedLanTarget {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("Pinned LAN inference URL is empty.");
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`Invalid pinned LAN inference URL: "${trimmed}".`);
  }
  if (url.protocol !== "https:") {
    throw new Error(
      `Pinned LAN inference server must use https:// (got ${url.protocol}); plaintext http:// is refused.`,
    );
  }
  if (url.username || url.password) {
    throw new Error("Pinned LAN inference URL must not embed credentials.");
  }
  const hostname = url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (!hostname || !isPrivateLanHost(hostname)) {
    throw new Error(
      `Refused non-LAN host "${hostname || rawUrl}" for pinned LAN inference failover; only private LAN hosts are allowed.`,
    );
  }
  const checked = classifyInferenceEndpoint(trimmed);
  if (!checked.ok) {
    throw new Error(`Unsafe pinned LAN inference endpoint: ${checked.reason}`);
  }
  const expectedPinSha256 = normalizePinSha256(tlsCertSha256);
  if (expectedPinSha256.length !== 64) {
    throw new Error(
      "Pinned LAN inference server requires a full 64-hex DER SHA-256 tlsCertSha256 certificate pin.",
    );
  }
  const port = url.port ? Number.parseInt(url.port, 10) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid pinned LAN inference port: ${port}.`);
  }
  return {
    origin: url.origin,
    apiBaseUrl: checked.apiBaseUrl,
    hostname,
    port,
    expectedPinSha256,
  };
}

/**
 * Creates a `fetch`-compatible HTTPS transport pinned to a private LAN server's DER SHA-256
 * certificate digest. Enforces pre-transmit pin verification on `secureConnect` before writing
 * HTTP headers/body bytes to the TLS socket, and refuses redirects and cross-origin URLs.
 */
export function createPinnedLanFetch(config: PinnedLanTargetConfig): typeof fetch {
  const validated = validatePinnedLanTarget(config.baseUrl, config.tlsCertSha256);
  const timeoutMs = Math.max(1_000, config.timeoutMs ?? 30_000);

  return async (input, init): Promise<Response> => {
    const rawTarget =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const reqUrl = new URL(rawTarget);
    if (reqUrl.origin !== validated.origin) {
      throw new Error(
        `Refused cross-origin request to "${reqUrl.origin}"; pinned LAN transport is bound strictly to "${validated.origin}".`,
      );
    }
    const method = (init?.method ?? "GET").toUpperCase();
    const headersObj: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((value, key) => {
        headersObj[key] = value;
      });
    }
    let bodyBuf: Buffer | undefined;
    if (typeof init?.body === "string") {
      bodyBuf = Buffer.from(init.body, "utf8");
    } else if (init?.body instanceof Uint8Array) {
      bodyBuf = Buffer.from(init.body);
    } else if (init?.body instanceof ArrayBuffer) {
      bodyBuf = Buffer.from(init.body);
    }
    if (bodyBuf && !headersObj["content-length"]) {
      headersObj["content-length"] = String(bodyBuf.length);
    }

    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      let requestSent = false;
      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      const verifyAndSend = (tlsSocket: TLSSocket): void => {
        if (settled || requestSent) return;
        const peerCert = tlsSocket.getPeerCertificate(true);
        if (!peerCert.raw || peerCert.raw.length === 0) {
          const err = new Error("Pinned LAN inference server did not present a TLS certificate.");
          tlsSocket.destroy(err);
          fail(err);
          return;
        }
        const actualSha = certDerSha256(peerCert.raw);
        if (!fingerprintsEqual(actualSha, validated.expectedPinSha256)) {
          const err = new Error(
            `Pinned LAN inference server TLS certificate mismatch (expected ${validated.expectedPinSha256.slice(0, 12)}…, got ${actualSha.slice(0, 12)}…).`,
          );
          tlsSocket.destroy(err);
          fail(err);
          return;
        }
        requestSent = true;
        if (bodyBuf && bodyBuf.length > 0) {
          req.write(bodyBuf);
        }
        req.end();
      };

      const req = httpsRequest(
        {
          host: validated.hostname,
          port: validated.port,
          path: `${reqUrl.pathname}${reqUrl.search}`,
          method,
          headers: headersObj,
          ...(config.clientCertPem ? { cert: config.clientCertPem } : {}),
          ...(config.clientKeyPem ? { key: config.clientKeyPem } : {}),
          ...(config.caCertPem ? { ca: config.caCertPem } : {}),
          rejectUnauthorized: Boolean(config.caCertPem),
          checkServerIdentity: (_hostname, cert) => {
            if (!cert.raw || cert.raw.length === 0) {
              return new Error("Pinned LAN inference server did not present a TLS certificate.");
            }
            const actualSha = certDerSha256(cert.raw);
            if (!fingerprintsEqual(actualSha, validated.expectedPinSha256)) {
              return new Error(
                `Pinned LAN inference server TLS certificate mismatch (expected ${validated.expectedPinSha256.slice(0, 12)}…, got ${actualSha.slice(0, 12)}…).`,
              );
            }
            return undefined;
          },
          agent: false,
          timeout: timeoutMs,
        },
        (res) => {
          const tlsSocket = res.socket as TLSSocket;
          const peerCert = tlsSocket.getPeerCertificate(true);
          if (!peerCert.raw || peerCert.raw.length === 0) {
            req.destroy();
            fail(new Error("Pinned LAN inference server certificate missing after TLS handshake."));
            return;
          }
          const actualSha = certDerSha256(peerCert.raw);
          if (!fingerprintsEqual(actualSha, validated.expectedPinSha256)) {
            req.destroy();
            fail(new Error("Pinned LAN inference server TLS certificate mismatch."));
            return;
          }
          const status = res.statusCode ?? 500;
          if (status >= 300 && status < 400 && res.headers.location) {
            req.destroy();
            fail(
              new Error(
                `Pinned LAN inference server attempted redirect (HTTP ${status}); redirects are refused.`,
              ),
            );
            return;
          }
          const resHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) resHeaders.append(k, item);
            } else if (typeof v === "string") {
              resHeaders.set(k, v);
            }
          }
          const contentType = resHeaders.get("content-type") ?? "";
          if (contentType.includes("text/event-stream")) {
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                res.on("data", (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)));
                res.on("end", () => controller.close());
                res.on("error", (err) => controller.error(err));
              },
              cancel() {
                res.destroy();
              },
            });
            if (!settled) {
              settled = true;
              resolve(new Response(stream, { status, headers: resHeaders }));
            }
            return;
          }
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            if (settled) return;
            settled = true;
            resolve(new Response(Buffer.concat(chunks), { status, headers: resHeaders }));
          });
          res.on("error", (err) => fail(err));
        },
      );

      req.on("socket", (rawSocket) => {
        const tlsSocket = rawSocket as TLSSocket;
        if (tlsSocket.encrypted && tlsSocket.getPeerCertificate(true).raw?.length) {
          verifyAndSend(tlsSocket);
        } else {
          tlsSocket.once("secureConnect", () => verifyAndSend(tlsSocket));
        }
      });

      const onAbort = (): void => {
        const err = new Error("Pinned LAN inference request aborted.");
        err.name = "AbortError";
        req.destroy(err);
        fail(err);
      };
      if (init?.signal) {
        if (init.signal.aborted) {
          onAbort();
          return;
        }
        init.signal.addEventListener("abort", onAbort, { once: true });
        req.once("close", () => init.signal?.removeEventListener("abort", onAbort));
      }

      req.on("timeout", () => {
        const err = new Error(`Pinned LAN inference request timed out after ${timeoutMs} ms.`);
        req.destroy(err);
        fail(err);
      });
      req.on("error", (err) => fail(err));
    });
  };
}

/**
 * `ProviderAdapter` wrapping an HTTPS private LAN OpenAI-compatible inference server with
 * mandatory pre-transmit DER SHA-256 TLS certificate pinning and strict `private-lan` locality
 * (so `modelCallGate`, `sessionReadLocalOnly`, `DataRoutingPolicy`, and `ExclusionPolicy` are
 * always enforced even when pointing at loopback in offline tests).
 */
export class PinnedLanOpenAiAdapter implements ProviderAdapter {
  readonly id = "openai" as const;
  readonly locality = "private-lan" as const;
  private readonly inner: OpenAiAdapter;
  private readonly defaultModel: string;
  private readonly apiBaseUrl: string;
  readonly expectedCertSha256: string;

  constructor(config: Omit<GameModeLanFailoverConfig, "enabled"> & { fetchImpl?: typeof fetch }) {
    const validated = validatePinnedLanTarget(config.baseUrl, config.tlsCertSha256);
    this.apiBaseUrl = validated.apiBaseUrl;
    this.expectedCertSha256 = validated.expectedPinSha256;
    this.defaultModel = config.modelId.trim() || "auto";
    const pinnedFetch =
      config.fetchImpl ??
      createPinnedLanFetch({
        baseUrl: config.baseUrl,
        tlsCertSha256: config.tlsCertSha256,
        clientCertPem: config.clientCertPem,
        clientKeyPem: config.clientKeyPem,
        caCertPem: config.caCertPem,
        timeoutMs: config.timeoutMs,
      });
    this.inner = new OpenAiAdapter({
      baseUrl: config.baseUrl,
      model: this.defaultModel,
      apiKey: config.apiKey ?? "",
      preset: config.preset ?? "llama-server",
      fetchImpl: pinnedFetch,
    });
  }

  getModelSpec(modelId = this.defaultModel): ModelSpec {
    const innerSpec = this.inner.getModelSpec(modelId);
    return {
      ...innerSpec,
      locality: "private-lan",
      baseUrl: this.apiBaseUrl,
      label: `${modelId || this.defaultModel} (TLS-pinned LAN GPU)`,
    };
  }

  isAvailable(): Promise<{ ok: boolean; reason?: string }> {
    return this.inner.isAvailable();
  }

  async complete(req: ProviderCompletionRequest): Promise<ProviderResponse> {
    assertProviderClassificationAllowed(req.dataClassification, this.locality, this.id);
    const res = await this.inner.complete({
      ...req,
      modelId: req.modelId?.trim() || this.defaultModel,
    });
    return { ...res, locality: "private-lan" };
  }

  createSession(options: {
    taskId: string;
    modelId: string;
    systemPrompt: string;
    dataClassification?: DataClassification;
  }): ChatSessionLike {
    assertProviderClassificationAllowed(
      options.dataClassification ?? "workspace",
      this.locality,
      this.id,
    );
    return this.inner.createSession({
      ...options,
      modelId: options.modelId?.trim() || this.defaultModel,
    });
  }
}
