import { createHash, timingSafeEqual } from "node:crypto";
import type { LookupAddress, LookupOptions } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import {
  BluezAncsManager,
  type BluezAncsManagerOptions,
  type BluezAvailability,
} from "./ancs.ts";
import type { CompanionSenses } from "./companionSenses.ts";
import type { HouseholdRole } from "./household.ts";
import {
  isStrictTailscaleIp,
  isTailscaleMagicDnsHost,
  normalizeCertFingerprintSha256,
  requestPinnedTailscaleHttps,
  resolvePinnedTailscaleTarget,
  type PinnedTailscaleConnectOptions,
  type TailscaleLookupAllFn,
} from "./tailscaleMesh.ts";
import { withoutSecrets } from "./secrets.ts";
import { isPrivateLanHost, parseIpv6Groups } from "./workerMesh.ts";

/**
 * Phase 6 `C-7`: Opt-In Macro-Transition Ambient Home Assistant Engine.
 *
 * Security & UX invariants:
 * - Strictly opt-in (`enabled: false` by default) and owner-only (`actorRole === "owner"`).
 * - Strictly macro presence/activity transitions (`welcome_home`, `focus`, `gaming`, `away`);
 *   per-turn conversational mood signals are unconditionally rejected (`mood-strobing-forbidden`).
 * - Mandatory `>= 10 min` (`600_000 ms`) debounce floor + `30 s` signal hysteresis stability.
 * - Strict `scene.*` entity allowlist (`/^scene\.[a-z0-9_]{1,64}$/`); ONLY ever POSTs to
 *   `/api/services/scene/turn_on` with `{ entity_id }`.
 * - Strict private-LAN / pinned-Tailscale SSRF + 0-byte MITM TLS pinning guard (zero DNS
 *   rebinding, zero metadata/link-local/public/Funnel egress, zero HTTP bytes flushed on pin
 *   mismatch).
 * - Instant `< 50 ms` `handsOff` and vault/session lock kill aborting all in-flight sockets.
 * - Zero disk writes, zero plaintext secrets in config/logs; Bearer token is fetched on-demand
 *   from OS keyring (`AMBIENT_HA_SECRET_KEY`).
 */

/** Hard minimum debounce interval between Home Assistant macro scene transitions (10 minutes). */
export const AMBIENT_MIN_DEBOUNCE_MS = 10 * 60 * 1000;

/** Default signal stability hysteresis window before declaring a macro transition (30 seconds). */
export const AMBIENT_DEFAULT_HYSTERESIS_MS = 30_000;

/** OS keyring / sealed-config secret path constant for `p6-integrator` (`configSecrets.ts`). */
export const AMBIENT_HA_SECRET_KEY = "ambientPresence.homeAssistantToken" as const;

/** Strict allowlist regex for Home Assistant scene entity IDs. */
export const AMBIENT_HA_SCENE_ID_RE = /^scene\.[a-z0-9_]{1,64}$/;

/** Hardcoded Home Assistant service endpoint path — never user-configurable. */
export const AMBIENT_HA_SCENE_TURN_ON_PATH = "/api/services/scene/turn_on" as const;

export const AMBIENT_MACRO_STATES = ["welcome_home", "focus", "gaming", "away"] as const;
export type AmbientMacroState = (typeof AMBIENT_MACRO_STATES)[number];

export type AmbientSceneMap = Partial<Record<AmbientMacroState, string>>;

export type AmbientAttentionState = "focus" | "idle" | "active";
export type AmbientPhonePresence = "home" | "away";

/** Support-bundle forbidden field names for `p6-integrator` (`supportBundle.ts`). */
export const AMBIENT_HA_FORBIDDEN_BUNDLE_FIELDS = [
  "homeAssistantToken",
  "home_assistant_token",
  "ambientPresenceToken",
  "ambientHaToken",
  "homeAssistantUrl",
  "home_assistant_url",
] as const;

const HA_JSON_FIELD_RE =
  /("(?:ambientPresence\.)?(?:homeAssistantToken|home_assistant_token|ambientHaToken)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi;
const HA_KV_FIELD_RE =
  /\b((?:ambientPresence\.)?(?:homeAssistantToken|home_assistant_token|ambientHaToken)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;)}\]]+)/gi;
const HA_AUTH_BEARER_RE = /\b(Authorization\s*:\s*Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const HA_BEARER_JWT_RE =
  /\b(Bearer\s+)eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gi;
const HA_BARE_JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;

/**
 * Linear-time redaction patterns for Home Assistant long-lived tokens, Bearer headers, and
 * `homeAssistantToken` fields — exported for `p6-integrator` to wire into `supportBundle.ts`.
 */
export const AMBIENT_HA_REDACTION_PATTERNS: readonly RegExp[] = Object.freeze([
  HA_JSON_FIELD_RE,
  HA_KV_FIELD_RE,
  HA_AUTH_BEARER_RE,
  HA_BEARER_JWT_RE,
  HA_BARE_JWT_RE,
]);

const HA_SECRET_REPLACEMENT = "[redacted-ha-secret]";

/**
 * Redacts Home Assistant tokens, Bearer authorization headers, and `homeAssistantToken`
 * assignments from any diagnostic text or error string (pure, stateless, linear-time).
 */
export function redactAmbientHaSecrets(
  text: string,
  extraTokenLiterals: readonly string[] = [],
): string {
  if (!text) return text;
  let out = text;

  // Apply structured capture-preserving redactions using fresh RegExp instances (stateless).
  out = out.replace(new RegExp(HA_JSON_FIELD_RE.source, "gi"), `$1"${HA_SECRET_REPLACEMENT}"`);
  out = out.replace(new RegExp(HA_KV_FIELD_RE.source, "gi"), `$1${HA_SECRET_REPLACEMENT}`);
  out = out.replace(new RegExp(HA_AUTH_BEARER_RE.source, "gi"), `$1${HA_SECRET_REPLACEMENT}`);
  out = out.replace(new RegExp(HA_BEARER_JWT_RE.source, "gi"), `$1${HA_SECRET_REPLACEMENT}`);
  out = out.replace(new RegExp(HA_BARE_JWT_RE.source, "g"), HA_SECRET_REPLACEMENT);

  for (const literal of extraTokenLiterals) {
    const clean = literal.trim();
    if (clean.length >= 4 && out.includes(clean)) {
      out = out.split(clean).join(HA_SECRET_REPLACEMENT);
    }
  }
  return out;
}

/** Clamps a requested debounce interval strictly to `>= AMBIENT_MIN_DEBOUNCE_MS` (10 minutes). */
export function clampAmbientDebounceMs(requestedMs?: number): number {
  if (typeof requestedMs !== "number" || !Number.isFinite(requestedMs)) {
    return AMBIENT_MIN_DEBOUNCE_MS;
  }
  return Math.max(AMBIENT_MIN_DEBOUNCE_MS, Math.trunc(requestedMs));
}

/** Clamps a requested hysteresis stability window to a safe non-negative integer. */
export function clampAmbientHysteresisMs(requestedMs?: number): number {
  if (typeof requestedMs !== "number" || !Number.isFinite(requestedMs)) {
    return AMBIENT_DEFAULT_HYSTERESIS_MS;
  }
  return Math.max(0, Math.min(AMBIENT_MIN_DEBOUNCE_MS, Math.trunc(requestedMs)));
}

/**
 * Strict allowlist validator for Home Assistant scene entity IDs (`/^scene\.[a-z0-9_]{1,64}$/`).
 * Rejects `lock.*`, `alarm_control_panel.*`, `switch.*`, `shell_command.*`, `script.*`,
 * path traversal, uppercase, whitespace, and arbitrary service names.
 */
export function validateAmbientSceneId(
  sceneId: unknown,
): { ok: true; sceneId: string } | { ok: false; reason: string } {
  if (typeof sceneId !== "string" || !AMBIENT_HA_SCENE_ID_RE.test(sceneId)) {
    const preview =
      typeof sceneId === "string"
        ? sceneId.replace(/[\r\n]/g, " ").slice(0, 64)
        : String(typeof sceneId);
    return {
      ok: false,
      reason: `Refused Home Assistant entity "${preview}": only scene.<lowercase_snake_case> IDs matching /^scene\\.[a-z0-9_]{1,64}$/ are allowed.`,
    };
  }
  return { ok: true, sceneId };
}

/** Validates an entire macro-state -> `scene.*` mapping table, failing closed on any bad entry. */
export function validateAmbientSceneMap(
  scenes: AmbientSceneMap,
): { ok: true; scenes: AmbientSceneMap } | { ok: false; reason: string } {
  const validated: AmbientSceneMap = {};
  for (const [stateKey, rawSceneId] of Object.entries(scenes)) {
    if (!AMBIENT_MACRO_STATES.includes(stateKey as AmbientMacroState)) {
      return {
        ok: false,
        reason: `Refused unknown ambient macro state "${stateKey}".`,
      };
    }
    if (rawSceneId === undefined) continue;
    const checked = validateAmbientSceneId(rawSceneId);
    if (!checked.ok) return checked;
    validated[stateKey as AmbientMacroState] = checked.sceneId;
  }
  return { ok: true, scenes: validated };
}

/** Input payload for deterministic macro-state fusion. */
export interface AmbientMacroInput {
  phonePresence: AmbientPhonePresence;
  gameActive: boolean;
  attentionState: AmbientAttentionState;
  ancsConnected?: boolean;
}

/**
 * Deterministic macro-state fusion with strict precedence:
 * `away` > `gaming` > `focus` > `welcome_home`.
 */
export function deriveAmbientMacroState(input: AmbientMacroInput): AmbientMacroState {
  if (input.phonePresence === "away") return "away";
  if (input.gameActive) return "gaming";
  if (input.attentionState === "focus") return "focus";
  return "welcome_home";
}

// ---------- Strict Private-LAN / Pinned-Tailscale SSRF + 0-Byte MITM Transport ----------

export type HomeAssistantLookupAllFn = TailscaleLookupAllFn;

export type HomeAssistantEndpointValidationResult =
  | {
      ok: true;
      mode: "tailscale";
      protocol: "https:";
      host: string;
      port: number;
      normalizedOrigin: string;
      certSha256: string;
    }
  | {
      ok: true;
      mode: "lan";
      protocol: "http:" | "https:";
      host: string;
      port: number;
      normalizedOrigin: string;
      certSha256: string | null;
    }
  | {
      ok: false;
      code:
        | "invalid-url"
        | "forbidden-url-parts"
        | "disallowed-host"
        | "insecure-tailscale-http"
        | "missing-tailscale-pin"
        | "invalid-cert-pin"
        | "tls-pin-on-http";
      reason: string;
    };

function isStrictRfc1918OrLoopbackIpv4(ip: string): boolean {
  if (isIP(ip) !== 4) return false;
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a = -1, b = -1] = parts;
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/**
 * Strictly true ONLY for loopback (`127.0.0.0/8`, `::1`), RFC1918 IPv4 (`10/8`, `172.16/12`,
 * `192.168/16`), IPv4-mapped loopback/RFC1918, or RFC 4193 IPv6 ULA (`fc00::/7`, excluding
 * Tailscale `fd7a:115c:a1e0::/48` which must take the pinned Tailscale path).
 * Explicitly rejects `169.254.0.0/16`, `fe80::/10`, `0.0.0.0`, multicast, and all public IPs.
 */
export function isStrictPrivateLanOrLoopbackIp(ip: string): boolean {
  const clean = ip.trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (!clean || clean.includes("%")) return false;
  if (isStrictTailscaleIp(clean)) return false;
  if (!isPrivateLanHost(clean)) return false;

  const kind = isIP(clean);
  if (kind === 4) {
    return isStrictRfc1918OrLoopbackIpv4(clean);
  }
  if (kind === 6) {
    const groups = parseIpv6Groups(clean);
    if (!groups) return false;
    const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
    // Loopback ::1
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) {
      return true;
    }
    // IPv4-mapped ::ffff:a.b.c.d
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
      const v4 = `${(g6 >>> 8) & 0xff}.${g6 & 0xff}.${(g7 >>> 8) & 0xff}.${g7 & 0xff}`;
      return isStrictRfc1918OrLoopbackIpv4(v4);
    }
    // RFC 4193 ULA fc00::/7 (excluding link-local fe80::/10 and multicast ff00::/8)
    return (g0 & 0xfe00) === 0xfc00;
  }
  return false;
}

