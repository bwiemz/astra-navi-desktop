import { request as httpsRequest } from "node:https";
import type { TLSSocket } from "node:tls";
import type { ChatHistoryItem } from "node-llama-cpp";
import {
  buildStitchPrompt,
  CascadeController,
  DEFAULT_CASCADE_CONFIG,
  EscalationRefusedError,
  type CascadeConfig,
  type CascadeEscalationTarget,
  type PlannedToolCall,
} from "./cascade.ts";
import {
  appendCloudProfileCardToSystemPrompt,
  type CloudProfileCardStore,
} from "./cloudProfileCard.ts";
import type { CostAuditLog } from "./costAudit.ts";
import {
  DataRoutingPolicy,
  DataRoutingPolicyViolationError,
  type DataRoutingDecision,
} from "./dataRoutingPolicy.ts";
import {
  collectOffMachinePrivacySignals,
  ExclusionPolicy,
  findExclusionPolicyViolation,
  type PrivacySignalBuckets,
} from "./exclusionPolicy.ts";
import type { GameWatch } from "./gameWatch.ts";
import {
  BlockDiffusionSidecarController,
  type BlockDiffusionEditRequest,
  type BlockDiffusionEditResult,
  type BlockDiffusionSidecarConfig,
  type BlockDiffusionToolExecutionResult,
  type ByoSglangEditRequest,
  type ByoSglangEditResult,
  type ByoSglangHealthResult,
} from "./blockDiffusionSidecar.ts";
import {
  compileToolSchemaToDconstrainFsa,
  enforceDconstrainSecurityPipeline,
  type CompiledDconstrainSchema,
  type DconstrainJsonSchema,
  type DconstrainSecurityGateInput,
  type DconstrainSecurityGateResult,
} from "./dconstrainCompiler.ts";
import {
  probeExoTb5RdmaCapability,
  type ExoTb5RdmaHardwareProbe,
  type HomeClusterFabricManager,
  type PrimaRingDispatchResult,
  type PrimaRingStageRequest,
} from "./homeClusterFabric.ts";
import type {
  HostRamKvCompartmentEvictionReceipt,
  HostRamKvTierManager,
} from "./hostRamKvTiering.ts";
import { scrubTextForCloud } from "./hybridPipeline.ts";
import { certDerSha256, fingerprintsEqual } from "./lanOffload.ts";
import type { ProvenanceClass } from "./memory.ts";
import {
  adapterCallTarget,
  gateSessionSteps,
  noGateRefusal,
  OffMachineRefusedError,
  type ModelCallGate,
  type ModelCallPurpose,
} from "./modelCallGate.ts";
import type { OfflineCoordinator } from "./offlineCoordinator.ts";
import { LOCAL_ONLY_RESULT_TOOLS } from "./permissions.ts";
import {
  classifyInferenceEndpoint,
  providerSendsToBindingBaseUrl,
  scrubJsonValueStrings,
  type BeforeModelStepHook,
  type ChatSessionLike,
  type ChatSessionPromptOptions,
  type OpenAiServerPreset,
} from "./openaiBackend.ts";
import { listCloudModels } from "./providers/catalog.ts";
import { MlxAdapter } from "./providers/mlx.ts";
import { OpenAiAdapter } from "./providers/openai.ts";
import {
  assertProviderClassificationAllowed,
  isLocalOnlyLocality,
  type DataClassification,
  type ModelSpec,
  type ProviderAdapter,
  type ProviderCompletionRequest,
  type ProviderKind,
  type ProviderLocality,
  type ProviderResponse,
} from "./providers/types.ts";
import type { ResourceGovernor } from "./resourceGovernor.ts";
import { isPrivateLanHost } from "./workerMesh.ts";

export interface ModelBinding {
  taskId: string;
  provider: ProviderKind;
  modelId: string;
  baseUrl?: string;
  preset?: OpenAiServerPreset;
  apiKeyRef?: string;
  pinnedAt: string;
}

export interface TaskRoutingContext {
  paths?: readonly string[];
  apps?: readonly string[];
  urls?: readonly string[];
  titles?: readonly string[];
  provenance?: readonly ProvenanceClass[];
  dataKinds?: readonly string[];
  dataClassification?: DataClassification;
  strictPinned?: boolean;
  /** True when the session has read local-only data (blocks off-machine failover, escalation, and cloud profile card). */
  sessionReadLocalOnly?: boolean;
  /** True when the session/turn carries untrusted/outside/visual taint (blocks cloud profile card). */
  tainted?: boolean;
}

export interface ResolvedTaskRoute {
  adapter: ProviderAdapter;
  binding: ModelBinding;
  decision: DataRoutingDecision;
  dataClassification: DataClassification;
  downgradedFrom?: {
    provider: ProviderKind;
    modelId: string;
    reason: string;
    /**
     * Where the bound model runs, when its provider is registered. Absent when the bound
     * provider is not available at all: then nothing was held back, there was nowhere to send.
     */
    locality?: ProviderLocality;
  };
  /** Set when fullscreen gaming failed over a local GPU binding to a TLS-pinned private LAN inference server. */
  failoverFrom?: {
    provider: ProviderKind;
    modelId: string;
    reason: string;
    gameName?: string | null;
  };
}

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
        // Write request body ONLY AFTER pre-transmit DER SHA-256 verification succeeds!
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
          // Pin verification is enforced pre-transmit on `secureConnect` AND in `checkServerIdentity` when CA is set.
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

export interface ModelRouterOptions {
  providers?: readonly ProviderAdapter[];
  dataRoutingPolicy?: DataRoutingPolicy;
  exclusionPolicy?: ExclusionPolicy;
  offlineCoordinator?: OfflineCoordinator;
  initialBindings?: readonly ModelBinding[];
  cascadeConfig?: CascadeConfig;
  cascadeController?: CascadeController;
  escalationTarget?: CascadeEscalationTarget;
  resourceGovernor?: ResourceGovernor;
  gameModeLanFailover?: GameModeLanFailoverConfig;
  cloudProfileCard?: CloudProfileCardStore;
  costAudit?: CostAuditLog | (() => CostAuditLog | null);
  userAddress?: () => string;
  home?: string;
  userName?: string;
  fetchImpl?: typeof fetch;
  /**
   * The consent gate a call off this machine must pass (see `modelCallGate.ts`). Without one
   * the router sends nothing off this computer: `dispatch` refuses, and so does a session it
   * hands out unless its caller checks consent at each step itself.
   */
  modelCallGate?: ModelCallGate;
  /** Optional Phase v5.3 Home-Cluster Fabric (`Prima.cpp` pinned-mTLS LAN / `exo 1.0` TB5 RDMA). */
  homeClusterFabric?: HomeClusterFabricManager;
  /** Optional Phase v5.3 `LMCache`/DSA/PLE Host-RAM KV Tier Manager with compartment isolation. */
  hostRamKvTierManager?: HostRamKvTierManager;
  /** Optional Phase v5.3 Opt-In Apache-2.0 Block-Diffusion Sidecar (`enabled: false` by default). */
  blockDiffusionSidecar?: BlockDiffusionSidecarController | BlockDiffusionSidecarConfig;
}

/** Fired when a task's binding is set to something else or taken away. */
export type BindingsChangedListener = (taskId: string) => void;

function sameBinding(a: ModelBinding | undefined, b: ModelBinding | undefined): boolean {
  if (!a || !b) return a === b;
  return (
    a.provider === b.provider &&
    a.modelId === b.modelId &&
    (a.baseUrl ?? "") === (b.baseUrl ?? "") &&
    (a.preset ?? "") === (b.preset ?? "") &&
    (a.apiKeyRef ?? "") === (b.apiKeyRef ?? "")
  );
}

/** `extra` added to `base`: every list joined, nothing in `base` taken away. */
function mergeRoutingContext(
  base: TaskRoutingContext,
  extra: TaskRoutingContext | undefined,
): TaskRoutingContext {
  if (!extra) return base;
  const join = <T>(a: readonly T[] | undefined, b: readonly T[] | undefined): T[] | undefined =>
    a === undefined && b === undefined ? undefined : [...new Set([...(a ?? []), ...(b ?? [])])];
  const merged: TaskRoutingContext = { ...base };
  const paths = join(base.paths, extra.paths);
  const apps = join(base.apps, extra.apps);
  const urls = join(base.urls, extra.urls);
  const titles = join(base.titles, extra.titles);
  const provenance = join(base.provenance, extra.provenance);
  const dataKinds = join(base.dataKinds, extra.dataKinds);
  if (paths) merged.paths = paths;
  if (apps) merged.apps = apps;
  if (urls) merged.urls = urls;
  if (titles) merged.titles = titles;
  if (provenance) merged.provenance = provenance;
  if (dataKinds) merged.dataKinds = dataKinds;
  if (extra.dataClassification === "local-only") merged.dataClassification = "local-only";
  if (extra.sessionReadLocalOnly === true) merged.sessionReadLocalOnly = true;
  if (extra.tainted === true) merged.tainted = true;
  return merged;
}

