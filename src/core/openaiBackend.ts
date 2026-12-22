import { createHash } from "node:crypto";
import type {
  ChatHistoryItem,
  ChatModelResponse,
  ChatSessionModelFunctions,
} from "node-llama-cpp";
import {
  estimateTextTokens,
  estimateWireTokens,
  fitWireMessagesToContext,
  isWireContextOverflowError,
  parseReportedContextLimit,
} from "./contextFit.ts";
import {
  containsFoldedBranchMarkup,
  ContextFoldTracker,
  DEFAULT_PRE_ROT_CONTEXT_TOKENS,
  foldWireSubTrajectories,
  isFoldedBranchEcho,
  SessionKvPrefixStabilizer,
  StreamingFoldBranchStripper,
  stripFoldedBranchMarkup,
  type ContextFoldStats,
  type KvPrefixMetrics,
} from "./contextFolding.ts";
import { StreamingJsonParamGuard } from "./grammarGuard.ts";
import type { OmniAudioTransportEnvelope } from "./llamaServerBackend.ts";
import type { AudioTaintContext } from "./omniAudioInput.ts";
import { sameOriginRedirectsOnly } from "./sameOriginFetch.ts";
import {
  DEFAULT_MAX_TOOL_STEPS,
  FOLDED_BRANCH_ECHO_RECOVERY_NUDGE,
  runSharedToolLoop,
  StreamingToolParamGuardError,
  type SharedModelStepResult,
} from "./sharedToolLoop.ts";
import {
  buildThinkingChatTemplateKwargs,
  THINKING_KWARGS_REJECTION_RE,
} from "./thinkingTemplateControl.ts";
import {
  OPENAI_SERVER_PRESETS,
  type InferenceProvider,
  type OpenAiServerPreset,
} from "../shared/openaiPresets.ts";

export {
  DEFAULT_MAX_TOOL_STEPS,
  OPENAI_SERVER_PRESETS,
  type InferenceProvider,
  type OpenAiServerPreset,
};

/**
 * Generalized OpenAI-Compatible Inference Backend (Ollama, LM Studio, llama-server,
 * MLX server, or another workstation on the local network / remote host).
 *
 * Local on-device GGUF remains the default. When this optional backend is enabled,
 * `classifyInferenceEndpoint()` clearly identifies whether traffic stays on loopback
 * (`127.0.0.1`), crosses the private LAN, or leaves for an external internet host so
 * the desktop UI and Settings always display where prompts are sent.
 */

export type InferenceScope = "local-gguf" | "local-loopback" | "private-lan" | "remote-internet";

export interface InferenceBackendConfig {
  provider: InferenceProvider;
  preset: OpenAiServerPreset;
  baseUrl: string;
  model: string;
  apiKey: string;
}

export interface EndpointLocality {
  ok: true;
  /** Normalized API base ending in `/v1` (or the user's explicit versioned prefix). */
  apiBaseUrl: string;
  host: string;
  scope: Exclude<InferenceScope, "local-gguf">;
  leavesMachine: boolean;
}

export type EndpointCheckResult = EndpointLocality | { ok: false; reason: string };

export interface OpenAiProbeResult {
  ok: boolean;
  models: string[];
  scope: Exclude<InferenceScope, "local-gguf"> | null;
  host: string | null;
  leavesMachine: boolean;
  error?: string;
}

interface WireMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  reasoning_content?: string;
  tool_calls?: {
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }[];
  tool_call_id?: string;
}

export interface OpenAiToolSpec {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

const THINK_REJECTION_RE = THINKING_KWARGS_REJECTION_RE;

/**
 * Strips `<think>...</think>` blocks and any unclosed trailing `<think>...` block in linear time
 * (preserving ordinary text outside thinking tags).
 */
export function stripThinkingBlocks(raw: string): string {
  if (!raw || !raw.toLowerCase().includes("<think>")) return raw;
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/gi, "")
    .replace(/^\s+/, "");
}

/**
 * Stateful streaming filter that strips `<think>...</think>` blocks even when opening or
 * closing tags arrive split across SSE chunk boundaries.
 */
export class StreamingThinkStripper {
  private inThink = false;
  private pending = "";
  private sawVisible = false;
  private trimLeadingAfterThink = false;
  private _hadThinkBlocks = false;

  get hadThinkBlocks(): boolean {
    return this._hadThinkBlocks;
  }

  private emitVisible(text: string): string {
    if (!text) return "";
    if (!this.sawVisible && this.trimLeadingAfterThink) {
      const trimmed = text.replace(/^\s+/, "");
      if (!trimmed) return "";
      this.trimLeadingAfterThink = false;
      this.sawVisible = true;
      return trimmed;
    }
    this.sawVisible = true;
    return text;
  }

  push(chunk: string): string {
    if (!chunk) return "";
    let buf = this.pending + chunk;
    this.pending = "";
    let out = "";

    while (buf.length > 0) {
      if (this.inThink) {
        const lower = buf.toLowerCase();
        const closeIdx = lower.indexOf("</think>");
        if (closeIdx !== -1) {
          buf = buf.slice(closeIdx + "</think>".length);
          this.inThink = false;
          if (!this.sawVisible) this.trimLeadingAfterThink = true;
          continue;
        }
        // Keep up to 7 trailing chars in case `</think>` spans across chunks.
        const keep = Math.min(buf.length, "</think>".length - 1);
        this.pending = buf.slice(buf.length - keep);
        return out;
      }

      const lower = buf.toLowerCase();
      const openIdx = lower.indexOf("<think>");
      if (openIdx !== -1) {
        out += this.emitVisible(buf.slice(0, openIdx));
        buf = buf.slice(openIdx + "<think>".length);
        this.inThink = true;
        this._hadThinkBlocks = true;
        continue;
      }

      // Check for a partial `<think>` prefix at the end of the buffer.
      const lastLt = buf.lastIndexOf("<");
      if (lastLt !== -1 && buf.length - lastLt < "<think>".length) {
        const tail = buf.slice(lastLt).toLowerCase();
        if ("<think>".startsWith(tail)) {
          out += this.emitVisible(buf.slice(0, lastLt));
          this.pending = buf.slice(lastLt);
          return out;
        }
      }

      out += this.emitVisible(buf);
      return out;
    }
    return out;
  }

  flush(): string {
    if (this.inThink) {
      this.pending = "";
      return "";
    }
    const rest = this.emitVisible(this.pending);
    this.pending = "";
    return rest;
  }
}

function buildNoThinkRecoveryMessages(messages: readonly WireMessage[]): WireMessage[] {
  const nudge =
    "/no_think\nDo not output internal reasoning or <think> tags. Reply directly with the final answer now.";
  const copy: WireMessage[] = messages.map((msg) => ({ ...msg }));
  const first = copy[0];
  if (first && first.role === "system") {
    const existing = first.content ?? "";
    first.content = existing.includes("/no_think")
      ? `${existing}\n\nDo not output internal reasoning or <think> tags. Reply directly now.`
      : `${nudge}\n\n${existing}`;
  } else {
    copy.unshift({ role: "system", content: nudge });
  }
  return copy;
}

function appendUserMessageMergingAdjacent(
  messages: readonly WireMessage[],
  text: string,
): WireMessage[] {
  const copy: WireMessage[] = messages.map((msg) => ({ ...msg }));
  const last = copy.at(-1);
  if (last && last.role === "user") {
    last.content = last.content ? `${last.content}\n\n${text}` : text;
  } else {
    copy.push({ role: "user", content: text });
  }
  return copy;
}

function buildFoldedEchoRecoveryMessages(messages: readonly WireMessage[]): WireMessage[] {
  const copy: WireMessage[] = messages.map((msg) => ({ ...msg }));
  const first = copy[0];
  if (first && first.role === "system") {
    const existing = first.content ?? "";
    if (!existing.includes(FOLDED_BRANCH_ECHO_RECOVERY_NUDGE)) {
      first.content = existing
        ? `${existing}\n\n${FOLDED_BRANCH_ECHO_RECOVERY_NUDGE}`
        : FOLDED_BRANCH_ECHO_RECOVERY_NUDGE;
    }
  } else {
    copy.unshift({ role: "system", content: FOLDED_BRANCH_ECHO_RECOVERY_NUDGE });
  }
  return appendUserMessageMergingAdjacent(copy, FOLDED_BRANCH_ECHO_RECOVERY_NUDGE);
}

function normalizeMappedIpv4(host: string): string {
  if (!host.startsWith("::ffff:")) return host;
  const rest = host.slice("::ffff:".length);
  const hexPair = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(rest);
  if (!hexPair) return rest;
  const hi = Number.parseInt(hexPair[1] ?? "0", 16);
  const lo = Number.parseInt(hexPair[2] ?? "0", 16);
  return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
}

function isLoopbackHost(host: string): boolean {
  const mapped = normalizeMappedIpv4(host);
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    host === "0:0:0:0:0:0:0:1"
  ) {
    return true;
  }
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(mapped)) return true;
  return false;
}

const LOOPBACK_RETRY_DELAYS_MS = [25, 75] as const;
const TRANSIENT_LOOPBACK_SOCKET_CODES = new Set([
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "ECONNRESET",
  "EPIPE",
  "ERR_SOCKET_CLOSED",
  "ECONNABORTED",
]);
const NON_RETRYABLE_FETCH_CODES = new Set([
  "ERR_INVALID_URL",
  "ERR_INVALID_ARG_TYPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
]);
const TRANSIENT_LOOPBACK_MSG_RE =
  /other side closed|socket hang up|ECONNRESET|EPIPE|premature close|UND_ERR_SOCKET/i;

/**
 * Classifies pre-response transient loopback HTTP keep-alive socket resets (such as Node/Undici
 * hitting a closed `cpp-httplib` keep-alive connection with `TypeError: fetch failed` /
 * `UND_ERR_SOCKET: other side closed`) before any response headers or body bytes arrive.
 */
