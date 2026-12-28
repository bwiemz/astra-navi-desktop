import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, Server as HttpServer, ServerResponse } from "node:http";
import type { Server as HttpsServer } from "node:https";
import { isIP } from "node:net";
import type { MemoryKind } from "./memory.ts";
import { isPrivateLanHost, parseIpv6Groups } from "./workerMesh.ts";

export type ListenerKind = "localApi" | "mcpServer" | "a2a" | "wyoming" | "sync";

export type LocalApiScope =
  | "read:health"
  | "read:events"
  | "read:memory"
  | "read:tasks"
  | "read:workflows"
  | "read:mcp"
  | "read:a2a";

export const ALL_LOCAL_API_SCOPES: readonly LocalApiScope[] = [
  "read:health",
  "read:events",
  "read:memory",
  "read:tasks",
  "read:workflows",
  "read:mcp",
  "read:a2a",
] as const;

/**
 * The daemon's standard input is not an MCP client (it is a terminal, a pipe from the
 * service manager, or nothing), and serving MCP over it would read stdin until it closes,
 * which is never for a daemon. So the daemon serves MCP only over loopback HTTP.
 */
export const MCP_STDIO_IN_DAEMON_ERROR =
  'The MCP server cannot use the "stdio" transport inside the daemon: the daemon\'s standard input is not an MCP client. Switch listeners.mcpServer.transport to "http" (loopback, bearer token).';

export type McpServerScope = "read:memory" | "read:episodes" | "read:coach" | "read:events";

export const ALL_MCP_SERVER_SCOPES: readonly McpServerScope[] = [
  "read:memory",
  "read:episodes",
  "read:coach",
  "read:events",
] as const;

export type MemoryVisibility = "public" | "shared" | "private";
export type MemorySensitivity = "normal" | "sensitive";

export interface MemoryAccessScope {
  /** Allowed memory namespaces. Default `[""]` (default un-namespaced vault only). Use `["*"]` only when explicitly granted. */
  namespaces?: readonly string[];
  /** Allowed visibility tiers. Default `["public", "shared"]` (blocks `"private"` unless explicitly granted). */
  visibilities?: readonly MemoryVisibility[];
  /** Allowed memory kinds. When omitted, all active kinds allowed by visibility/namespace are permitted. */
  kinds?: readonly MemoryKind[];
  /** Whether episodic graph results may be returned on search. Defaults to `true` only when namespaces include `""` or `"*"` and visibilities include `"shared"`; defaults to `false` for scoped tokens. */
  allowEpisodes?: boolean;
}

export interface NormalizedMemoryAccessScope {
  readonly namespaces: readonly string[];
  readonly allowAllNamespaces: boolean;
  readonly visibilities: readonly MemoryVisibility[];
  readonly kinds: readonly MemoryKind[] | null;
  readonly allowEpisodes: boolean;
}

export interface ListenerTokenInput {
  id?: string;
  label?: string;
  token: string;
  scopes?: readonly string[];
  memoryScope?: MemoryAccessScope;
  principal?: string;
  taskId?: string;
}

export interface VerifiedListenerToken {
  readonly id: string;
  readonly label: string;
  readonly principal: string;
  readonly taskId?: string;
  readonly scopes: readonly string[];
  readonly memoryScope: NormalizedMemoryAccessScope;
}

export interface ListenerTokenSummary {
  readonly id: string;
  readonly label: string;
  readonly scopes: readonly string[];
  readonly namespaces: readonly string[];
  readonly visibilities: readonly MemoryVisibility[];
  readonly kinds: readonly MemoryKind[] | null;
  readonly allowEpisodes: boolean;
}

export type BindHostValidationResult =
  | { ok: true; host: string; scope: "loopback" | "lan" | "public" }
  | { ok: false; reason: string };

export type HttpHeaderValidationResult =
  | { ok: true; value: string | null }
  | { ok: false; status: 403; reason: string };

export interface HttpHostValidationOptions {
  mode: "loopback" | "lan";
  expectedPort?: number;
  allowedHosts?: readonly string[];
  allowMissingPort?: boolean;
}

export interface HttpOriginValidationOptions {
  expectedPort?: number;
  allowedOrigins?: readonly string[];
  boundHost?: string;
}

export interface PerClientRateLimiterOptions {
  limit: number;
  windowMs?: number;
  maxKeys?: number;
  now?: () => number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
  resetAtMs: number;
}

export interface SseClientRegistryOptions {
  maxClients?: number;
  maxPerClient?: number;
  heartbeatMs?: number;
  maxUnsentBytes?: number;
}

export interface SseClientEntry<TIdentity = unknown> {
  readonly id: string;
  readonly clientKey: string;
  readonly res: ServerResponse;
  readonly identity: TIdentity;
  readonly heartbeatTimer: NodeJS.Timeout;
}

export interface HardenedHttpTimeoutOptions {
  headersTimeoutMs?: number;
  requestTimeoutMs?: number;
  keepAliveTimeoutMs?: number;
  maxHeadersCount?: number;
  maxConnections?: number;
  connectionsCheckingIntervalMs?: number;
}