export function stripMemoriesForCloud(systemPrompt: string): string {
  return systemPrompt.replace(
    /<memories>[\s\S]*?<\/memories>/gi,
    "<memories>\n(excluded — off-machine model)\n</memories>",
  );
}

export function stripNotesForCloud(promptText: string): string {
  return promptText.replace(
    /\n*\[your notes\](?:\s*\(from your own memory;[^)]*\))?[\s\S]*?(?=\n+\[form\]|$)/gi,
    "",
  );
}

interface EscalationInput {
  text: string;
  primaryReply: string;
  toolResults: readonly { tool: string; result: string }[];
  plannedToolCalls: readonly PlannedToolCall[];
  /**
   * The session has read something that stays on this computer (a memory, a connector
   * record...), in this turn or an earlier one: any reply of it may quote that.
   */
  sessionReadLocalOnly: boolean;
}

type EscalationSessionFactory = (input: EscalationInput) => Promise<{
  session: ChatSessionLike;
  targetLabel: string;
  leavesMachine: boolean;
} | null>;

/** True when a history item records a call to a tool whose result stays on this computer. */
function callsLocalOnlyTool(item: ChatHistoryItem): boolean {
  return (
    item.type === "model" &&
    item.response.some(
      (part) =>
        typeof part === "object" &&
        part.type === "functionCall" &&
        LOCAL_ONLY_RESULT_TOOLS.has(part.name),
    )
  );
}

class CascadeAwareSession implements ChatSessionLike {
  private readonly primary: ChatSessionLike;
  private readonly escalateSessionFactory?: EscalationSessionFactory;
  private readonly cascadeController: CascadeController;
  private readonly userAddress?: () => string;
  private readonly home?: string;
  private readonly userName?: string;
  private readonly isSessionLocalOnly?: () => boolean;
  /** Set once any turn of this session ran a local-only tool; cleared with its history. */
  private readLocalOnly = false;

  constructor(
    primary: ChatSessionLike,
    cascadeController: CascadeController,
    escalateSessionFactory?: EscalationSessionFactory,
    userAddress?: () => string,
    home?: string,
    userName?: string,
    isSessionLocalOnly?: () => boolean,
  ) {
    this.primary = primary;
    this.isSessionLocalOnly = isSessionLocalOnly;
    this.cascadeController = cascadeController;
    this.escalateSessionFactory = escalateSessionFactory;
    this.userAddress = userAddress;
    this.home = home;
    this.userName = userName;
  }

  getChatHistory() {
    return this.primary.getChatHistory();
  }

  setChatHistory(items: ReturnType<ChatSessionLike["getChatHistory"]>): void {
    // A new conversation starts afresh; carried-over turns are checked when it escalates.
    if (items.every((item) => item.type === "system")) this.readLocalOnly = false;
    this.primary.setChatHistory(items);
  }

  async prompt(text: string, options?: ChatSessionPromptOptions): Promise<string> {
    if (options?.omniAudio) this.readLocalOnly = true;
    const primaryReply = await this.primary.prompt(text, options);
    if (!this.cascadeController.getConfig().enabled || !this.escalateSessionFactory) {
      return primaryReply;
    }

    const history = this.primary.getChatHistory();
    // What an earlier turn recalled may be repeated in this turn's reply, which a stitched
    // escalation hands on: so the whole session counts, not only this turn's tool calls.
    if (history.some(callsLocalOnlyTool)) this.readLocalOnly = true;
    const sessionReadLocalOnly = this.readLocalOnly || this.isSessionLocalOnly?.() === true;
    const lastModel = [...history].reverse().find((h) => h.type === "model");
    const plannedToolCalls: PlannedToolCall[] = [];
    const toolResults: { tool: string; result: string }[] = [];
    if (lastModel && lastModel.type === "model") {
      for (const part of lastModel.response) {
        if (typeof part === "object" && part.type === "functionCall") {
          plannedToolCalls.push({ tool: part.name, args: part.params as Record<string, unknown> });
          toolResults.push({
            tool: part.name,
            result:
              typeof part.result === "string" ? part.result : JSON.stringify(part.result ?? ""),
          });
        }
      }
    }

    const target = await this.escalateSessionFactory({
      text,
      primaryReply,
      toolResults,
      plannedToolCalls,
      sessionReadLocalOnly,
    });
    if (!target) {
      return primaryReply;
    }

    try {
      if (!target.leavesMachine) {
        target.session.setChatHistory(history.slice(0, -1));
      }
      const safeText = target.leavesMachine ? stripNotesForCloud(text) : text;
      const rawStitchedPrompt = buildStitchPrompt(
        safeText,
        primaryReply,
        toolResults,
        this.userAddress?.(),
      );
      const stitchedPrompt = target.leavesMachine
        ? scrubTextForCloud(rawStitchedPrompt, new Map(), this.home, this.userName)
        : rawStitchedPrompt;
      let escalatedReply: string;
      const escalationOptions: ChatSessionPromptOptions | undefined = options?.omniAudio
        ? { ...options, omniAudio: null }
        : options;
      try {
        escalatedReply = await target.session.prompt(stitchedPrompt, escalationOptions);
      } catch (error) {
        // Refused before anything was sent (no consent for that model): the reply already
        // given stands.
        if (error instanceof EscalationRefusedError || error instanceof OffMachineRefusedError) {
          this.cascadeController.recordPolicyBlock();
          return primaryReply;
        }
        throw error;
      }
      this.cascadeController.recordEscalated();
      if (!target.leavesMachine) {
        this.primary.setChatHistory(target.session.getChatHistory());
      } else {
        const systemItems = history.filter((item) => item.type === "system");
        const escalatedTurns = target.session.getChatHistory().filter((item) => item.type !== "system");
        this.primary.setChatHistory([...systemItems, ...history.slice(0, -1).filter((item) => item.type !== "system"), ...escalatedTurns]);
      }
      return escalatedReply || primaryReply;
    } finally {
      target.session.dispose();
    }
  }

  decide(
    options: unknown,
    extra?: {
      functions?: ChatSessionPromptOptions["functions"];
      signal?: AbortSignal;
      beforeModelStep?: BeforeModelStepHook;
    },
  ) {
    return this.primary.decide(options, extra);
  }

  dispose(): void {
    this.primary.dispose();
  }
}

/** Why a binding for `provider` cannot carry an address of its own (`baseUrl`). */
export function unusedBindingBaseUrlMessage(provider: ProviderKind): string {
  if (provider === "anthropic" || provider === "gemini") {
    return `A ${provider} binding cannot have a baseUrl of its own: ${provider} requests always go to providers.${provider}.baseUrl, the address its key was configured for. Change that setting instead.`;
  }
  return `A ${provider} binding cannot have a baseUrl: ${provider} is the built-in model on this computer. To use a model server, bind openai or mlx with that baseUrl.`;
}

export class ModelRouter {
  private readonly providers = new Map<ProviderKind, ProviderAdapter>();
  private readonly scopedAdapters = new Map<string, ProviderAdapter>();
  private readonly bindings = new Map<string, ModelBinding>();
  private readonly dataRoutingPolicy: DataRoutingPolicy;
  private exclusionPolicy: ExclusionPolicy;
  private readonly offlineCoordinator?: OfflineCoordinator;
  private readonly cascadeController: CascadeController;
  private resourceGovernor?: ResourceGovernor;
  private gameModeLanFailover: GameModeLanFailoverConfig | null = null;
  private gameModeLanAdapter: PinnedLanOpenAiAdapter | null = null;
  private gameActive = false;
  private activeGameName: string | null = null;
  private cloudProfileCard?: CloudProfileCardStore;
  private costAuditSource?: CostAuditLog | (() => CostAuditLog | null);
  private readonly userAddress?: () => string;
  private readonly home?: string;
  private readonly userName?: string;
  private readonly fetchImpl?: typeof fetch;
  private modelCallGate?: ModelCallGate;
  private homeClusterFabric: HomeClusterFabricManager | null = null;
  private hostRamKvTierManager: HostRamKvTierManager | null = null;
  private blockDiffusionSidecar: BlockDiffusionSidecarController | null = null;
  private readonly bindingListeners = new Set<BindingsChangedListener>();