export function isTransientLoopbackFetchError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const visited = new Set<unknown>();
  let cur: unknown = error;
  for (let depth = 0; depth < 5 && cur && typeof cur === "object" && !visited.has(cur); depth += 1) {
    visited.add(cur);
    const rec = cur as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
    const name = typeof rec.name === "string" ? rec.name : "";
    if (name === "AbortError" || name === "TimeoutError") return false;
    const code = typeof rec.code === "string" ? rec.code : "";
    if (code && NON_RETRYABLE_FETCH_CODES.has(code)) return false;
    if (code && TRANSIENT_LOOPBACK_SOCKET_CODES.has(code)) return true;
    const msg = typeof rec.message === "string" ? rec.message : "";
    if (msg && TRANSIENT_LOOPBACK_MSG_RE.test(msg)) return true;
    cur = rec.cause;
  }
  return false;
}

function isLoopbackUrlString(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
    return isLoopbackHost(host);
  } catch {
    return false;
  }
}

function withConnectionCloseHeader(
  headers: RequestInit["headers"],
): NonNullable<RequestInit["headers"]> {
  if (headers instanceof Headers) {
    const copy = new Headers(headers);
    copy.set("connection", "close");
    return copy;
  }
  if (Array.isArray(headers)) {
    const filtered = headers.filter(([key]) => key.toLowerCase() !== "connection");
    return [...filtered, ["connection", "close"]];
  }
  const out: Record<string, string> = {};
  if (headers && typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() !== "connection" && typeof v === "string") {
        out[k] = v;
      }
    }
  }
  out["connection"] = "close";
  return out;
}

async function waitLoopbackRetryDelay(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (ms <= 0 || signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Wraps a pre-response `fetch()` call with bounded retry (`<= 2` retries, short backoff, and
 * `Connection: close` on retry to bypass stale pooled keep-alive sockets) strictly for loopback
 * hosts (`127.0.0.1` / `localhost` / `::1`). Never retries non-loopback endpoints, HTTP status
 * errors, aborted signals, or post-header stream failures (so tool side effects are never duplicated).
 */
export async function fetchLoopbackWithRetry(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit = {},
  options: { isLoopback?: boolean; delaysMs?: readonly number[] } = {},
): Promise<Response> {
  const allowRetry = options.isLoopback ?? isLoopbackUrlString(url);
  if (!allowRetry) {
    return fetchImpl(url, init);
  }
  const delays = options.delaysMs ?? LOOPBACK_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt += 1) {
    const attemptInit =
      attempt === 0 ? init : { ...init, headers: withConnectionCloseHeader(init.headers) };
    try {
      return await fetchImpl(url, attemptInit);
    } catch (error) {
      const delay = delays[attempt];
      if (
        delay === undefined ||
        init.signal?.aborted ||
        !isTransientLoopbackFetchError(error)
      ) {
        throw error;
      }
      await waitLoopbackRetryDelay(delay, init.signal);
      if (init.signal?.aborted) throw error;
    }
  }
}

function isMetadataHost(host: string): boolean {
  const mapped = normalizeMappedIpv4(host);
  return (
    host === "169.254.169.254" ||
    mapped === "169.254.169.254" ||
    host === "169.254.170.2" ||
    mapped === "169.254.170.2" ||
    mapped.startsWith("169.254.") ||
    mapped === "100.100.100.200" ||
    mapped === "0.0.0.0" ||
    host === "::" ||
    host === "metadata.google.internal" ||
    host === "metadata"
  );
}

function isPrivateLanHost(host: string): boolean {
  const mapped = normalizeMappedIpv4(host);
  // Single-label local hostnames (e.g. `gpu-box`, `ollama`), excluding bare numeric/hex IP forms.
  if (
    !host.includes(".") &&
    !host.includes(":") &&
    /^[a-z0-9-]+$/i.test(host) &&
    !/^\d+$/.test(host) &&
    !/^0x[0-9a-f]+$/i.test(host)
  ) {
    return true;
  }
  // Common LAN / Docker / Tailscale MagicDNS suffixes (Tailscale traffic is WireGuard-encrypted).
  if (
    host.endsWith(".local") ||
    host.endsWith(".lan") ||
    host.endsWith(".home") ||
    host.endsWith(".home.arpa") ||
    host.endsWith(".internal") ||
    host.endsWith(".ts.net")
  ) {
    return true;
  }
  // IPv4 RFC 1918 + Carrier-Grade NAT / Tailscale (100.64.0.0/10)
  const ipv4 = mapped.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  // IPv6 ULA (fc00::/7) and link-local (fe80::/10)
  if (/^(?:fc|fd)[0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)) {
    return true;
  }
  return false;
}

/**
 * Validates and classifies an OpenAI-compatible server URL as loopback, private LAN,
 * or remote internet, blocking embedded credentials and cloud metadata hosts.
 */
export function classifyInferenceEndpoint(rawUrl: string): EndpointCheckResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, reason: "Server URL is empty." };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Invalid server URL. Example: http://127.0.0.1:11434/v1" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return {
      ok: false,
      reason: `Server URL must use http:// or https:// (got ${url.protocol}).`,
    };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "Server URL must not embed credentials; use the API key field." };
  }
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (!host) return { ok: false, reason: "Server URL is missing a hostname." };
  if (isMetadataHost(host)) {
    return { ok: false, reason: `Refused cloud metadata host "${host}".` };
  }

  let pathname = url.pathname.replace(/(?<!\/)\/+$/, "");
  if (pathname.endsWith("/chat/completions")) {
    pathname = pathname.slice(0, -"/chat/completions".length);
  }
  if (pathname === "") {
    pathname = "/v1";
  }
  const apiBaseUrl = `${url.origin}${pathname}`;

  const scope: Exclude<InferenceScope, "local-gguf"> = isLoopbackHost(host)
    ? "local-loopback"
    : isPrivateLanHost(host)
      ? "private-lan"
      : "remote-internet";

  if (scope === "remote-internet" && url.protocol === "http:") {
    return {
      ok: false,
      reason: `Plaintext http:// is only allowed for localhost or private LAN hosts; use https:// for external server "${host}".`,
    };
  }

  return {
    ok: true,
    apiBaseUrl,
    host: url.port ? `${host}:${url.port}` : host,
    scope,
    leavesMachine: scope !== "local-loopback",
  };
}

/** Summarizes current inference locality for UI badges, status views, and logs. */
export function describeInferenceLocality(config: InferenceBackendConfig): {
  provider: InferenceProvider;
  scope: InferenceScope;
  host: string | null;
  leavesMachine: boolean;
  label: string;
} {
  if (config.provider !== "openai-compatible") {
    return {
      provider: "local",
      scope: "local-gguf",
      host: null,
      leavesMachine: false,
      label: "Built-in local model (on this PC)",
    };
  }
  const checked = classifyInferenceEndpoint(config.baseUrl);
  if (!checked.ok) {
    return {
      provider: "openai-compatible",
      scope: "local-loopback",
      host: null,
      leavesMachine: false,
      label: "OpenAI-compatible server (not configured)",
    };
  }
  const modelLabel = config.model.trim() || "server model";
  if (checked.scope === "local-loopback") {
    return {
      provider: "openai-compatible",
      scope: "local-loopback",
      host: checked.host,
      leavesMachine: false,
      label: `${modelLabel} (Local server · ${checked.host})`,
    };
  }
  if (checked.scope === "private-lan") {
    return {
      provider: "openai-compatible",
      scope: "private-lan",
      host: checked.host,
      leavesMachine: true,
      label: `${modelLabel} (LAN · ${checked.host})`,
    };
  }
  return {
    provider: "openai-compatible",
    scope: "remote-internet",
    host: checked.host,
    leavesMachine: true,
    label: `${modelLabel} (External server · ${checked.host})`,
  };
}

const DEFAULT_PROVIDER_URLS: Readonly<Record<"openai" | "anthropic" | "gemini" | "mlx", string>> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  gemini: "https://generativelanguage.googleapis.com",
  mlx: "http://127.0.0.1:8080",
};

/**
 * Whether a task binding's own `baseUrl` is where that provider sends. Only an
 * OpenAI-compatible server and a local MLX server can be bound to an address of their own
 * (the OpenAI key goes only to the address it was configured for). Anthropic and Gemini
 * always send to `providers.<p>.baseUrl`, and the built-in model has no address, so the
 * router refuses such a binding address and nothing may describe one as the destination.
 */
export function providerSendsToBindingBaseUrl(provider: string): boolean {
  return provider === "openai" || provider === "mlx";
}

export interface EffectiveInferenceLocalityInput {
  inference: InferenceBackendConfig;
  /**
   * The route the router resolved: its adapter's provider, and `baseUrl`, the address that
   * adapter sends to (not the binding's), so the description is of the real destination.
   */
  activeRoute?: {
    provider: "local-llama" | "mlx" | "openai" | "anthropic" | "gemini";
    modelId: string;
    locality: InferenceScope;
    baseUrl?: string;
  } | null;
  binding?: {
    provider: "local-llama" | "mlx" | "openai" | "anthropic" | "gemini";
    modelId: string;
    baseUrl?: string;
  } | null;
  providers?: {
    openai?: { enabled?: boolean; baseUrl?: string; model?: string };
    anthropic?: { enabled?: boolean; baseUrl?: string; model?: string };
    gemini?: { enabled?: boolean; baseUrl?: string; model?: string };
  };
}

export interface EffectiveInferenceLocality {
  provider: "local" | "openai-compatible" | "local-llama" | "mlx" | "openai" | "anthropic" | "gemini";
  scope: InferenceScope;
  host: string | null;
  leavesMachine: boolean;
  label: string;
}

export function offMachineConsentKey(loc: {
  provider: string;
  scope: string;
  host?: string | null;
}): string {
  return `${loc.provider}:${loc.scope}:${loc.host ?? ""}`;
}

/**
 * Resolves the effective inference locality across `config.inference`, active `ModelRouter`
 * routes, per-task `routing.bindings`, and single-turn `modelOverride`s.
 */