export interface HardenedHttpServerOptions {
  connectionsCheckingInterval: number;
  headersTimeout: number;
  requestTimeout: number;
  keepAliveTimeout: number;
  maxHeadersCount: number;
}

export const DEFAULT_HTTP_HEADERS_TIMEOUT_MS = 10_000;
export const DEFAULT_HTTP_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_HTTP_KEEP_ALIVE_TIMEOUT_MS = 5_000;

const DEFAULT_MEMORY_VISIBILITIES: readonly MemoryVisibility[] = ["public", "shared"];
const DEFAULT_MEMORY_NAMESPACES: readonly string[] = [""];

function formatMappedIpv4(hi: number, lo: number): string {
  return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
}

function isLoopbackIpv4(addr: string): boolean {
  if (isIP(addr) !== 4) return false;
  const first = Number.parseInt(addr.split(".")[0] ?? "-1", 10);
  return first === 127;
}

function isLinkLocalOrUnspecifiedOrMulticast(rawClean: string): boolean {
  if (rawClean === "0.0.0.0" || rawClean === "::") return true;
  if (isIP(rawClean) === 4) {
    const first = Number.parseInt(rawClean.split(".")[0] ?? "-1", 10);
    if (first === 0 || first >= 224) return true;
    if (rawClean.startsWith("169.254.")) return true;
    return false;
  }
  const groups = parseIpv6Groups(rawClean);
  if (!groups) return false;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  const allZero4 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
  const allZero5 = allZero4 && g4 === 0;
  if (allZero5 && g5 === 0) {
    if (g6 === 0 && g7 === 0) return true; // ::
    if (g6 === 0 && g7 === 1) return false; // ::1
    const v4 = formatMappedIpv4(g6, g7);
    return isLinkLocalOrUnspecifiedOrMulticast(v4);
  }
  if (allZero5 && g5 === 0xffff) {
    return isLinkLocalOrUnspecifiedOrMulticast(formatMappedIpv4(g6, g7));
  }
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00) {
    return true; // fe80::/10 or ff00::/8
  }
  return false;
}

/**
 * Normalizes a host literal by trimming whitespace, stripping brackets (`[::1]`),
 * stripping `%zoneId` suffixes, stripping trailing DNS dots, lowercasing,
 * and canonicalizing IPv4-mapped/compatible IPv6 loopback/addresses.
 */
export function normalizeHostLiteral(rawHost: string): string {
  const trimmed = rawHost.trim().replace(/(?<!\.)\.+$/, "");
  if (!trimmed) return "";
  const unbracketed = trimmed.replace(/^\[(.*)\]$/, "$1");
  const withoutZone = unbracketed.split("%")[0] ?? unbracketed;
  const clean = withoutZone.replace(/(?<!\.)\.+$/, "").toLowerCase();
  if (!clean) return "";
  if (isIP(clean) === 4) return clean;
  const groups = parseIpv6Groups(clean);
  if (!groups) return clean;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  const allZero5 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (allZero5 && g5 === 0) {
    if (g6 === 0 && g7 === 0) return "::";
    if (g6 === 0 && g7 === 1) return "::1";
    const embedded = formatMappedIpv4(g6, g7);
    if (isLoopbackIpv4(embedded)) return embedded;
  }
  if (allZero5 && g5 === 0xffff) {
    return formatMappedIpv4(g6, g7);
  }
  return clean;
}

/** Formats a host literal safely for URLs (wrapping IPv6 literals in `[...]`). */
export function formatHostForUrl(rawHost: string): string {
  const norm = normalizeHostLiteral(rawHost);
  return norm.includes(":") ? `[${norm}]` : norm;
}

/**
 * True strictly for loopback hosts (`127.0.0.0/8`, `::1`, `localhost`, `::ffff:127.0.0.1`,
 * `0:0:0:0:0:0:0:1`, `[::1]`, etc.). Rejects `0.0.0.0`, `::`, link-local, LAN, and public hosts.
 */
export function isStrictLoopbackHost(rawHost: string): boolean {
  if (typeof rawHost !== "string") return false;
  const trimmed = rawHost.trim();
  if (!trimmed) return false;
  if (trimmed.includes("@") || trimmed.includes("/") || trimmed.includes("\\")) return false;
  const norm = normalizeHostLiteral(trimmed);
  if (!norm) return false;
  if (norm === "localhost" || norm === "::1") return true;
  if (isIP(norm) === 4) {
    return isLoopbackIpv4(norm);
  }
  return false;
}

/** Alias kept for ergonomics alongside `isStrictLoopbackHost`. */
export const isLoopbackHost = isStrictLoopbackHost;

/**
 * Validates listener bind host policy:
 * - `localApi` & `mcpServer`: loopback-only (rejects all non-loopback hosts).
 * - `a2a` & `wyoming`: loopback always allowed; private LAN allowed ONLY when `lanOptIn === true`;
 *   unspecified (`0.0.0.0`, `::`), link-local/metadata (`169.254.*`, `fe80:*`), and public hosts
 *   rejected (unless `allowPublicHostPolicy === true` for non-bogon public hosts).
 */