  constructor(options: ModelRouterOptions = {}) {
    this.dataRoutingPolicy = options.dataRoutingPolicy ?? new DataRoutingPolicy();
    this.exclusionPolicy =
      options.exclusionPolicy ??
      new ExclusionPolicy({
        home: this.dataRoutingPolicy.getHome(),
        workspace: this.dataRoutingPolicy.getWorkspace(),
      });
    this.offlineCoordinator = options.offlineCoordinator;
    this.resourceGovernor = options.resourceGovernor;
    this.cascadeController =
      options.cascadeController ??
      new CascadeController({
        config: options.cascadeConfig ?? { ...DEFAULT_CASCADE_CONFIG },
        escalationTarget: options.escalationTarget,
        resourceGovernor: options.resourceGovernor,
      });
    if (options.cascadeController) {
      if (options.cascadeConfig || options.escalationTarget) {
        this.cascadeController.configure(
          options.cascadeConfig ?? {},
          options.escalationTarget,
        );
      }
      if (options.resourceGovernor) {
        this.cascadeController.setResourceGovernor(options.resourceGovernor);
      }
    }
    this.cloudProfileCard = options.cloudProfileCard;
    this.costAuditSource = options.costAudit;
    this.userAddress = options.userAddress;
    this.home = options.home ?? this.dataRoutingPolicy.getHome();
    this.userName = options.userName;
    this.fetchImpl = options.fetchImpl;
    this.modelCallGate = options.modelCallGate;

    for (const adapter of options.providers ?? []) {
      this.providers.set(adapter.id, adapter);
    }
    for (const binding of options.initialBindings ?? []) {
      this.bindings.set(binding.taskId, { ...binding });
    }
    if (options.gameModeLanFailover) {
      this.setGameModeLanFailover(options.gameModeLanFailover);
    }
    if (options.homeClusterFabric) {
      this.homeClusterFabric = options.homeClusterFabric;
    }
    if (options.hostRamKvTierManager) {
      this.hostRamKvTierManager = options.hostRamKvTierManager;
    }
    if (options.blockDiffusionSidecar) {
      this.setBlockDiffusionSidecar(options.blockDiffusionSidecar);
    }
  }

  /** Attaches the unified `ResourceGovernor` for `<= 16 GB` dual-local-GGUF cascade guards. */
  setResourceGovernor(governor: ResourceGovernor | undefined): void {
    this.resourceGovernor = governor;
    this.cascadeController.setResourceGovernor(governor);
  }

  /** Returns the `CascadeController` managing configurable Small→Large escalation & VRAM guards. */
  getCascadeController(): CascadeController {
    return this.cascadeController;
  }

  /** Attaches the optional default-OFF manual static `CloudProfileCardStore` (`S-6b`). */
  setCloudProfileCard(card: CloudProfileCardStore | undefined): void {
    this.cloudProfileCard = card;
  }

  /** Attaches the `CostAuditLog` used for Cloud Profile Card disclosure entries. */
  setCostAudit(costAudit: CostAuditLog | (() => CostAuditLog | null) | undefined): void {
    this.costAuditSource = costAudit;
  }

  private currentCostAudit(): CostAuditLog | null {
    if (!this.costAuditSource) return null;
    return typeof this.costAuditSource === "function"
      ? this.costAuditSource()
      : this.costAuditSource;
  }

  /**
   * Configures optional Game-Mode LAN GPU failover (`R-7`).
   * Strictly OFF unless `enabled: true`; validates `https://`, `isPrivateLanHost`, and 64-hex
   * DER SHA-256 `tlsCertSha256` immediately so invalid or public hosts fail closed.
   */
  setGameModeLanFailover(config: GameModeLanFailoverConfig | null): void {
    if (!config || !config.enabled) {
      this.gameModeLanFailover = config ? { ...config, enabled: false } : null;
      this.gameModeLanAdapter = null;
      return;
    }
    const adapter = new PinnedLanOpenAiAdapter({
      baseUrl: config.baseUrl,
      modelId: config.modelId,
      tlsCertSha256: config.tlsCertSha256,
      apiKey: config.apiKey,
      preset: config.preset,
      clientCertPem: config.clientCertPem,
      clientKeyPem: config.clientKeyPem,
      caCertPem: config.caCertPem,
      timeoutMs: config.timeoutMs,
    });
    this.gameModeLanFailover = { ...config, enabled: true };
    this.gameModeLanAdapter = adapter;
  }

  getGameModeLanFailover(): Readonly<GameModeLanFailoverConfig> | null {
    return this.gameModeLanFailover ? { ...this.gameModeLanFailover } : null;
  }

  /** Updates live fullscreen game state (normally driven by `attachGameWatch()`). */
  setGameActive(active: boolean, gameName: string | null = null): void {
    this.gameActive = active === true;
    this.activeGameName = this.gameActive ? gameName : null;
  }

  isGameActive(): boolean {
    return this.gameActive;
  }

  /** Connects `GameWatch` fullscreen transitions to `ModelRouter` LAN GPU failover. */
  attachGameWatch(
    gameWatch: Pick<GameWatch, "onLanFailover" | "isGamingActive" | "current">,
  ): () => void {
    const cur = gameWatch.current();
    this.setGameActive(gameWatch.isGamingActive(), cur?.game ?? null);
    return gameWatch.onLanFailover((event) => {
      this.setGameActive(event.active, event.active ? event.game : null);
    });
  }

  /** Attaches the consent gate every call off this machine must pass; see `ModelRouterOptions`. */
  setModelCallGate(gate: ModelCallGate | undefined): void {
    this.modelCallGate = gate;
  }

  getModelCallGate(): ModelCallGate | undefined {
    return this.modelCallGate;
  }

  /** Attaches or detaches the Phase v5.3 Home-Cluster Fabric (`Prima.cpp` mTLS LAN / `exo 1.0` TB5 RDMA). */
  setHomeClusterFabric(fabric: HomeClusterFabricManager | null): void {
    this.homeClusterFabric = fabric;
  }

  getHomeClusterFabric(): HomeClusterFabricManager | null {
    return this.homeClusterFabric;
  }

  /** Honestly probes local hardware for `exo 1.0` Thunderbolt 5 RDMA support. */
  probeExoTb5Hardware(): ExoTb5RdmaHardwareProbe {
    return this.homeClusterFabric
      ? this.homeClusterFabric.probeExoTb5Hardware()
      : probeExoTb5RdmaCapability();
  }

  /** Dispatches a `Prima.cpp` mTLS ring inference request with automatic clean LAN-drop fallback to local execution. */
  async dispatchPrimaClusterInference(
    request: PrimaRingStageRequest,
    localFallback: (
      req: PrimaRingStageRequest,
      failure: { failedPeerId?: string; code: string; reason: string },
    ) => Promise<string> | string,
  ): Promise<PrimaRingDispatchResult> {
    if (!this.homeClusterFabric) {
      const content = await localFallback(request, {
        code: "NO_HEALTHY_PEERS",
        reason: "Home-cluster fabric not configured; executed locally.",
      });
      return {
        ok: true,
        executedOn: "local_fallback",
        failoverTriggered: true,
        failureCode: "NO_HEALTHY_PEERS",
        failureReason: "Home-cluster fabric not configured; executed locally.",
        content,
        stages: [],
        totalLatencyMs: 0,
      };
    }
    return this.homeClusterFabric.dispatchPrimaRingInference(request, { localFallback });
  }

  /** Attaches or detaches the Phase v5.3 `LMCache`/DSA/PLE Host-RAM KV Tier Manager. */
  setHostRamKvTierManager(manager: HostRamKvTierManager | null): void {
    this.hostRamKvTierManager = manager;
  }

  getHostRamKvTierManager(): HostRamKvTierManager | null {
    return this.hostRamKvTierManager;
  }

  /** Zeroizes and evicts all VRAM + Host-RAM KV pages for `compartmentId` and bumps its policy epoch. */
  evictCompartmentKvCache(
    compartmentId: string,
    reason = "router_compartment_evict",
  ): HostRamKvCompartmentEvictionReceipt | null {
    return this.hostRamKvTierManager
      ? this.hostRamKvTierManager.evictCompartment(compartmentId, reason)
      : null;
  }

  /** Attaches the strictly opt-in Apache-2.0 Block-Diffusion Sidecar (`Fast-dLLM v2` / `LLaDA-2.0-mini`). */
  setBlockDiffusionSidecar(
    sidecar: BlockDiffusionSidecarController | BlockDiffusionSidecarConfig | null,
  ): void {
    if (!sidecar) {
      this.blockDiffusionSidecar = null;
      return;
    }
    this.blockDiffusionSidecar =
      sidecar instanceof BlockDiffusionSidecarController
        ? sidecar
        : new BlockDiffusionSidecarController(sidecar);
  }

  getBlockDiffusionSidecar(): BlockDiffusionSidecarController | null {
    return this.blockDiffusionSidecar;
  }

  /** Compiles a tool JSON Schema into a `DConstrain` (`arXiv:2610.30920`) deterministic FSA + block-position mask. */
  compileToolSchemaDconstrain(
    toolName: string,
    schema: DconstrainJsonSchema,
  ): CompiledDconstrainSchema {
    return this.blockDiffusionSidecar
      ? this.blockDiffusionSidecar.compileToolSchema(toolName, schema)
      : compileToolSchemaToDconstrainFsa(toolName, schema);
  }

  /** Runs a tool JSON output through `DConstrain` + Value-Level IFC + `AgentSpecMonitor` + `permissions.ts`. */
  evaluateDconstrainToolSecurity(
    input: DconstrainSecurityGateInput,
  ): Promise<DconstrainSecurityGateResult> {
    return enforceDconstrainSecurityPipeline(input);
  }