export function describeEffectiveInferenceLocality(
  input: EffectiveInferenceLocalityInput,
): EffectiveInferenceLocality {
  const route =
    input.activeRoute &&
    (input.activeRoute.provider !== "local-llama" || input.inference.provider === "openai-compatible")
      ? input.activeRoute
      : input.binding &&
          (input.binding.provider !== "local-llama" || input.inference.provider === "openai-compatible")
        ? input.binding
        : null;
  if (!route) {
    return describeInferenceLocality(input.inference);
  }
  const provider = route.provider;
  // A binding's own address is described only for a provider that sends there; any other
  // goes to its configured address, as the router sends it.
  const routeBaseUrl =
    route === input.activeRoute || providerSendsToBindingBaseUrl(provider)
      ? route.baseUrl?.trim()
      : undefined;
  const modelLabel = route.modelId?.trim() || provider;
  if (provider === "mlx") {
    const rawUrl = routeBaseUrl || DEFAULT_PROVIDER_URLS.mlx;
    const checked = classifyInferenceEndpoint(rawUrl);
    const host = checked.ok ? checked.host : "127.0.0.1:8080";
    return {
      provider: "mlx",
      scope: "local-loopback",
      host,
      leavesMachine: false,
      label: `${modelLabel} (MLX local · ${host})`,
    };
  }
  if (provider === "local-llama") {
    return describeInferenceLocality({ ...input.inference, provider: "local" });
  }
  const defaultUrl = DEFAULT_PROVIDER_URLS[provider];
  const configuredUrl =
    provider === "openai"
      ? input.providers?.openai?.baseUrl
      : provider === "anthropic"
        ? input.providers?.anthropic?.baseUrl
        : input.providers?.gemini?.baseUrl;
  const effectiveUrl = routeBaseUrl || configuredUrl?.trim() || defaultUrl;
  const checked = classifyInferenceEndpoint(effectiveUrl);
  if (!checked.ok) {
    const fallbackLocality: InferenceScope =
      "locality" in route && typeof (route as { locality?: unknown }).locality === "string"
        ? (route as { locality: InferenceScope }).locality
        : "remote-internet";
    const leaves = fallbackLocality !== "local-gguf" && fallbackLocality !== "local-loopback";
    return {
      provider,
      scope: fallbackLocality,
      host: null,
      leavesMachine: leaves,
      label: `${modelLabel} (${provider})`,
    };
  }
  if (checked.scope === "local-loopback") {
    return {
      provider,
      scope: "local-loopback",
      host: checked.host,
      leavesMachine: false,
      label: `${modelLabel} (Local server · ${checked.host})`,
    };
  }
  if (checked.scope === "private-lan") {
    return {
      provider,
      scope: "private-lan",
      host: checked.host,
      leavesMachine: true,
      label: `${modelLabel} (LAN · ${checked.host})`,
    };
  }
  return {
    provider,
    scope: "remote-internet",
    host: checked.host,
    leavesMachine: true,
    label: `${modelLabel} (External API · ${checked.host})`,
  };
}

const OPENAI_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export interface OpenAiToolNameMap {
  /** Maps internal tool name (e.g. `mcp:home-assistant.dim_light`) -> OpenAI wire name (`^[a-zA-Z0-9_-]{1,64}$`). */
  realToWire: Map<string, string>;
  /** Reverse map from OpenAI wire name -> internal tool name. */
  wireToReal: Map<string, string>;
}

/** Deterministically maps arbitrary internal tool names (including `mcp:server.tool`) to OpenAI-valid wire names. */
export function sanitizeOpenAiToolName(realName: string, forceHash = false): string {
  if (!forceHash && OPENAI_TOOL_NAME_RE.test(realName)) {
    return realName;
  }
  const cleaned = realName.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^_+/, "") || "tool";
  const hash = createHash("sha256").update(realName).digest("hex").slice(0, 8);
  if (!forceHash && cleaned.length <= 64 && OPENAI_TOOL_NAME_RE.test(cleaned)) {
    return cleaned;
  }
  const prefix = cleaned.slice(0, 55);
  return `${prefix}_${hash}`;
}

/** Builds a bijective mapping between internal tool names and OpenAI-compliant wire names (`^[a-zA-Z0-9_-]{1,64}$`). */
export function buildOpenAiToolNameMap(toolNames: Iterable<string>): OpenAiToolNameMap {
  const realToWire = new Map<string, string>();
  const wireToReal = new Map<string, string>();
  for (const realName of toolNames) {
    if (realToWire.has(realName)) continue;
    let wire = sanitizeOpenAiToolName(realName, false);
    if (wireToReal.has(wire)) {
      wire = sanitizeOpenAiToolName(realName, true);
    }
    let attempt = 1;
    while (wireToReal.has(wire)) {
      const suffix = `_${attempt}`;
      wire = `${wire.slice(0, 64 - suffix.length)}${suffix}`;
      attempt += 1;
    }
    realToWire.set(realName, wire);
    wireToReal.set(wire, realName);
  }
  return { realToWire, wireToReal };
}

/** Converts `node-llama-cpp` function definitions (including MCP tools) into OpenAI `tools`. */
export function convertFunctionsToOpenAiTools(
  functions: ChatSessionModelFunctions | undefined,
  nameMap?: OpenAiToolNameMap,
): OpenAiToolSpec[] {
  if (!functions) return [];
  const mapping = nameMap ?? buildOpenAiToolNameMap(Object.keys(functions));
  const out: OpenAiToolSpec[] = [];
  for (const [realName, fn] of Object.entries(functions)) {
    const rawParams = fn.params as Record<string, unknown> | undefined;
    const parameters: Record<string, unknown> =
      rawParams && typeof rawParams === "object"
        ? rawParams
        : { type: "object", properties: {} };
    const wireName = mapping.realToWire.get(realName) ?? sanitizeOpenAiToolName(realName);
    out.push({
      type: "function",
      function: {
        name: wireName,
        description: fn.description ?? "",
        parameters,
      },
    });
  }
  return out;
}

function historyToWireMessages(
  systemPrompt: string,
  history: readonly ChatHistoryItem[],
  nameMap?: OpenAiToolNameMap,
): WireMessage[] {
  const wire: WireMessage[] = [];
  if (systemPrompt.trim()) {
    wire.push({ role: "system", content: systemPrompt });
  }
  let callCounter = 0;
  for (const item of history) {
    if (item.type === "system") continue;
    if (item.type === "user") {
      const prev = wire.at(-1);
      if (prev && prev.role === "user") {
        prev.content = prev.content ? `${prev.content}\n\n${item.text}` : item.text;
      } else {
        wire.push({ role: "user", content: item.text });
      }
      continue;
    }
    if (item.type === "model") {
      let pendingTextParts: string[] = [];
      let pendingToolCalls: NonNullable<WireMessage["tool_calls"]> = [];
      let pendingToolResults: WireMessage[] = [];
      const flushPendingTools = (): void => {
        if (pendingToolCalls.length === 0) return;
        wire.push({
          role: "assistant",
          content: pendingTextParts.join("") || null,
          tool_calls: pendingToolCalls,
        });
        wire.push(...pendingToolResults);
        pendingTextParts = [];
        pendingToolCalls = [];
        pendingToolResults = [];
      };
      for (const part of item.response) {
        if (typeof part === "string") {
          const cleanPart = stripFoldedBranchMarkup(part);
          if (cleanPart.length === 0) continue;
          if (pendingToolCalls.length > 0) {
            flushPendingTools();
          }
          pendingTextParts.push(cleanPart);
        } else if (part.type === "functionCall") {
          callCounter += 1;
          const callId = `hist_call_${callCounter}`;
          const wireName = nameMap?.realToWire.get(part.name) ?? sanitizeOpenAiToolName(part.name);
          pendingToolCalls.push({
            id: callId,
            type: "function",
            function: {
              name: wireName,
              arguments: JSON.stringify(part.params ?? {}),
            },
          });
          pendingToolResults.push({
            role: "tool",
            tool_call_id: callId,
            content:
              typeof part.result === "string"
                ? part.result
                : JSON.stringify(part.result ?? ""),
          });
        }
      }
      if (pendingToolCalls.length > 0) {
        flushPendingTools();
      } else if (pendingTextParts.length > 0) {
        wire.push({ role: "assistant", content: pendingTextParts.join("") });
      }
    }
  }
  return wire;
}

function authHeaders(apiKey: string): Record<string, string> {
  const trimmed = apiKey.trim();
  return trimmed ? { Authorization: `Bearer ${trimmed}` } : {};
}