export function validateListenerBindHost(
  listener: ListenerKind,
  rawHost: string,
  options: { lanOptIn?: boolean; allowPublicHostPolicy?: boolean } = {},
): BindHostValidationResult {
  const trimmed = typeof rawHost === "string" ? rawHost.trim() : "";
  if (!trimmed) {
    return { ok: false, reason: `${listener} bind host must not be empty.` };
  }
  if (/[\s@/?#\\]/.test(trimmed)) {
    return { ok: false, reason: `${listener} bind host contains invalid characters.` };
  }
  const normalized = normalizeHostLiteral(trimmed);
  if (!normalized) {
    return { ok: false, reason: `${listener} bind host is invalid.` };
  }

  if (isStrictLoopbackHost(normalized)) {
    return { ok: true, host: normalized, scope: "loopback" };
  }

  if (listener === "localApi" || listener === "mcpServer") {
    return {
      ok: false,
      reason: `${listener} is loopback-only and cannot bind to non-loopback host "${trimmed}".`,
    };
  }

  if (isLinkLocalOrUnspecifiedOrMulticast(normalized)) {
    return {
      ok: false,
      reason: `${listener} cannot bind to unspecified, link-local, metadata, or multicast address "${trimmed}".`,
    };
  }

  if (isPrivateLanHost(normalized)) {
    if (options.lanOptIn !== true) {
      return {
        ok: false,
        reason: `${listener} LAN bind to "${trimmed}" requires explicit lanOptIn: true.`,
      };
    }
    return { ok: true, host: normalized, scope: "lan" };
  }

  if (options.allowPublicHostPolicy === true) {
    return { ok: true, host: normalized, scope: "public" };
  }

  return {
    ok: false,
    reason: `${listener} rejects non-LAN/public bind host "${trimmed}" without explicit policy.`,
  };
}

function parseHostHeaderParts(rawHeader: string): { hostname: string; port: number | null } | null {
  if (!rawHeader || /[\s@/?#\\]/.test(rawHeader)) return null;
  if (rawHeader.startsWith("[")) {
    const match = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(rawHeader);
    if (!match) return null;
    const rawAddr = match[1] ?? "";
    const portStr = match[2];
    const port = portStr !== undefined ? Number(portStr) : null;
    if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) return null;
    return { hostname: rawAddr, port };
  }
  const colonIdx = rawHeader.indexOf(":");
  if (colonIdx !== -1) {
    const rest = rawHeader.slice(colonIdx + 1);
    if (!/^\d{1,5}$/.test(rest)) return null; // rejects unbracketed IPv6 or malformed host:a:b
    const port = Number(rest);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { hostname: rawHeader.slice(0, colonIdx), port };
  }
  return { hostname: rawHeader, port: null };
}

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /\s/.test(value);
}

function countRawHeaderOccurrences(
  rawHeaders: readonly string[] | undefined,
  headerNameLower: string,
): number {
  if (!Array.isArray(rawHeaders)) return 0;
  let count = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i]?.trim().toLowerCase() === headerNameLower) {
      count += 1;
    }
  }
  return count;
}

/**
 * Validates HTTP `Host` header against DNS rebinding and spoofed host attacks.
 */
export function validateHttpHostHeader(
  req: Pick<IncomingMessage, "headers"> & { rawHeaders?: readonly string[] },
  options: HttpHostValidationOptions,
): HttpHeaderValidationResult {
  if (countRawHeaderOccurrences(req.rawHeaders, "host") > 1) {
    return { ok: false, status: 403, reason: "Duplicate Host header." };
  }
  const rawHost = req.headers.host;
  if (typeof rawHost !== "string" || Array.isArray(rawHost) || rawHost.trim() === "") {
    return { ok: false, status: 403, reason: "Missing or invalid Host header." };
  }
  // Reject control characters or leading/trailing whitespace smuggling
  if (hasControlOrWhitespace(rawHost)) {
    return { ok: false, status: 403, reason: "Malformed Host header." };
  }

  const parsed = parseHostHeaderParts(rawHost);
  if (!parsed || !parsed.hostname) {
    return { ok: false, status: 403, reason: "Malformed Host header." };
  }

  const expectedPort = options.expectedPort;
  if (expectedPort !== undefined && expectedPort > 0) {
    if (parsed.port !== null) {
      if (parsed.port !== expectedPort) {
        return { ok: false, status: 403, reason: "Host header port mismatch." };
      }
    } else if (expectedPort !== 80 && expectedPort !== 443 && !options.allowMissingPort) {
      return { ok: false, status: 403, reason: "Host header missing expected port." };
    }
  }

  const normalized = normalizeHostLiteral(parsed.hostname);
  if (!normalized) {
    return { ok: false, status: 403, reason: "Invalid Host header hostname." };
  }

  if (options.allowedHosts && options.allowedHosts.length > 0) {
    const normalizedAllowed = new Set(options.allowedHosts.map((h) => normalizeHostLiteral(h)));
    if (normalizedAllowed.has(normalized)) {
      return { ok: true, value: rawHost };
    }
    return { ok: false, status: 403, reason: "Host header not in allowlist." };
  }

  if (options.mode === "loopback") {
    if (!isStrictLoopbackHost(normalized)) {
      return { ok: false, status: 403, reason: "Non-loopback Host header rejected." };
    }
    return { ok: true, value: rawHost };
  }

  if (isStrictLoopbackHost(normalized) || (!isLinkLocalOrUnspecifiedOrMulticast(normalized) && isPrivateLanHost(normalized))) {
    return { ok: true, value: rawHost };
  }
  return { ok: false, status: 403, reason: "Untrusted Host header rejected." };
}