  /** Executes a short reply / localized edit through the opt-in Block-Diffusion sidecar with AR baseline fallback. */
  executeOptInBlockDiffusionEdit(
    request: BlockDiffusionEditRequest,
    arFallback: () => string,
  ): BlockDiffusionEditResult {
    if (!this.blockDiffusionSidecar || !this.blockDiffusionSidecar.isEnabled()) {
      return {
        modeUsed: "ar_fallback",
        fallbackReason: "sidecar_disabled_opt_in",
        modelId: this.blockDiffusionSidecar?.getActiveDescriptor().id ?? "ar-baseline",
        outputText: arFallback(),
        tokenCount: request.proposedTokens.length,
        blockCount: 0,
        diffusionSteps: request.proposedTokens.length,
        arSequentialSteps: request.proposedTokens.length,
        stepSpeedup: 1,
        estimatedDiffusionMs: 0,
        estimatedArMs: 0,
        meanConfidence: 0,
        minConfidence: 0,
        wallClockMs: 0,
      };
    }
    return this.blockDiffusionSidecar.executeEdit(request, { arFallback });
  }

  /** Executes a short reply / localized edit through the opt-in BYO LAN SGLang (`LLaDA 2.0`) HTTP client with AR fallback. */
  async executeOptInByoSglangEdit(
    request: ByoSglangEditRequest,
    arFallback: () => Promise<string> | string,
  ): Promise<ByoSglangEditResult> {
    if (!this.blockDiffusionSidecar || !this.blockDiffusionSidecar.isEnabled()) {
      return {
        modeUsed: "ar_fallback",
        fallbackReason: "byo_sglang_disabled_opt_in",
        modelId: this.blockDiffusionSidecar?.getActiveDescriptor().hfRepo ?? "ar-baseline",
        endpointUrl: this.blockDiffusionSidecar?.getByoSglangClient().getEndpointUrl() ?? null,
        outputText: await arFallback(),
        completionTokens: 0,
        wallClockMs: 0,
      };
    }
    return this.blockDiffusionSidecar.executeByoSglangEdit(request, { arFallback });
  }

  /** Probes health of the opt-in BYO LAN SGLang (`LLaDA 2.0`) HTTP sidecar (zero network when disabled). */
  async checkByoSglangHealth(): Promise<ByoSglangHealthResult> {
    const controller = this.blockDiffusionSidecar ?? new BlockDiffusionSidecarController({ enabled: false });
    return controller.checkByoSglangHealth();
  }

  /** Executes a `DConstrain`-constrained block-diffusion tool call with 3-run AR-parity gate + full IFC/AgentSpec/permissions enforcement. */
  async executeOptInBlockDiffusionToolCall(
    input: Parameters<BlockDiffusionSidecarController["executeConstrainedToolCall"]>[0],
  ): Promise<BlockDiffusionToolExecutionResult> {
    const controller = this.blockDiffusionSidecar ?? new BlockDiffusionSidecarController({ enabled: false });
    return controller.executeConstrainedToolCall(input);
  }

  /** Calls `listener` whenever a task's binding is changed or taken away; returns the unsubscribe. */
  onBindingsChanged(listener: BindingsChangedListener): () => void {
    this.bindingListeners.add(listener);
    return () => this.bindingListeners.delete(listener);
  }

  private bindingChanged(taskId: string): void {
    for (const listener of [...this.bindingListeners]) {
      try {
        listener(taskId);
      } catch (error) {
        console.warn("[router] a binding listener failed:", error);
      }
    }
  }

  registerProvider(adapter: ProviderAdapter): void {
    this.providers.set(adapter.id, adapter);
    for (const key of this.scopedAdapters.keys()) {
      if (key.startsWith(`${adapter.id}:`)) {
        this.scopedAdapters.delete(key);
      }
    }
  }

  unregisterProvider(kind: ProviderKind): boolean {
    const removed = this.providers.delete(kind);
    for (const key of this.scopedAdapters.keys()) {
      if (key.startsWith(`${kind}:`)) {
        this.scopedAdapters.delete(key);
      }
    }
    return removed;
  }

  private resolveScopedAdapter(registered: ProviderAdapter, binding: ModelBinding): ProviderAdapter {
    if (binding.provider === "openai" && registered instanceof OpenAiAdapter) {
      const cfg = registered.getEndpointConfig();
      const targetBase = binding.baseUrl?.trim();
      const targetPreset = binding.preset;
      const baseChanged = Boolean(targetBase && targetBase !== cfg.baseUrl && targetBase !== cfg.apiBaseUrl);
      const presetChanged = Boolean(targetPreset && targetPreset !== cfg.preset);
      if (!baseChanged && !presetChanged) {
        return registered;
      }
      const cacheKey = `openai:${targetBase ?? cfg.baseUrl}:${targetPreset ?? cfg.preset}:${binding.modelId}`;
      const existing = this.scopedAdapters.get(cacheKey);
      if (existing) return existing;
      const created = registered.withOverrides({
        ...(targetBase ? { baseUrl: targetBase } : {}),
        ...(targetPreset ? { preset: targetPreset } : {}),
        model: binding.modelId,
      });
      this.scopedAdapters.set(cacheKey, created);
      return created;
    }

    if (binding.provider === "mlx" && registered instanceof MlxAdapter && binding.baseUrl?.trim()) {
      const targetBase = binding.baseUrl.trim();
      const currentBase = registered.getBaseUrl().replace(/(?<!\/)\/+$/, "");
      if (targetBase.replace(/(?<!\/)\/+$/, "") === currentBase) {
        return registered;
      }
      const cacheKey = `mlx:${targetBase}:${binding.modelId}`;
      const existing = this.scopedAdapters.get(cacheKey);
      if (existing) return existing;
      const created = registered.withOverrides({
        baseUrl: targetBase,
        modelId: binding.modelId,
      });
      this.scopedAdapters.set(cacheKey, created);
      return created;
    }

    return registered;
  }

  getProvider(kind: ProviderKind): ProviderAdapter | undefined {
    return this.providers.get(kind);
  }

  getDataRoutingPolicy(): DataRoutingPolicy {
    return this.dataRoutingPolicy;
  }

  setExclusionPolicy(exclusionPolicy: ExclusionPolicy | undefined): void {
    this.exclusionPolicy =
      exclusionPolicy ??
      new ExclusionPolicy({
        home: this.dataRoutingPolicy.getHome(),
        workspace: this.dataRoutingPolicy.getWorkspace(),
      });
  }

  getExclusionPolicy(): ExclusionPolicy {
    return this.exclusionPolicy;
  }

  private scrubRequestForOffMachine<T extends ProviderCompletionRequest>(
    request: T,
    target: ProviderAdapter,
  ): T {
    // What a local-only tool returned (a memory, a connector record, a notification) is
    // not sent off this machine at all, scrubbed or not: as on every other path.
    for (const item of request.messages) {
      if ("role" in item || item.type !== "model") continue;
      for (const part of item.response) {
        if (
          typeof part === "object" &&
          part.type === "functionCall" &&
          LOCAL_ONLY_RESULT_TOOLS.has(part.name)
        ) {
          throw new DataRoutingPolicyViolationError(
            {
              allowed: false,
              mode: "local-only",
              reason: `What ${part.name} returned stays on this computer.`,
              matchedRuleId: "local-only-tool-result",
            },
            target.locality,
            target.id,
          );
        }
      }
    }
    const scrub = (raw: string): string =>
      scrubTextForCloud(raw, new Map(), this.home, this.userName);
    const scrubbedSystem =
      typeof request.systemPrompt === "string"
        ? scrub(stripMemoriesForCloud(request.systemPrompt))
        : request.systemPrompt;
    const scrubbedMessages = request.messages.map((item) => {
      if ("role" in item) {
        const cleaned =
          item.role === "system" ? stripMemoriesForCloud(item.content) : stripNotesForCloud(item.content);
        return { ...item, content: scrub(cleaned) };
      }
      if (item.type === "system") {
        return {
          ...item,
          text: typeof item.text === "string" ? scrub(stripMemoriesForCloud(item.text)) : item.text,
        };
      }
      if (item.type === "user") {
        return {
          ...item,
          text: typeof item.text === "string" ? scrub(stripNotesForCloud(item.text)) : item.text,
        };
      }
      if (item.type === "model") {
        return {
          ...item,
          // A tool call's arguments and result are scrubbed like the text around them.
          response: item.response.map((part) =>
            typeof part === "string"
              ? scrub(part)
              : part.type === "functionCall"
                ? {
                    ...part,
                    params: scrubJsonValueStrings(part.params, scrub),
                    result: scrubJsonValueStrings(part.result, scrub),
                  }
                : part,
          ),
        };
      }
      return item;
    }) as ChatHistoryItem[] | T["messages"];
    return {
      ...request,
      ...(scrubbedSystem !== undefined ? { systemPrompt: scrubbedSystem } : {}),
      messages: scrubbedMessages,
    };
  }

  setCascadeConfig(
    config: Partial<CascadeConfig>,
    target?: CascadeEscalationTarget | null,
  ): void {
    this.cascadeController.configure(config, target);
  }

  /** The model a cascade escalates to, when one is set. */
  getEscalationTarget(): CascadeEscalationTarget | undefined {
    return this.cascadeController.getEscalationTarget();
  }