function canonicalIpKey(ip: string): string | null {
  const clean = ip.trim().replace(/^\[|\]$/g, "").toLowerCase();
  const kind = isIP(clean);
  if (kind === 4) return clean;
  if (kind === 6) {
    const groups = parseIpv6Groups(clean);
    if (!groups) return null;
    return groups.map((g) => g.toString(16).padStart(4, "0")).join(":");
  }
  return null;
}

/**
 * Fail-closed validator for Home Assistant endpoint URLs & optional 64-hex TLS certificate pins.
 * - `*.ts.net` and Tailscale overlay IPs (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) MUST use
 *   `https://` + a valid 64-hex DER SHA-256 certificate pin (`resolvePinnedTailscaleTarget`).
 * - Local LAN/loopback hosts MUST pass `isPrivateLanHost()` and reject public/metadata/link-local
 *   hosts, embedded credentials, paths, queries, and downgraded `http://` + TLS pins.
 */
export function validateHomeAssistantEndpoint(
  rawUrl: string,
  rawCertSha256?: string | null,
): HomeAssistantEndpointValidationResult {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed || trimmed.length > 1024) {
    return {
      ok: false,
      code: "invalid-url",
      reason: "Home Assistant endpoint URL must be a non-empty http:// or https:// URL.",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      code: "invalid-url",
      reason: "Malformed Home Assistant endpoint URL.",
    };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      code: "invalid-url",
      reason: `Unsupported Home Assistant URL scheme "${parsed.protocol}".`,
    };
  }

  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname && parsed.pathname !== "/")
  ) {
    return {
      ok: false,
      code: "forbidden-url-parts",
      reason:
        "Home Assistant endpoint URL must contain only scheme://host[:port] with no credentials, path, query, or fragment.",
    };
  }

  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      ok: false,
      code: "invalid-url",
      reason: `Home Assistant port (${port}) must be between 1 and 65535.`,
    };
  }

  let normalizedPin: string | null = null;
  if (rawCertSha256 !== undefined && rawCertSha256 !== null && rawCertSha256.trim() !== "") {
    normalizedPin = normalizeCertFingerprintSha256(rawCertSha256);
    if (!normalizedPin) {
      return {
        ok: false,
        code: "invalid-cert-pin",
        reason: "Home Assistant TLS certificate pin must be a valid 64-hex DER SHA-256 digest.",
      };
    }
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  const hostForOrigin = isIP(host) === 6 ? `[${host}]` : host;
  const normalizedOrigin = `${parsed.protocol}//${hostForOrigin}:${port}`;

  const isTsMagicDns = isTailscaleMagicDnsHost(host);
  const isTsIp = isStrictTailscaleIp(host);
  if (isTsMagicDns || isTsIp) {
    if (parsed.protocol !== "https:") {
      return {
        ok: false,
        code: "insecure-tailscale-http",
        reason: `Refused plaintext ${parsed.protocol} Tailscale Home Assistant endpoint "${host}": pinned https:// is strictly required.`,
      };
    }
    if (!normalizedPin) {
      return {
        ok: false,
        code: "missing-tailscale-pin",
        reason: `Refused Tailscale Home Assistant endpoint "${host}": a 64-hex DER SHA-256 certificate pin is strictly required.`,
      };
    }
    return {
      ok: true,
      mode: "tailscale",
      protocol: "https:",
      host,
      port,
      normalizedOrigin,
      certSha256: normalizedPin,
    };
  }

  // Local LAN / loopback validation (strictly rejects public hosts, 169.254/16, fe80::/10, etc.)
  const ipKind = isIP(host);
  const hostAllowed =
    ipKind === 4 || ipKind === 6
      ? isStrictPrivateLanOrLoopbackIp(host)
      : isPrivateLanHost(host);
  if (!hostAllowed) {
    return {
      ok: false,
      code: "disallowed-host",
      reason: `Refused Home Assistant host "${host}": only private LAN/loopback (RFC1918, loopback, *.local) or pinned Tailscale (*.ts.net, 100.64.0.0/10, fd7a:115c:a1e0::/48) targets are permitted.`,
    };
  }

  if (parsed.protocol === "http:" && normalizedPin) {
    return {
      ok: false,
      code: "tls-pin-on-http",
      reason: `Refused plaintext http:// Home Assistant target "${host}" with a TLS certificate pin; use https://.`,
    };
  }

  return {
    ok: true,
    mode: "lan",
    protocol: parsed.protocol,
    host,
    port,
    normalizedOrigin,
    certSha256: normalizedPin,
  };
}

interface ResolvedLanTarget {
  host: string;
  port: number;
  protocol: "http:" | "https:";
  certSha256: string | null;
  addresses: readonly LookupAddress[];
  pinnedIpKeys: ReadonlySet<string>;
  lookup: LookupFunction;
}