/** Probes `/models` on an OpenAI-compatible server to verify connectivity and list available models. */
export async function probeOpenAiModels(
  config: Pick<InferenceBackendConfig, "baseUrl" | "apiKey">,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<OpenAiProbeResult> {
  const checked = classifyInferenceEndpoint(config.baseUrl);
  if (!checked.ok) {
    return {
      ok: false,
      models: [],
      scope: null,
      host: null,
      leavesMachine: false,
      error: checked.reason,
    };
  }
  // Every call to a model server follows a redirect only within its own origin.
  const fetchFn = sameOriginRedirectsOnly(options.fetchImpl ?? fetch);
  try {
    const res = await fetchLoopbackWithRetry(
      fetchFn,
      `${checked.apiBaseUrl}/models`,
      {
        method: "GET",
        headers: {
          accept: "application/json",
          ...authHeaders(config.apiKey),
        },
        signal: AbortSignal.timeout(options.timeoutMs ?? 6000),
      },
      { isLoopback: checked.scope === "local-loopback" },
    );
    if (!res.ok) {
      return {
        ok: false,
        models: [],
        scope: checked.scope,
        host: checked.host,
        leavesMachine: checked.leavesMachine,
        error: `Server returned HTTP ${res.status} at ${checked.apiBaseUrl}/models.`,
      };
    }
    const payload = (await res.json()) as {
      data?: { id?: string }[];
      models?: { name?: string; id?: string }[];
    };
    const ids = new Set<string>();
    if (Array.isArray(payload.data)) {
      for (const item of payload.data) {
        if (typeof item?.id === "string" && item.id.trim()) ids.add(item.id.trim());
      }
    }
    if (Array.isArray(payload.models)) {
      for (const item of payload.models) {
        const id = typeof item?.id === "string" ? item.id : item?.name;
        if (typeof id === "string" && id.trim()) ids.add(id.trim());
      }
    }
    return {
      ok: true,
      models: [...ids],
      scope: checked.scope,
      host: checked.host,
      leavesMachine: checked.leavesMachine,
    };
  } catch (error) {
    return {
      ok: false,
      models: [],
      scope: checked.scope,
      host: checked.host,
      leavesMachine: checked.leavesMachine,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Runs a single non-streaming helper turn (compaction / learner) on an OpenAI-compatible server. */
export async function openAiSideQuestion(
  config: InferenceBackendConfig,
  instructions: string,
  text: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  return (await openAiSideQuestionOutcome(config, instructions, text, signal, fetchImpl)).text;
}

/**
 * `openAiSideQuestion`, saying how it ended: `failure` is null when the server answered, else
 * "HTTP <status>" or the error the request failed with (for the cost log).
 */
export async function openAiSideQuestionOutcome(
  config: InferenceBackendConfig,
  instructions: string,
  text: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<{ text: string | null; failure: unknown }> {
  const checked = classifyInferenceEndpoint(config.baseUrl);
  const model = config.model.trim();
  if (!checked.ok || !model) return { text: null, failure: "not configured" };
  const safeFetch = sameOriginRedirectsOnly(fetchImpl);
  let supportsThinkingToggle = true;
  const noThinkKwargs = buildThinkingChatTemplateKwargs({
    modelHint: model,
    enableThinking: false,
  });

  const sendRequest = async (
    payload: Record<string, unknown>,
  ): Promise<{ res: Response; errBody?: string }> => {
    const post = (withThinkingToggle: boolean): Promise<Response> =>
      fetchLoopbackWithRetry(
        safeFetch,
        `${checked.apiBaseUrl}/chat/completions`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...authHeaders(config.apiKey),
          },
          body: JSON.stringify(
            withThinkingToggle ? { ...payload, chat_template_kwargs: noThinkKwargs } : payload,
          ),
          signal,
        },
        { isLoopback: checked.scope === "local-loopback" },
      );

    const triedToggle = supportsThinkingToggle;
    let res = await post(triedToggle);
    if (triedToggle && (res.status === 400 || res.status === 422)) {
      const errBody = await res.text().catch(() => "");
      if (THINK_REJECTION_RE.test(errBody)) {
        supportsThinkingToggle = false;
        res = await post(false);
        return { res };
      }
      return { res, errBody };
    }
    return { res };
  };

  try {
    const basePayload: Record<string, unknown> = {
      model,
      messages: [
        { role: "system", content: instructions },
        { role: "user", content: text },
      ],
      temperature: 0.2,
      max_tokens: 900,
      stream: false,
    };

    const { res } = await sendRequest(basePayload);
    if (!res.ok) return { text: null, failure: `HTTP ${res.status}` };
    const data = (await res.json()) as {
      choices?: {
        message?: {
          content?: string | null;
          reasoning_content?: string | null;
          reasoning?: string | null;
        };
      }[];
    };
    const msg = data.choices?.[0]?.message;
    const rawContent = typeof msg?.content === "string" ? msg.content : null;
    const reasoningContent =
      typeof msg?.reasoning_content === "string"
        ? msg.reasoning_content
        : typeof msg?.reasoning === "string"
          ? msg.reasoning
          : "";
    const cleaned = rawContent !== null ? stripThinkingBlocks(rawContent) : null;
    const spentInReasoning =
      (cleaned === null || cleaned.trim().length === 0) &&
      (reasoningContent.trim().length > 0 ||
        (rawContent !== null && rawContent.toLowerCase().includes("<think>")));

    if (spentInReasoning && !signal?.aborted) {
      const recoverySystem = instructions.includes("/no_think")
        ? `${instructions}\n\nAnswer directly with no reasoning or <think> tags.`
        : `/no_think\nAnswer directly with no reasoning or <think> tags.\n\n${instructions}`;
      const recovery = await sendRequest({
        ...basePayload,
        messages: [
          { role: "system", content: recoverySystem },
          { role: "user", content: text },
        ],
        max_tokens: 1_200,
      });
      if (recovery.res.ok) {
        const recData = (await recovery.res.json()) as {
          choices?: { message?: { content?: string | null } }[];
        };
        const recContent = recData.choices?.[0]?.message?.content;
        if (typeof recContent === "string") {
          return { text: stripThinkingBlocks(recContent), failure: null };
        }
      }
    }

    return { text: cleaned, failure: null };
  } catch (error) {
    return { text: null, failure: error };
  }
}

export interface BeforeModelStepContext {
  step: number;
  kind: "prompt" | "decide";
  provider?: "openai" | "anthropic" | "gemini" | "mlx" | "local-llama";
  locality?: InferenceScope;
  host?: string | null;
  systemPrompt: string;
  messages: unknown[];
}

export function scrubJsonValueStrings(
  value: unknown,
  scrub: (text: string) => string,
  depth = 0,
): unknown {
  if (depth > 20 || value === null || value === undefined) return value;
  if (typeof value === "string") return scrub(value);
  if (Array.isArray(value)) {
    return value.map((item) => scrubJsonValueStrings(item, scrub, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubJsonValueStrings(v, scrub, depth + 1);
    }
    return out;
  }
  return value;
}

export function scrubSerializedJsonArguments(
  rawArgs: string,
  scrub: (text: string) => string,
): string {
  if (!rawArgs) return rawArgs;
  try {
    const parsed = JSON.parse(rawArgs) as unknown;
    return JSON.stringify(scrubJsonValueStrings(parsed, scrub));
  } catch {
    return scrub(rawArgs);
  }
}

export interface BeforeModelStepResult {
  systemPrompt?: string;
  /** Optional step-level directive appended to the current user/turn tail without mutating `messages[0]`. */
  userTurnTail?: string;
  scrubText?: (text: string) => string;
}

export type BeforeModelStepHook = (
  ctx: BeforeModelStepContext,
) => Promise<BeforeModelStepResult | undefined> | Promise<void> | BeforeModelStepResult | undefined;

export interface ChatSessionPromptOptions {
  functions?: ChatSessionModelFunctions;
  maxParallelFunctionCalls?: number;
  /** Optional override for the shared tool-step ceiling (defaults to `DEFAULT_MAX_TOOL_STEPS = 14`). */
  maxToolSteps?: number;
  signal?: AbortSignal;
  stopOnAbortSignal?: boolean;
  maxTokens?: number;
  temperature?: number;
  seed?: number;
  topP?: number;
  topK?: number;
  tokenBias?: unknown;
  budgets?: unknown;
  /** Optional `llama.cpp` GBNF grammar string (attached strictly when `tools.length === 0` and thinking is off). */
  grammar?: string;
  /**
   * The turn's time budget (not `budgets`, the thought-token budget): once it says wrap up, the
   * shared tool loop starts no further tool step and finishes with a tool-free wrap-up.
   */
  turnTimeBudget?: { shouldWrapUp(): boolean; wrapUpPrompt?(): string | undefined };
  beforeModelStep?: BeforeModelStepHook;
  onResponseChunk?: (chunk: { type: string; segmentType?: string; segmentEndTime?: number }) => void;
  onFunctionCallParamsChunk?: (chunk: {
    callIndex: number;
    functionName: string;
    paramsChunk: string;
    done: boolean;
  }) => void;
  onTextChunk?: (chunk: string) => void;
  /** Invoked when a tool step ends with declined/refused tool results so streaming buffers can discard unexecuted pre-tool narration. */
  onDeclinedToolStep?: () => void;
  /**
   * Invoked when an escalated cascade reply fails or returns empty after streaming chunks.
   * Returns `true` strictly when the caller discarded all buffered escalated output without
   * emitting any text to downstream UI/TTS sinks, allowing the completed primary reply to replace it.
   */
  onEscalationRollback?: () => boolean;
  /** Invoked when accepted step text is committed so verification-hold sinks preserve earlier answers. */
  onStepTextCommitted?: (text: string) => void;
  /** Optional RAM-only `libmtmd` audio clip (strictly local-only, never sent off-machine). */
  omniAudio?: OmniAudioTransportEnvelope | null;
  /** Explicit Hands-Off override blocking multimodal audio transport fail-closed. */
  handsOff?: boolean;
  /** Callback invoked with the frozen WhisperInject `AudioTaintContext` when audio input runs. */
  onAudioTaint?: (taint: AudioTaintContext) => void;
}

/** Structural chat session interface shared between `LlamaChatSession` and `OpenAiCompatibleSession`. */
export interface ChatSessionLike {
  getChatHistory(): ChatHistoryItem[];
  setChatHistory(items: ChatHistoryItem[]): void;
  prompt(text: string, options?: ChatSessionPromptOptions): Promise<string>;
  consumeDroppedExchanges?(): number;
  meter?(): { input: number; output: number; held: number; size: number; kept: number } | null;
  decide(
    options: unknown,
    extra?: {
      functions?: ChatSessionModelFunctions;
      signal?: AbortSignal;
      beforeModelStep?: BeforeModelStepHook;
    },
  ): Promise<{ claimed: { value: number } }>;
  dispose(): void;
}

function approxTokens(text: string): number {
  return Math.max(1, estimateTextTokens(text));
}

/**
 * Stateful OpenAI-compatible chat session implementing `ChatSessionLike` with SSE
 * streaming and multi-step tool-calling loops compatible with `Brain` and MCP tools.
 */
export class OpenAiCompatibleSession implements ChatSessionLike {
  private readonly config: InferenceBackendConfig;
  private readonly locality: EndpointLocality;
  private readonly fetchImpl: typeof fetch;
  /** Remote model's discovered/explicit context window in tokens (independent of local GGUF contextSize). */
  private remoteContextTokens: number | null;
  private probedRemoteContext = false;
  private readonly kvPrefixStabilizer = new SessionKvPrefixStabilizer<OpenAiToolSpec>();
  private readonly foldTracker = new ContextFoldTracker({
    preRotCeilingTokens: DEFAULT_PRE_ROT_CONTEXT_TOKENS,
  });
  /** Remembered per-session so a server rejecting `chat_template_kwargs` (400/422) never costs 2 round trips again. */
  private supportsChatTemplateKwargs = true;
  private systemPrompt: string;
  private history: ChatHistoryItem[] = [];
  private droppedExchanges = 0;
  private inputTokens = 0;
  private outputTokens = 0;

  constructor(
    config: InferenceBackendConfig,
    systemPrompt: string,
    fetchImpl: typeof fetch = fetch,
    remoteContextTokens?: number,
  ) {
    const checked = classifyInferenceEndpoint(config.baseUrl);
    if (!checked.ok) {
      throw new Error(`Invalid OpenAI-compatible server URL: ${checked.reason}`);
    }
    if (!config.model.trim()) {
      throw new Error("OpenAI-compatible backend requires a model name.");
    }
    this.config = config;
    this.locality = checked;
    this.systemPrompt = systemPrompt;
    this.fetchImpl = sameOriginRedirectsOnly(fetchImpl);
    if (typeof remoteContextTokens === "number" && Number.isFinite(remoteContextTokens) && remoteContextTokens >= 1_024) {
      this.remoteContextTokens = Math.floor(remoteContextTokens);
      this.probedRemoteContext = true;
    } else {
      this.remoteContextTokens = null;
    }
  }

  /** Lazily queries `/models` once to learn the remote server's actual context window (falls back safely to 4096). */
  private async resolveRemoteContextTokens(signal?: AbortSignal): Promise<number> {
    if (this.probedRemoteContext) {
      return this.remoteContextTokens ?? 4_096;
    }
    this.probedRemoteContext = true;
    try {
      const timeout = AbortSignal.timeout(1_500);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const res = await fetchLoopbackWithRetry(
        this.fetchImpl,
        `${this.locality.apiBaseUrl}/models`,
        {
          method: "GET",
          headers: { accept: "application/json", ...authHeaders(this.config.apiKey) },
          signal: combined,
        },
        { isLoopback: this.locality.scope === "local-loopback" },
      );
      if (res.ok) {
        const payload = (await res.json()) as {
          data?: Record<string, unknown>[];
          models?: Record<string, unknown>[];
        };
        const entries = [
          ...(Array.isArray(payload.data) ? payload.data : []),
          ...(Array.isArray(payload.models) ? payload.models : []),
        ];
        const wanted = this.config.model.trim().toLowerCase();
        // Match ONLY the configured model (never fall back to entries[0], which may be a different model).
        const match = entries.find((e) => {
          const id =
            typeof e["id"] === "string" ? e["id"] : typeof e["name"] === "string" ? e["name"] : "";
          return id.trim().toLowerCase() === wanted;
        });
        if (match) {
          const meta =
            typeof match["meta"] === "object" && match["meta"] !== null
              ? (match["meta"] as Record<string, unknown>)
              : {};
          // Use ONLY runtime context-window fields — never `n_ctx_train` (training context can be
          // 128K–262K even when the server is running with a 4K–8K active window).
          const candidates = [
            match["max_model_len"],
            match["context_length"],
            match["n_ctx"],
            match["max_context_length"],
            meta["n_ctx"],
          ];
          for (const c of candidates) {
            if (typeof c === "number" && Number.isFinite(c) && c >= 1_024) {
              this.remoteContextTokens = Math.floor(c);
              break;
            }
          }
        }
      }
    } catch {
      // Conservative 4096-token fallback when server omits or doesn't expose context metadata.
    }
    return this.remoteContextTokens ?? 4_096;
  }

  getChatHistory(): ChatHistoryItem[] {
    return [
      { type: "system", text: this.systemPrompt },
      ...this.history,
    ];
  }

  getKvPrefixMetrics(): KvPrefixMetrics {
    return this.kvPrefixStabilizer.getMetrics();
  }

  getContextFoldStats(): ContextFoldStats {
    return this.foldTracker.getStats();
  }

  setChatHistory(items: ChatHistoryItem[]): void {
    const sys = items.find((item) => item.type === "system");
    if (sys && sys.type === "system" && typeof sys.text === "string") {
      this.systemPrompt = sys.text;
    }
    this.history = items.filter((item) => item.type !== "system");
    this.droppedExchanges = 0;
    this.kvPrefixStabilizer.reset();
  }

  /** Returns and resets the number of leading user exchanges dropped by context-window pruning. */
  consumeDroppedExchanges(): number {
    const count = this.droppedExchanges;
    this.droppedExchanges = 0;
    return count;
  }

  meter(): { input: number; output: number; held: number; size: number; kept: number } {
    const heldChars =
      this.systemPrompt.length +
      this.history.reduce((sum, item) => sum + JSON.stringify(item).length, 0);
    return {
      input: this.inputTokens,
      output: this.outputTokens,
      held: approxTokens("x".repeat(heldChars)),
      size: this.remoteContextTokens ?? 32_768,
      kept: 0,
    };
  }

  /**
   * Conservative token estimate for wire messages + tool schemas (delegated to `contextFit.ts`).
   */
  private static estimateWireTokens(
    messages: readonly WireMessage[],
    tools: readonly OpenAiToolSpec[],
  ): number {
    return estimateWireTokens(messages, tools);
  }

  /**
   * Trims `wire` in place using the canonical 5-stage tool-aware context fitter in `contextFit.ts`.
   */
  private static trimWireToTokenBudget(
    wire: WireMessage[],
    tools: readonly OpenAiToolSpec[],
    maxInputTokens: number,
  ): boolean {
    const fitted = fitWireMessagesToContext(wire, tools, maxInputTokens, {
      enableContextFolding: true,
    });
    if (!fitted.trimmed) return false;
    wire.splice(0, wire.length, ...fitted.messages);
    return true;
  }

  /**
   * Prunes persisted `this.history` so future turns also stay well below the server's context window.
   */
  private pruneHistoryToTokenBudget(maxInputTokens: number): void {
    const budgetChars = Math.max(3_072, Math.floor(maxInputTokens * 3) - this.systemPrompt.length);
    const totalChars = (): number =>
      this.history.reduce((sum, item) => sum + JSON.stringify(item).length, 0);
    if (totalChars() <= budgetChars) return;

    // Pass 1: Trim large tool results & params across all prior history entries.
    for (let i = 0; i < this.history.length; i += 1) {
      const item = this.history[i];
      if (!item || item.type !== "model") continue;
      for (const part of item.response) {
        if (typeof part !== "object" || part.type !== "functionCall") continue;
        const resStr = typeof part.result === "string" ? part.result : JSON.stringify(part.result ?? "");
        if (resStr.length > 500) {
          part.result = `${resStr.slice(0, 260)}\n...[earlier tool output trimmed to fit context window]...`;
        }
        const paramStr = JSON.stringify(part.params ?? {});
        if (paramStr.length > 600) {
          part.params = { _trimmed: "earlier tool arguments omitted to fit context window" };
        }
      }
    }
    if (totalChars() <= budgetChars) return;

    // Pass 2: Drop oldest user+model turn pairs until within budget (keeping at least the latest turn).
    const countExchanges = (items: readonly ChatHistoryItem[]): number =>
      items.reduce((acc, item) => (item.type === "user" ? acc + 1 : acc), 0);
    const beforeExchanges = countExchanges(this.history);
    while (this.history.length > 2 && totalChars() > budgetChars) {
      if (this.history[0]?.type === "user" && this.history[1]?.type === "model") {
        this.history.splice(0, 2);
      } else {
        this.history.shift();
      }
    }
    const dropped = Math.max(0, beforeExchanges - countExchanges(this.history));
    if (dropped > 0) {
      this.droppedExchanges += dropped;
    }
  }

  async decide(
    checkSpec: unknown,
    extra?: {
      functions?: ChatSessionModelFunctions;
      signal?: AbortSignal;
      beforeModelStep?: BeforeModelStepHook;
    },
  ): Promise<{ claimed: { value: number } }> {
    const lastModel = [...this.history].reverse().find((item) => item.type === "model");
    const lastReply =
      lastModel && lastModel.type === "model"
        ? lastModel.response
            .filter((part): part is string => typeof part === "string")
            .join("")
            .trim()
        : "";
    if (!lastReply) return { claimed: { value: 0 } };

    const specRoot =
      typeof checkSpec === "object" && checkSpec !== null
        ? (checkSpec as Record<string, unknown>)
        : {};
    const claimedSpec =
      typeof specRoot["claimed"] === "object" && specRoot["claimed"] !== null
        ? (specRoot["claimed"] as Record<string, unknown>)
        : {};
    const instruction =
      typeof claimedSpec["instruction"] === "string"
        ? claimedSpec["instruction"]
        : "Does the assistant's most recent reply claim that an action was carried out or started?";
    const criteria =
      typeof claimedSpec["criteria"] === "object" && claimedSpec["criteria"] !== null
        ? (claimedSpec["criteria"] as Record<string, unknown>)
        : {};
    const trueRule = typeof criteria["true"] === "string" ? criteria["true"] : "Claimed an action.";
    const falseRule =
      typeof criteria["false"] === "string" ? criteria["false"] : "Only talked, asked, or declined.";

    // Size the reply excerpt dynamically to the REMOTE server's discovered/configured context
    // window (2.4K–12K chars) rather than the local GGUF context setting.
    const remoteCtx = await this.resolveRemoteContextTokens(extra?.signal);
    const maxExcerptChars = Math.max(2_400, Math.min(12_000, Math.floor(remoteCtx * 1.5)));
    const replyExcerpt =
      lastReply.length <= maxExcerptChars
        ? lastReply
        : (() => {
            const sliceLen = Math.max(600, Math.floor(maxExcerptChars / 3));
            const midStart = Math.max(sliceLen, Math.floor((lastReply.length - sliceLen) / 2));
            return `${lastReply.slice(0, sliceLen)}\n...\n${lastReply.slice(midStart, midStart + sliceLen)}\n...\n${lastReply.slice(-sliceLen)}`;
          })();

    const basePayload: Record<string, unknown> = {
      model: this.config.model.trim(),
      messages: [
        {
          role: "system",
          content:
            "/no_think\nYou are a strict binary verifier. Reply ONLY with a single JSON object " +
            '{"claimed": <number between 0.0 and 1.0>} and nothing else. ' +
            `1.0 means: ${trueRule}. 0.0 means: ${falseRule}.`,
        },
        {
          role: "user",
          content: `${instruction}\n\nAssistant's most recent reply:\n${replyExcerpt}`,
        },
      ],
      ...(openAiModelSupportsTemperature(this.config.model) ? { temperature: 0 } : {}),
      // Keep ample headroom (1024 tokens) in case a server ignores `enable_thinking: false` and emits `<think>...</think>`.
      ...(usesOpenAiMaxCompletionTokens(this.config.model)
        ? { max_completion_tokens: 1_024 }
        : { max_tokens: 1_024 }),
      stream: false,
    };

    if (extra?.beforeModelStep) {
      const decideMessages = basePayload["messages"] as { role: string; content: string }[];
      const hookRes = await extra.beforeModelStep({
        step: 0,
        kind: "decide",
        provider: "openai",
        locality: this.locality.scope,
        host: this.locality.host,
        systemPrompt: decideMessages[0]?.content ?? "",
        messages: decideMessages,
      });
      if (hookRes?.systemPrompt !== undefined && decideMessages[0]) {
        decideMessages[0].content = hookRes.systemPrompt;
      }
      if (hookRes?.scrubText) {
        for (const msg of decideMessages) {
          msg.content = hookRes.scrubText(msg.content);
        }
      }
    }

    const decideThinkingKwargs = buildThinkingChatTemplateKwargs({
      modelHint: this.config.model,
      enableThinking: false,
    });
    const sendDecide = (withThinkingToggle: boolean): Promise<Response> =>
      fetchLoopbackWithRetry(
        this.fetchImpl,
        `${this.locality.apiBaseUrl}/chat/completions`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            ...authHeaders(this.config.apiKey),
          },
          body: JSON.stringify(
            withThinkingToggle
              ? { ...basePayload, chat_template_kwargs: decideThinkingKwargs }
              : basePayload,
          ),
          signal: extra?.signal,
        },
        { isLoopback: this.locality.scope === "local-loopback" },
      );

    // Try `chat_template_kwargs: { enable_thinking: false }` for all servers (including remote
    // thinking models). Only permanently disable it for the session when an HTTP 400/422 error
    // body actually names the field or an unknown/extra property rejection, so transient/unrelated
    // 400s (e.g. context overflow) never turn off thinking suppression permanently.
    const tryDisableThinking = this.supportsChatTemplateKwargs;
    let res = await sendDecide(tryDisableThinking);
    if (tryDisableThinking && (res.status === 400 || res.status === 422)) {
      const errBody = await res.text().catch(() => "");
      const rejectsThinkingField = THINK_REJECTION_RE.test(errBody);
      if (rejectsThinkingField) {
        this.supportsChatTemplateKwargs = false;
        res = await sendDecide(false);
      } else {
        throw new Error(
          `OpenAI-compatible claim-check returned HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 180)}` : ""}`,
        );
      }
    }
    if (!res.ok) {
      throw new Error(`OpenAI-compatible claim-check returned HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      choices?: { message?: { content?: string | null } }[];
    };
    const raw = (data.choices?.[0]?.message?.content ?? "").trim();
    const score = parseClaimDecisionScore(raw);
    if (score === null) {
      throw new Error(`Could not parse claim-check decision from response: "${raw.slice(0, 80)}"`);
    }
    return { claimed: { value: score } };
  }

  dispose(): void {
    // Stateless HTTP client; nothing to free.
  }

  async prompt(text: string, options: ChatSessionPromptOptions = {}): Promise<string> {
    if (options.omniAudio && this.locality.leavesMachine) {
      throw new Error(
        "Refused omniAudio input on off-machine OpenAI-compatible session (WhisperInject local-only policy).",
      );
    }
    const userItem: ChatHistoryItem = { type: "user", text };
    const knownToolNames = new Set<string>(Object.keys(options.functions ?? {}));
    for (const item of this.history) {
      if (item.type !== "model") continue;
      for (const part of item.response) {
        if (typeof part === "object" && part.type === "functionCall") {
          knownToolNames.add(part.name);
        }
      }
    }
    const nameMap = buildOpenAiToolNameMap(knownToolNames);
    const wire = historyToWireMessages(this.systemPrompt, [...this.history, userItem], nameMap);
    const tools = convertFunctionsToOpenAiTools(options.functions, nameMap);
    const modelResponseParts: ChatModelResponse["response"] = [];
    let completedNormally = false;
    let skipHistoryOnFoldFallback = false;
    let promptError: unknown = null;
    let currentStepStreamedText = "";
    const wrappedOnTextChunk = (delta: string): void => {
      if (delta) currentStepStreamedText += delta;
      options.onTextChunk?.(delta);
    };

    try {
      const loopResult = await runSharedToolLoop({
        functions: options.functions,
        maxToolSteps: options.maxToolSteps,
        maxParallelFunctionCalls: options.maxParallelFunctionCalls,
        maxTokens: options.maxTokens,
        signal: options.signal,
        ...(options.turnTimeBudget
          ? {
              shouldWrapUp: () => options.turnTimeBudget?.shouldWrapUp() === true,
              ...(options.turnTimeBudget.wrapUpPrompt
                ? { wrapUpPrompt: () => options.turnTimeBudget?.wrapUpPrompt?.() }
                : {}),
            }
          : {}),
        onTextChunk: wrappedOnTextChunk,
        ...(options.onDeclinedToolStep
          ? {
              onDeclinedToolStep: () => {
                currentStepStreamedText = "";
                options.onDeclinedToolStep?.();
              },
            }
          : {}),
        onStepTextCommitted: (committedText) => {
          currentStepStreamedText = "";
          options.onStepTextCommitted?.(committedText);
        },
        modelResponseParts,
        resolveToolName: (wireName) => nameMap.wireToReal.get(wireName) ?? wireName,
        executeStep: async (req) => {
          const stepMessages = req.foldedBranchEchoRecovery
            ? buildFoldedEchoRecoveryMessages(wire)
            : req.disableThinkingForRecovery
              ? buildNoThinkRecoveryMessages(wire)
              : wire;
          if (options.beforeModelStep) {
            const currentSystem =
              stepMessages[0]?.role === "system"
                ? (stepMessages[0].content ?? "")
                : this.systemPrompt;
            const hookRes = await options.beforeModelStep({
              step: req.step,
              kind: "prompt",
              provider: "openai",
              locality: this.locality.scope,
              host: this.locality.host,
              systemPrompt: currentSystem,
              messages: stepMessages,
            });
            if (hookRes?.systemPrompt !== undefined) {
              if (stepMessages[0]?.role === "system") {
                stepMessages[0].content = hookRes.systemPrompt;
              } else if (hookRes.systemPrompt.trim()) {
                stepMessages.unshift({ role: "system", content: hookRes.systemPrompt });
              }
            }
            if (hookRes?.scrubText) {
              for (const msg of stepMessages) {
                if (typeof msg.content === "string") {
                  msg.content = hookRes.scrubText(msg.content);
                }
                if (typeof msg.reasoning_content === "string") {
                  msg.reasoning_content = hookRes.scrubText(msg.reasoning_content);
                }
                if (Array.isArray(msg.tool_calls)) {
                  for (const tc of msg.tool_calls) {
                    if (typeof tc.function?.arguments === "string") {
                      tc.function.arguments = scrubSerializedJsonArguments(
                        tc.function.arguments,
                        hookRes.scrubText,
                      );
                    }
                  }
                }
              }
            }
          }
          const stepOptions: ChatSessionPromptOptions =
            req.maxTokens !== undefined
              ? { ...options, maxTokens: req.maxTokens, onTextChunk: wrappedOnTextChunk }
              : { ...options, onTextChunk: wrappedOnTextChunk };
          const rawActiveTools = req.allowTools ? tools : [];
          const stabilized = this.kvPrefixStabilizer.stabilize({
            messages: stepMessages,
            tools: rawActiveTools,
            allowTools: req.allowTools,
          });
          const activeTools = stabilized.tools;
          const requestedMaxTokens = stepOptions.maxTokens ?? 4096;

          let attemptMessages: WireMessage[] = stabilized.messages;
          // Proactive pre-send context guard when server context limit is known: fold/trim stale
          // tool outputs / oldest turns before sending so long sessions never brick on HTTP 400.
          if (this.remoteContextTokens !== null) {
            const reserveOut = Math.min(requestedMaxTokens, Math.floor(this.remoteContextTokens * 0.35));
            const targetInput = Math.max(1_024, Math.floor(this.remoteContextTokens * 0.9) - reserveOut);
            if (OpenAiCompatibleSession.trimWireToTokenBudget(attemptMessages, activeTools, targetInput)) {
              if (stepMessages === wire) {
                this.pruneHistoryToTokenBudget(targetInput);
              }
            }
          }

          let contextRetries = 0;
          let parseRetries = 0;
          for (;;) {
            const effectiveMaxTokens =
              this.remoteContextTokens !== null
                ? Math.max(
                    512,
                    Math.min(
                      parseRetries > 0 ? Math.max(requestedMaxTokens, 4096) : requestedMaxTokens,
                      Math.floor(
                        Math.max(
                          512,
                          this.remoteContextTokens -
                            OpenAiCompatibleSession.estimateWireTokens(attemptMessages, activeTools) -
                            256,
                        ),
                      ),
                    ),
                  )
                : parseRetries > 0
                  ? Math.max(requestedMaxTokens, 4096)
                  : requestedMaxTokens;
            try {
              return await this.streamOneStep(
                attemptMessages,
                activeTools,
                { ...stepOptions, maxTokens: effectiveMaxTokens },
                nameMap,
              );
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (options.signal?.aborted) throw err;

              // Recover from HTTP 400 context-window overflow (`exceed_context_size_error`, etc.):
              // learn the exact server context limit, aggressively trim wire + history, and retry.
              if (isWireContextOverflowError(err) && contextRetries < 3) {
                contextRetries += 1;
                const parsedLimit = parseReportedContextLimit(err);
                if (parsedLimit !== null) {
                  this.remoteContextTokens = parsedLimit;
                  this.probedRemoteContext = true;
                }
                const knownCtx = this.remoteContextTokens ?? 16_384;
                const shrinkRatio = Math.max(0.32, 0.7 - contextRetries * 0.14);
                const targetInput = Math.max(
                  1_024,
                  Math.floor(knownCtx * shrinkRatio) - Math.min(requestedMaxTokens, Math.floor(knownCtx * 0.25)),
                );
                OpenAiCompatibleSession.trimWireToTokenBudget(wire, activeTools, targetInput);
                if (attemptMessages !== wire) {
                  OpenAiCompatibleSession.trimWireToTokenBudget(attemptMessages, activeTools, targetInput);
                }
                this.pruneHistoryToTokenBudget(targetInput);
                continue;
              }

              // Recover from llama-server HTTP 500 malformed/truncated tool-call JSON parse errors.
              const isToolParseHttp500 =
                /returned HTTP 500/i.test(msg) &&
                /failed to parse tool call|json\.exception\.parse_error/i.test(msg);
              if (isToolParseHttp500 && parseRetries < 2) {
                parseRetries += 1;
                attemptMessages = appendUserMessageMergingAdjacent(
                  stepMessages,
                  "Your previous tool call failed JSON parsing (likely truncated or invalid escaping). Split large files into smaller sequential writes or emit a compact valid tool call, or reply in plain text.",
                );
                continue;
              }

              throw err;
            }
          }
        },
        appendToolTurn: (stepResult, executions) => {
          wire.push({
            role: "assistant",
            content: stepResult.text || null,
            ...(stepResult.reasoning ? { reasoning_content: stepResult.reasoning } : {}),
            tool_calls: stepResult.toolCalls.map((call) => ({
              id: call.id,
              type: "function",
              function: { name: call.wireName, arguments: call.argumentsJson ?? "{}" },
            })),
          });
          for (const exec of executions) {
            wire.push({
              role: "tool",
              tool_call_id: exec.call.id,
              content: exec.resultText,
            });
          }
        },
        appendWrapUpPrompt: (wrapUpPrompt) => {
          const last = wire.at(-1);
          if (last && last.role === "user") {
            last.content = last.content ? `${last.content}\n\n${wrapUpPrompt}` : wrapUpPrompt;
          } else {
            wire.push({ role: "user", content: wrapUpPrompt });
          }
        },
        appendAssistantMessage: (assistantText) => {
          wire.push({ role: "assistant", content: assistantText });
        },
        contextFolding: {
          tracker: this.foldTracker,
          preRotCeilingTokens: DEFAULT_PRE_ROT_CONTEXT_TOKENS,
          ...(this.remoteContextTokens !== null
            ? { contextLimitTokens: this.remoteContextTokens }
            : {}),
          estimateActiveTokens: () => estimateWireTokens(wire, tools),
          foldWireContext: () => {
            const folded = foldWireSubTrajectories(wire, {
              preRotCeilingTokens: DEFAULT_PRE_ROT_CONTEXT_TOKENS,
              ...(this.remoteContextTokens !== null
                ? { maxInputTokens: this.remoteContextTokens }
                : {}),
              tools,
            });
            if (folded.folded) {
              wire.splice(0, wire.length, ...folded.messages);
              this.foldTracker.recordExternalFold(folded);
            }
            return {
              folded: folded.folded,
              tokensSaved: folded.tokensSaved,
              branchesFolded: folded.branchesFolded,
            };
          },
        },
      });
      completedNormally = true;
      skipHistoryOnFoldFallback =
        loopResult.foldedEchoFallbackUsed === true && modelResponseParts.length === 0;
      return loopResult.text;
    } catch (err) {
      promptError = err;
      throw err;
    } finally {
      // Preserve executed tool calls, streamed partial text, and the user's question on mid-stream
      // provider errors or aborts, while never polluting history on an echoed `<folded_branch>` turn.
      if (!completedNormally && !skipHistoryOnFoldFallback && currentStepStreamedText.trim().length > 0) {
        const lastPart = modelResponseParts.at(-1);
        if (lastPart !== currentStepStreamedText) {
          modelResponseParts.push(currentStepStreamedText);
        }
      }
      const preserveFailedExchange = promptError !== null && !options.signal?.aborted;
      if (
        (completedNormally && !skipHistoryOnFoldFallback) ||
        modelResponseParts.length > 0 ||
        preserveFailedExchange
      ) {
        this.history.push(userItem, { type: "model", response: modelResponseParts });
      }
    }
  }

  private async streamOneStep(
    messages: readonly WireMessage[],
    tools: readonly OpenAiToolSpec[],
    options: ChatSessionPromptOptions,
    nameMap: OpenAiToolNameMap,
  ): Promise<SharedModelStepResult> {
    const modelId = this.config.model.trim();
    const useMaxCompletion = usesOpenAiMaxCompletionTokens(modelId);
    const bodyPayload: Record<string, unknown> = {
      model: modelId,
      messages,
      ...(openAiModelSupportsTemperature(modelId) ? { temperature: options.temperature ?? 0.7 } : {}),
      ...(useMaxCompletion
        ? { max_completion_tokens: options.maxTokens ?? 4096 }
        : { max_tokens: options.maxTokens ?? 4096 }),
      stream: true,
    };
    if (options.topP !== undefined) bodyPayload["top_p"] = options.topP;
    if (options.seed !== undefined) bodyPayload["seed"] = options.seed;
    if (tools.length > 0) {
      bodyPayload["tools"] = tools;
      if (options.maxParallelFunctionCalls === 1) {
        bodyPayload["parallel_tool_calls"] = false;
      }
    }

    const stepAbortController = new AbortController();
    const onParentAbort = (): void => stepAbortController.abort(options.signal?.reason);
    if (options.signal?.aborted) {
      stepAbortController.abort(options.signal.reason);
    } else if (options.signal) {
      options.signal.addEventListener("abort", onParentAbort, { once: true });
    }
    const cleanupStepSignal = (): void => {
      options.signal?.removeEventListener("abort", onParentAbort);
    };

    const stepThinkingKwargs = buildThinkingChatTemplateKwargs({
      modelHint: this.config.model,
      enableThinking: false,
    });
    const sendStep = (withThinkingToggle: boolean, overrideBody: Record<string, unknown> = bodyPayload): Promise<Response> => {
      const encodedBody = JSON.stringify(
        withThinkingToggle
          ? { ...overrideBody, chat_template_kwargs: stepThinkingKwargs }
          : overrideBody,
      );
      this.inputTokens += approxTokens(encodedBody);
      return fetchLoopbackWithRetry(
        this.fetchImpl,
        `${this.locality.apiBaseUrl}/chat/completions`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream",
            ...authHeaders(this.config.apiKey),
          },
          body: encodedBody,
          signal: stepAbortController.signal,
        },
        { isLoopback: this.locality.scope === "local-loopback" },
      );
    };

    // Invariants §3: disable thinking tokens by default on thinking-capable OpenAI-compatible
    // servers, with graceful HTTP 400/422 retry fallback when strict third-party APIs reject
    // `chat_template_kwargs` or require `max_completion_tokens`.
    let res: Response;
    try {
      const tryDisableThinking = this.supportsChatTemplateKwargs;
      let activeBody = bodyPayload;
      let useToggle = tryDisableThinking;
      res = await sendStep(useToggle, activeBody);
      if (useToggle && (res.status === 400 || res.status === 422)) {
        const errBody = await res.text().catch(() => "");
        if (THINK_REJECTION_RE.test(errBody)) {
          this.supportsChatTemplateKwargs = false;
          useToggle = false;
          res = await sendStep(false, activeBody);
        } else if (
          activeBody["max_tokens"] !== undefined &&
          /max_completion_tokens/i.test(errBody)
        ) {
          activeBody = { ...activeBody, max_completion_tokens: activeBody["max_tokens"] };
          delete activeBody["max_tokens"];
          res = await sendStep(useToggle, activeBody);
        } else {
          throw new Error(
            `OpenAI-compatible server (${this.locality.host}) returned HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 180)}` : ""}`,
          );
        }
      }
      if (
        res.status === 400 &&
        activeBody["max_tokens"] !== undefined
      ) {
        const errBody = await res.text().catch(() => "");
        if (/max_completion_tokens/i.test(errBody)) {
          activeBody = { ...activeBody, max_completion_tokens: activeBody["max_tokens"] };
          delete activeBody["max_tokens"];
          res = await sendStep(useToggle, activeBody);
        } else {
          throw new Error(
            `OpenAI-compatible server (${this.locality.host}) returned HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 180)}` : ""}`,
          );
        }
      }

      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(
          `OpenAI-compatible server (${this.locality.host}) returned HTTP ${res.status}${detail ? `: ${detail.slice(0, 180)}` : ""}`,
        );
      }
    } catch (err) {
      cleanupStepSignal();
      throw err;
    }

    const contentType = res.headers.get("content-type") ?? "";
    if (!res.body || contentType.includes("application/json")) {
      try {
        const data = (await res.json()) as {
          error?: unknown;
          choices?: {
            finish_reason?: string | null;
            message?: {
              content?: string | null;
              reasoning_content?: string | null;
              reasoning?: string | null;
              tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[];
            };
          }[];
        };
        if (data.error !== undefined && data.error !== null) {
          throw new Error(
            `OpenAI-compatible server (${this.locality.host}) error: ${formatProviderStreamError(data.error)}`,
          );
        }
        const msg = data.choices?.[0]?.message;
        const finishReason =
          typeof data.choices?.[0]?.finish_reason === "string"
            ? data.choices[0].finish_reason
            : null;
        const rawContent = typeof msg?.content === "string" ? msg.content : "";
        const reasoningContent =
          typeof msg?.reasoning_content === "string"
            ? msg.reasoning_content
            : typeof msg?.reasoning === "string"
              ? msg.reasoning
              : "";
        const unthinkText = stripThinkingBlocks(rawContent);
        const hadFoldedBranchEcho =
          containsFoldedBranchMarkup(unthinkText) || isFoldedBranchEcho(unthinkText);
        const text = hadFoldedBranchEcho ? stripFoldedBranchMarkup(unthinkText) : unthinkText;
        const calls = Array.isArray(msg?.tool_calls)
          ? msg.tool_calls
              .filter((c) => typeof c.function?.name === "string" && c.function.name.length > 0)
              .map((c, idx) => ({
                id: c.id || `call_${idx}`,
                wireName: c.function?.name ?? "",
                argumentsJson: c.function?.arguments ?? "{}",
              }))
          : [];
        if (text) {
          this.outputTokens += approxTokens(text);
          options.onTextChunk?.(text);
        }
        return {
          text,
          reasoning: reasoningContent,
          hadThinking:
            reasoningContent.trim().length > 0 || rawContent.toLowerCase().includes("<think>"),
          ...(hadFoldedBranchEcho ? { hadFoldedBranchEcho: true } : {}),
          toolCalls: calls,
          textAlreadyStreamed: true,
          finishReason,
          truncatedByLength: finishReason === "length",
        };
      } finally {
        cleanupStepSignal();
      }
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    const thinkStripper = new StreamingThinkStripper();
    const foldStripper = new StreamingFoldBranchStripper();
    const stepParamGuard = new StreamingJsonParamGuard();
    let trippedGuardError: StreamingToolParamGuardError | null = null;
    let buffer = "";
    let fullText = "";
    let reasoningText = "";
    let inReasoningSegment = false;
    let currentEventType = "";
    let finishReason: string | null = null;
    let streamError: Error | null = null;
    const toolAcc = new Map<number, { id: string; name: string; args: string }>();
    const forwardedParamCalls = new Map<number, string>();

    const handleLine = (line: string): void => {
      if (trippedGuardError || streamError) return;
      const trimmed = line.trim();
      if (!trimmed) {
        currentEventType = "";
        return;
      }
      if (trimmed.startsWith("event:")) {
        currentEventType = trimmed.slice(6).trim().toLowerCase();
        return;
      }
      if (!trimmed.startsWith("data:")) return;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") return;
      let chunk: Record<string, unknown>;
      try {
        chunk = JSON.parse(payload) as Record<string, unknown>;
      } catch {
        return;
      }
      if (
        currentEventType === "error" ||
        (chunk["error"] !== undefined && chunk["error"] !== null)
      ) {
        streamError = new Error(
          `OpenAI-compatible server (${this.locality.host}) stream error: ${formatProviderStreamError(chunk["error"] ?? chunk)}`,
        );
        return;
      }
      const choices = Array.isArray(chunk["choices"]) ? chunk["choices"] : [];
      const first = choices[0] as Record<string, unknown> | undefined;
      if (!first) return;
      if (typeof first["finish_reason"] === "string" && first["finish_reason"].length > 0) {
        finishReason = first["finish_reason"];
      }
      const delta = first["delta"] as Record<string, unknown> | undefined;
      if (!delta) return;

      const reasoningDelta =
        typeof delta["reasoning_content"] === "string"
          ? delta["reasoning_content"]
          : typeof delta["reasoning"] === "string"
            ? delta["reasoning"]
            : "";
      if (reasoningDelta.length > 0) {
        reasoningText += reasoningDelta;
        inReasoningSegment = true;
        this.outputTokens += approxTokens(reasoningDelta);
        options.onResponseChunk?.({ type: "segment", segmentType: "thought" });
      }

      if (typeof delta["content"] === "string" && delta["content"].length > 0) {
        if (inReasoningSegment) {
          inReasoningSegment = false;
          options.onResponseChunk?.({
            type: "segment",
            segmentType: "thought",
            segmentEndTime: Date.now(),
          });
        }
        const unthink = thinkStripper.push(delta["content"]);
        const visible = unthink.length > 0 ? foldStripper.push(unthink) : "";
        if (visible.length > 0) {
          fullText += visible;
          this.outputTokens += approxTokens(visible);
          options.onTextChunk?.(visible);
        }
      }

      const deltaTools = Array.isArray(delta["tool_calls"]) ? delta["tool_calls"] : [];
      for (const item of deltaTools) {
        if (trippedGuardError) break;
        const entry = item as {
          index?: number;
          id?: string;
          function?: { name?: string; arguments?: string };
        };
        const idx = typeof entry.index === "number" ? entry.index : 0;
        const acc = toolAcc.get(idx) ?? {
          id: entry.id ?? `call_${idx}`,
          name: "",
          args: "",
        };
        if (entry.id) acc.id = entry.id;
        if (entry.function?.name) acc.name += entry.function.name;
        if (entry.function?.arguments) {
          acc.args += entry.function.arguments;
          toolAcc.set(idx, acc);
          const realName = nameMap.wireToReal.get(acc.name) ?? acc.name;
          const guardCheck = stepParamGuard.pushChunk({
            callIndex: idx,
            functionName: realName || "tool",
            paramsChunk: entry.function.arguments,
            done: false,
          });
          if (!guardCheck.ok) {
            trippedGuardError = new StreamingToolParamGuardError(guardCheck.reason, {
              functionName: realName || "tool",
              wireName: acc.name || realName || "tool",
              kind: guardCheck.kind,
              maxBytes: stepParamGuard.maxParamBytes,
            });
            stepAbortController.abort(trippedGuardError);
            break;
          }
          forwardedParamCalls.set(idx, realName);
          options.onFunctionCallParamsChunk?.({
            callIndex: idx,
            functionName: realName,
            paramsChunk: entry.function.arguments,
            done: false,
          });
        } else {
          toolAcc.set(idx, acc);
        }
      }
    };

    try {
      while (true) {
        if (trippedGuardError || streamError) break;
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newlineIdx = buffer.indexOf("\n");
        while (newlineIdx !== -1 && !trippedGuardError && !streamError) {
          handleLine(buffer.slice(0, newlineIdx));
          buffer = buffer.slice(newlineIdx + 1);
          newlineIdx = buffer.indexOf("\n");
        }
        if (trippedGuardError || streamError) break;
      }
      if (!trippedGuardError && !streamError && buffer.trim()) handleLine(buffer);
      if (streamError) throw streamError;
      if (inReasoningSegment) {
        inReasoningSegment = false;
        options.onResponseChunk?.({
          type: "segment",
          segmentType: "thought",
          segmentEndTime: Date.now(),
        });
      }
    } catch (readErr) {
      if (trippedGuardError && !options.signal?.aborted) {
        throw trippedGuardError;
      }
      throw readErr;
    } finally {
      if (trippedGuardError || streamError) {
        await reader.cancel().catch(() => undefined);
      }
      // Always close every forwarded tool-param stream (`done: true`) — including on guard trip
      // or read error — so outer turn-scoped `StreamingJsonParamGuard`s (e.g. in `Brain`) reset
      // cleanly before the next recovered tool step on `callIndex: 0`.
      for (const [idx, fnName] of forwardedParamCalls.entries()) {
        options.onFunctionCallParamsChunk?.({
          callIndex: idx,
          functionName: fnName,
          paramsChunk: "",
          done: true,
        });
      }
      reader.releaseLock();
      cleanupStepSignal();
    }

    if (trippedGuardError && !options.signal?.aborted) {
      throw trippedGuardError;
    }

    const thinkTail = thinkStripper.flush();
    const foldTail =
      (thinkTail.length > 0 ? foldStripper.push(thinkTail) : "") + foldStripper.flush();
    if (foldTail.length > 0) {
      fullText += foldTail;
      this.outputTokens += approxTokens(foldTail);
      options.onTextChunk?.(foldTail);
    }

    const toolCalls = [...toolAcc.entries()]
      .sort(([a], [b]) => a - b)
      .filter(([, entry]) => entry.name.length > 0)
      .map(([, entry]) => ({
        id: entry.id,
        wireName: entry.name,
        argumentsJson: entry.args || "{}",
      }));

    return {
      text: fullText,
      reasoning: reasoningText,
      hadThinking: reasoningText.trim().length > 0 || thinkStripper.hadThinkBlocks,
      ...(foldStripper.hadFoldedBranch ? { hadFoldedBranchEcho: true } : {}),
      toolCalls,
      textAlreadyStreamed: true,
      finishReason,
      truncatedByLength: finishReason === "length",
    };
  }
}