  getCascadeConfig(): CascadeConfig {
    return this.cascadeController.getConfig();
  }

  private resolveEscalationAdapter(target: CascadeEscalationTarget): ProviderAdapter | undefined {
    const baseUrl = target.baseUrl?.trim();
    if (baseUrl && target.tlsCertSha256?.trim()) {
      const cacheKey = `pinned-lan:${baseUrl}:${target.tlsCertSha256.trim().toLowerCase()}:${target.modelId}`;
      const existing = this.scopedAdapters.get(cacheKey);
      if (existing) return existing;
      const created = new PinnedLanOpenAiAdapter({
        baseUrl,
        modelId: target.modelId,
        tlsCertSha256: target.tlsCertSha256,
        apiKey: target.apiKey,
        preset: target.preset,
      });
      this.scopedAdapters.set(cacheKey, created);
      return created;
    }
    const registered = this.providers.get(target.provider);
    if (registered && baseUrl && providerSendsToBindingBaseUrl(target.provider)) {
      const tempBinding: ModelBinding = {
        taskId: "cascade-escalation",
        provider: target.provider,
        modelId: target.modelId,
        baseUrl,
        ...(target.preset ? { preset: target.preset } : {}),
        pinnedAt: new Date(0).toISOString(),
      };
      return this.resolveScopedAdapter(registered, tempBinding);
    }
    if (!registered && target.provider === "openai" && baseUrl) {
      const checked = classifyInferenceEndpoint(baseUrl);
      if (!checked.ok) return undefined;
      const cacheKey = `esc-openai:${checked.apiBaseUrl}:${target.preset ?? "custom"}:${target.modelId}`;
      const existing = this.scopedAdapters.get(cacheKey);
      if (existing) return existing;
      const created = new OpenAiAdapter({
        baseUrl: checked.apiBaseUrl,
        model: target.modelId,
        apiKey: target.apiKey ?? "",
        preset: target.preset ?? "custom",
        fetchImpl: this.fetchImpl,
      });
      this.scopedAdapters.set(cacheKey, created);
      return created;
    }
    return registered;
  }

  private applyCloudProfileCardToPrompt(
    systemPrompt: string,
    info: {
      taskId: string;
      adapter: ProviderAdapter;
      modelId: string;
      sessionReadLocalOnly: boolean;
      tainted: boolean;
      exclusionBlocked: boolean;
    },
  ): string {
    if (!this.cloudProfileCard || isLocalOnlyLocality(info.adapter.locality)) {
      return systemPrompt;
    }
    const res = this.cloudProfileCard.prepareForOffMachineTurn({
      taskId: info.taskId,
      provider: info.adapter.id,
      modelId: info.modelId,
      locality: info.adapter.locality,
      sessionReadLocalOnly: info.sessionReadLocalOnly,
      tainted: info.tainted,
      exclusionBlocked: info.exclusionBlocked,
      exclusionPolicy: this.exclusionPolicy,
      dataRoutingPolicy: this.dataRoutingPolicy,
      costAudit: this.currentCostAudit(),
      home: this.home,
      userName: this.userName,
    });
    if (!res.included) return systemPrompt;
    return appendCloudProfileCardToSystemPrompt(systemPrompt, res.text);
  }

  bindTask(input: {
    taskId: string;
    provider: ProviderKind;
    modelId: string;
    baseUrl?: string;
    preset?: OpenAiServerPreset;
    apiKeyRef?: string;
  }): ModelBinding {
    // An address the provider would not send to is refused, not kept: shown on the badge
    // and in the consent question, it would name a host the request never goes to.
    const baseUrl = input.baseUrl?.trim();
    if (baseUrl && !providerSendsToBindingBaseUrl(input.provider)) {
      throw new Error(unusedBindingBaseUrlMessage(input.provider));
    }
    const taskId = input.taskId.trim() || "default";
    const binding: ModelBinding = {
      taskId,
      provider: input.provider,
      modelId: input.modelId.trim() || "auto",
      ...(baseUrl ? { baseUrl } : {}),
      ...(input.preset ? { preset: input.preset } : {}),
      ...(input.apiKeyRef ? { apiKeyRef: input.apiKeyRef } : {}),
      pinnedAt: new Date().toISOString(),
    };
    const changed = !sameBinding(this.bindings.get(taskId), binding);
    this.bindings.set(taskId, binding);
    if (changed) this.bindingChanged(taskId);
    return { ...binding };
  }

  /**
   * Takes a task's binding away. Unbinding "default" is allowed: tasks without a binding
   * of their own then use her local model again (see `getBinding`).
   */
  unbindTask(taskId: string): boolean {
    const key = taskId.trim() || "default";
    const removed = this.bindings.delete(key);
    if (removed) this.bindingChanged(key);
    return removed;
  }

  getDirectBinding(taskId = "default"): ModelBinding | undefined {
    const key = taskId.trim() || "default";
    const direct = this.bindings.get(key);
    return direct ? { ...direct } : undefined;
  }

  getExplicitBinding(taskId = "default"): ModelBinding | undefined {
    const key = taskId.trim() || "default";
    const direct = this.bindings.get(key);
    if (direct) return { ...direct };
    const def = this.bindings.get("default");
    return def ? { ...def, taskId: key } : undefined;
  }

  restoreDirectBinding(taskId: string, previous: ModelBinding | undefined): void {
    const key = taskId.trim() || "default";
    const changed = !sameBinding(this.bindings.get(key), previous);
    if (previous) {
      this.bindings.set(key, { ...previous });
    } else {
      this.bindings.delete(key);
    }
    if (changed) this.bindingChanged(key);
  }

  getBinding(taskId = "default"): ModelBinding {
    const direct = this.bindings.get(taskId);
    if (direct) return { ...direct };
    const def = this.bindings.get("default");
    if (def) return { ...def, taskId };
    return {
      taskId,
      provider: "local-llama",
      modelId: "auto",
      pinnedAt: new Date(0).toISOString(),
    };
  }

  listBindings(): ModelBinding[] {
    return [...this.bindings.values()].map((b) => ({ ...b }));
  }

  /**
   * The adapter the task's binding (or the default binding) points at, with the binding's
   * address and preset applied; undefined when that provider is not registered. No data
   * routing policy is applied: callers that send content still check it themselves.
   */
  boundAdapterForTask(
    taskId = "default",
  ): { adapter: ProviderAdapter; binding: ModelBinding } | undefined {
    const binding = this.getBinding(taskId.trim() || "default");
    const registered = this.providers.get(binding.provider);
    const adapter = registered
      ? this.resolveScopedAdapter(registered, binding)
      : this.resolveExplicitLoopbackOpenAi(binding);
    return adapter ? { adapter, binding } : undefined;
  }

  listCatalog(provider?: ProviderKind): {
    cloud: ModelSpec[];
    registeredProviders: ProviderKind[];
    bindings: ModelBinding[];
  } {
    return {
      cloud: listCloudModels(provider),
      registeredProviders: [...this.providers.keys()],
      bindings: this.listBindings(),
    };
  }

  /**
   * The local adapter work is moved to when it may not go where it is bound. Only one that
   * can answer as it is: a local model not yet on disk is never fetched for work the user
   * did not route to it, so with none ready the work is refused instead.
   */
  private pickLocalFallbackAdapter(): ProviderAdapter | undefined {
    const ready = (adapter: ProviderAdapter | undefined): adapter is ProviderAdapter =>
      adapter !== undefined && adapter.readyWithoutDownload?.() !== false;
    const localLlama = this.providers.get("local-llama");
    // Her own model is where such work goes. Not here yet, the work is refused: it is not
    // handed instead to whatever may be listening on a default local port (MLX's, say).
    if (localLlama) return ready(localLlama) ? localLlama : undefined;
    const mlx = this.providers.get("mlx");
    if (ready(mlx)) return mlx;
    for (const adapter of this.providers.values()) {
      if (isLocalOnlyLocality(adapter.locality) && ready(adapter)) return adapter;
    }
    return undefined;
  }

  private resolveExplicitLoopbackOpenAi(binding: ModelBinding): ProviderAdapter | undefined {
    if (binding.provider !== "openai") return undefined;
    const targetBase = binding.baseUrl?.trim();
    if (!targetBase) return undefined;
    const checked = classifyInferenceEndpoint(targetBase);
    if (!checked.ok || checked.leavesMachine || checked.scope !== "local-loopback") {
      return undefined;
    }
    const cacheKey = `openai-loopback:${targetBase}:${binding.preset ?? "custom"}:${binding.modelId}`;
    const existing = this.scopedAdapters.get(cacheKey);
    if (existing) return existing;
    const created = new OpenAiAdapter({
      baseUrl: targetBase,
      model: binding.modelId,
      apiKey: "",
      preset: binding.preset ?? "custom",
      fetchImpl: this.fetchImpl,
    });
    this.scopedAdapters.set(cacheKey, created);
    return created;
  }

  resolveForTask(taskId = "default", context: TaskRoutingContext = {}): ResolvedTaskRoute {
    return this.resolveForBinding(this.getBinding(taskId), context);
  }