async function resolvePrivateLanTarget(
  validated: Extract<HomeAssistantEndpointValidationResult, { ok: true; mode: "lan" }>,
  lookupAll?: HomeAssistantLookupAllFn,
): Promise<ResolvedLanTarget> {
  const verifiedAddresses: LookupAddress[] = [];
  const seenKeys = new Set<string>();
  const ipKind = isIP(validated.host);

  if (ipKind === 4 || ipKind === 6) {
    if (!isStrictPrivateLanOrLoopbackIp(validated.host)) {
      throw new Error(
        `Refused Home Assistant IP "${validated.host}": not a private LAN or loopback address.`,
      );
    }
    const key = canonicalIpKey(validated.host);
    if (!key) throw new Error(`Invalid Home Assistant IP "${validated.host}".`);
    seenKeys.add(key);
    verifiedAddresses.push({ address: validated.host, family: ipKind });
  } else {
    const resolver: HomeAssistantLookupAllFn =
      lookupAll ?? (async (hostname: string) => dnsLookup(hostname, { all: true, verbatim: true }));
    const rawRecords = await resolver(validated.host);
    if (!Array.isArray(rawRecords) || rawRecords.length === 0) {
      throw new Error(
        `Refused Home Assistant host "${validated.host}": DNS resolution returned no addresses.`,
      );
    }
    for (const entry of rawRecords) {
      const addr = (typeof entry === "string" ? entry : entry?.address ?? "")
        .trim()
        .replace(/^\[|\]$/g, "");
      const detectedFamily = isIP(addr);
      if (
        (detectedFamily !== 4 && detectedFamily !== 6) ||
        !isStrictPrivateLanOrLoopbackIp(addr)
      ) {
        throw new Error(
          `Refused Home Assistant host "${validated.host}": resolved to disallowed non-private/metadata/link-local address "${addr || "unknown"}".`,
        );
      }
      if (
        typeof entry !== "string" &&
        entry.family !== undefined &&
        entry.family !== 0 &&
        entry.family !== detectedFamily
      ) {
        throw new Error(
          `Refused Home Assistant host "${validated.host}": mismatched DNS family (${entry.family}) for "${addr}".`,
        );
      }
      const key = canonicalIpKey(addr);
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);
      verifiedAddresses.push({ address: addr, family: detectedFamily });
    }
    if (verifiedAddresses.length === 0) {
      throw new Error(
        `Refused Home Assistant host "${validated.host}": no valid private LAN/loopback addresses found.`,
      );
    }
  }

  const host = validated.host;
  const pinnedLookup: LookupFunction = (
    requestedHost: string,
    options: LookupOptions,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number,
    ) => void,
  ): void => {
    const cleanReq = requestedHost.trim().replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
    if (cleanReq !== host) {
      const err = Object.assign(
        new Error(`Pinned LAN lookup refused mismatched hostname "${requestedHost}".`),
        { code: "ENOTFOUND" },
      ) as NodeJS.ErrnoException;
      queueMicrotask(() => callback(err, ""));
      return;
    }
    const reqFamily = options?.family;
    const candidates =
      reqFamily === 4 || reqFamily === 6
        ? verifiedAddresses.filter((entry) => entry.family === reqFamily)
        : verifiedAddresses;
    if (candidates.length === 0) {
      const err = Object.assign(
        new Error(`Pinned LAN lookup found no IPv${String(reqFamily)} address for "${host}".`),
        { code: "ENOTFOUND" },
      ) as NodeJS.ErrnoException;
      queueMicrotask(() => callback(err, ""));
      return;
    }
    if (options?.all) {
      const list = candidates.map((entry) => ({ address: entry.address, family: entry.family }));
      queueMicrotask(() => callback(null, list));
      return;
    }
    const chosen = candidates[0];
    if (!chosen) {
      const err = Object.assign(new Error(`No pinned LAN address for "${host}".`), {
        code: "ENOTFOUND",
      }) as NodeJS.ErrnoException;
      queueMicrotask(() => callback(err, ""));
      return;
    }
    queueMicrotask(() => callback(null, chosen.address, chosen.family));
  };

  return {
    host,
    port: validated.port,
    protocol: validated.protocol,
    certSha256: validated.certSha256,
    addresses: Object.freeze(verifiedAddresses),
    pinnedIpKeys: seenKeys,
    lookup: pinnedLookup,
  };
}

export interface HomeAssistantSceneDispatchResult {
  statusCode: number;
  sceneId: string;
  endpointMode: "tailscale" | "lan";
  remoteAddress: string;
  certSha256?: string;
}

interface ActiveDispatchTracker {
  registerRequest(req: ClientRequest): () => void;
  registerSocket(socket: Socket): () => void;
}

const DEFAULT_HA_REQUEST_TIMEOUT_MS = 8_000;
const MAX_HA_RESPONSE_BYTES = 128 * 1024;

function createAbortError(message = "Home Assistant scene dispatch aborted."): Error {
  return Object.assign(new Error(message), { name: "AbortError", code: "ABORT_ERR" });
}

function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === "AbortError" ||
    (error as NodeJS.ErrnoException).code === "ABORT_ERR" ||
    error.message.includes("aborted")
  );
}

async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    throw createAbortError();
  }
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      promise.catch(() => undefined);
      reject(createAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  abortPromise.catch(() => undefined);
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
      onAbort = null;
    }
  }
}