/**
 * True for OpenAI reasoning / GPT-5 series models that require `max_completion_tokens`
 * instead of `max_tokens` (handles optional provider prefixes like `openai/o3` or `openrouter/openai/o3`).
 */
export function usesOpenAiMaxCompletionTokens(modelId: string): boolean {
  const bare = modelId.trim().replace(/^.+\//, "");
  return /^(?:o1|o3|o4)(?:$|[-.])|^gpt-5(?:$|[-.])/i.test(bare);
}

/**
 * False for OpenAI `o1`/`o3`/`o4` reasoning models that reject custom `temperature` values
 * (handles optional provider prefixes like `openai/o3` or `openrouter/openai/o3`).
 */
export function openAiModelSupportsTemperature(modelId: string): boolean {
  const bare = modelId.trim().replace(/^.+\//, "");
  return !/^(?:o1|o3|o4)(?:$|[-.])/i.test(bare);
}

function formatProviderStreamError(err: unknown): string {
  if (typeof err === "string") return err.slice(0, 200);
  if (err && typeof err === "object") {
    const rec = err as { message?: unknown; type?: unknown; code?: unknown };
    if (typeof rec.message === "string" && rec.message.trim()) {
      return rec.message.slice(0, 200);
    }
  }
  try {
    return JSON.stringify(err).slice(0, 200);
  } catch {
    return String(err).slice(0, 200);
  }
}

/** Parses `{"claimed": 0..1}` or `{"claimed": true|false}` from an OpenAI-compatible claim-check reply. */
export function parseClaimDecisionScore(raw: string): number | null {
  // Strip thinking blocks (e.g. Qwen3/DeepSeek `<think>...</think>`) before inspecting the verdict.
  const withoutThinking = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, " ")
    .replace(/<think>[\s\S]*$/i, " ")
    .trim();
  const cleaned = withoutThinking
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  if (!cleaned) return null;

  const candidates: string[] = [cleaned];
  const braceMatches = cleaned.match(/\{[^{}]*\}/g);
  if (braceMatches) {
    // Prefer the last JSON object in case thinking/prose appeared before the final verdict.
    for (let i = braceMatches.length - 1; i >= 0; i -= 1) {
      const m = braceMatches[i];
      if (m) candidates.push(m);
    }
  }
  const outerBrace = /\{[\s\S]*\}/.exec(cleaned);
  if (outerBrace) candidates.push(outerBrace[0]);

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const val = (parsed as Record<string, unknown>)["claimed"];
        if (typeof val === "boolean") return val ? 1 : 0;
        if (typeof val === "number" && Number.isFinite(val)) {
          return Math.max(0, Math.min(1, val));
        }
        if (typeof val === "string") {
          const trimmedVal = val.trim();
          const num = Number(trimmedVal);
          if (trimmedVal !== "" && Number.isFinite(num)) return Math.max(0, Math.min(1, num));
          if (/^(?:true|yes)$/i.test(trimmedVal)) return 1;
          if (/^(?:false|no)$/i.test(trimmedVal)) return 0;
        }
      }
    } catch {
      // Try next fallback below.
    }
  }

  if (/^(?:true|yes)\b/i.test(cleaned)) return 1;
  if (/^(?:false|no)\b/i.test(cleaned)) return 0;
  return null;
}