function defaultLoopbackOriginsForPort(port: number): Set<string> {
  const origins = new Set<string>();
  const hosts = ["127.0.0.1", "localhost", "[::1]"];
  for (const scheme of ["http", "https"]) {
    for (const host of hosts) {
      if ((scheme === "http" && port === 80) || (scheme === "https" && port === 443)) {
        origins.add(`${scheme}://${host}`);
      } else {
        origins.add(`${scheme}://${host}:${port}`);
      }
    }
  }
  return origins;
}

/**
 * Validates HTTP `Origin` header to block browser CSRF / cross-origin calls.
 * - Absent `Origin` is allowed (non-browser CLI/Node/daemon clients).
 * - `"null"`, malformed, non-http(s), cross-origin, and wrong-port `Origin` headers return `403`.
 * - Never emits wildcard CORS.
 */
export function validateHttpOriginHeader(
  req: Pick<IncomingMessage, "headers"> & { rawHeaders?: readonly string[] },
  options: HttpOriginValidationOptions = {},
): HttpHeaderValidationResult {
  if (countRawHeaderOccurrences(req.rawHeaders, "origin") > 1) {
    return { ok: false, status: 403, reason: "Duplicate Origin header rejected." };
  }
  const rawOrigin = req.headers.origin;
  if (rawOrigin === undefined) {
    return { ok: true, value: null };
  }
  if (Array.isArray(rawOrigin)) {
    return { ok: false, status: 403, reason: "Duplicate Origin header rejected." };
  }
  const trimmed = rawOrigin.trim();
  if (!trimmed || trimmed.toLowerCase() === "null") {
    return { ok: false, status: 403, reason: "Opaque or empty Origin rejected." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, status: 403, reason: "Malformed Origin header." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, status: 403, reason: "Non-HTTP(S) Origin rejected." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, status: 403, reason: "Origin with credentials rejected." };
  }

  if (options.allowedOrigins && options.allowedOrigins.length > 0) {
    const allowed = new Set<string>();
    for (const candidate of options.allowedOrigins) {
      try {
        allowed.add(new URL(candidate).origin);
      } catch {
        // Ignore invalid config entries safely
      }
    }
    if (allowed.has(parsed.origin)) {
      return { ok: true, value: parsed.origin };
    }
    return { ok: false, status: 403, reason: "Origin not in allowlist." };
  }

  const port = options.expectedPort;
  if (port === undefined || port <= 0) {
    return { ok: false, status: 403, reason: "Cross-origin browser requests are disabled." };
  }

  const allowedSamePort = defaultLoopbackOriginsForPort(port);
  if (options.boundHost) {
    const formattedBound = formatHostForUrl(options.boundHost);
    if (formattedBound) {
      allowedSamePort.add(port === 80 ? `http://${formattedBound}` : `http://${formattedBound}:${port}`);
      allowedSamePort.add(port === 443 ? `https://${formattedBound}` : `https://${formattedBound}:${port}`);
    }
  }

  if (allowedSamePort.has(parsed.origin)) {
    return { ok: true, value: parsed.origin };
  }
  return { ok: false, status: 403, reason: "Cross-origin request rejected." };
}

/** Generates a CSPRNG 32-byte base64url listener token with a recognizable prefix for scrubbing. */
export function generateListenerToken(prefix = "astra_tok_"): string {
  // 32 random bytes pass the strength bar all but always; the loop makes it certain.
  for (;;) {
    const token = `${prefix}${randomBytes(32).toString("base64url")}`;
    if (listenerTokenWeakness(token) === null) return token;
  }
}

/** The fewest characters a listener token may have. */
export const MIN_LISTENER_TOKEN_LENGTH = 32;
/** The fewest bits of guessing a listener token must cost, by `estimateListenerTokenBits`. */
export const MIN_LISTENER_TOKEN_BITS = 128;
const GENERATED_TOKEN_PREFIX = "astra_tok_";

/**
 * A rough, conservative estimate of how many bits it takes to guess `token`: the Shannon
 * entropy of the characters it uses, counted only for characters that do not continue a
 * run (the same character again, or the next or previous one, as in "aaaa" or "1234").
 * The generated-token prefix counts for nothing. A generated token scores about 180-250;
 * a word, a date or a repeated pattern scores far below 128. It cannot see dictionary
 * words, so it is a floor against careless tokens, not a proof of randomness.
 */
export function estimateListenerTokenBits(token: string): number {
  const trimmed = token.trim();
  const body = trimmed.startsWith(GENERATED_TOKEN_PREFIX)
    ? trimmed.slice(GENERATED_TOKEN_PREFIX.length)
    : trimmed;
  const chars = [...body];
  if (chars.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of chars) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bitsPerChar = 0;
  for (const count of counts.values()) {
    const p = count / chars.length;
    bitsPerChar -= p * Math.log2(p);
  }
  let surprising = 0;
  for (let i = 0; i < chars.length; i += 1) {
    const code = chars[i]?.codePointAt(0) ?? 0;
    const prev = i > 0 ? (chars[i - 1]?.codePointAt(0) ?? 0) : null;
    if (prev === null || Math.abs(code - prev) > 1) surprising += 1;
  }
  return bitsPerChar * surprising;
}