async function dispatchHomeAssistantSceneTurnOn(params: {
  endpointUrl: string;
  certSha256?: string | null;
  sceneId: string;
  token: string;
  timeoutMs: number;
  signal: AbortSignal;
  lookupAll?: HomeAssistantLookupAllFn;
  tailscaleCreateConnection?: (options: PinnedTailscaleConnectOptions) => TLSSocket;
  tracker?: ActiveDispatchTracker;
}): Promise<HomeAssistantSceneDispatchResult> {
  if (params.signal.aborted) {
    throw Object.assign(new Error("Home Assistant scene dispatch aborted."), {
      name: "AbortError",
      code: "ABORT_ERR",
    });
  }

  const sceneCheck = validateAmbientSceneId(params.sceneId);
  if (!sceneCheck.ok) {
    throw new Error(sceneCheck.reason);
  }

  const endpointCheck = validateHomeAssistantEndpoint(params.endpointUrl, params.certSha256);
  if (!endpointCheck.ok) {
    throw new Error(endpointCheck.reason);
  }

  const bodyBuf = Buffer.from(JSON.stringify({ entity_id: sceneCheck.sceneId }), "utf8");
  const headers: Record<string, string | number> = {
    Authorization: `Bearer ${params.token}`,
    "Content-Type": "application/json",
    Accept: "application/json",
    "Content-Length": bodyBuf.byteLength,
  };

  // Route 1: Tailscale (*.ts.net or 100.64.0.0/10 or fd7a:115c:a1e0::/48) -> strictly use
  // resolvePinnedTailscaleTarget + requestPinnedTailscaleHttps from src/core/tailscaleMesh.ts.
  if (endpointCheck.mode === "tailscale") {
    const pin = endpointCheck.certSha256;
    if (!pin) {
      throw new Error("Tailscale Home Assistant target strictly requires a 64-hex SHA-256 pin.");
    }
    // Pre-validate DNS & Tailscale IP range via resolvePinnedTailscaleTarget (raced against
    // AbortSignal so slow DNS never delays < 50 ms handsOff/locked kill; single DNS lookup
    // memoized for requestPinnedTailscaleHttps to guarantee zero TOCTOU DNS rebinding).
    const resolvedTs = await raceWithAbort(
      resolvePinnedTailscaleTarget(
        `${endpointCheck.normalizedOrigin}${AMBIENT_HA_SCENE_TURN_ON_PATH}`,
        pin,
        {
          ...(params.lookupAll ? { lookupAll: params.lookupAll } : {}),
        },
      ),
      params.signal,
    );
    const memoizedTsLookup: TailscaleLookupAllFn = async () => resolvedTs.addresses;
    if (params.signal.aborted) {
      throw createAbortError();
    }

    const pinnedTsKeys = new Set<string>(
      resolvedTs.addresses
        .map((entry) => canonicalIpKey(entry.address))
        .filter((k): k is string => k !== null),
    );

    const activeSockets = new Set<TLSSocket>();
    const abortErr = (): Error =>
      Object.assign(new Error("Home Assistant scene dispatch aborted."), {
        name: "AbortError",
        code: "ABORT_ERR",
      });

    const onAbort = (): void => {
      for (const sock of activeSockets) {
        sock.destroy(abortErr());
      }
      activeSockets.clear();
    };
    params.signal.addEventListener("abort", onAbort, { once: true });

    const abortRace = new Promise<never>((_resolve, reject) => {
      if (params.signal.aborted) {
        reject(abortErr());
      } else {
        params.signal.addEventListener("abort", () => reject(abortErr()), { once: true });
      }
    });
    // Prevent unhandled rejection if request finishes first.
    abortRace.catch(() => undefined);

    try {
      const requestPromise = requestPinnedTailscaleHttps({
        endpointUrl: `${endpointCheck.normalizedOrigin}${AMBIENT_HA_SCENE_TURN_ON_PATH}`,
        expectedCertSha256: pin,
        method: "POST",
        path: AMBIENT_HA_SCENE_TURN_ON_PATH,
        headers,
        body: bodyBuf,
        timeoutMs: params.timeoutMs,
        maxResponseBytes: MAX_HA_RESPONSE_BYTES,
        lookupAll: memoizedTsLookup,
        createConnection: (dialOpts) => {
          const sock = params.tailscaleCreateConnection
            ? params.tailscaleCreateConnection(dialOpts)
            : tlsConnect({
                host: dialOpts.host,
                port: dialOpts.port,
                ...(dialOpts.servername ? { servername: dialOpts.servername } : {}),
                lookup: dialOpts.lookup,
                rejectUnauthorized: false,
              });
          activeSockets.add(sock);
          const untrack = params.tracker?.registerSocket(sock);
          const cleanupSock = (): void => {
            activeSockets.delete(sock);
            untrack?.();
          };
          sock.once("close", cleanupSock);
          if (!params.tailscaleCreateConnection) {
            sock.once("secureConnect", () => {
              const remote = sock.remoteAddress ?? "";
              const key = remote ? canonicalIpKey(remote) : null;
              if (!remote || !isStrictTailscaleIp(remote) || !key || !pinnedTsKeys.has(key)) {
                sock.destroy(
                  new Error(
                    `Refused Tailscale Home Assistant target "${resolvedTs.host}": connected to unpinned/non-Tailscale address "${remote || "unknown"}".`,
                  ),
                );
              }
            });
          }
          if (params.signal.aborted) {
            sock.destroy(abortErr());
          }
          return sock;
        },
      });

      const resp = await Promise.race([requestPromise, abortRace]);
      if (resp.statusCode < 200 || resp.statusCode >= 300) {
        throw new Error(`Home Assistant scene dispatch returned HTTP ${resp.statusCode}.`);
      }
      return {
        statusCode: resp.statusCode,
        sceneId: sceneCheck.sceneId,
        endpointMode: "tailscale",
        remoteAddress: resp.remoteAddress,
        certSha256: resp.certSha256,
      };
    } finally {
      params.signal.removeEventListener("abort", onAbort);
      activeSockets.clear();
    }
  }

  // Route 2: Local Private LAN / Loopback with TOCTOU-free pinned DNS (raced against AbortSignal
  // so slow .local/LAN DNS never delays < 50 ms handsOff/locked kill) + 0-byte MITM TLS pin check.
  const resolvedLan = await raceWithAbort(
    resolvePrivateLanTarget(endpointCheck, params.lookupAll),
    params.signal,
  );
  if (params.signal.aborted) {
    throw createAbortError();
  }

  const expectedPinBuf = resolvedLan.certSha256
    ? Buffer.from(resolvedLan.certSha256, "hex")
    : null;

  return await new Promise<HomeAssistantSceneDispatchResult>((resolveReq, rejectReq) => {
    let settled = false;
    let verifiedRemoteAddress = resolvedLan.addresses[0]?.address ?? resolvedLan.host;
    let verifiedCertSha256: string | undefined;
    let untrackReq: (() => void) | undefined;
    let untrackSock: (() => void) | undefined;

    const cleanup = (): void => {
      params.signal.removeEventListener("abort", onAbort);
      untrackReq?.();
      untrackSock?.();
      untrackReq = undefined;
      untrackSock = undefined;
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectReq(err);
    };

    const succeed = (res: HomeAssistantSceneDispatchResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveReq(res);
    };

    const handleResponse = (res: IncomingMessage): void => {
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        total += chunk.byteLength;
        if (total > MAX_HA_RESPONSE_BYTES) {
          const err = new Error(
            `Home Assistant response from "${resolvedLan.host}:${resolvedLan.port}" exceeded ${MAX_HA_RESPONSE_BYTES} byte cap.`,
          );
          req.destroy(err);
          fail(err);
        }
      });
      res.on("error", (err) => fail(err));
      res.on("end", () => {
        const statusCode = res.statusCode ?? 0;
        if (statusCode < 200 || statusCode >= 300) {
          fail(new Error(`Home Assistant scene dispatch returned HTTP ${statusCode}.`));
          return;
        }
        succeed({
          statusCode,
          sceneId: sceneCheck.sceneId,
          endpointMode: "lan",
          remoteAddress: verifiedRemoteAddress,
          ...(verifiedCertSha256 ? { certSha256: verifiedCertSha256 } : {}),
        });
      });
    };

    const req =
      resolvedLan.protocol === "https:"
        ? httpsRequest(
            {
              hostname: resolvedLan.host,
              port: resolvedLan.port,
              path: AMBIENT_HA_SCENE_TURN_ON_PATH,
              method: "POST",
              rejectUnauthorized: expectedPinBuf === null,
              agent: false,
              timeout: params.timeoutMs,
              lookup: resolvedLan.lookup,
              headers,
            },
            handleResponse,
          )
        : httpRequest(
            {
              hostname: resolvedLan.host,
              port: resolvedLan.port,
              path: AMBIENT_HA_SCENE_TURN_ON_PATH,
              method: "POST",
              agent: false,
              timeout: params.timeoutMs,
              lookup: resolvedLan.lookup,
              headers,
            },
            handleResponse,
          );

    untrackReq = params.tracker?.registerRequest(req);

    const onAbort = (): void => {
      const err = Object.assign(new Error("Home Assistant scene dispatch aborted."), {
        name: "AbortError",
        code: "ABORT_ERR",
      });
      req.destroy(err);
      fail(err);
    };

    if (params.signal.aborted) {
      onAbort();
      return;
    }
    params.signal.addEventListener("abort", onAbort, { once: true });

    const verifyRemoteIp = (addr: string | undefined): string | null => {
      if (!addr) return null;
      const key = canonicalIpKey(addr);
      if (!key || !resolvedLan.pinnedIpKeys.has(key) || !isStrictPrivateLanOrLoopbackIp(addr)) {
        return null;
      }
      return addr;
    };

    const attachSocket = (socket: Socket): void => {
      untrackSock = params.tracker?.registerSocket(socket);
      socket.once("lookup", (lookupErr: NodeJS.ErrnoException | null, address: string) => {
        if (lookupErr) return;
        if (!verifyRemoteIp(address)) {
          const err = new Error(
            `Refused Home Assistant target "${resolvedLan.host}": socket resolved to unpinned/non-private address "${address || "unknown"}".`,
          );
          req.destroy(err);
          fail(err);
        }
      });

      if (resolvedLan.protocol === "https:") {
        socket.once("secureConnect", () => {
          if (params.signal.aborted) {
            onAbort();
            return;
          }
          const tlsSocket = socket as TLSSocket;
          const remote = verifyRemoteIp(tlsSocket.remoteAddress);
          if (!remote) {
            const err = new Error(
              `Refused HTTPS Home Assistant target "${resolvedLan.host}": connected to unpinned/non-private address "${tlsSocket.remoteAddress ?? "unknown"}".`,
            );
            req.destroy(err);
            fail(err);
            return;
          }
          verifiedRemoteAddress = remote;

          if (expectedPinBuf !== null) {
            const cert = tlsSocket.getPeerCertificate(false);
            const raw = cert?.raw;
            if (!raw || !Buffer.isBuffer(raw) || raw.byteLength === 0) {
              const err = new Error(
                `Home Assistant peer "${resolvedLan.host}:${resolvedLan.port}" presented no TLS certificate.`,
              );
              req.destroy(err);
              fail(err);
              return;
            }
            const actualPin = createHash("sha256").update(raw).digest();
            if (
              actualPin.length !== expectedPinBuf.length ||
              !timingSafeEqual(actualPin, expectedPinBuf)
            ) {
              const err = new Error(
                `TLS fingerprint mismatch for Home Assistant peer "${resolvedLan.host}:${resolvedLan.port}".`,
              );
              req.destroy(err);
              fail(err);
              return;
            }
            verifiedCertSha256 = actualPin.toString("hex").toUpperCase();
          }

          // Hold HTTP request line, Authorization header, and body strictly until BOTH private
          // IP verification AND pre-transmit timingSafeEqual DER SHA-256 TLS pin verification
          // succeed (**0 HTTP bytes flushed to a MITM**).
          req.write(bodyBuf);
          req.end();
        });
      } else {
        const writeAfterConnect = (): void => {
          if (params.signal.aborted) {
            onAbort();
            return;
          }
          const remote = verifyRemoteIp(socket.remoteAddress);
          if (!remote) {
            const err = new Error(
              `Refused Home Assistant target "${resolvedLan.host}": connected to unpinned/non-private address "${socket.remoteAddress ?? "unknown"}".`,
            );
            req.destroy(err);
            fail(err);
            return;
          }
          verifiedRemoteAddress = remote;
          req.write(bodyBuf);
          req.end();
        };
        if (!socket.connecting) {
          writeAfterConnect();
        } else {
          socket.once("connect", writeAfterConnect);
        }
      }
    };

    if (req.socket) {
      attachSocket(req.socket);
    } else {
      req.once("socket", attachSocket);
    }

    req.on("timeout", () => {
      const err = new Error(
        `Home Assistant scene request to "${resolvedLan.host}:${resolvedLan.port}" timed out.`,
      );
      req.destroy(err);
      fail(err);
    });
    req.on("error", (err) => fail(err));
  });
}