  /**
   * `resolveForTask` for a binding given here instead of the one stored for its task: a
   * one-off model for one turn is routed this way, and no binding is changed for it.
   */
  resolveForBinding(binding: ModelBinding, context: TaskRoutingContext = {}): ResolvedTaskRoute {
    const { taskId } = binding;
    const registered = this.providers.get(binding.provider);
    const preferred = registered
      ? this.resolveScopedAdapter(registered, binding)
      : this.resolveExplicitLoopbackOpenAi(binding);
    const effectiveDataKinds =
      (context.dataClassification === "local-only" || context.sessionReadLocalOnly === true) &&
      !(context.dataKinds ?? []).some((k) => k.trim().toLowerCase() === "local-only")
        ? [...(context.dataKinds ?? []), "local-only"]
        : context.dataKinds;
    if (!preferred) {
      const localFallback = this.pickLocalFallbackAdapter();
      if (!localFallback || context.strictPinned) {
        throw new Error(`Provider "${binding.provider}" is not registered for task "${taskId}".`);
      }
      const decision = this.dataRoutingPolicy.evaluate({
        paths: context.paths,
        apps: context.apps,
        urls: context.urls,
        titles: context.titles,
        provenance: context.provenance,
        dataKinds: effectiveDataKinds,
        targetProvider: localFallback.id,
        targetLocality: localFallback.locality,
      });
      return {
        adapter: localFallback,
        binding: { ...binding, provider: localFallback.id, modelId: "auto" },
        decision,
        dataClassification: decision.mode === "local-only" ? "local-only" : "workspace",
        downgradedFrom: {
          provider: binding.provider,
          modelId: binding.modelId,
          reason: `Provider "${binding.provider}" unavailable; fell back to ${localFallback.id}.`,
        },
      };
    }

    const rawDecision = this.dataRoutingPolicy.evaluate({
      paths: context.paths,
      apps: context.apps,
      urls: context.urls,
      titles: context.titles,
      provenance: context.provenance,
      dataKinds: effectiveDataKinds,
      targetProvider: preferred.id,
      targetLocality: preferred.locality,
    });

    const contextBuckets: PrivacySignalBuckets = {
      paths: new Set((context.paths ?? []).map((p) => p.trim()).filter(Boolean)),
      urls: new Set((context.urls ?? []).map((u) => u.trim()).filter(Boolean)),
      apps: new Set((context.apps ?? []).map((a) => a.trim()).filter(Boolean)),
      titles: new Set((context.titles ?? []).map((t) => t.trim()).filter(Boolean)),
      dataKinds: new Set((effectiveDataKinds ?? []).map((k) => k.trim()).filter(Boolean)),
    };
    const exclViolation =
      rawDecision.allowed && !isLocalOnlyLocality(preferred.locality)
        ? findExclusionPolicyViolation(contextBuckets, this.exclusionPolicy)
        : null;
    const decision: DataRoutingDecision = exclViolation
      ? {
          allowed: false,
          mode: "local-only",
          reason: exclViolation.reason,
          matchedRuleId: "exclusion-policy",
        }
      : rawDecision;

    const offlineBlocked =
      this.offlineCoordinator !== undefined &&
      !this.offlineCoordinator.isProviderLocalityAvailable(preferred.locality);

    if (!decision.allowed || offlineBlocked) {
      if (context.strictPinned) {
        if (!decision.allowed) {
          throw new DataRoutingPolicyViolationError(decision, preferred.locality, preferred.id);
        }
        throw new Error(
          `Offline reduced mode blocks non-local provider "${preferred.id}" (${preferred.locality}) for task "${taskId}".`,
        );
      }

      const localFallback = this.pickLocalFallbackAdapter();
      if (!localFallback) {
        if (!decision.allowed) {
          throw new DataRoutingPolicyViolationError(decision, preferred.locality, preferred.id);
        }
        // Held back by offline mode alone: refused the same way as by the data it carries.
        throw new DataRoutingPolicyViolationError(
          {
            allowed: false,
            mode: "local-only",
            reason: "Offline reduced mode is on and no local model is ready on this machine.",
            matchedRuleId: "offline-mode",
          },
          preferred.locality,
          preferred.id,
        );
      }

      const fallbackDecision = this.dataRoutingPolicy.evaluate({
        paths: context.paths,
        apps: context.apps,
        urls: context.urls,
        titles: context.titles,
        provenance: context.provenance,
        dataKinds: effectiveDataKinds,
        targetProvider: localFallback.id,
        targetLocality: localFallback.locality,
      });
      if (!fallbackDecision.allowed) {
        throw new DataRoutingPolicyViolationError(
          fallbackDecision,
          localFallback.locality,
          localFallback.id,
        );
      }
      const downgradeReason = !decision.allowed
        ? decision.reason
        : "Offline reduced mode active; downgraded to local execution.";
      return {
        adapter: localFallback,
        binding: {
          ...binding,
          provider: localFallback.id,
          modelId: localFallback.id === "local-llama" ? "auto" : localFallback.getModelSpec("").modelId,
        },
        decision: fallbackDecision,
        dataClassification: fallbackDecision.mode === "local-only" ? "local-only" : "workspace",
        downgradedFrom: {
          provider: preferred.id,
          modelId: binding.modelId,
          reason: downgradeReason,
          locality: preferred.locality,
        },
      };
    }

    // Game-Mode LAN GPU failover (R-7): while a fullscreen game holds local VRAM, optionally
    // fail over local-GPU turns to the user's pre-transmit TLS-pinned private LAN inference
    // server — strictly honoring sessionReadLocalOnly, DataRoutingPolicy, ExclusionPolicy,
    // OfflineCoordinator, and modelCallGate (never silent egress).
    if (
      this.gameActive &&
      this.gameModeLanFailover?.enabled === true &&
      this.gameModeLanAdapter !== null &&
      !context.strictPinned &&
      context.sessionReadLocalOnly !== true &&
      context.dataClassification !== "local-only" &&
      !(effectiveDataKinds ?? []).some((k) => k.trim().toLowerCase() === "local-only") &&
      isLocalOnlyLocality(preferred.locality)
    ) {
      const lanAdapter = this.gameModeLanAdapter;
      const lanDecision = this.dataRoutingPolicy.evaluate({
        paths: context.paths,
        apps: context.apps,
        urls: context.urls,
        titles: context.titles,
        provenance: context.provenance,
        dataKinds: effectiveDataKinds,
        targetProvider: lanAdapter.id,
        targetLocality: lanAdapter.locality,
      });
      const lanExcl = lanDecision.allowed
        ? findExclusionPolicyViolation(contextBuckets, this.exclusionPolicy)
        : null;
      const lanOfflineBlocked =
        this.offlineCoordinator !== undefined &&
        !this.offlineCoordinator.isProviderLocalityAvailable(lanAdapter.locality);
      if (lanDecision.allowed && lanExcl === null && !lanOfflineBlocked) {
        const lanBinding: ModelBinding = {
          ...binding,
          provider: lanAdapter.id,
          modelId: this.gameModeLanFailover.modelId,
          baseUrl: this.gameModeLanFailover.baseUrl,
          preset: this.gameModeLanFailover.preset ?? "llama-server",
        };
        return {
          adapter: lanAdapter,
          binding: lanBinding,
          decision: lanDecision,
          dataClassification: lanDecision.mode === "local-only" ? "local-only" : "workspace",
          failoverFrom: {
            provider: preferred.id,
            modelId: binding.modelId,
            reason: this.activeGameName
              ? `Fullscreen game "${this.activeGameName}" holds local GPU; failing over to TLS-pinned private LAN GPU server.`
              : "Fullscreen game holds local GPU; failing over to TLS-pinned private LAN GPU server.",
            gameName: this.activeGameName,
          },
        };
      }
    }

    return {
      adapter: preferred,
      binding,
      decision,
      dataClassification: decision.mode === "local-only" ? "local-only" : "workspace",
    };
  }