/**
 * Why `token` is too weak to guard a listener, or null when it is strong enough: at least
 * `MIN_LISTENER_TOKEN_LENGTH` characters and `MIN_LISTENER_TOKEN_BITS` estimated bits.
 * Every token she generates passes; this catches tokens typed or pasted by hand.
 */
export function listenerTokenWeakness(token: string): string | null {
  const trimmed = token.trim();
  if (trimmed.length < MIN_LISTENER_TOKEN_LENGTH) {
    return `it is ${trimmed.length} characters long, and a token needs at least ${MIN_LISTENER_TOKEN_LENGTH}`;
  }
  if (estimateListenerTokenBits(trimmed) < MIN_LISTENER_TOKEN_BITS) {
    return "it is not random enough: too few different characters, or a run or repeated pattern";
  }
  return null;
}

/** The message a listener refuses to start with when its configured token is weak. */
export function weakListenerTokenMessage(listenerName: string, weakness: string): string {
  return `${listenerName} was not started: its token is too weak to guard it (${weakness}). Generate a new token in Settings → Add-ons & connections → Local & LAN Listeners.`;
}

export function extractBearerToken(authorizationHeader: string | string[] | undefined): string | null {
  if (typeof authorizationHeader !== "string") return null;
  const trimmed = authorizationHeader.trim();
  const match = /^Bearer\s+(\S.*)$/i.exec(trimmed);
  if (!match) return null;
  const token = match[1]?.trim() ?? "";
  return token.length > 0 ? token : null;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function normalizeMemoryAccessScope(input?: MemoryAccessScope): NormalizedMemoryAccessScope {
  const rawNamespaces = input?.namespaces
    ? [...new Set(input.namespaces.map((n) => n.trim()))]
    : [...DEFAULT_MEMORY_NAMESPACES];
  const allowAllNamespaces = rawNamespaces.includes("*");
  const namespaces = rawNamespaces.length > 0 ? rawNamespaces : [...DEFAULT_MEMORY_NAMESPACES];

  const validVisibilities: readonly MemoryVisibility[] = ["public", "shared", "private"];
  const rawVisibilities = input?.visibilities
    ? input.visibilities.filter((v): v is MemoryVisibility => validVisibilities.includes(v))
    : [...DEFAULT_MEMORY_VISIBILITIES];
  const visibilities = [...new Set(rawVisibilities)];

  const kinds =
    input?.kinds && input.kinds.length > 0 ? ([...new Set(input.kinds)] as MemoryKind[]) : null;

  const hasDefaultOrWildcardNamespace = allowAllNamespaces || namespaces.includes("");
  const hasSharedVisibility = visibilities.includes("shared");
  const defaultAllowEpisodes = hasDefaultOrWildcardNamespace && hasSharedVisibility;

  return {
    namespaces,
    allowAllNamespaces,
    visibilities,
    kinds,
    allowEpisodes: input?.allowEpisodes ?? defaultAllowEpisodes,
  };
}

export interface MemoryScopeCandidate {
  namespace?: string;
  visibility?: MemoryVisibility;
  sensitivity?: MemorySensitivity;
  kind?: MemoryKind;
  tags?: readonly string[];
}

/**
 * Checks whether a memory record is visible under a token's `NormalizedMemoryAccessScope`.
 * - Unmarked legacy records default to namespace `""` and visibility `"shared"`.
 * - `"private"` visibility or `"sensitive"` sensitivity (or matching tags) requires `"private"` in `scope.visibilities`.
 * - Named namespaces (e.g. `"alex"`) require explicit inclusion in `scope.namespaces` (or `"*"` if explicitly granted).
 */
export function isMemoryInAccessScope(
  memory: MemoryScopeCandidate,
  scope: NormalizedMemoryAccessScope,
): boolean {
  if (scope.kinds && memory.kind && !scope.kinds.includes(memory.kind)) {
    return false;
  }

  const ns = (memory.namespace ?? "").trim();
  if (!scope.allowAllNamespaces && !scope.namespaces.includes(ns)) {
    return false;
  }

  const tagsLower = new Set((memory.tags ?? []).map((t) => t.trim().toLowerCase()));
  const isSensitive =
    memory.sensitivity === "sensitive" ||
    tagsLower.has("sensitivity:sensitive") ||
    tagsLower.has("sensitive");

  let effectiveVisibility: MemoryVisibility = memory.visibility ?? "shared";
  if (
    isSensitive ||
    tagsLower.has("visibility:private") ||
    tagsLower.has("private")
  ) {
    effectiveVisibility = "private";
  } else if (memory.visibility === undefined && tagsLower.has("visibility:public")) {
    effectiveVisibility = "public";
  }
  if (effectiveVisibility === "public" && tagsLower.has("visibility:shared")) {
    effectiveVisibility = "shared";
  }

  return scope.visibilities.includes(effectiveVisibility);
}

interface StoredTokenRecord {
  readonly id: string;
  readonly label: string;
  readonly principal: string;
  readonly taskId?: string;
  readonly tokenDigest: Buffer;
  readonly scopes: readonly string[];
  readonly memoryScope: NormalizedMemoryAccessScope;
  /** Passes `listenerTokenWeakness`: still accepted from an address over its failed-sign-in budget. */
  readonly strong: boolean;
}

/**
 * Stores SHA-256 digests of listener tokens and verifies presented bearer tokens
 * in constant time across ALL registered entries (no early exit).
 */
export class ListenerTokenRegistry {
  private readonly records: StoredTokenRecord[] = [];
  private readonly defaultScopes: readonly string[];

  constructor(
    entries: readonly ListenerTokenInput[],
    options: { defaultScopes?: readonly string[] } = {},
  ) {
    this.defaultScopes = options.defaultScopes ?? ["read:health"];
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry || typeof entry.token !== "string" || entry.token.trim().length === 0) {
        throw new Error(`ListenerTokenRegistry entry at index ${i} must have a non-empty token.`);
      }
      const token = entry.token.trim();
      const digest = createHash("sha256").update(token, "utf8").digest();
      const id = entry.id?.trim() || `tok_${sha256Hex(token).slice(0, 12)}`;
      const label = entry.label?.trim() || id;
      const principal = entry.principal?.trim() || id;
      const scopes = entry.scopes ? [...new Set(entry.scopes)] : [...this.defaultScopes];
      const memoryScope = normalizeMemoryAccessScope(entry.memoryScope);
      this.records.push({
        id,
        label,
        principal,
        ...(entry.taskId ? { taskId: entry.taskId } : {}),
        tokenDigest: digest,
        scopes,
        memoryScope,
        strong: listenerTokenWeakness(token) === null,
      });
    }
  }

  get size(): number {
    return this.records.length;
  }

  /**
   * The entry `presentedToken` belongs to, or null. With `strongOnly`, weak entries never
   * match: a listener asks for that once an address has used up its budget of failed
   * sign-ins, so that address can go on guessing only tokens that cannot be guessed.
   */
  verify(
    presentedToken: string | null | undefined,
    options: { strongOnly?: boolean } = {},
  ): VerifiedListenerToken | null {
    if (!presentedToken || typeof presentedToken !== "string") return null;
    const trimmed = presentedToken.trim();
    if (!trimmed) return null;
    const candidateDigest = createHash("sha256").update(trimmed, "utf8").digest();
    let matched: StoredTokenRecord | null = null;
    // Always iterate all records without breaking early to avoid count/position timing leaks.
    for (const record of this.records) {
      if (
        record.tokenDigest.length === candidateDigest.length &&
        timingSafeEqual(record.tokenDigest, candidateDigest)
      ) {
        matched = record;
      }
    }
    if (!matched || (options.strongOnly === true && !matched.strong)) return null;
    return {
      id: matched.id,
      label: matched.label,
      principal: matched.principal,
      ...(matched.taskId ? { taskId: matched.taskId } : {}),
      scopes: matched.scopes,
      memoryScope: matched.memoryScope,
    };
  }

  hasScope(verified: VerifiedListenerToken, requiredScope: string): boolean {
    return verified.scopes.includes(requiredScope);
  }

  summaries(): ListenerTokenSummary[] {
    return this.records.map((r) => ({
      id: r.id,
      label: r.label,
      scopes: [...r.scopes],
      namespaces: [...r.memoryScope.namespaces],
      visibilities: [...r.memoryScope.visibilities],
      kinds: r.memoryScope.kinds ? [...r.memoryScope.kinds] : null,
      allowEpisodes: r.memoryScope.allowEpisodes,
    }));
  }
}