// ---------- Macro-Transition Ambient Presence Engine ----------

export type AmbientSignalInput =
  | {
      kind: "mood_turn";
      mood: string;
      actorRole?: HouseholdRole | string;
      role?: HouseholdRole | string;
    }
  | ({
      kind?: "macro";
      actorRole?: HouseholdRole | string;
      role?: HouseholdRole | string;
    } & AmbientMacroInput);

export type AmbientEvaluationReason =
  | "triggered"
  | "mood-strobing-forbidden"
  | "disabled"
  | "hands-off"
  | "locked"
  | "owner-only"
  | "unchanged"
  | "hysteresis-pending"
  | "debounced"
  | "dispatch-in-flight"
  | "scene-not-mapped"
  | "invalid-scene"
  | "invalid-endpoint"
  | "missing-token"
  | "dispatch-failed";

export interface AmbientEvaluationResult {
  triggered: boolean;
  reason: AmbientEvaluationReason;
  targetState?: AmbientMacroState;
  currentState: AmbientMacroState | null;
  sceneId?: string;
  remainingHysteresisMs?: number;
  remainingDebounceMs?: number;
  statusCode?: number;
  endpointMode?: "tailscale" | "lan";
  aborted?: boolean;
  error?: string;
  at: number;
}

export interface AmbientPresenceConfig {
  /** Strictly opt-in; defaults to `false`. */
  enabled?: boolean;
  /** Home Assistant base URL (private LAN/loopback or pinned Tailscale). */
  homeAssistantUrl?: string;
  /** Optional (mandatory for Tailscale) 64-hex DER SHA-256 TLS certificate pin. */
  certSha256?: string | null;
  /** Macro-state to `scene.*` allowlist mapping. */
  scenes?: AmbientSceneMap;
  /** Debounce interval between scene transitions (clamped strictly to `>= 10 min`). */
  debounceMs?: number;
  /** Signal stability hysteresis window before declaring a transition (default `30 s`). */
  hysteresisMs?: number;
  /** HTTP request timeout in milliseconds (default `8000 ms`). */
  requestTimeoutMs?: number;
}

export interface AmbientPresenceEngineOptions extends AmbientPresenceConfig {
  /**
   * Async OS keyring token provider (key: `AMBIENT_HA_SECRET_KEY`).
   * Token is NEVER stored in config objects, NEVER logged, and NEVER written to disk.
   */
  getToken?: () => Promise<string | null>;
  /** Injectable deterministic clock (defaults to `Date.now`). */
  now?: () => number;
  /** Initial fail-closed `handsOff` state (default `false`). */
  handsOff?: boolean;
  /** Initial fail-closed vault/session `locked` state (default `false`). */
  locked?: boolean;
  /** Injectable DNS resolver for deterministic SSRF/rebinding verification. */
  lookupAll?: HomeAssistantLookupAllFn;
  /** Optional custom TLS socket dialer forwarded to `requestPinnedTailscaleHttps` in tests. */
  tailscaleCreateConnection?: (options: PinnedTailscaleConnectOptions) => TLSSocket;
  onTransition?: (result: AmbientEvaluationResult) => void;
}

export interface AmbientPresenceStatus {
  enabled: boolean;
  handsOff: boolean;
  locked: boolean;
  paused: boolean;
  currentState: AmbientMacroState | null;
  pendingTransition: {
    targetState: AmbientMacroState;
    sinceMs: number;
  } | null;
  debounceMs: number;
  hysteresisMs: number;
  lastTriggeredAtMs: number | null;
  lastAncsConnected: boolean | null;
  mappedStates: AmbientMacroState[];
  endpointConfigured: boolean;
  endpointMode: "tailscale" | "lan" | null;
  inFlightDispatches: number;
  secretKey: typeof AMBIENT_HA_SECRET_KEY;
}

/**
 * Opt-in, owner-only, macro-transition-only Ambient Home Assistant scene engine.
 */
export class AmbientPresenceEngine {
  private enabled = false;
  private homeAssistantUrl = "";
  private certSha256: string | null = null;
  private scenes: AmbientSceneMap = {};
  private debounceMs = AMBIENT_MIN_DEBOUNCE_MS;
  private hysteresisMs = AMBIENT_DEFAULT_HYSTERESIS_MS;
  private requestTimeoutMs = DEFAULT_HA_REQUEST_TIMEOUT_MS;

  private handsOff = false;
  private locked = false;
  private currentState: AmbientMacroState | null = null;
  private pendingTransition: { targetState: AmbientMacroState; sinceMs: number } | null = null;
  private lastTriggeredAtMs: number | null = null;
  private lastAncsConnected: boolean | null = null;

  private readonly getToken: () => Promise<string | null>;
  private readonly now: () => number;
  private readonly lookupAll?: HomeAssistantLookupAllFn;
  private readonly tailscaleCreateConnection?: (
    options: PinnedTailscaleConnectOptions,
  ) => TLSSocket;
  private readonly onTransition?: (result: AmbientEvaluationResult) => void;

  private readonly inFlightControllers = new Set<AbortController>();
  private readonly inFlightRequests = new Set<ClientRequest>();
  private readonly inFlightSockets = new Set<Socket>();
  private dispatchInProgress = false;