  async dispatch(
    rawRequest: ProviderCompletionRequest &
      TaskRoutingContext & {
        providerOverride?: ProviderKind;
        allowFallback?: boolean;
        /** What the call is for, in the cost log ("summary" for the quarantined reader). */
        callPurpose?: ModelCallPurpose;
        /** The kinds of data it carries, as the cost log names them; else its `dataKinds`. */
        auditDataKinds?: readonly string[];
      },
  ): Promise<ProviderResponse> {
    // What the session and the turn the call is made in carry (the local-only lock, the
    // turn's own data) routes it as well: it may not go where the turn itself may not.
    const request = {
      ...rawRequest,
      ...mergeRoutingContext(
        rawRequest,
        this.modelCallGate?.routingContext({
          taskId: rawRequest.taskId,
          ...(rawRequest.signal ? { signal: rawRequest.signal } : {}),
        }),
      ),
    };
    const buckets: PrivacySignalBuckets = {
      paths: new Set((request.paths ?? []).map((p) => p.trim()).filter(Boolean)),
      urls: new Set((request.urls ?? []).map((u) => u.trim()).filter(Boolean)),
      apps: new Set((request.apps ?? []).map((a) => a.trim()).filter(Boolean)),
      titles: new Set((request.titles ?? []).map((t) => t.trim()).filter(Boolean)),
      dataKinds: new Set((request.dataKinds ?? []).map((k) => k.trim()).filter(Boolean)),
    };
    if (request.dataClassification === "local-only" || request.sessionReadLocalOnly === true) {
      buckets.dataKinds.add("local-only");
    }
    collectOffMachinePrivacySignals(
      [request.systemPrompt, request.messages],
      buckets,
      this.exclusionPolicy,
    );
    const screenContext: TaskRoutingContext = {
      paths: [...buckets.paths],
      apps: [...buckets.apps],
      urls: [...buckets.urls],
      titles: [...buckets.titles],
      provenance: request.provenance,
      dataKinds: [...buckets.dataKinds],
      dataClassification: request.dataClassification,
      strictPinned: request.allowFallback === false,
      ...(request.sessionReadLocalOnly === true ? { sessionReadLocalOnly: true } : {}),
      ...(request.tainted === true ? { tainted: true } : {}),
    };

    if (request.providerOverride) {
      const target = this.providers.get(request.providerOverride);
      if (!target) {
        throw new Error(`Provider "${request.providerOverride}" is not registered.`);
      }
      const decision = await this.dataRoutingPolicy.evaluateAsync({
        paths: screenContext.paths,
        apps: screenContext.apps,
        urls: screenContext.urls,
        titles: screenContext.titles,
        provenance: screenContext.provenance,
        dataKinds: screenContext.dataKinds,
        targetProvider: target.id,
        targetLocality: target.locality,
      });
      if (!decision.allowed) {
        throw new DataRoutingPolicyViolationError(decision, target.locality, target.id);
      }
      if (!isLocalOnlyLocality(target.locality)) {
        const exclViolation = findExclusionPolicyViolation(buckets, this.exclusionPolicy);
        if (exclViolation) {
          throw new DataRoutingPolicyViolationError(
            {
              allowed: false,
              mode: "local-only",
              reason: exclViolation.reason,
              matchedRuleId: "exclusion-policy",
            },
            target.locality,
            target.id,
          );
        }
        if (request.dataClassification === "local-only") {
          throw new DataRoutingPolicyViolationError(
            {
              allowed: false,
              mode: "local-only",
              reason: "Explicit local-only classification cannot leave device.",
            },
            target.locality,
            target.id,
          );
        }
      }
      if (
        this.offlineCoordinator &&
        !this.offlineCoordinator.isProviderLocalityAvailable(target.locality)
      ) {
        throw new Error(
          `Offline reduced mode blocks dispatch to "${target.id}" (${target.locality}).`,
        );
      }
      // Off this machine a call goes only where its task is bound: an override may name
      // that provider again (or keep the work here), never another one.
      const bound = this.getBinding(request.taskId?.trim() || "default");
      if (!isLocalOnlyLocality(target.locality) && bound.provider !== target.id) {
        throw new OffMachineRefusedError(
          `Task "${bound.taskId}" is bound to ${bound.provider}, so nothing of it is sent to ${target.id}.`,
        );
      }
      const outbound = !isLocalOnlyLocality(target.locality)
        ? this.scrubRequestForOffMachine(request, target)
        : request;
      // The model named in the cost log is the one the request asks for: off this machine,
      // the bound one unless the request names another of that provider's.
      const overrideModel =
        request.modelId ?? (bound.provider === target.id ? bound.modelId : undefined);
      return this.completeThroughGate(target, overrideModel ?? "default", request, () =>
        target.complete(overrideModel ? { ...outbound, modelId: overrideModel } : outbound),
      );
    }

    const route = this.resolveForTask(request.taskId, screenContext);
    // Fail-closed async symlink verification before dispatch.
    await this.dataRoutingPolicy.assertAllowedAsync({
      paths: screenContext.paths,
      apps: screenContext.apps,
      urls: screenContext.urls,
      titles: screenContext.titles,
      provenance: screenContext.provenance,
      dataKinds: screenContext.dataKinds,
      targetProvider: route.adapter.id,
      targetLocality: route.adapter.locality,
    });
    if (!isLocalOnlyLocality(route.adapter.locality)) {
      if (request.dataClassification === "local-only") {
        throw new DataRoutingPolicyViolationError(
          {
            allowed: false,
            mode: "local-only",
            reason: "Explicit local-only classification cannot leave device.",
          },
          route.adapter.locality,
          route.adapter.id,
        );
      }
      const exclViolation = findExclusionPolicyViolation(buckets, this.exclusionPolicy);
      if (exclViolation) {
        throw new DataRoutingPolicyViolationError(
          {
            allowed: false,
            mode: "local-only",
            reason: exclViolation.reason,
            matchedRuleId: "exclusion-policy",
          },
          route.adapter.locality,
          route.adapter.id,
        );
      }
    }
    const rawOutbound = !isLocalOnlyLocality(route.adapter.locality)
      ? this.scrubRequestForOffMachine(request, route.adapter)
      : request;
    const modelId = request.modelId ?? route.binding.modelId;
    const isTainted =
      request.tainted === true ||
      (request.provenance ?? []).some((p) => p === "outside_tainted" || p === "imported");
    const outboundSystemPrompt =
      !isLocalOnlyLocality(route.adapter.locality) && this.cloudProfileCard
        ? this.applyCloudProfileCardToPrompt(rawOutbound.systemPrompt ?? "", {
            taskId: request.taskId?.trim() || "default",
            adapter: route.adapter,
            modelId,
            sessionReadLocalOnly:
              request.sessionReadLocalOnly === true ||
              request.dataClassification === "local-only" ||
              buckets.dataKinds.has("local-only"),
            tainted: isTainted,
            exclusionBlocked: false,
          })
        : rawOutbound.systemPrompt;
    const outbound =
      outboundSystemPrompt !== rawOutbound.systemPrompt
        ? { ...rawOutbound, systemPrompt: outboundSystemPrompt }
        : rawOutbound;
    return this.completeThroughGate(route.adapter, modelId, request, () =>
      route.adapter.complete({
        ...outbound,
        modelId,
        dataClassification:
          route.decision.mode === "local-only" ? "local-only" : request.dataClassification,
      }),
    );
  }

  /**
   * Makes one `complete` call through the consent gate: off this machine only with consent
   * and recorded before it leaves; any call it makes recorded with its outcome. Without a
   * gate nothing goes off this machine, and a call here is made as it is, unrecorded.
   */
  private async completeThroughGate(
    adapter: ProviderAdapter,
    modelId: string,
    request: ProviderCompletionRequest &
      TaskRoutingContext & {
        callPurpose?: ModelCallPurpose;
        auditDataKinds?: readonly string[];
      },
    send: () => Promise<ProviderResponse>,
  ): Promise<ProviderResponse> {
    const gate = this.modelCallGate;
    const target = adapterCallTarget(adapter, modelId);
    if (!gate) {
      if (!isLocalOnlyLocality(adapter.locality)) throw noGateRefusal(target);
      return send();
    }
    const permit = await gate.open({
      taskId: request.taskId?.trim() || "default",
      purpose: request.callPurpose ?? "summary",
      target,
      dataKinds: request.auditDataKinds ?? ["prompt", ...(request.dataKinds ?? [])],
      ...(request.signal ? { signal: request.signal } : {}),
    });
    try {
      const response = await send();
      const { usage } = response;
      permit.settle({
        ok: true,
        inputTokens: usage?.inputTokens,
        outputTokens: usage?.outputTokens,
        costUsd: usage?.estimatedCostUsd,
        estimated: usage?.inputTokens === undefined,
      });
      return response;
    } catch (error) {
      permit.settle({ ok: false, error, stopped: request.signal?.aborted === true });
      throw error;
    }
  }