/** Normalizes remote IP strings (e.g. `::ffff:127.0.0.1` -> `127.0.0.1`, strips zone ID). */
export function normalizeClientIp(rawIp: string | undefined): string {
  if (!rawIp || typeof rawIp !== "string") return "unknown";
  const norm = normalizeHostLiteral(rawIp);
  return norm || "unknown";
}

/**
 * Bounded per-client sliding-window rate limiter.
 * Enforces independent limits per key (`ip:<ip>` or `ip:<ip>|tok:<id>`)
 * and evicts expired/oldest keys once `maxKeys` is reached.
 */
export class PerClientRateLimiter {
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly nowFn: () => number;
  private readonly buckets = new Map<string, number[]>();

  constructor(options: PerClientRateLimiterOptions) {
    this.limit = Math.max(1, Math.floor(options.limit));
    this.windowMs = Math.max(1_000, Math.floor(options.windowMs ?? 60_000));
    this.maxKeys = Math.max(16, Math.floor(options.maxKeys ?? 2048));
    this.nowFn = options.now ?? (() => Date.now());
  }

  private pruneKey(key: string, now: number): number[] {
    const existing = this.buckets.get(key);
    if (!existing || existing.length === 0) {
      if (existing) this.buckets.delete(key);
      return [];
    }
    const cutoff = now - this.windowMs;
    const kept = existing.filter((ts) => ts > cutoff);
    if (kept.length > 0) {
      this.buckets.set(key, kept);
    } else {
      this.buckets.delete(key);
    }
    return kept;
  }