  constructor(options: AmbientPresenceEngineOptions = {}) {
    this.getToken = options.getToken ?? (async () => null);
    this.now = options.now ?? (() => Date.now());
    this.lookupAll = options.lookupAll;
    this.tailscaleCreateConnection = options.tailscaleCreateConnection;
    this.onTransition = options.onTransition;
    this.handsOff = options.handsOff === true;
    this.locked = options.locked === true;

    this.applyConfigInternal(
      {
        enabled: options.enabled ?? false,
        ...(options.homeAssistantUrl !== undefined
          ? { homeAssistantUrl: options.homeAssistantUrl }
          : {}),
        ...(options.certSha256 !== undefined ? { certSha256: options.certSha256 } : {}),
        ...(options.scenes !== undefined ? { scenes: options.scenes } : {}),
        ...(options.debounceMs !== undefined ? { debounceMs: options.debounceMs } : {}),
        ...(options.hysteresisMs !== undefined ? { hysteresisMs: options.hysteresisMs } : {}),
        ...(options.requestTimeoutMs !== undefined
          ? { requestTimeoutMs: options.requestTimeoutMs }
          : {}),
      },
      true,
    );
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  get isHandsOff(): boolean {
    return this.handsOff;
  }

  get isLocked(): boolean {
    return this.locked;
  }

  get effectiveDebounceMs(): number {
    return this.debounceMs;
  }

  get effectiveHysteresisMs(): number {
    return this.hysteresisMs;
  }

  /**
   * Owner-only runtime configuration update.
   * Rejects household `member` (or any role !== `"owner"`), invalid non-`scene.*` entity IDs,
   * and disallowed public/unpinned endpoints, and clamps `debounceMs >= AMBIENT_MIN_DEBOUNCE_MS`.
   */
  configure(
    patch: AmbientPresenceConfig,
    actorRole: HouseholdRole | string,
  ): { ok: true; status: AmbientPresenceStatus } | { ok: false; reason: string } {
    if (actorRole !== "owner") {
      return {
        ok: false,
        reason: "Ambient Home Assistant configuration is strictly owner-only.",
      };
    }
    if (this.handsOff) {
      return { ok: false, reason: "Refused ambient configuration mutation while handsOff is active." };
    }
    if (this.locked) {
      return { ok: false, reason: "Refused ambient configuration mutation while vault is locked." };
    }
    const res = this.applyConfigInternal(patch, false);
    if (!res.ok) return res;
    return { ok: true, status: this.status() };
  }

  /**
   * Instant `< 50 ms` fail-closed `handsOff` kill switch.
   * Immediately aborts all in-flight HTTP/HTTPS controllers, requests, and TLS sockets.
   */
  setHandsOff(off: boolean): void {
    const next = Boolean(off);
    this.handsOff = next;
    if (next) {
      this.abortAllInFlight("hands-off");
      this.pendingTransition = null;
    }
  }

  /**
   * Instant `< 50 ms` fail-closed vault/session lock kill switch.
   * Immediately aborts all in-flight HTTP/HTTPS controllers, requests, and TLS sockets.
   */
  setLocked(locked: boolean): void {
    const next = Boolean(locked);
    this.locked = next;
    if (next) {
      this.abortAllInFlight("locked");
      this.pendingTransition = null;
    }
  }

  /** Stops the engine cleanly and aborts any in-flight Home Assistant requests. */
  stop(): void {
    this.abortAllInFlight("stopped");
    this.pendingTransition = null;
  }

  /** Returns sanitized, secret-free runtime status (never contains tokens or credentials). */
  status(): AmbientPresenceStatus {
    const endpointCheck = this.homeAssistantUrl
      ? validateHomeAssistantEndpoint(this.homeAssistantUrl, this.certSha256)
      : null;
    return {
      enabled: this.enabled,
      handsOff: this.handsOff,
      locked: this.locked,
      paused: this.handsOff || this.locked,
      currentState: this.currentState,
      pendingTransition: this.pendingTransition ? { ...this.pendingTransition } : null,
      debounceMs: this.debounceMs,
      hysteresisMs: this.hysteresisMs,
      lastTriggeredAtMs: this.lastTriggeredAtMs,
      lastAncsConnected: this.lastAncsConnected,
      mappedStates: Object.keys(this.scenes) as AmbientMacroState[],
      endpointConfigured: Boolean(endpointCheck?.ok),
      endpointMode: endpointCheck?.ok ? endpointCheck.mode : null,
      inFlightDispatches: this.inFlightControllers.size,
      secretKey: AMBIENT_HA_SECRET_KEY,
    };
  }

  /**
   * Evaluates an incoming signal and dispatches a Home Assistant `scene.turn_on` call ONLY when:
   * 1. Signal is a macro transition (NEVER `kind: "mood_turn"` -> `mood-strobing-forbidden`),
   * 2. `handsOff` is `false` and `locked` is `false`,
   * 3. Engine is explicitly opted in (`enabled: true`),
   * 4. Actor role is strictly `"owner"`,
   * 5. Target macro state is stable for `>= hysteresisMs` (30 s default),
   * 6. At least `debounceMs` (`>= 10 min`) has elapsed since the previous scene transition,
   * 7. Mapped entity passes `/^scene\.[a-z0-9_]{1,64}$/` and endpoint passes private-LAN/Tailscale
   *    SSRF + pre-transmit TLS pin verification.
   */
  async evaluateSignal(signal: AmbientSignalInput): Promise<AmbientEvaluationResult> {
    const t = this.now();

    // Hard architectural invariant: ZERO per-turn conversational mood strobing.
    if (signal.kind === "mood_turn") {
      return {
        triggered: false,
        reason: "mood-strobing-forbidden",
        currentState: this.currentState,
        at: t,
      };
    }

    if (this.handsOff) {
      return {
        triggered: false,
        reason: "hands-off",
        currentState: this.currentState,
        at: t,
      };
    }
    if (this.locked) {
      return {
        triggered: false,
        reason: "locked",
        currentState: this.currentState,
        at: t,
      };
    }
    if (!this.enabled) {
      return {
        triggered: false,
        reason: "disabled",
        currentState: this.currentState,
        at: t,
      };
    }

    const effectiveRole = signal.actorRole ?? signal.role;
    if (effectiveRole !== "owner") {
      return {
        triggered: false,
        reason: "owner-only",
        currentState: this.currentState,
        at: t,
      };
    }

    if (typeof signal.ancsConnected === "boolean") {
      this.lastAncsConnected = signal.ancsConnected;
    }

    const targetState = deriveAmbientMacroState(signal);

    if (targetState === this.currentState) {
      this.pendingTransition = null;
      return {
        triggered: false,
        reason: "unchanged",
        targetState,
        currentState: this.currentState,
        at: t,
      };
    }

    // Signal stability hysteresis window (30 s default).
    if (this.hysteresisMs > 0) {
      if (!this.pendingTransition || this.pendingTransition.targetState !== targetState) {
        this.pendingTransition = { targetState, sinceMs: t };
        return {
          triggered: false,
          reason: "hysteresis-pending",
          targetState,
          currentState: this.currentState,
          remainingHysteresisMs: this.hysteresisMs,
          at: t,
        };
      }
      const elapsedStable = t - this.pendingTransition.sinceMs;
      if (elapsedStable < this.hysteresisMs) {
        return {
          triggered: false,
          reason: "hysteresis-pending",
          targetState,
          currentState: this.currentState,
          remainingHysteresisMs: this.hysteresisMs - elapsedStable,
          at: t,
        };
      }
    }

    // Mandatory >= 10 minute debounce floor between macro transitions.
    if (this.lastTriggeredAtMs !== null) {
      const elapsedSinceLast = t - this.lastTriggeredAtMs;
      if (elapsedSinceLast < this.debounceMs) {
        return {
          triggered: false,
          reason: "debounced",
          targetState,
          currentState: this.currentState,
          remainingDebounceMs: this.debounceMs - elapsedSinceLast,
          at: t,
        };
      }
    }

    const rawSceneId = this.scenes[targetState];
    if (!rawSceneId) {
      return {
        triggered: false,
        reason: "scene-not-mapped",
        targetState,
        currentState: this.currentState,
        at: t,
      };
    }

    const sceneCheck = validateAmbientSceneId(rawSceneId);
    if (!sceneCheck.ok) {
      return {
        triggered: false,
        reason: "invalid-scene",
        targetState,
        currentState: this.currentState,
        error: sceneCheck.reason,
        at: t,
      };
    }

    const endpointCheck = validateHomeAssistantEndpoint(this.homeAssistantUrl, this.certSha256);
    if (!endpointCheck.ok) {
      return {
        triggered: false,
        reason: "invalid-endpoint",
        targetState,
        currentState: this.currentState,
        sceneId: sceneCheck.sceneId,
        error: endpointCheck.reason,
        at: t,
      };
    }

    // Fail closed on overlapping concurrent evaluateSignal() calls so parallel callers can NEVER
    // bypass the mandatory >= 10 min debounce floor while a scene dispatch is already in flight.
    if (this.dispatchInProgress) {
      return {
        triggered: false,
        reason: "dispatch-in-flight",
        targetState,
        currentState: this.currentState,
        sceneId: sceneCheck.sceneId,
        remainingDebounceMs: this.debounceMs,
        at: t,
      };
    }

    // Lock synchronously BEFORE any async work (keyring fetch, DNS lookup, TLS dial).
    this.dispatchInProgress = true;
    const controller = new AbortController();
    this.inFlightControllers.add(controller);
    const tracker: ActiveDispatchTracker = {
      registerRequest: (req) => {
        this.inFlightRequests.add(req);
        return () => this.inFlightRequests.delete(req);
      },
      registerSocket: (sock) => {
        this.inFlightSockets.add(sock);
        return () => this.inFlightSockets.delete(sock);
      },
    };

    let cleanToken = "";
    try {
      // Fetch Bearer token strictly on-demand from OS keyring (raced against AbortSignal so a
      // slow keyring never delays < 50 ms handsOff/locked kill).
      const token = await raceWithAbort(this.getToken(), controller.signal);

      // Re-check fail-closed gates immediately after async keyring lookup.
      if (this.handsOff) {
        return {
          triggered: false,
          reason: "hands-off",
          targetState,
          currentState: this.currentState,
          aborted: true,
          at: this.now(),
        };
      }
      if (this.locked) {
        return {
          triggered: false,
          reason: "locked",
          targetState,
          currentState: this.currentState,
          aborted: true,
          at: this.now(),
        };
      }

      cleanToken = typeof token === "string" ? token.trim() : "";
      if (!cleanToken) {
        return {
          triggered: false,
          reason: "missing-token",
          targetState,
          currentState: this.currentState,
          sceneId: sceneCheck.sceneId,
          error: `Home Assistant token missing from OS keyring (${AMBIENT_HA_SECRET_KEY}).`,
          at: this.now(),
        };
      }

      const dispatch = await dispatchHomeAssistantSceneTurnOn({
        endpointUrl: this.homeAssistantUrl,
        certSha256: this.certSha256,
        sceneId: sceneCheck.sceneId,
        token: cleanToken,
        timeoutMs: this.requestTimeoutMs,
        signal: controller.signal,
        ...(this.lookupAll ? { lookupAll: this.lookupAll } : {}),
        ...(this.tailscaleCreateConnection
          ? { tailscaleCreateConnection: this.tailscaleCreateConnection }
          : {}),
        tracker,
      });

      if (this.handsOff || this.locked) {
        return {
          triggered: false,
          reason: this.handsOff ? "hands-off" : "locked",
          targetState,
          currentState: this.currentState,
          aborted: true,
          at: this.now(),
        };
      }

      const completedAt = this.now();
      this.currentState = targetState;
      this.lastTriggeredAtMs = completedAt;
      this.pendingTransition = null;

      const result: AmbientEvaluationResult = {
        triggered: true,
        reason: "triggered",
        targetState,
        currentState: this.currentState,
        sceneId: dispatch.sceneId,
        statusCode: dispatch.statusCode,
        endpointMode: dispatch.endpointMode,
        at: completedAt,
      };
      this.onTransition?.(result);
      return result;
    } catch (error) {
      if (this.handsOff) {
        return {
          triggered: false,
          reason: "hands-off",
          targetState,
          currentState: this.currentState,
          sceneId: sceneCheck.sceneId,
          aborted: true,
          at: this.now(),
        };
      }
      if (this.locked) {
        return {
          triggered: false,
          reason: "locked",
          targetState,
          currentState: this.currentState,
          sceneId: sceneCheck.sceneId,
          aborted: true,
          at: this.now(),
        };
      }
      const rawMsg = error instanceof Error ? error.message : String(error);
      return {
        triggered: false,
        reason: "dispatch-failed",
        targetState,
        currentState: this.currentState,
        sceneId: sceneCheck.sceneId,
        aborted: isAbortError(error),
        error: redactAmbientHaSecrets(rawMsg, cleanToken ? [cleanToken] : []),
        at: this.now(),
      };
    } finally {
      this.dispatchInProgress = false;
      this.inFlightControllers.delete(controller);
    }
  }

  private applyConfigInternal(
    patch: AmbientPresenceConfig,
    fromConstructor: boolean,
  ): { ok: true } | { ok: false; reason: string } {
    const nextUrl =
      patch.homeAssistantUrl !== undefined ? patch.homeAssistantUrl.trim() : this.homeAssistantUrl;
    const nextPin =
      patch.certSha256 !== undefined ? patch.certSha256 : this.certSha256;

    if (nextUrl) {
      const checkedEndpoint = validateHomeAssistantEndpoint(nextUrl, nextPin);
      if (!checkedEndpoint.ok) {
        if (fromConstructor) {
          throw new Error(checkedEndpoint.reason);
        }
        return { ok: false, reason: checkedEndpoint.reason };
      }
    }

    let nextScenes = this.scenes;
    if (patch.scenes !== undefined) {
      const checkedScenes = validateAmbientSceneMap(patch.scenes);
      if (!checkedScenes.ok) {
        if (fromConstructor) {
          throw new Error(checkedScenes.reason);
        }
        return { ok: false, reason: checkedScenes.reason };
      }
      nextScenes = checkedScenes.scenes;
    }

    this.homeAssistantUrl = nextUrl;
    this.certSha256 =
      nextPin && nextPin.trim() ? normalizeCertFingerprintSha256(nextPin) : null;
    this.scenes = nextScenes;
    if (patch.enabled !== undefined) {
      this.enabled = Boolean(patch.enabled);
    }
    if (patch.debounceMs !== undefined) {
      this.debounceMs = clampAmbientDebounceMs(patch.debounceMs);
    }
    if (patch.hysteresisMs !== undefined) {
      this.hysteresisMs = clampAmbientHysteresisMs(patch.hysteresisMs);
    }
    if (patch.requestTimeoutMs !== undefined && Number.isFinite(patch.requestTimeoutMs)) {
      this.requestTimeoutMs = Math.max(250, Math.min(30_000, Math.trunc(patch.requestTimeoutMs)));
    }
    return { ok: true };
  }

  private abortAllInFlight(reason: string): void {
    const abortErr = Object.assign(new Error(`Ambient Home Assistant dispatch aborted (${reason}).`), {
      name: "AbortError",
      code: "ABORT_ERR",
    });
    for (const controller of [...this.inFlightControllers]) {
      try {
        controller.abort(abortErr);
      } catch {
        // Ignore already-aborted controllers.
      }
    }
    for (const req of [...this.inFlightRequests]) {
      try {
        req.destroy(abortErr);
      } catch {
        // Ignore already-destroyed requests.
      }
    }
    for (const sock of [...this.inFlightSockets]) {
      try {
        sock.destroy(abortErr);
      } catch {
        // Ignore already-destroyed sockets.
      }
    }
    this.inFlightRequests.clear();
    this.inFlightSockets.clear();
  }
}

// ---------- Combined P6 Integrator Factory (5-line src/daemon/runtime.ts wiring) ----------

export interface P6AmbientAndAncsOptions {
  senses: CompanionSenses;
  ancs?: Omit<BluezAncsManagerOptions, "senses" | "handsOff" | "locked">;
  ambient?: Omit<AmbientPresenceEngineOptions, "handsOff" | "locked">;
  handsOff?: boolean;
  locked?: boolean;
}

export interface P6AmbientAndAncsSubsystems {
  readonly ancs: BluezAncsManager;
  readonly ambient: AmbientPresenceEngine;
  start(): Promise<{ ancs: BluezAvailability; ambientEnabled: boolean }>;
  stop(): Promise<void>;
  /** Synchronously propagates `handsOff` to BOTH ANCS & Ambient HA (< 50 ms fail-closed kill). */
  setHandsOff(off: boolean): void;
  /** Synchronously propagates vault/session lock to BOTH ANCS & Ambient HA (< 50 ms fail-closed kill). */
  setLocked(locked: boolean): void;
  status(): {
    ancs: ReturnType<BluezAncsManager["status"]>;
    ambient: AmbientPresenceStatus;
  };
}

/**
 * Clean 5-line wiring factory for `p6-integrator` to mount both live persistent D-Bus ANCS
 * and the opt-in macro-transition Ambient Home Assistant engine inside `src/daemon/runtime.ts`
 * with unified fail-closed `handsOff` & vault lock propagation.
 */
export function createP6AmbientAndAncsSubsystems(
  options: P6AmbientAndAncsOptions,
): P6AmbientAndAncsSubsystems {
  const initialHandsOff = options.handsOff === true;
  const initialLocked = options.locked === true;

  const ancs = new BluezAncsManager({
    ...options.ancs,
    senses: options.senses,
    handsOff: initialHandsOff,
    locked: initialLocked,
  });

  const ambient = new AmbientPresenceEngine({
    ...options.ambient,
    handsOff: initialHandsOff,
    locked: initialLocked,
  });

  return {
    ancs,
    ambient,
    async start() {
      const ancsAvail = await ancs.start();
      return {
        ancs: ancsAvail,
        ambientEnabled: ambient.isEnabled,
      };
    },
    async stop() {
      ambient.stop();
      await ancs.stop();
    },
    setHandsOff(off: boolean) {
      ancs.setHandsOff(off);
      ambient.setHandsOff(off);
    },
    setLocked(locked: boolean) {
      ancs.setLocked(locked);
      ambient.setLocked(locked);
    },
    status() {
      return {
        ancs: ancs.status(),
        ambient: ambient.status(),
      };
    },
  };
}

// ---------- Cross-Device Ambient Presence Scheduler (PC / Phone / Watch) ----------

export type PcPresenceSurfaceState = "active" | "focus" | "idle" | "locked" | "gaming";
export type WatchPresenceState = "connected" | "dnd" | "disconnected";
export type PresenceDeliverySurface = "desktop" | "watch" | "phone" | "held";

export interface CrossDevicePresenceSnapshot {
  pc: PcPresenceSurfaceState;
  phone: AmbientPhonePresence;
  phoneOnLan: boolean;
  ancsConnected: boolean;
  watch: WatchPresenceState;
  handsOff: boolean;
  locked: boolean;
  updatedAtMs: number;
}

export interface ScheduledBreakpointTap {
  id: string;
  category: string;
  summary: string;
  urgent: boolean;
  enqueuedAtMs: number;
  expiresAtMs: number;
}

export interface BreakpointTapRouteDecision {
  tapId: string;
  surface: PresenceDeliverySurface;
  delivered: boolean;
  reason: string;
  atMs: number;
}

export interface AmbientPresenceSchedulerOptions {
  engine: AmbientPresenceEngine;
  /** Optional periodic macro-reconciliation interval in ms (default 30_000; starts ONLY when `start()` is called). */
  intervalMs?: number;
  nowMs?: () => number;
  onDeliverTap?: (surface: Exclude<PresenceDeliverySurface, "held">, tap: ScheduledBreakpointTap) => void;
  onMacroEvaluated?: (result: AmbientEvaluationResult) => void;
}

export const DEFAULT_AMBIENT_SCHEDULER_INTERVAL_MS = 30_000;
const MAX_PENDING_PRESENCE_TAPS = 24;

/**
 * Unified PC / Phone / Watch Ambient Presence Scheduler (Roadmap H1.4a / §6.3).
 *
 * Keeps desktop, phone (Station LAN + BlueZ ANCS), and watch sharing one calm presence fabric:
 * - Zero boot timers until explicitly started (`start()`).
 * - Feeds ONLY macro transitions (`welcome_home` | `focus` | `gaming` | `away`) into
 *   `AmbientPresenceEngine` (never per-turn conversational mood).
 * - Routes Level-2 breakpoint taps to the least-intrusive active surface (`desktop`, `watch`,
 *   or `phone`), holding calmly if every surface is busy/DND/unreachable.
 * - Enforces synchronous `< 50 ms` `setHandsOff(true)` / `setLocked(true)` kill switches.
 */
export class AmbientPresenceScheduler {
  private readonly engine: AmbientPresenceEngine;
  private readonly intervalMs: number;
  private readonly nowMs: () => number;
  private readonly onDeliverTap?: (
    surface: Exclude<PresenceDeliverySurface, "held">,
    tap: ScheduledBreakpointTap,
  ) => void;
  private readonly onMacroEvaluated?: (result: AmbientEvaluationResult) => void;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private reconciling = false;
  private lastEvaluatedKey = "";
  private nextTapSeq = 1;
  private readonly pendingTaps: ScheduledBreakpointTap[] = [];