  createSessionForTask(options: {
    taskId: string;
    systemPrompt: string;
    context?: TaskRoutingContext;
    /**
     * Asked at each escalation and off-machine failover step: whether the conversation has read
     * something that stays on this computer. Live, because the session outlives the turn that read it.
     */
    isSessionLocalOnly?: () => boolean;
    /** Live taint predicate for gating optional off-machine `CloudProfileCard` inclusion. */
    isSessionTainted?: () => boolean;
    /** Routes this session by this binding instead of the task's own (a one-off model). */
    binding?: ModelBinding;
  }): { session: ChatSessionLike; route: ResolvedTaskRoute } {
    const initialSessionLocalOnly =
      options.context?.sessionReadLocalOnly === true || options.isSessionLocalOnly?.() === true;
    const initialTainted =
      options.context?.tainted === true ||
      options.isSessionTainted?.() === true ||
      (options.context?.provenance ?? []).some((p) => p === "outside_tainted" || p === "imported");
    const effectiveContext: TaskRoutingContext = {
      ...options.context,
      ...(initialSessionLocalOnly ? { sessionReadLocalOnly: true } : {}),
      ...(initialTainted ? { tainted: true } : {}),
    };
    const route = options.binding
      ? this.resolveForBinding({ ...options.binding, taskId: options.taskId }, effectiveContext)
      : this.resolveForTask(options.taskId, effectiveContext);
    // A session off this machine asks the gate at each model step, unless its caller brings
    // its own step check (the brain's turn, which asks the same consent per model).
    const gated = (session: ChatSessionLike, adapter: ProviderAdapter, modelId: string) =>
      isLocalOnlyLocality(adapter.locality)
        ? session
        : gateSessionSteps(
            session,
            () => this.modelCallGate,
            {
              taskId: options.taskId,
              purpose: "session",
              target: adapterCallTarget(adapter, modelId),
              dataKinds: ["prompt", ...(options.context?.dataKinds ?? [])],
            },
            { trustCallerHook: true },
          );
    const basePrimarySystemPrompt =
      route.failoverFrom && !isLocalOnlyLocality(route.adapter.locality)
        ? scrubTextForCloud(
            stripMemoriesForCloud(options.systemPrompt),
            new Map(),
            this.home,
            this.userName,
          )
        : options.systemPrompt;
    const primarySystemPrompt =
      !isLocalOnlyLocality(route.adapter.locality) && this.cloudProfileCard
        ? this.applyCloudProfileCardToPrompt(basePrimarySystemPrompt, {
            taskId: options.taskId,
            adapter: route.adapter,
            modelId: route.binding.modelId,
            sessionReadLocalOnly:
              initialSessionLocalOnly || route.dataClassification === "local-only",
            tainted: initialTainted,
            exclusionBlocked: false,
          })
        : basePrimarySystemPrompt;
    let primary = gated(
      route.adapter.createSession({
        taskId: options.taskId,
        modelId: route.binding.modelId,
        systemPrompt: primarySystemPrompt,
        dataClassification: route.dataClassification,
      }),
      route.adapter,
      route.binding.modelId,
    );

    // If Game-Mode LAN failover routed this session off-machine, re-assert `isSessionLocalOnly`,
    // privacy exclusions, and note/secret scrubbing before every prompt/decide step.
    if (route.failoverFrom && !isLocalOnlyLocality(route.adapter.locality)) {
      const inner = primary;
      const checkFailoverSafe = (promptText?: string): void => {
        if (options.isSessionLocalOnly?.() === true) {
          throw new DataRoutingPolicyViolationError(
            {
              allowed: false,
              mode: "local-only",
              reason: "Session read local-only data; refusing Game-Mode LAN GPU failover transmission.",
              matchedRuleId: "session-read-local-only",
            },
            route.adapter.locality,
            route.adapter.id,
          );
        }
        if (promptText) {
          const turnBuckets: PrivacySignalBuckets = {
            paths: new Set<string>(options.context?.paths ?? []),
            urls: new Set<string>(options.context?.urls ?? []),
            apps: new Set<string>(options.context?.apps ?? []),
            titles: new Set<string>(options.context?.titles ?? []),
            dataKinds: new Set<string>(options.context?.dataKinds ?? []),
          };
          collectOffMachinePrivacySignals([promptText], turnBuckets, this.exclusionPolicy);
          const excl = findExclusionPolicyViolation(turnBuckets, this.exclusionPolicy);
          if (excl) {
            throw new DataRoutingPolicyViolationError(
              {
                allowed: false,
                mode: "local-only",
                reason: excl.reason,
                matchedRuleId: "exclusion-policy",
              },
              route.adapter.locality,
              route.adapter.id,
            );
          }
          const turnDecision = this.dataRoutingPolicy.evaluate({
            paths: [...turnBuckets.paths],
            apps: [...turnBuckets.apps],
            urls: [...turnBuckets.urls],
            titles: [...turnBuckets.titles],
            provenance: options.context?.provenance,
            dataKinds: [...turnBuckets.dataKinds],
            targetProvider: route.adapter.id,
            targetLocality: route.adapter.locality,
          });
          if (!turnDecision.allowed) {
            throw new DataRoutingPolicyViolationError(
              turnDecision,
              route.adapter.locality,
              route.adapter.id,
            );
          }
        }
      };
      primary = {
        getChatHistory: () => inner.getChatHistory(),
        setChatHistory: (items) => inner.setChatHistory(items),
        dispose: () => inner.dispose(),
        prompt: async (text, promptOpts) => {
          checkFailoverSafe(text);
          const safePrompt = scrubTextForCloud(
            stripNotesForCloud(text),
            new Map(),
            this.home,
            this.userName,
          );
          return await inner.prompt(safePrompt, promptOpts);
        },
        decide: async (spec, extra) => {
          checkFailoverSafe();
          return await inner.decide(spec, extra);
        },
      };
    }

    if (!this.cascadeController.getConfig().enabled || !this.cascadeController.getEscalationTarget()) {
      return { session: primary, route };
    }

    const wrapped = new CascadeAwareSession(
      primary,
      this.cascadeController,
      async (escalationInput) => {
        const escTarget = this.cascadeController.getEscalationTarget();
        if (!escTarget) return null;
        const targetAdapter = this.resolveEscalationAdapter(escTarget);
        const evaluation = this.cascadeController.evaluate({
          text: escalationInput.text,
          plannedToolCalls: escalationInput.plannedToolCalls,
          primaryProvider: route.adapter.id,
          primaryLocality: route.adapter.locality,
          primaryModelId: route.binding.modelId,
          targetLocality: targetAdapter?.locality,
        });
        if (!evaluation.escalate || !targetAdapter) {
          return null;
        }
        const leavesMachine = !isLocalOnlyLocality(targetAdapter.locality);
        // What a local-only tool returned (a memory, a connector record, a notification)
        // may be quoted anywhere in a later local reply, so a session that read any is not
        // escalated off-machine at all: redacting the tool result alone would not keep it here.
        if (
          leavesMachine &&
          (escalationInput.sessionReadLocalOnly ||
            escalationInput.toolResults.some((entry) => LOCAL_ONLY_RESULT_TOOLS.has(entry.tool)))
        ) {
          this.cascadeController.recordPolicyBlock();
          return null;
        }
        const buckets: PrivacySignalBuckets = {
          paths: new Set<string>(options.context?.paths ?? []),
          urls: new Set<string>(options.context?.urls ?? []),
          apps: new Set<string>(options.context?.apps ?? []),
          titles: new Set<string>(options.context?.titles ?? []),
          dataKinds: new Set<string>(options.context?.dataKinds ?? []),
        };
        if (
          options.context?.dataClassification === "local-only" ||
          route.dataClassification === "local-only"
        ) {
          buckets.dataKinds.add("local-only");
        }
        const sources = [
          escalationInput.text,
          escalationInput.primaryReply,
          ...escalationInput.toolResults.map((t) => `${t.tool} ${t.result}`),
          leavesMachine ? stripMemoriesForCloud(options.systemPrompt) : options.systemPrompt,
        ];
        collectOffMachinePrivacySignals(sources, buckets, this.exclusionPolicy);
        const decision = await this.dataRoutingPolicy.evaluateAsync({
          paths: [...buckets.paths],
          urls: [...buckets.urls],
          apps: [...buckets.apps],
          titles: [...buckets.titles],
          provenance: options.context?.provenance,
          dataKinds: [...buckets.dataKinds],
          targetProvider: targetAdapter.id,
          targetLocality: targetAdapter.locality,
        });
        if (!decision.allowed) {
          this.cascadeController.recordPolicyBlock();
          return null;
        }
        if (leavesMachine && findExclusionPolicyViolation(buckets, this.exclusionPolicy) !== null) {
          this.cascadeController.recordPolicyBlock();
          return null;
        }
        if (
          this.offlineCoordinator &&
          !this.offlineCoordinator.isProviderLocalityAvailable(targetAdapter.locality)
        ) {
          this.cascadeController.recordPolicyBlock();
          return null;
        }
        const baseEscalatedSystemPrompt = leavesMachine
          ? scrubTextForCloud(
              stripMemoriesForCloud(options.systemPrompt),
              new Map(),
              this.home,
              this.userName,
            )
          : options.systemPrompt;
        const escalatedSystemPrompt =
          leavesMachine && this.cloudProfileCard
            ? this.applyCloudProfileCardToPrompt(baseEscalatedSystemPrompt, {
                taskId: options.taskId,
                adapter: targetAdapter,
                modelId: escTarget.modelId,
                sessionReadLocalOnly:
                  escalationInput.sessionReadLocalOnly || decision.mode === "local-only",
                tainted: initialTainted || options.isSessionTainted?.() === true,
                exclusionBlocked: false,
              })
            : baseEscalatedSystemPrompt;
        return {
          targetLabel: `${targetAdapter.id}:${escTarget.modelId}`,
          leavesMachine,
          session: gated(
            targetAdapter.createSession({
              taskId: options.taskId,
              modelId: escTarget.modelId,
              systemPrompt: escalatedSystemPrompt,
              dataClassification: decision.mode === "local-only" ? "local-only" : "workspace",
            }),
            targetAdapter,
            escTarget.modelId,
          ),
        };
      },
      this.userAddress,
      this.home,
      this.userName,
      options.isSessionLocalOnly,
    );

    return { session: wrapped, route };
  }
}