  private evictIfNeeded(now: number): void {
    if (this.buckets.size < this.maxKeys) return;
    for (const key of [...this.buckets.keys()]) {
      this.pruneKey(key, now);
    }
    while (this.buckets.size >= this.maxKeys) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
  }

  consume(key: string): RateLimitResult {
    const now = this.nowFn();
    const kept = this.pruneKey(key, now);
    if (kept.length >= this.limit) {
      const oldest = kept[0] ?? now;
      const resetAtMs = oldest + this.windowMs;
      const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - now) / 1000));
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds,
        resetAtMs,
      };
    }

    if (!this.buckets.has(key)) {
      this.evictIfNeeded(now);
    }
    kept.push(now);
    this.buckets.set(key, kept);
    const oldest = kept[0] ?? now;
    return {
      allowed: true,
      remaining: Math.max(0, this.limit - kept.length),
      retryAfterSeconds: 0,
      resetAtMs: oldest + this.windowMs,
    };
  }

  /** Reports whether `key` is over its limit without counting this call. */
  check(key: string): RateLimitResult {
    const now = this.nowFn();
    const kept = this.pruneKey(key, now);
    const oldest = kept[0] ?? now;
    const resetAtMs = oldest + this.windowMs;
    if (kept.length >= this.limit) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((resetAtMs - now) / 1000)),
        resetAtMs,
      };
    }
    return { allowed: true, remaining: this.limit - kept.length, retryAfterSeconds: 0, resetAtMs };
  }

  get trackedKeyCount(): number {
    return this.buckets.size;
  }
}

/**
 * Bounded SSE client registry with global + per-client connection caps,
 * keepalive heartbeats, backpressure eviction, and automatic close cleanup.
 */
export class SseClientRegistry<TIdentity = unknown> {
  private readonly clients = new Set<SseClientEntry<TIdentity>>();
  private readonly maxClients: number;
  private readonly maxPerClient: number;
  private readonly heartbeatMs: number;
  private readonly maxUnsentBytes: number;
  private seq = 0;

  constructor(options: SseClientRegistryOptions = {}) {
    this.maxClients = Math.max(1, Math.floor(options.maxClients ?? 16));
    this.maxPerClient = Math.max(1, Math.floor(options.maxPerClient ?? 4));
    this.heartbeatMs = Math.max(1_000, Math.floor(options.heartbeatMs ?? 25_000));
    this.maxUnsentBytes = Math.max(1024, Math.floor(options.maxUnsentBytes ?? 1024 * 1024));
  }

  get size(): number {
    return this.clients.size;
  }

  countForClient(clientKey: string): number {
    let count = 0;
    for (const c of this.clients) {
      if (c.clientKey === clientKey) count += 1;
    }
    return count;
  }

  tryAdd(
    req: IncomingMessage,
    res: ServerResponse,
    clientKey: string,
    identity: TIdentity,
  ): { ok: true; entry: SseClientEntry<TIdentity> } | { ok: false; status: 429 | 503; reason: string } {
    if (this.countForClient(clientKey) >= this.maxPerClient) {
      return {
        ok: false,
        status: 429,
        reason: `Too many active SSE streams for client (max ${this.maxPerClient}).`,
      };
    }
    if (this.clients.size >= this.maxClients) {
      return {
        ok: false,
        status: 503,
        reason: `SSE client capacity reached (max ${this.maxClients}).`,
      };
    }

    this.seq += 1;
    const id = `sse_${this.seq}`;
    const entry: SseClientEntry<TIdentity> = {
      id,
      clientKey,
      res,
      identity,
      heartbeatTimer: setInterval(() => {
        this.writeFrame(entry, ": keepalive\n\n");
      }, this.heartbeatMs),
    };
    entry.heartbeatTimer.unref?.();

    const cleanup = (): void => {
      this.remove(entry);
    };
    req.once("close", cleanup);
    res.once("close", cleanup);
    res.once("error", cleanup);

    this.clients.add(entry);
    return { ok: true, entry };
  }

  writeFrame(entry: SseClientEntry<TIdentity>, payload: string): boolean {
    if (!this.clients.has(entry)) return false;
    if (entry.res.destroyed || entry.res.writableEnded) {
      this.remove(entry);
      return false;
    }
    if (entry.res.writableLength > this.maxUnsentBytes) {
      this.remove(entry);
      try {
        entry.res.destroy();
      } catch {
        // Ignore socket destroy errors
      }
      return false;
    }
    try {
      entry.res.write(payload);
      return true;
    } catch {
      this.remove(entry);
      return false;
    }
  }

  entries(): readonly SseClientEntry<TIdentity>[] {
    return [...this.clients];
  }

  remove(entry: SseClientEntry<TIdentity>): void {
    if (!this.clients.has(entry)) return;
    clearInterval(entry.heartbeatTimer);
    this.clients.delete(entry);
  }

  closeAll(): void {
    for (const entry of [...this.clients]) {
      clearInterval(entry.heartbeatTimer);
      this.clients.delete(entry);
      try {
        if (!entry.res.destroyed && !entry.res.writableEnded) {
          entry.res.end();
        }
      } catch {
        // Ignore teardown errors
      }
    }
  }
}