  private state: CrossDevicePresenceSnapshot;

  constructor(options: AmbientPresenceSchedulerOptions) {
    this.engine = options.engine;
    this.intervalMs = Math.max(
      1_000,
      Math.min(10 * 60_000, Math.trunc(options.intervalMs ?? DEFAULT_AMBIENT_SCHEDULER_INTERVAL_MS)),
    );
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.onDeliverTap = options.onDeliverTap;
    this.onMacroEvaluated = options.onMacroEvaluated;
    this.state = {
      pc: "active",
      phone: "home",
      phoneOnLan: false,
      ancsConnected: false,
      watch: "disconnected",
      handsOff: this.engine.isHandsOff,
      locked: this.engine.isLocked,
      updatedAtMs: this.nowMs(),
    };
  }

  get isRunning(): boolean {
    return this.running;
  }

  snapshot(): CrossDevicePresenceSnapshot {
    return { ...this.state };
  }

  pendingTapCount(): number {
    this.pruneExpiredTaps(this.nowMs());
    return this.pendingTaps.length;
  }

  /** Starts periodic cross-device reconciliation (opt-in only; never invoked on default boot). */
  start(): void {
    if (this.running) return;
    if (this.state.handsOff || this.state.locked) return;
    this.running = true;
    this.timer = setInterval(() => {
      void this.reconcileNow().catch(() => undefined);
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.lastEvaluatedKey = "";
  }

  /** Synchronous fail-closed Hands-Off propagation (stops timer & drops queued taps). */
  setHandsOff(off: boolean): void {
    const next = Boolean(off);
    this.state.handsOff = next;
    this.state.updatedAtMs = this.nowMs();
    this.engine.setHandsOff(next);
    if (next) {
      this.pendingTaps.length = 0;
      if (this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
      this.running = false;
    }
  }

  /** Synchronous fail-closed vault/screen lock propagation. */
  setLocked(locked: boolean): void {
    const next = Boolean(locked);
    this.state.locked = next;
    if (next) {
      this.state.pc = "locked";
    } else if (this.state.pc === "locked") {
      this.state.pc = "active";
    }
    this.state.updatedAtMs = this.nowMs();
    this.engine.setLocked(next);
  }

  /** Updates PC, phone, or watch presence state and immediately flushes eligible held taps. */
  async updateDevicePresence(
    patch: Partial<
      Pick<CrossDevicePresenceSnapshot, "pc" | "phone" | "phoneOnLan" | "ancsConnected" | "watch">
    >,
  ): Promise<{
    snapshot: CrossDevicePresenceSnapshot;
    macroResult: AmbientEvaluationResult | null;
    flushedTaps: BreakpointTapRouteDecision[];
  }> {
    const now = this.nowMs();
    this.state = {
      ...this.state,
      ...patch,
      updatedAtMs: now,
    };
    const macroResult = await this.reconcileNow();
    const flushedTaps = this.flushPendingTaps();
    return {
      snapshot: this.snapshot(),
      macroResult,
      flushedTaps,
    };
  }

  /** Evaluates the current PC/phone/watch macro state against `AmbientPresenceEngine`. */
  async reconcileNow(force = false): Promise<AmbientEvaluationResult | null> {
    if (this.reconciling || this.state.handsOff || this.state.locked) {
      return null;
    }
    const attentionState: AmbientAttentionState =
      this.state.pc === "focus"
        ? "focus"
        : this.state.pc === "idle" || this.state.pc === "locked"
          ? "idle"
          : "active";
    const gameActive = this.state.pc === "gaming";
    const key = `${this.state.phone}|${gameActive ? "1" : "0"}|${attentionState}|${this.state.ancsConnected ? "1" : "0"}`;
    if (!force && key === this.lastEvaluatedKey) {
      return null;
    }
    this.lastEvaluatedKey = key;
    this.reconciling = true;
    try {
      const result = await this.engine.evaluateSignal({
        kind: "macro",
        actorRole: "owner",
        phonePresence: this.state.phone,
        gameActive,
        attentionState,
        ancsConnected: this.state.ancsConnected,
      });
      this.onMacroEvaluated?.(result);
      return result;
    } finally {
      this.reconciling = false;
    }
  }

  /** Selects the calmest active surface (`desktop`, `watch`, `phone`, or `held`) for a breakpoint tap. */
  resolveTapSurface(urgent = false): { surface: PresenceDeliverySurface; reason: string } {
    if (this.state.handsOff) {
      return { surface: "held", reason: "Hands-Off active." };
    }
    if (this.state.pc === "active" && !this.state.locked) {
      return { surface: "desktop", reason: "PC active and unlocked." };
    }
    if (this.state.pc === "idle" && !this.state.locked) {
      if (this.state.watch === "connected") {
        return { surface: "watch", reason: "PC idle; routing calm tap to connected watch." };
      }
      return { surface: "desktop", reason: "PC idle at desk." };
    }
    if ((this.state.pc === "locked" || this.state.locked) && !this.state.handsOff) {
      if (this.state.watch === "connected") {
        return { surface: "watch", reason: "PC locked; routing tap to connected watch." };
      }
      if (this.state.phoneOnLan || this.state.ancsConnected || this.state.phone === "home") {
        return { surface: "phone", reason: "PC locked; routing tap to paired phone." };
      }
      return { surface: "held", reason: "PC locked and no phone/watch reachable." };
    }
    if (this.state.pc === "gaming" || this.state.pc === "focus") {
      if (urgent) {
        if (this.state.watch === "connected") {
          return { surface: "watch", reason: `Urgent tap routed to watch during ${this.state.pc}.` };
        }
        if (this.state.phoneOnLan || this.state.ancsConnected) {
          return { surface: "phone", reason: `Urgent tap routed to phone during ${this.state.pc}.` };
        }
      }
      return { surface: "held", reason: `Held calmly while PC is in ${this.state.pc}.` };
    }
    return { surface: "held", reason: "No eligible surface available." };
  }

  /** Schedules a cross-device breakpoint tap, delivering immediately or holding until a surface frees up. */
  scheduleBreakpointTap(input: {
    id?: string;
    category: string;
    summary: string;
    urgent?: boolean;
    ttlMs?: number;
  }): BreakpointTapRouteDecision {
    const now = this.nowMs();
    this.pruneExpiredTaps(now);
    const safeCategory = withoutSecrets(input.category).trim().slice(0, 64) || "whisper";
    const safeSummary = withoutSecrets(input.summary).trim().slice(0, 240);
    const tap: ScheduledBreakpointTap = {
      id: input.id?.trim() || `tap-${this.nextTapSeq++}`,
      category: safeCategory,
      summary: safeSummary,
      urgent: input.urgent === true,
      enqueuedAtMs: now,
      expiresAtMs: now + Math.max(5_000, Math.trunc(input.ttlMs ?? 10 * 60_000)),
    };

    const route = this.resolveTapSurface(tap.urgent);
    if (route.surface !== "held") {
      this.onDeliverTap?.(route.surface, tap);
      return {
        tapId: tap.id,
        surface: route.surface,
        delivered: true,
        reason: route.reason,
        atMs: now,
      };
    }

    if (!this.state.handsOff) {
      this.pendingTaps.push(tap);
      while (this.pendingTaps.length > MAX_PENDING_PRESENCE_TAPS) {
        this.pendingTaps.shift();
      }
    }
    return {
      tapId: tap.id,
      surface: "held",
      delivered: false,
      reason: route.reason,
      atMs: now,
    };
  }

  /** Releases pending breakpoint taps when a surface becomes available. */
  flushPendingTaps(): BreakpointTapRouteDecision[] {
    const now = this.nowMs();
    this.pruneExpiredTaps(now);
    if (this.pendingTaps.length === 0 || this.state.handsOff) return [];
    const decisions: BreakpointTapRouteDecision[] = [];
    const remaining: ScheduledBreakpointTap[] = [];
    for (const tap of this.pendingTaps) {
      const route = this.resolveTapSurface(tap.urgent);
      if (route.surface !== "held") {
        this.onDeliverTap?.(route.surface, tap);
        decisions.push({
          tapId: tap.id,
          surface: route.surface,
          delivered: true,
          reason: route.reason,
          atMs: now,
        });
      } else {
        remaining.push(tap);
      }
    }
    this.pendingTaps.length = 0;
    this.pendingTaps.push(...remaining);
    return decisions;
  }

  private pruneExpiredTaps(now: number): void {
    let write = 0;
    for (let i = 0; i < this.pendingTaps.length; i += 1) {
      const item = this.pendingTaps[i];
      if (item && now < item.expiresAtMs) {
        this.pendingTaps[write++] = item;
      }
    }
    this.pendingTaps.length = write;
  }
}
