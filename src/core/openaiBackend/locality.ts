import type { InferenceProvider } from "../../shared/openaiPresets.ts";
import type {
  EndpointCheckResult,
  InferenceBackendConfig,
  InferenceScope,
} from "./types.ts";

export function normalizeMappedIpv4(host: string): string {
  if (!host.startsWith("::ffff:")) return host;
  const rest = host.slice("::ffff:".length);
  const hexPair = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(rest);
  if (!hexPair) return rest;
  const hi = Number.parseInt(hexPair[1] ?? "0", 16);
  const lo = Number.parseInt(hexPair[2] ?? "0", 16);
  return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
}

export function isLoopbackHost(host: string): boolean {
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

export const LOOPBACK_RETRY_DELAYS_MS = [25, 75] as const;
export const TRANSIENT_LOOPBACK_SOCKET_CODES = new Set([
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "ECONNRESET",
  "EPIPE",
  "ERR_SOCKET_CLOSED",
  "ECONNABORTED",
]);
export const NON_RETRYABLE_FETCH_CODES = new Set([
  "ERR_INVALID_URL",
  "ERR_INVALID_ARG_TYPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
]);
export const TRANSIENT_LOOPBACK_MSG_RE =
  /other side closed|socket hang up|ECONNRESET|EPIPE|premature close|UND_ERR_SOCKET/i;

export function isLoopbackUrlString(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
    return isLoopbackHost(host);
  } catch {
    return false;
  }
}

export function withConnectionCloseHeader(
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

export async function waitLoopbackRetryDelay(ms: number, signal?: AbortSignal | null): Promise<void> {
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

export const DEFAULT_PROVIDER_URLS: Readonly<Record<"openai" | "anthropic" | "gemini" | "mlx", string>> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  gemini: "https://generativelanguage.googleapis.com",
  mlx: "http://127.0.0.1:8080",
};

export function offMachineConsentKey(loc: {
  provider: string;
  scope: string;
  host?: string | null;
}): string {
  return `${loc.provider}:${loc.scope}:${loc.host ?? ""}`;
}