/**
 * Builds hardened Node `http.createServer` / `https.createServer` options including
 * `connectionsCheckingInterval` so configured `headersTimeout` and `requestTimeout`
 * values are enforced promptly instead of waiting for Node's 30-second default sweep.
 */
export function buildHardenedHttpServerOptions(
  options: HardenedHttpTimeoutOptions = {},
): HardenedHttpServerOptions {
  const headersTimeout = Math.max(100, options.headersTimeoutMs ?? DEFAULT_HTTP_HEADERS_TIMEOUT_MS);
  const requestTimeout = Math.max(100, options.requestTimeoutMs ?? DEFAULT_HTTP_REQUEST_TIMEOUT_MS);
  const keepAliveTimeout = Math.max(
    100,
    options.keepAliveTimeoutMs ?? DEFAULT_HTTP_KEEP_ALIVE_TIMEOUT_MS,
  );
  const maxHeadersCount = Math.max(10, options.maxHeadersCount ?? 40);
  const connectionsCheckingInterval = Math.max(
    25,
    options.connectionsCheckingIntervalMs !== undefined
      ? Math.trunc(options.connectionsCheckingIntervalMs)
      : Math.min(1_000, headersTimeout, requestTimeout),
  );
  return {
    connectionsCheckingInterval,
    headersTimeout,
    requestTimeout,
    keepAliveTimeout,
    maxHeadersCount,
  };
}

/**
 * Applies hardened timeouts and connection caps to Node HTTP/HTTPS servers
 * (matching Station baselines) to mitigate Slowloris and socket exhaustion.
 */
export function applyHardenedHttpServerTimeouts(
  server: HttpServer | HttpsServer,
  options: HardenedHttpTimeoutOptions = {},
): void {
  const built = buildHardenedHttpServerOptions(options);
  server.headersTimeout = built.headersTimeout;
  server.requestTimeout = built.requestTimeout;
  server.keepAliveTimeout = built.keepAliveTimeout;
  server.maxHeadersCount = built.maxHeadersCount;
  server.maxConnections = Math.max(1, Math.trunc(options.maxConnections ?? 64));
}

/** Disables per-request inactivity timeouts once an HTTP stream upgrades to SSE. */
export function disableSocketTimeoutForSse(req: IncomingMessage, res: ServerResponse): void {
  try {
    req.setTimeout?.(0);
    req.socket?.setTimeout?.(0);
    res.setTimeout?.(0);
  } catch {
    // Ignore on mock/synthetic sockets
  }
}

/** Recursively scrubs string values in JSON-serializable payloads using the supplied scrubber. */
export function scrubSecretsRecursive(
  value: unknown,
  scrubber: (text: string) => string,
  depth = 0,
): unknown {
  if (depth > 16) return "[truncated]";
  if (typeof value === "string") return scrubber(value);
  if (Array.isArray(value)) {
    return value.map((item) => scrubSecretsRecursive(item, scrubber, depth + 1));
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubSecretsRecursive(v, scrubber, depth + 1);
    }
    return out;
  }
  return value;
}

/** How long a refused request's body is read for, at most, before the connection is closed. */
export const HEAR_OUT_MAX_MS = 5_000;

/**
 * The most of a body over a `capBytes` limit that is still read and thrown away so that the
 * refusal can reach the client (see `hearOutRequestBody`): four times the cap, at least 1 MiB.
 */
export function hearOutBytesFor(capBytes: number): number {
  return Math.max(1024 * 1024, 4 * capBytes);
}

/**
 * Reads what is still arriving of a request's body and throws it away; true once all of it
 * is in. A request is often refused (too long, too many, not signed in) before its body has
 * been read. Hanging up on a caller that is still sending makes the system reset the
 * connection, and a reset also throws away the answer the caller has not read yet (RFC 9112
 * section 9.6); Windows does so at once, so the caller saw a reset, not the 413 or 429. So the
 * rest is heard out first, up to `maxBytes` more and `maxMs`. A body declared larger than
 * `maxBytes`, or one that has not all arrived by then, is not waited for (false), and the
 * caller should be answered with `Connection: close` and hung up on after the answer.
 */
export function hearOutRequestBody(
  request: IncomingMessage,
  maxBytes: number,
  maxMs: number = HEAR_OUT_MAX_MS,
): Promise<boolean> {
  if (request.complete) return Promise.resolve(true);
  if (request.destroyed || Number(request.headers["content-length"] ?? 0) > maxBytes) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let heard = 0;
    let settled = false;
    const finish = (whole: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("close", onGone);
      request.off("error", onGone);
      if (!whole) request.pause();
      resolve(whole);
    };
    const onData = (chunk: Buffer): void => {
      heard += chunk.length;
      if (heard > maxBytes) finish(false);
    };
    const onEnd = (): void => finish(true);
    const onGone = (): void => finish(request.complete);
    const timer = setTimeout(() => finish(false), maxMs);
    request.on("data", onData);
    request.once("end", onEnd);
    request.once("close", onGone);
    request.once("error", onGone);
    request.resume();
  });
}
