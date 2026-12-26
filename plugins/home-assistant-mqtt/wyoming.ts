import { createHash, timingSafeEqual } from "node:crypto";
import {
  createConnection,
  createServer,
  isIP,
  type AddressInfo,
  type Server,
  type Socket,
} from "node:net";

export type WyomingPushEventSource =
  | "inotify"
  | "ssh-journal"
  | "dbus"
  | "webhook"
  | "mqtt"
  | "ecosystem"
  | "api";

export interface WyomingEventBusLike {
  emit(input: {
    source: WyomingPushEventSource;
    topic: string;
    payload: Record<string, unknown>;
    at?: number;
  }): boolean;
}

export type ListenerKind = "localApi" | "mcpServer" | "a2a" | "wyoming" | "sync";
export type MemoryVisibility = "public" | "shared" | "private";
export type MemoryKind =
  | "profile"
  | "preference"
  | "project"
  | "fact"
  | "episode"
  | "topic"
  | "skill";

export interface MemoryAccessScope {
  namespaces?: readonly string[];
  visibilities?: readonly MemoryVisibility[];
  kinds?: readonly MemoryKind[];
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

type BindHostValidationResult =
  | { ok: true; host: string; scope: "loopback" | "lan" | "public" }
  | { ok: false; reason: string };

const DEFAULT_MEMORY_VISIBILITIES: readonly MemoryVisibility[] = ["public", "shared"];
const DEFAULT_MEMORY_NAMESPACES: readonly string[] = [""];

const PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN [A-Z0-9 -]{0,40}PRIVATE KEY[A-Z0-9 -]{0,40}-----[\s\S]*?-----END [A-Z0-9 -]{0,40}PRIVATE KEY[A-Z0-9 -]{0,40}-----/g;
const PRIVATE_KEY_HEADER_RE =
  /-----BEGIN [A-Z0-9 -]{0,40}PRIVATE KEY[A-Z0-9 -]{0,40}-----/g;

function withoutSecrets(text: string): string {
  return text
    .replace(/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [hidden]")
    .replace(
      /\b((?:pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|auth)[\w-]*\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi,
      "$1[hidden]",
    )
    .replace(
      /("(?:[\w-]*(?:pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|auth)[\w-]*)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
      '$1"[hidden]"',
    )
    .replace(/(--?(?:password|passwd|token|secret|api-key|key)[= ])(\S+)/gi, "$1[hidden]")
    .replace(/(:\/\/[^\s/:@]+:)[^\s/@]+@/g, "$1[hidden]@")
    .replace(/\b(?:sk|pk|ghp|gho|github_pat|xox[abp]|hf)[-_][A-Za-z0-9_-]{16,}\b/g, "[hidden]")
    .replace(/\bastra_tok_[A-Za-z0-9_-]{16,}\b/g, "[hidden]")
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, "[hidden]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[hidden]")
    .replace(PRIVATE_KEY_BLOCK_RE, "[redacted-private-key]")
    .replace(PRIVATE_KEY_HEADER_RE, "[redacted-private-key]")
    .replace(/\b[A-Fa-f0-9]{40,}\b/g, "[hidden]");
}

function isPrivateIpv4(address: string): boolean {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (!parts) return false;
  const [a, b] = [Number(parts[1]), Number(parts[2])];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function parseIpv6Groups(rawHost: string): number[] | null {
  const stripped = rawHost.trim().replace(/^\[(.*)\]$/, "$1").toLowerCase();
  let addr = (stripped.split("%")[0] ?? stripped).replace(/\.+$/, "");
  if (!addr || !addr.includes(":")) return null;
  const lastColon = addr.lastIndexOf(":");
  const tail = addr.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(tail);
    if (!v4) return null;
    const octets = [Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4])];
    if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
    const hi = (((octets[0] ?? 0) << 8) | (octets[1] ?? 0)).toString(16);
    const lo = (((octets[2] ?? 0) << 8) | (octets[3] ?? 0)).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const doubleColons = addr.split("::");
  if (doubleColons.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const segs = part.split(":");
    const out: number[] = [];
    for (const s of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(s)) return null;
      out.push(Number.parseInt(s, 16));
    }
    return out;
  };
  if (doubleColons.length === 2) {
    const left = parsePart(doubleColons[0] ?? "");
    const right = parsePart(doubleColons[1] ?? "");
    if (!left || !right || left.length + right.length >= 8) return null;
    const zeros = new Array<number>(8 - left.length - right.length).fill(0);
    return [...left, ...zeros, ...right];
  }
  const groups = parsePart(addr);
  if (!groups || groups.length !== 8) return null;
  return groups;
}

function isNonMetadataPrivateIpv4(addr: string): boolean {
  if (isIP(addr) !== 4 || !isPrivateIpv4(addr)) return false;
  const first = Number.parseInt(addr.split(".")[0] ?? "-1", 10);
  if (first === 0 || first >= 224) return false;
  if (addr.startsWith("169.254.")) return false;
  return true;
}

export function isPrivateLanHost(host: string): boolean {
  const stripped = host.trim().replace(/^\[(.*)\]$/, "$1").toLowerCase();
  const clean = (stripped.split("%")[0] ?? stripped).replace(/\.+$/, "");
  if (!clean) return false;
  if (clean === "localhost" || clean.endsWith(".local")) return true;
  if (isIP(clean) === 4) {
    return isNonMetadataPrivateIpv4(clean);
  }
  const groups = parseIpv6Groups(clean);
  if (!groups) return false;
  const g0 = groups[0] ?? 0;
  const g1 = groups[1] ?? 0;
  const g2 = groups[2] ?? 0;
  const g3 = groups[3] ?? 0;
  const g4 = groups[4] ?? 0;
  const g5 = groups[5] ?? 0;
  const g6 = groups[6] ?? 0;
  const g7 = groups[7] ?? 0;
  const allZeroPrefix4 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
  const allZeroPrefix5 = allZeroPrefix4 && g4 === 0;
  const formatV4 = (hi: number, lo: number): string =>
    `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
  if (allZeroPrefix5 && g5 === 0) {
    if (g6 === 0 && g7 === 0) return false;
    if (g6 === 0 && g7 === 1) return true;
    return isNonMetadataPrivateIpv4(formatV4(g6, g7));
  }
  if (allZeroPrefix5 && g5 === 0xffff) {
    return isNonMetadataPrivateIpv4(formatV4(g6, g7));
  }
  if (allZeroPrefix4 && g4 === 0xffff && g5 === 0) {
    return isNonMetadataPrivateIpv4(formatV4(g6, g7));
  }
  if (g0 === 0x2002) {
    return isNonMetadataPrivateIpv4(formatV4(g1, g2));
  }
  if (
    g0 === 0x0064 &&
    g1 === 0xff9b &&
    ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 0x0001)
  ) {
    return isNonMetadataPrivateIpv4(formatV4(g6, g7));
  }
  if (g0 === 0x2001 && (g1 === 0x0000 || g1 === 0x0db8)) {
    return false;
  }
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) {
    return false;
  }
  if ((g0 & 0xffc0) === 0xfec0) {
    return false;
  }
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00) {
    return false;
  }
  return (g0 & 0xfe00) === 0xfc00;
}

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
    if (g6 === 0 && g7 === 0) return true;
    if (g6 === 0 && g7 === 1) return false;
    return isLinkLocalOrUnspecifiedOrMulticast(formatMappedIpv4(g6, g7));
  }
  if (allZero5 && g5 === 0xffff) {
    return isLinkLocalOrUnspecifiedOrMulticast(formatMappedIpv4(g6, g7));
  }
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00) {
    return true;
  }
  return false;
}

function normalizeHostLiteral(rawHost: string): string {
  const trimmed = rawHost.trim().replace(/\.+$/, "");
  if (!trimmed) return "";
  const unbracketed = trimmed.replace(/^\[(.*)\]$/, "$1");
  const withoutZone = unbracketed.split("%")[0] ?? unbracketed;
  const clean = withoutZone.replace(/\.+$/, "").toLowerCase();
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

function isStrictLoopbackHost(rawHost: string): boolean {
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

function validateListenerBindHost(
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

function extractBearerToken(authorizationHeader: string | string[] | undefined): string | null {
  if (typeof authorizationHeader !== "string") return null;
  const trimmed = authorizationHeader.trim();
  const match = /^Bearer\s+(.+)$/i.exec(trimmed);
  if (!match) return null;
  const token = match[1]?.trim() ?? "";
  return token.length > 0 ? token : null;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function normalizeMemoryAccessScope(input?: MemoryAccessScope): NormalizedMemoryAccessScope {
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

interface StoredTokenRecord {
  readonly id: string;
  readonly label: string;
  readonly principal: string;
  readonly taskId?: string;
  readonly tokenDigest: Buffer;
  readonly scopes: readonly string[];
  readonly memoryScope: NormalizedMemoryAccessScope;
}

class ListenerTokenRegistry {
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
      });
    }
  }

  get size(): number {
    return this.records.length;
  }

  verify(presentedToken: string | null | undefined): VerifiedListenerToken | null {
    if (!presentedToken || typeof presentedToken !== "string") return null;
    const trimmed = presentedToken.trim();
    if (!trimmed) return null;
    const candidateDigest = createHash("sha256").update(trimmed, "utf8").digest();
    let matched: StoredTokenRecord | null = null;
    for (const record of this.records) {
      if (
        record.tokenDigest.length === candidateDigest.length &&
        timingSafeEqual(record.tokenDigest, candidateDigest)
      ) {
        matched = record;
      }
    }
    if (!matched) return null;
    return {
      id: matched.id,
      label: matched.label,
      principal: matched.principal,
      ...(matched.taskId ? { taskId: matched.taskId } : {}),
      scopes: matched.scopes,
      memoryScope: matched.memoryScope,
    };
  }
}

function normalizeClientIp(rawIp: string | undefined): string {
  if (!rawIp || typeof rawIp !== "string") return "unknown";
  const norm = normalizeHostLiteral(rawIp);
  return norm || "unknown";
}

class PerClientRateLimiter {
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly nowFn: () => number;
  private readonly buckets = new Map<string, number[]>();

  constructor(options: { limit: number; windowMs?: number; maxKeys?: number; now?: () => number }) {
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

  consume(key: string): { allowed: boolean; remaining: number; retryAfterSeconds: number; resetAtMs: number } {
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
}

function scrubSecretsRecursive(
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

/**
 * Wyoming Protocol JSON-over-TCP Server & Client Bridge for ESP32 / RPi Voice Satellites
 * (Rhasspy / Home Assistant Assist Pipeline wire protocol).
 *
 * Wire framing:
 *   `<UTF-8 JSON header line>\n`
 *   `<optional data_length bytes of UTF-8 JSON>`
 *   `<optional payload_length bytes of binary payload (e.g. 16-bit PCM audio)>`
 *
 * Security boundaries:
 * - Binds strictly to loopback by default (`lanOptIn: false`), or private LAN (`lanOptIn: true`).
 * - Rejects TCP sockets whose `remoteAddress` violates the active loopback/LAN policy.
 * - Requires explicit pre-auth `auth` handshake verified via `ListenerTokenRegistry` before
 *   accepting any operational frame or emitting onto `LocalEventBus`.
 * - Enforces frame/buffer/response size caps, auth/idle/request timeouts, connection limits,
 *   and bounded per-client rate limiting.
 */

export const WYOMING_PROTOCOL_VERSION = "1.5.2";

const MAX_HEADER_LINE_BYTES = 16 * 1024;
const MAX_DATA_BYTES = 64 * 1024;
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_UTTERANCE_AUDIO_BYTES = 10 * 1024 * 1024;
const MAX_TYPE_LENGTH = 64;
const MAX_PARSER_BUFFER_BYTES = MAX_HEADER_LINE_BYTES + MAX_DATA_BYTES + MAX_PAYLOAD_BYTES;
const DEFAULT_MAX_CONNECTIONS = 16;
const DEFAULT_MAX_CONNECTIONS_PER_IP = 4;
const DEFAULT_AUTH_TIMEOUT_MS = 5_000;
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_RATE_LIMIT_PER_MIN = 120;
const DEFAULT_MAX_FRAMES_PER_MIN = 600;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_TTS_AUDIO_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_TRANSCRIPT_BYTES = 32 * 1024;
const DEFAULT_MAX_BACKPRESSURE_BYTES = 1024 * 1024;
const DEFAULT_MAX_PENDING_FRAMES = 64;

export interface WyomingEvent {
  type: string;
  version?: string;
  data?: Record<string, unknown>;
  payload?: Buffer;
}

export interface WyomingAudioFormat {
  rate: number;
  width: number;
  channels: number;
}

export interface WyomingServiceInfo {
  name: string;
  description: string;
  version: string;
  languages: readonly string[];
  voices?: readonly { name: string; languages: readonly string[]; description?: string }[];
  wakeWords?: readonly string[];
  /** The speech-recognition model behind `onTranscribe`, as it is described to a client. */
  asrModel?: { name: string; description: string };
}

export interface WyomingBridgeOptions {
  /** Bind host — must be loopback or (when `lanOptIn: true`) a private LAN IP (default `127.0.0.1`). */
  host?: string;
  /** Explicit LAN bind opt-in; defaults to false (loopback only). */
  lanOptIn?: boolean;
  /** TCP listen port (default `10700`; pass `0` for ephemeral test port). */
  port?: number;
  /** Required authentication token / pre-shared key for satellite connections. */
  authToken?: string;
  /** Alias for `authToken` (pre-shared key). */
  psk?: string;
  /** Optional list of scoped/labeled authentication tokens. */
  tokens?: readonly (string | ListenerTokenInput)[];
  maxConnections?: number;
  maxConnectionsPerIp?: number;
  authTimeoutMs?: number;
  idleTimeoutMs?: number;
  requestTimeoutMs?: number;
  rateLimitPerMinute?: number;
  maxFramesPerMinute?: number;
  rateLimitNow?: () => number;
  maxResponseBytes?: number;
  maxTtsAudioBytes?: number;
  maxTranscriptBytes?: number;
  maxSocketBackpressureBytes?: number;
  bus?: WyomingEventBusLike;
  info?: Partial<WyomingServiceInfo>;
  /** Handles satellite ASR utterance audio (`pcm16le` buffer + audio format) -> transcript text. */
  onTranscribe?: (
    audioPcm: Buffer,
    format: WyomingAudioFormat,
    meta: { language?: string; remoteAddress: string },
  ) => Promise<{ text: string; language?: string }>;
  /**
   * Whether the model behind `onTranscribe` can be used now; asked each time the service is
   * described. Left out, a bridge with `onTranscribe` describes it as installed. A bridge
   * without `onTranscribe` never does.
   */
  asrInstalled?: () => boolean;
  /** Handles satellite TTS request -> PCM16 audio + format. */
  onSynthesize?: (
    text: string,
    options: {
      voice?: string;
      language?: string;
      remoteAddress: string;
      /**
       * Given where the satellite can hear speech while the rest is still being made. A handler
       * that can hands every part over in order and stops when it answers false; it returns the
       * whole all the same.
       */
      onAudio?: (part: Buffer, format: WyomingAudioFormat) => boolean;
    },
  ) => Promise<{ audioPcm: Buffer; format: WyomingAudioFormat }>;
  /** Optional wake/satellite event hook. */
  onSatelliteEvent?: (event: WyomingEvent, remoteAddress: string) => void;
  /**
   * Checked on every authenticated frame other than `describe` and `ping`. A non-null
   * reason (for example hands-off mode) refuses the frame with a `blocked` error, and the
   * frame reaches neither the event bus nor `onSatelliteEvent`.
   */
  inputGate?: () => string | null;
}

function withDeadline<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(message));
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** Encodes a Wyoming protocol event into JSON-line + optional data + binary payload bytes. */
export function encodeWyomingEvent(event: WyomingEvent): Buffer {
  const payload = event.payload && event.payload.length > 0 ? event.payload : null;
  const dataObj = event.data && Object.keys(event.data).length > 0 ? event.data : undefined;
  const headerObj: Record<string, unknown> = {
    type: event.type,
    version: event.version ?? WYOMING_PROTOCOL_VERSION,
  };
  if (dataObj) headerObj["data"] = dataObj;
  if (payload) headerObj["payload_length"] = payload.length;

  const headerBuf = Buffer.from(`${JSON.stringify(headerObj)}\n`, "utf8");
  return payload ? Buffer.concat([headerBuf, payload]) : headerBuf;
}

interface PendingWyomingFrame {
  type: string;
  version?: string;
  inlineData: Record<string, unknown>;
  dataLength: number;
  payloadLength: number;
}

/**
 * Incremental streaming parser for Wyoming JSON-over-TCP frames.
 * Handles arbitrary TCP segment boundaries and enforces strict frame-size limits.
 */
export class WyomingFrameParser {
  private buffer: Buffer = Buffer.alloc(0);
  private pending: PendingWyomingFrame | null = null;

  push(chunk: Buffer): WyomingEvent[] {
    if (chunk.length === 0) return [];
    if (this.buffer.length + chunk.length > MAX_PARSER_BUFFER_BYTES) {
      this.reset();
      throw new Error("Wyoming parser buffer exceeded maximum allowed size.");
    }
    this.buffer = this.buffer.length > 0 ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
    const events: WyomingEvent[] = [];

    for (;;) {
      if (!this.pending) {
        const nl = this.buffer.indexOf(0x0a);
        if (nl === -1) {
          if (this.buffer.length > MAX_HEADER_LINE_BYTES) {
            throw new Error("Wyoming header line exceeded maximum allowed size.");
          }
          break;
        }
        if (nl > MAX_HEADER_LINE_BYTES) {
          throw new Error("Wyoming header line exceeded maximum allowed size.");
        }
        const line = this.buffer.subarray(0, nl).toString("utf8").trim();
        this.buffer = this.buffer.subarray(nl + 1);
        if (!line) continue;

        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          throw new Error("Malformed Wyoming JSON header line.");
        }
        if (typeof parsed["type"] !== "string" || parsed["type"].trim().length === 0) {
          throw new Error("Wyoming event header missing required string \"type\".");
        }
        const frameType = parsed["type"].trim();
        if (frameType.length > MAX_TYPE_LENGTH) {
          throw new Error("Wyoming event type exceeded maximum allowed length.");
        }
        const dataLength =
          typeof parsed["data_length"] === "number" && Number.isInteger(parsed["data_length"])
            ? parsed["data_length"]
            : 0;
        const payloadLength =
          typeof parsed["payload_length"] === "number" && Number.isInteger(parsed["payload_length"])
            ? parsed["payload_length"]
            : 0;
        if (dataLength < 0 || dataLength > MAX_DATA_BYTES) {
          throw new Error(`Wyoming data_length ${dataLength} out of bounds.`);
        }
        if (payloadLength < 0 || payloadLength > MAX_PAYLOAD_BYTES) {
          throw new Error(`Wyoming payload_length ${payloadLength} out of bounds.`);
        }

        const inlineData =
          typeof parsed["data"] === "object" &&
          parsed["data"] !== null &&
          !Array.isArray(parsed["data"])
            ? { ...(parsed["data"] as Record<string, unknown>) }
            : {};
        if (Buffer.byteLength(JSON.stringify(inlineData), "utf8") + dataLength > MAX_DATA_BYTES) {
          throw new Error("Wyoming combined data payload exceeded maximum allowed size.");
        }
        this.pending = {
          type: frameType,
          ...(typeof parsed["version"] === "string" ? { version: parsed["version"] } : {}),
          inlineData,
          dataLength,
          payloadLength,
        };
      }

      const needed = this.pending.dataLength + this.pending.payloadLength;
      if (this.buffer.length < needed) break;

      let mergedData = this.pending.inlineData;
      let cursor = 0;
      if (this.pending.dataLength > 0) {
        const rawDataStr = this.buffer.subarray(0, this.pending.dataLength).toString("utf8");
        cursor = this.pending.dataLength;
        let extraData: unknown;
        try {
          extraData = JSON.parse(rawDataStr);
        } catch {
          throw new Error("Malformed Wyoming trailing data JSON payload.");
        }
        if (typeof extraData === "object" && extraData !== null && !Array.isArray(extraData)) {
          mergedData = { ...mergedData, ...(extraData as Record<string, unknown>) };
          if (Buffer.byteLength(JSON.stringify(mergedData), "utf8") > MAX_DATA_BYTES) {
            throw new Error("Wyoming merged data payload exceeded maximum allowed size.");
          }
        }
      }

      let payload: Buffer | undefined;
      if (this.pending.payloadLength > 0) {
        payload = Buffer.from(this.buffer.subarray(cursor, cursor + this.pending.payloadLength));
      }
      this.buffer = this.buffer.subarray(needed);

      events.push({
        type: this.pending.type,
        ...(this.pending.version ? { version: this.pending.version } : {}),
        ...(Object.keys(mergedData).length > 0 ? { data: mergedData } : {}),
        ...(payload ? { payload } : {}),
      });
      this.pending = null;
    }

    return events;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
    this.pending = null;
  }
}

/**
 * Authenticated, loopback/LAN-only Wyoming Protocol TCP server bridging ESP32 / Raspberry Pi
 * voice satellites to Astra Navi's ASR, TTS, and `LocalEventBus`.
 */
export class WyomingBridgeServer {
  private readonly host: string;
  private readonly lanOptIn: boolean;
  private readonly requestedPort: number;
  private readonly bus?: WyomingEventBusLike;
  private readonly info: WyomingServiceInfo;
  private readonly tokenRegistry: ListenerTokenRegistry;
  private readonly maxConnections: number;
  private readonly maxConnectionsPerIp: number;
  private readonly authTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxTtsAudioBytes: number;
  private readonly maxTranscriptBytes: number;
  private readonly maxSocketBackpressureBytes: number;
  private readonly preAuthLimiter: PerClientRateLimiter;
  private readonly controlLimiter: PerClientRateLimiter;
  private readonly frameLimiter: PerClientRateLimiter;
  private readonly onTranscribe?: WyomingBridgeOptions["onTranscribe"];
  private readonly asrInstalled?: WyomingBridgeOptions["asrInstalled"];
  private readonly onSynthesize?: WyomingBridgeOptions["onSynthesize"];
  private readonly onSatelliteEvent?: WyomingBridgeOptions["onSatelliteEvent"];
  private readonly inputGate?: WyomingBridgeOptions["inputGate"];
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  private readonly drainingSockets = new Set<Socket>();
  private readonly socketIps = new Map<Socket, string>();

  constructor(options: WyomingBridgeOptions = {}) {
    const rawHost = (options.host ?? "127.0.0.1").trim();
    this.lanOptIn = options.lanOptIn ?? false;
    const bindCheck = validateListenerBindHost("wyoming", rawHost, {
      lanOptIn: this.lanOptIn,
    });
    if (!bindCheck.ok) {
      throw new Error(
        `Refused non-LAN Wyoming bind host "${rawHost}": ${bindCheck.reason}`,
      );
    }
    this.host = bindCheck.host;
    this.requestedPort = options.port ?? 10_700;

    const tokenEntries: ListenerTokenInput[] = [];
    for (const entry of options.tokens ?? []) {
      if (typeof entry === "string") {
        tokenEntries.push({ token: entry });
      } else {
        tokenEntries.push(entry);
      }
    }
    if (options.authToken && options.authToken.trim()) {
      tokenEntries.push({
        id: "wyoming_primary",
        label: "Wyoming Auth Token",
        token: options.authToken.trim(),
      });
    }
    if (options.psk && options.psk.trim()) {
      tokenEntries.push({
        id: "wyoming_psk",
        label: "Wyoming PSK",
        token: options.psk.trim(),
      });
    }
    if (tokenEntries.length === 0) {
      throw new Error("WyomingBridgeServer requires an explicit non-empty authToken, psk, or tokens list.");
    }
    this.tokenRegistry = new ListenerTokenRegistry(tokenEntries, {
      defaultScopes: ["wyoming:satellite"],
    });

    this.maxConnections = Math.max(1, Math.trunc(options.maxConnections ?? DEFAULT_MAX_CONNECTIONS));
    this.maxConnectionsPerIp = Math.max(
      1,
      Math.trunc(options.maxConnectionsPerIp ?? DEFAULT_MAX_CONNECTIONS_PER_IP),
    );
    this.authTimeoutMs = Math.max(50, Math.trunc(options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS));
    this.idleTimeoutMs = Math.max(50, Math.trunc(options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS));
    this.requestTimeoutMs = Math.max(50, Math.trunc(options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS));
    this.maxResponseBytes = Math.max(
      1024,
      Math.trunc(options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES),
    );
    this.maxTtsAudioBytes = Math.max(
      1024,
      Math.trunc(options.maxTtsAudioBytes ?? DEFAULT_MAX_TTS_AUDIO_BYTES),
    );
    this.maxTranscriptBytes = Math.max(
      256,
      Math.trunc(options.maxTranscriptBytes ?? DEFAULT_MAX_TRANSCRIPT_BYTES),
    );
    this.maxSocketBackpressureBytes = Math.max(
      1024,
      Math.trunc(options.maxSocketBackpressureBytes ?? DEFAULT_MAX_BACKPRESSURE_BYTES),
    );

    const rateLimitPerMinute = Math.max(
      1,
      Math.trunc(options.rateLimitPerMinute ?? DEFAULT_RATE_LIMIT_PER_MIN),
    );
    const maxFramesPerMinute = Math.max(
      rateLimitPerMinute,
      Math.trunc(options.maxFramesPerMinute ?? DEFAULT_MAX_FRAMES_PER_MIN),
    );
    this.preAuthLimiter = new PerClientRateLimiter({
      limit: Math.max(rateLimitPerMinute, 30),
      windowMs: 60_000,
      now: options.rateLimitNow,
    });
    this.controlLimiter = new PerClientRateLimiter({
      limit: rateLimitPerMinute,
      windowMs: 60_000,
      now: options.rateLimitNow,
    });
    this.frameLimiter = new PerClientRateLimiter({
      limit: maxFramesPerMinute,
      windowMs: 60_000,
      now: options.rateLimitNow,
    });

    this.bus = options.bus;
    this.info = {
      name: options.info?.name ?? "Astra Navi Wyoming Bridge",
      description:
        options.info?.description ??
        "Local-first Wyoming ASR/TTS/Satellite bridge for ESP32 and Raspberry Pi voice satellites.",
      version: options.info?.version ?? "1.0.0",
      languages: options.info?.languages ?? ["en", "ja", "zh"],
      voices: options.info?.voices ?? [
        { name: "astra", languages: ["en", "ja", "zh"], description: "Astra Navi voice" },
      ],
      wakeWords: options.info?.wakeWords ?? ["astra"],
      asrModel: options.info?.asrModel ?? {
        name: "astra-multilingual-asr",
        description: "Speech recognition supplied by the host of this bridge",
      },
    };
    this.onTranscribe = options.onTranscribe;
    this.asrInstalled = options.asrInstalled;
    this.onSynthesize = options.onSynthesize;
    this.onSatelliteEvent = options.onSatelliteEvent;
    this.inputGate = options.inputGate;
  }

  isRemoteAddressAllowed(rawAddress: string | undefined): boolean {
    const remoteIp = normalizeClientIp(rawAddress);
    if (!remoteIp || remoteIp === "unknown") return false;
    if (!this.lanOptIn) {
      return isStrictLoopbackHost(remoteIp);
    }
    return isStrictLoopbackHost(remoteIp) || isPrivateLanHost(remoteIp);
  }

  async start(): Promise<{ host: string; port: number }> {
    if (this.server) {
      const addr = this.server.address() as AddressInfo | null;
      return { host: this.host, port: addr?.port ?? this.requestedPort };
    }
    if (this.tokenRegistry.size === 0) {
      throw new Error("WyomingBridgeServer requires an explicit non-empty authToken, psk, or tokens list.");
    }
    const bindCheck = validateListenerBindHost("wyoming", this.host, {
      lanOptIn: this.lanOptIn,
    });
    if (!bindCheck.ok) {
      throw new Error(`Refused Wyoming bind host "${this.host}": ${bindCheck.reason}`);
    }
    const server = createServer((socket) => this.handleConnection(socket));
    server.maxConnections = this.maxConnections;
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.requestedPort, this.host, () => {
        server.off("error", reject);
        resolve();
      });
    });

    const addr = server.address() as AddressInfo;
    return { host: this.host, port: addr.port };
  }

  address(): { host: string; port: number } | null {
    if (!this.server) return null;
    const addr = this.server.address() as AddressInfo | null;
    return addr ? { host: this.host, port: addr.port } : null;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const socket of this.sockets) {
      socket.destroy();
    }
    for (const socket of this.drainingSockets) {
      socket.destroy();
    }
    this.sockets.clear();
    this.drainingSockets.clear();
    this.socketIps.clear();
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  /** The host's answer to whether its speech model can be used now; no answer counts as yes. */
  private transcriberUsable(): boolean {
    try {
      return this.asrInstalled?.() ?? true;
    } catch {
      return false;
    }
  }

  private buildInfoEvent(): WyomingEvent {
    const attribution = {
      name: "Astra Navi",
      url: "https://github.com/bwiemz/astra-navi-desktop",
    };
    // Speech recognition is described as installed only where something can do it: a bridge
    // with no transcriber, or one whose model is not usable now, says so.
    const canTranscribe = this.onTranscribe !== undefined && this.transcriberUsable();
    return {
      type: "info",
      data: {
        asr: [
          {
            name: "astra-asr",
            description: this.info.description,
            installed: canTranscribe,
            version: this.info.version,
            attribution,
            models: [
              {
                name: this.info.asrModel?.name ?? "astra-multilingual-asr",
                description: this.info.asrModel?.description ?? "",
                installed: canTranscribe,
                version: this.info.version,
                attribution,
                languages: [...this.info.languages],
              },
            ],
          },
        ],
        tts: [
          {
            name: "astra-tts",
            description: this.info.description,
            installed: true,
            version: this.info.version,
            attribution,
            voices: (this.info.voices ?? []).map((v) => ({
              name: v.name,
              description: v.description ?? v.name,
              installed: true,
              version: this.info.version,
              attribution,
              languages: [...v.languages],
            })),
          },
        ],
        satellite: {
          name: this.info.name,
          description: this.info.description,
          installed: true,
          version: this.info.version,
          attribution,
          area: "lan-home",
          active_wake_words: [...(this.info.wakeWords ?? [])],
        },
      },
    };
  }

  private handleConnection(socket: Socket): void {
    const remoteIp = normalizeClientIp(socket.remoteAddress);
    if (!this.isRemoteAddressAllowed(socket.remoteAddress)) {
      socket.destroy();
      return;
    }

    if (this.sockets.size >= this.maxConnections) {
      socket.destroy();
      return;
    }
    let ipConnCount = 0;
    for (const ip of this.socketIps.values()) {
      if (ip === remoteIp) ipConnCount += 1;
    }
    if (ipConnCount >= this.maxConnectionsPerIp) {
      socket.destroy();
      return;
    }

    const connRate = this.preAuthLimiter.consume(`ip:${remoteIp}`);
    if (!connRate.allowed) {
      this.drainingSockets.add(socket);
      let drainTimer: ReturnType<typeof setTimeout> | null = null;
      const finishDrain = (): void => {
        if (drainTimer) {
          clearTimeout(drainTimer);
          drainTimer = null;
        }
        this.drainingSockets.delete(socket);
      };
      socket.once("close", finishDrain);
      socket.on("error", () => {
        finishDrain();
        if (!socket.destroyed) socket.destroy();
      });
      if (!socket.destroyed && socket.writable) {
        drainTimer = setTimeout(() => {
          drainTimer = null;
          if (!socket.destroyed) socket.destroy();
        }, 250);
        drainTimer.unref?.();
        try {
          socket.end(
            encodeWyomingEvent({
              type: "error",
              data: { code: "rate_limited", text: "Wyoming connection rate limit exceeded." },
            }),
          );
        } catch {
          finishDrain();
          socket.destroy();
        }
      } else {
        finishDrain();
        socket.destroy();
      }
      return;
    }

    this.sockets.add(socket);
    this.socketIps.set(socket, remoteIp);

    const parser = new WyomingFrameParser();
    let audioChunks: Buffer[] = [];
    let audioBytes = 0;
    let audioFormat: WyomingAudioFormat = { rate: 16_000, width: 2, channels: 1 };
    let pendingLanguage: string | undefined;
    let chain: Promise<void> = Promise.resolve();
    let authenticated = false;
    let verifiedToken: VerifiedListenerToken | null = null;
    let closed = false;
    let pendingFrames = 0;
    let authTimer: ReturnType<typeof setTimeout> | null = null;
    let forceDestroyTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      closed = true;
      if (authTimer) {
        clearTimeout(authTimer);
        authTimer = null;
      }
      if (forceDestroyTimer) {
        clearTimeout(forceDestroyTimer);
        forceDestroyTimer = null;
      }
      this.sockets.delete(socket);
      this.socketIps.delete(socket);
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);

    const writeEvent = (ev: WyomingEvent): boolean => {
      if (socket.destroyed || !socket.writable) return false;
      if (socket.writableLength > this.maxSocketBackpressureBytes) {
        closed = true;
        socket.destroy();
        return false;
      }
      const encoded = encodeWyomingEvent(ev);
      if (encoded.length > this.maxResponseBytes) {
        if (ev.type !== "error") {
          const errBuf = encodeWyomingEvent({
            type: "error",
            data: { code: "response_too_large", text: "Wyoming response exceeded maximum size." },
          });
          if (errBuf.length <= this.maxResponseBytes) {
            socket.write(errBuf);
          }
        }
        return false;
      }
      socket.write(encoded);
      return true;
    };

    const closeSocketWithFrame = (ev: WyomingEvent): void => {
      if (closed) return;
      closed = true;
      if (authTimer) {
        clearTimeout(authTimer);
        authTimer = null;
      }
      if (!socket.destroyed && socket.writable) {
        if (!forceDestroyTimer) {
          forceDestroyTimer = setTimeout(() => {
            forceDestroyTimer = null;
            if (!socket.destroyed) {
              socket.destroy();
            }
          }, 250);
          forceDestroyTimer.unref?.();
        }
        try {
          socket.end(encodeWyomingEvent(ev));
        } catch {
          if (forceDestroyTimer) {
            clearTimeout(forceDestroyTimer);
            forceDestroyTimer = null;
          }
          socket.destroy();
        }
      } else {
        socket.destroy();
      }
    };

    authTimer = setTimeout(() => {
      if (!authenticated && !closed) {
        closeSocketWithFrame({
          type: "error",
          data: { code: "auth_timeout", text: "Wyoming authentication timed out." },
        });
      }
    }, this.authTimeoutMs);
    authTimer.unref?.();

    socket.setTimeout(this.idleTimeoutMs);
    socket.on("timeout", () => {
      closed = true;
      socket.destroy();
    });

    const extractAuthCandidate = (data?: Record<string, unknown>): string | null => {
      if (!data) return null;
      for (const field of ["token", "authToken", "psk", "bearerToken"]) {
        const val = data[field];
        if (typeof val === "string" && val.trim().length > 0) {
          return val.trim();
        }
      }
      const authz = data["authorization"];
      if (typeof authz === "string") {
        return extractBearerToken(authz);
      }
      return null;
    };

    const processEvent = async (ev: WyomingEvent): Promise<void> => {
      if (closed) return;

      if (!authenticated) {
        const preAuthRate = this.preAuthLimiter.consume(`ip:${remoteIp}`);
        if (!preAuthRate.allowed) {
          closeSocketWithFrame({
            type: "error",
            data: { code: "rate_limited", text: "Wyoming authentication rate limit exceeded." },
          });
          return;
        }
        if (ev.type !== "auth" && ev.type !== "authenticate") {
          closeSocketWithFrame({
            type: "error",
            data: { code: "unauthorized", text: "Wyoming authentication required." },
          });
          return;
        }
        const candidate = extractAuthCandidate(ev.data);
        const verified = this.tokenRegistry.verify(candidate);
        if (!verified) {
          closeSocketWithFrame({
            type: "error",
            data: { code: "unauthorized", text: "Invalid Wyoming authentication credentials." },
          });
          return;
        }
        if (authTimer) {
          clearTimeout(authTimer);
          authTimer = null;
        }
        authenticated = true;
        verifiedToken = verified;
        writeEvent({
          type: "auth-ok",
          data: { authenticated: true, tokenId: verified.id },
        });
        return;
      }

      if (ev.type === "auth" || ev.type === "authenticate") {
        writeEvent({
          type: "auth-ok",
          data: { authenticated: true, tokenId: verifiedToken?.id ?? "unknown" },
        });
        return;
      }

      const clientKey = `ip:${remoteIp}|tok:${verifiedToken?.id ?? "unknown"}`;
      const limiter = ev.type === "audio-chunk" ? this.frameLimiter : this.controlLimiter;
      const rate = limiter.consume(clientKey);
      if (!rate.allowed) {
        closeSocketWithFrame({
          type: "error",
          data: { code: "rate_limited", text: "Wyoming rate limit exceeded." },
        });
        return;
      }

      if (ev.type !== "describe" && ev.type !== "ping") {
        const blockedReason = this.inputGate?.() ?? null;
        if (blockedReason !== null) {
          audioChunks = [];
          audioBytes = 0;
          writeEvent({
            type: "error",
            data: { code: "blocked", text: withoutSecrets(blockedReason) },
          });
          return;
        }
      }

      this.onSatelliteEvent?.(ev, remoteIp);
      if (this.bus) {
        this.bus.emit({
          source: "mqtt",
          topic: `wyoming/${ev.type}`,
          payload: {
            type: ev.type,
            remoteIp,
            data: scrubSecretsRecursive(ev.data ?? {}, withoutSecrets),
            payloadBytes: ev.payload?.length ?? 0,
          },
        });
      }

      switch (ev.type) {
        case "describe": {
          writeEvent(this.buildInfoEvent());
          return;
        }
        case "ping": {
          writeEvent({
            type: "pong",
            data: ev.data?.["text"] ? { text: String(ev.data["text"]) } : {},
          });
          return;
        }
        case "transcribe": {
          audioChunks = [];
          audioBytes = 0;
          pendingLanguage =
            typeof ev.data?.["language"] === "string" ? ev.data["language"] : undefined;
          return;
        }
        case "audio-start": {
          audioChunks = [];
          audioBytes = 0;
          audioFormat = {
            rate: Number(ev.data?.["rate"] ?? 16_000) || 16_000,
            width: Number(ev.data?.["width"] ?? 2) || 2,
            channels: Number(ev.data?.["channels"] ?? 1) || 1,
          };
          return;
        }
        case "audio-chunk": {
          if (ev.payload && ev.payload.length > 0) {
            if (audioBytes + ev.payload.length > MAX_UTTERANCE_AUDIO_BYTES) {
              writeEvent({
                type: "error",
                data: {
                  code: "audio_too_large",
                  text: "Satellite utterance audio exceeded maximum buffer size.",
                },
              });
              audioChunks = [];
              audioBytes = 0;
              return;
            }
            audioChunks.push(ev.payload);
            audioBytes += ev.payload.length;
          }
          return;
        }
        case "audio-stop": {
          const combined = Buffer.concat(audioChunks);
          audioChunks = [];
          audioBytes = 0;
          if (!this.onTranscribe) {
            // Nothing here turns sound into words: said so, not answered with no words as
            // if the sound had been heard and found empty.
            writeEvent({
              type: "error",
              data: {
                code: "not_available",
                text: "This bridge has no speech recognition, so the audio was not transcribed.",
              },
            });
            return;
          }
          let result: { text: string; language?: string };
          try {
            result = await withDeadline(
              this.onTranscribe(combined, audioFormat, {
                language: pendingLanguage,
                remoteAddress: remoteIp,
              }),
              this.requestTimeoutMs,
              "Wyoming transcribe request timed out.",
            );
          } catch (err) {
            const msg = withoutSecrets(err instanceof Error ? err.message : String(err));
            writeEvent({
              type: "error",
              data: {
                code: msg.includes("timed out") ? "request_timeout" : "handler_error",
                text: msg,
              },
            });
            return;
          }
          if (Buffer.byteLength(result.text, "utf8") > this.maxTranscriptBytes) {
            writeEvent({
              type: "error",
              data: {
                code: "response_too_large",
                text: "Transcript exceeded maximum response size.",
              },
            });
            return;
          }
          writeEvent({
            type: "transcript",
            data: {
              text: result.text,
              ...(result.language ? { language: result.language } : {}),
            },
          });
          return;
        }
        case "synthesize": {
          const text = typeof ev.data?.["text"] === "string" ? ev.data["text"].trim() : "";
          const voiceData = ev.data?.["voice"] as { name?: string; language?: string } | undefined;
          if (!text) {
            writeEvent({
              type: "error",
              data: { code: "empty_text", text: "synthesize requires non-empty text." },
            });
            return;
          }
          let synth: { audioPcm: Buffer; format: WyomingAudioFormat };
          try {
            synth = this.onSynthesize
              ? await withDeadline(
                  this.onSynthesize(text, {
                    voice: typeof voiceData?.name === "string" ? voiceData.name : undefined,
                    language: typeof voiceData?.language === "string" ? voiceData.language : undefined,
                    remoteAddress: remoteIp,
                  }),
                  this.requestTimeoutMs,
                  "Wyoming synthesize request timed out.",
                )
              : {
                  audioPcm: Buffer.alloc(0),
                  format: { rate: 24_000, width: 2, channels: 1 },
                };
          } catch (err) {
            const msg = withoutSecrets(err instanceof Error ? err.message : String(err));
            writeEvent({
              type: "error",
              data: {
                code: msg.includes("timed out") ? "request_timeout" : "handler_error",
                text: msg,
              },
            });
            return;
          }
          if (synth.audioPcm.length > this.maxTtsAudioBytes || synth.audioPcm.length > this.maxResponseBytes) {
            writeEvent({
              type: "error",
              data: {
                code: "response_too_large",
                text: "Synthesized audio exceeded maximum response size.",
              },
            });
            return;
          }
          writeEvent({
            type: "audio-start",
            data: {
              rate: synth.format.rate,
              width: synth.format.width,
              channels: synth.format.channels,
            },
          });
          const chunkSize = 16_384;
          for (let off = 0; off < synth.audioPcm.length; off += chunkSize) {
            const slice = synth.audioPcm.subarray(off, Math.min(synth.audioPcm.length, off + chunkSize));
            if (
              !writeEvent({
                type: "audio-chunk",
                data: {
                  rate: synth.format.rate,
                  width: synth.format.width,
                  channels: synth.format.channels,
                },
                payload: slice,
              })
            ) {
              return;
            }
          }
          writeEvent({ type: "audio-stop" });
          return;
        }
        default:
          return;
      }
    };

    socket.on("data", (chunk: Buffer) => {
      if (closed) return;
      let events: WyomingEvent[];
      try {
        events = parser.push(chunk);
      } catch (err) {
        closeSocketWithFrame({
          type: "error",
          data: {
            code: "protocol_error",
            text: withoutSecrets(err instanceof Error ? err.message : "Invalid Wyoming frame."),
          },
        });
        return;
      }
      for (const ev of events) {
        if (closed) break;
        if (pendingFrames >= DEFAULT_MAX_PENDING_FRAMES) {
          closeSocketWithFrame({
            type: "error",
            data: { code: "rate_limited", text: "Too many queued Wyoming frames." },
          });
          return;
        }
        pendingFrames += 1;
        chain = chain
          .then(() => processEvent(ev))
          .catch((err: unknown) => {
            writeEvent({
              type: "error",
              data: {
                code: "handler_error",
                text: withoutSecrets(err instanceof Error ? err.message : String(err)),
              },
            });
          })
          .finally(() => {
            pendingFrames = Math.max(0, pendingFrames - 1);
          });
      }
    });
  }
}

export interface WyomingTcpClientOptions {
  authToken?: string;
  psk?: string;
  maxResponseAudioBytes?: number;
  maxQueueSize?: number;
}

/** Lightweight loopback/LAN-only Wyoming TCP client for satellites and integration verification. */
export class WyomingTcpClient {
  private readonly host: string;
  private readonly port: number;
  private readonly authToken?: string;
  private readonly maxResponseAudioBytes: number;
  private readonly maxQueueSize: number;
  private socket: Socket | null = null;
  private readonly parser = new WyomingFrameParser();
  private readonly queue: WyomingEvent[] = [];
  private readonly waiters: { resolve: (ev: WyomingEvent) => void; reject: (err: Error) => void }[] = [];
  private streamError: Error | null = null;

  constructor(host: string, port: number, options: WyomingTcpClientOptions = {}) {
    if (!isStrictLoopbackHost(host) && !isPrivateLanHost(host)) {
      throw new Error(`Refused non-LAN Wyoming server host "${host}".`);
    }
    this.host = host;
    this.port = port;
    this.authToken = options.authToken?.trim() || options.psk?.trim() || undefined;
    this.maxResponseAudioBytes = Math.max(
      1024,
      Math.trunc(options.maxResponseAudioBytes ?? DEFAULT_MAX_TTS_AUDIO_BYTES),
    );
    this.maxQueueSize = Math.max(8, Math.trunc(options.maxQueueSize ?? 512));
  }

  private rejectAllWaiters(err: Error): void {
    this.streamError = err;
    while (this.waiters.length > 0) {
      const w = this.waiters.shift();
      w?.reject(err);
    }
  }

  async connect(timeoutMs = 5_000): Promise<void> {
    if (this.socket) return;
    this.streamError = null;
    await new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host: this.host, port: this.port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`Timed out connecting to Wyoming server ${this.host}:${this.port}.`));
      }, timeoutMs);
      socket.once("connect", () => {
        clearTimeout(timer);
        this.socket = socket;
        socket.on("data", (chunk: Buffer) => {
          let events: WyomingEvent[];
          try {
            events = this.parser.push(chunk);
          } catch (err) {
            const parseErr = err instanceof Error ? err : new Error(String(err));
            this.rejectAllWaiters(parseErr);
            socket.destroy();
            return;
          }
          for (const ev of events) {
            const waiter = this.waiters.shift();
            if (waiter) {
              waiter.resolve(ev);
            } else if (this.queue.length < this.maxQueueSize) {
              this.queue.push(ev);
            } else {
              this.rejectAllWaiters(new Error("WyomingTcpClient receive queue overflow."));
              socket.destroy();
              return;
            }
          }
        });
        socket.on("close", () => {
          this.rejectAllWaiters(new Error("Wyoming connection closed."));
        });
        socket.on("error", (err) => {
          this.rejectAllWaiters(err instanceof Error ? err : new Error(String(err)));
        });
        resolve();
      });
      socket.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    if (this.authToken) {
      await this.authenticate(this.authToken);
    }
  }

  async authenticate(token?: string): Promise<WyomingEvent> {
    const secret = token?.trim() || this.authToken;
    if (!secret) {
      throw new Error("WyomingTcpClient.authenticate requires a non-empty authToken.");
    }
    this.send({ type: "auth", data: { token: secret } });
    const reply = await this.nextEvent();
    if (reply.type === "error") {
      throw new Error(`Wyoming auth failed: ${String(reply.data?.["text"] ?? "unauthorized")}`);
    }
    return reply;
  }

  send(event: WyomingEvent): void {
    if (!this.socket || this.socket.destroyed) throw new Error("WyomingTcpClient is not connected.");
    this.socket.write(encodeWyomingEvent(event));
  }

  async nextEvent(timeoutMs = 5_000): Promise<WyomingEvent> {
    const queued = this.queue.shift();
    if (queued) return queued;
    if (this.streamError) throw this.streamError;
    return new Promise<WyomingEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === onResolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error("Timed out waiting for Wyoming response event."));
      }, timeoutMs);
      const onResolve = (ev: WyomingEvent): void => {
        clearTimeout(timer);
        resolve(ev);
      };
      const onReject = (err: Error): void => {
        clearTimeout(timer);
        reject(err);
      };
      this.waiters.push({ resolve: onResolve, reject: onReject });
    });
  }

  async describe(): Promise<WyomingEvent> {
    this.send({ type: "describe" });
    return this.nextEvent();
  }

  async transcribe(
    audioPcm: Buffer,
    format: WyomingAudioFormat = { rate: 16_000, width: 2, channels: 1 },
    language?: string,
  ): Promise<WyomingEvent> {
    this.send({
      type: "transcribe",
      ...(language ? { data: { language } } : {}),
    });
    this.send({ type: "audio-start", data: { ...format } });
    this.send({ type: "audio-chunk", data: { ...format }, payload: audioPcm });
    this.send({ type: "audio-stop" });
    return this.nextEvent();
  }

  async synthesize(
    text: string,
    voice?: { name?: string; language?: string },
  ): Promise<{ format: WyomingAudioFormat; audioPcm: Buffer }> {
    this.send({
      type: "synthesize",
      data: { text, ...(voice ? { voice } : {}) },
    });
    let format: WyomingAudioFormat = { rate: 24_000, width: 2, channels: 1 };
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for (;;) {
      const ev = await this.nextEvent();
      if (ev.type === "error") {
        throw new Error(`Wyoming synthesize error: ${String(ev.data?.["text"] ?? "unknown")}`);
      }
      if (ev.type === "audio-start") {
        format = {
          rate: Number(ev.data?.["rate"] ?? 24_000),
          width: Number(ev.data?.["width"] ?? 2),
          channels: Number(ev.data?.["channels"] ?? 1),
        };
      } else if (ev.type === "audio-chunk" && ev.payload) {
        totalBytes += ev.payload.length;
        if (totalBytes > this.maxResponseAudioBytes) {
          throw new Error("Wyoming synthesize audio response exceeded maximum allowed bytes.");
        }
        chunks.push(ev.payload);
      } else if (ev.type === "audio-stop") {
        return { format, audioPcm: Buffer.concat(chunks) };
      }
    }
  }

  async close(): Promise<void> {
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    if (socket.destroyed) return;
    await new Promise<void>((resolve) => {
      socket.once("close", () => resolve());
      socket.end();
    });
  }
}
