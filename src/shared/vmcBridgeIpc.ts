/**
 * Pure renderer/preload-safe shared IPC types, channel constants, and loopback validation
 * helpers for Phase 3 Track 4c (`A-8`): Loopback VMC (UDP OSC 1.0) & VTube Studio Bridge.
 *
 * Security & bundle invariants:
 * - Strictly ZERO `electron`, `node:*`, `process`, `Buffer`, or DOM-only imports/globals
 *   so `src/core/*`, `src/main/*`, `src/preload/*`, and `src/renderer/*` compile cleanly
 *   under both `tsconfig.node.json` and `tsconfig.web.json` with zero Vite externalization
 *   warnings and zero sandboxed preload chunks.
 * - Opt-in by default (`enabled: false`).
 * - Strictly loopback-only: accepts ONLY exact `127.0.0.1`, `::1` (or `[::1]`), and
 *   `localhost` (which the bridge pins directly to `127.0.0.1`). Rejects `0.0.0.0`, `::`,
 *   LAN/RFC1918 IPs, IPv4-mapped IPv6 addresses, link-local, public IPs, numeric/octal IP
 *   obfuscations, and arbitrary hostnames fail-closed.
 * - Status views NEVER expose VTube Studio authentication tokens.
 */

export const VMC_BRIDGE_CHANNELS = {
  status: "vmc-bridge:status",
  configure: "vmc-bridge:configure",
  setEnabled: "vmc-bridge:set-enabled",
  sendFrame: "vmc-bridge:send-frame",
  setHandsOff: "vmc-bridge:set-hands-off",
  connectVts: "vmc-bridge:connect-vts",
  disconnect: "vmc-bridge:disconnect",
} as const;

export type VmcBridgeChannel = (typeof VMC_BRIDGE_CHANNELS)[keyof typeof VMC_BRIDGE_CHANNELS];

export const VMC_BRIDGE_MODES = ["vmc", "vts", "both"] as const;
export type VmcBridgeProtocolMode = (typeof VMC_BRIDGE_MODES)[number];

export const VMC_VOWEL_KEYS = ["A", "I", "U", "E", "O"] as const;
export type VmcVowelKey = (typeof VMC_VOWEL_KEYS)[number];

export const DEFAULT_VMC_HOST = "127.0.0.1" as const;
export const DEFAULT_VMC_PORT = 39539 as const;
export const DEFAULT_VTS_PORT = 8001 as const;
export const DEFAULT_VTS_URL = "ws://127.0.0.1:8001" as const;
export const DEFAULT_VTS_PLUGIN_NAME = "Astra Navi" as const;
export const DEFAULT_VTS_PLUGIN_DEVELOPER = "Astra Navi Contributors" as const;

export const MAX_VMC_EXPRESSION_ENTRIES = 32;
export const MAX_VMC_EXPRESSION_NAME_CHARS = 64;

export interface VmcBridgeConfig {
  /** Opt-in gate; MUST default to `false`. */
  enabled: boolean;
  /** Output backend mode: UDP VMC OSC (`"vmc"`), VTube Studio WS (`"vts"`), or `"both"`. */
  mode: VmcBridgeProtocolMode;
  /** Loopback-only VMC UDP destination host (`127.0.0.1`, `::1`, or `localhost`). */
  vmcHost: string;
  /** VMC UDP destination port (`1..65535`, default `39539`). */
  vmcPort: number;
  /** Loopback-only VTube Studio WebSocket URL (default `ws://127.0.0.1:8001`). */
  vtsUrl: string;
  /** Plugin name sent during VTube Studio authentication handshake. */
  vtsPluginName: string;
  /** Plugin developer sent during VTube Studio authentication handshake. */
  vtsPluginDeveloper: string;
  /** Optional previously issued VTube Studio auth token (never logged or returned in status). */
  vtsAuthToken?: string;
  /** When true (default), emits a single neutral/zeroed pose frame before stopping or handsOff. */
  sendNeutralOnStop: boolean;
}

export type VmcBridgeConfigPatch = Partial<VmcBridgeConfig>;

export interface VmcBoneEuler {
  /** Head/neck yaw in radians (positive = turn right/left per VMC; converted to deg for VTS). */
  yaw: number;
  /** Head/neck pitch in radians. */
  pitch: number;
  /** Head/neck roll in radians. */
  roll: number;
}

export interface VmcVec3 {
  x: number;
  y: number;
  z: number;
}

export interface VmcQuaternion {
  x: number;
  y: number;
  z: number;
  w: number;
}

export type VmcVowelVisemes = Partial<Record<VmcVowelKey, number>>;

export interface VmcAvatarFrame {
  /** Optional timestamp in seconds for `/VMC/Ext/T`; defaults to monotonic/wall seconds. */
  timestampSec?: number;
  /** Optional `Head` bone Euler orientation (radians). */
  head?: VmcBoneEuler;
  /** Optional `Neck` bone Euler orientation (radians). */
  neck?: VmcBoneEuler;
  /** Optional `Head` local position offset (defaults to `{ x: 0, y: 0, z: 0 }`). */
  headPosition?: VmcVec3;
  /** Optional `Neck` local position offset (defaults to `{ x: 0, y: 0, z: 0 }`). */
  neckPosition?: VmcVec3;
  /** Combined blink weight clamped to `[0, 1]`. */
  blink?: number;
  /** Left eye blink weight clamped to `[0, 1]` (VMC `Blink_L`). */
  blinkLeft?: number;
  /** Right eye blink weight clamped to `[0, 1]` (VMC `Blink_R`). */
  blinkRight?: number;
  /** 5-vowel viseme weights (`A`, `I`, `U`, `E`, `O`) clamped to `[0, 1]`. */
  visemes?: VmcVowelVisemes;
  /** Additional blendshape/expression weights (e.g. `Joy`, `Angry`, `Sorrow`, `Fun`) clamped `[0, 1]`. */
  expressions?: Record<string, number>;
}

/**
 * Safe non-secret status snapshot returned to renderer/UI/IPC callers.
 * NEVER includes `vtsAuthToken` or raw credentials.
 */
export interface VmcBridgeStatusView {
  enabled: boolean;
  handsOff: boolean;
  mode: VmcBridgeProtocolMode;
  vmcTarget: {
    host: string;
    resolvedAddress: "127.0.0.1" | "::1";
    port: number;
    active: boolean;
  };
  vtsTarget: {
    url: string;
    resolvedAddress: "127.0.0.1" | "::1";
    port: number;
    connected: boolean;
    authenticated: boolean;
    hasAuthToken: boolean;
  };
  framesSentVmc: number;
  framesSentVts: number;
  lastFrameAt: number | null;
  lastError: string | null;
}

export type VmcLoopbackHostValidation =
  | {
      ok: true;
      normalizedHost: "127.0.0.1" | "::1" | "localhost";
      family: 4 | 6;
      /** Pinned literal loopback IP used for socket send/connect (zero DNS resolution). */
      resolvedAddress: "127.0.0.1" | "::1";
    }
  | {
      ok: false;
      reason: string;
    };

export type VmcLoopbackUrlValidation =
  | {
      ok: true;
      normalizedUrl: string;
      host: "127.0.0.1" | "::1" | "localhost";
      port: number;
      path: string;
      family: 4 | 6;
      /** Pinned literal loopback IP used for socket connect (zero DNS resolution). */
      resolvedAddress: "127.0.0.1" | "::1";
    }
  | {
      ok: false;
      reason: string;
    };

export type VmcValidationResult<T> = { ok: true; value: T } | { ok: false; reason: string };

export type VmcBridgeSendResult =
  | {
      ok: true;
      vmcSent: boolean;
      vtsSent: boolean;
      vmcBytes: number;
      vtsParametersInjected: number;
    }
  | {
      ok: false;
      code:
        | "HANDS_OFF"
        | "DISABLED"
        | "INVALID_FRAME"
        | "INVALID_TARGET"
        | "VTS_NOT_CONNECTED"
        | "SEND_FAILED";
      error: string;
    };

export function createDefaultVmcBridgeConfig(): VmcBridgeConfig {
  return {
    enabled: false,
    mode: "vmc",
    vmcHost: DEFAULT_VMC_HOST,
    vmcPort: DEFAULT_VMC_PORT,
    vtsUrl: DEFAULT_VTS_URL,
    vtsPluginName: DEFAULT_VTS_PLUGIN_NAME,
    vtsPluginDeveloper: DEFAULT_VTS_PLUGIN_DEVELOPER,
    sendNeutralOnStop: true,
  };
}

/** Clamps a finite numeric weight to `[0, 1]`; non-finite or non-numeric inputs become `0`. */
export function clampUnitWeight(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function hasControlChars(input: string): boolean {
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function hasControlOrWhitespace(input: string): boolean {
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strictly validates that a host string is an exact loopback target:
 * - `"127.0.0.1"` -> IPv4 loopback (`127.0.0.1`)
 * - `"::1"` or `"[::1]"` -> IPv6 loopback (`::1`)
 * - `"localhost"` (case-insensitive, no trailing dot) -> pinned to IPv4 loopback (`127.0.0.1`)
 *
 * Fail-closed rejection of `0.0.0.0`, `::`, LAN IPs (`192.168.*`, `10.*`, `172.16.*`),
 * IPv4-mapped IPv6 (`::ffff:192.168.1.1`, `::ffff:127.0.0.1`), non-127.0.0.1 loopback variants
 * (`127.0.0.2`, `127.1`, `0177.0.0.1`, `2130706433`), zone-scoped IPv6 (`::1%lo`), public IPs,
 * and arbitrary hostnames.
 */
export function validateLoopbackHost(rawHost: unknown): VmcLoopbackHostValidation {
  if (typeof rawHost !== "string") {
    return { ok: false, reason: "Loopback host must be a string." };
  }
  if (hasControlChars(rawHost)) {
    return {
      ok: false,
      reason: "Refused invalid VMC/VTS host containing control characters.",
    };
  }
  const trimmed = rawHost.trim();
  if (!trimmed || trimmed.length > 64 || hasControlOrWhitespace(trimmed)) {
    return {
      ok: false,
      reason: `Refused invalid VMC/VTS host "${rawHost}": must be 127.0.0.1, ::1, or localhost.`,
    };
  }
  if (trimmed === "127.0.0.1") {
    return {
      ok: true,
      normalizedHost: "127.0.0.1",
      family: 4,
      resolvedAddress: "127.0.0.1",
    };
  }
  if (trimmed === "::1" || trimmed === "[::1]") {
    return {
      ok: true,
      normalizedHost: "::1",
      family: 6,
      resolvedAddress: "::1",
    };
  }
  if (trimmed.toLowerCase() === "localhost") {
    return {
      ok: true,
      normalizedHost: "localhost",
      family: 4,
      resolvedAddress: "127.0.0.1",
    };
  }
  return {
    ok: false,
    reason: `Refused non-loopback VMC/VTS target "${trimmed}": only exact loopback hosts (127.0.0.1, ::1, localhost) are permitted.`,
  };
}

/** Validates a TCP/UDP loopback port (`1..65535`). */
export function validateLoopbackPort(rawPort: unknown): VmcValidationResult<number> {
  if (typeof rawPort !== "number" || !Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
    return {
      ok: false,
      reason: `Refused invalid loopback port "${String(rawPort)}": must be an integer between 1 and 65535.`,
    };
  }
  return { ok: true, value: rawPort };
}

/**
 * Extracts the raw authority host before WHATWG URL normalization can rewrite integer,
 * octal, hex, or shorthand IPv4 forms (e.g. `ws://2130706433:8001` or `ws://127.1:8001`).
 */
function extractRawWsAuthorityHost(rawUrl: string): string | null {
  const schemeMatch = /^ws:\/\/([^/?#]+)/i.exec(rawUrl);
  if (!schemeMatch?.[1]) return null;
  const authority = schemeMatch[1];
  if (authority.includes("@")) return null;
  if (authority.startsWith("[")) {
    const closeIdx = authority.indexOf("]");
    if (closeIdx < 0) return null;
    const after = authority.slice(closeIdx + 1);
    if (after !== "" && !/^:\d{1,5}$/.test(after)) return null;
    return authority.slice(0, closeIdx + 1);
  }
  const colonIdx = authority.indexOf(":");
  if (colonIdx >= 0) {
    const portPart = authority.slice(colonIdx + 1);
    if (!/^\d{1,5}$/.test(portPart)) return null;
    return authority.slice(0, colonIdx);
  }
  return authority;
}

/**
 * Strictly validates a VTube Studio WebSocket URL as `ws://` targeting exact loopback only
 * (`127.0.0.1`, `[::1]`, or `localhost`). Rejects non-`ws:` schemes, embedded credentials,
 * control characters, non-loopback hosts, and obfuscated numeric IP forms fail-closed.
 */
export function validateLoopbackWsUrl(rawUrl: unknown): VmcLoopbackUrlValidation {
  if (typeof rawUrl !== "string") {
    return { ok: false, reason: "VTube Studio WebSocket URL must be a string." };
  }
  if (hasControlChars(rawUrl)) {
    return {
      ok: false,
      reason: "Refused invalid VTube Studio WebSocket URL containing control characters.",
    };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 256 || hasControlOrWhitespace(trimmed)) {
    return {
      ok: false,
      reason: "Refused invalid VTube Studio WebSocket URL (empty, oversized, or contains whitespace/control characters).",
    };
  }
  if (!trimmed.toLowerCase().startsWith("ws://")) {
    return {
      ok: false,
      reason: `Refused VTube Studio URL "${trimmed}": only loopback ws:// URLs are supported.`,
    };
  }
  const rawHost = extractRawWsAuthorityHost(trimmed);
  if (!rawHost) {
    return {
      ok: false,
      reason: `Refused malformed VTube Studio WebSocket URL "${trimmed}".`,
    };
  }
  const hostCheck = validateLoopbackHost(rawHost);
  if (!hostCheck.ok) {
    return hostCheck;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      reason: `Refused malformed VTube Studio WebSocket URL "${trimmed}".`,
    };
  }

  if (parsed.protocol !== "ws:") {
    return {
      ok: false,
      reason: `Refused non-ws VTube Studio protocol "${parsed.protocol}".`,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      reason: "Refused VTube Studio URL containing embedded credentials.",
    };
  }
  const portNum = parsed.port ? Number(parsed.port) : DEFAULT_VTS_PORT;
  const portCheck = validateLoopbackPort(portNum);
  if (!portCheck.ok) {
    return portCheck;
  }
  const path = `${parsed.pathname || "/"}${parsed.search || ""}`;
  if (hasControlOrWhitespace(path)) {
    return {
      ok: false,
      reason: "Refused VTube Studio URL path containing control characters.",
    };
  }
  const hostDisplay = hostCheck.normalizedHost === "::1" ? "[::1]" : hostCheck.normalizedHost;
  const normalizedUrl = `ws://${hostDisplay}:${portCheck.value}${path === "/" ? "" : path}`;
  return {
    ok: true,
    normalizedUrl,
    host: hostCheck.normalizedHost,
    port: portCheck.value,
    path,
    family: hostCheck.family,
    resolvedAddress: hostCheck.resolvedAddress,
  };
}

function sanitizeShortLabel(raw: unknown, fallback: string, maxLen = 64): string {
  if (typeof raw !== "string") return fallback;
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) out += raw[i];
  }
  const cleaned = out.trim().slice(0, maxLen);
  return cleaned || fallback;
}

/** Validates and merges a partial bridge config patch against a base config fail-closed. */
export function validateVmcBridgeConfig(
  rawPatch: unknown,
  base: VmcBridgeConfig = createDefaultVmcBridgeConfig(),
): VmcValidationResult<VmcBridgeConfig> {
  if (!isPlainRecord(rawPatch)) {
    return { ok: false, reason: "VMC bridge configuration must be a plain object." };
  }
  const enabled =
    rawPatch["enabled"] !== undefined ? rawPatch["enabled"] === true : base.enabled;
  if (rawPatch["enabled"] !== undefined && typeof rawPatch["enabled"] !== "boolean") {
    return { ok: false, reason: "VMC bridge `enabled` must be a boolean." };
  }

  let mode: VmcBridgeProtocolMode = base.mode;
  if (rawPatch["mode"] !== undefined) {
    if (rawPatch["mode"] !== "vmc" && rawPatch["mode"] !== "vts" && rawPatch["mode"] !== "both") {
      return {
        ok: false,
        reason: `Invalid VMC bridge mode "${String(rawPatch["mode"])}": expected "vmc", "vts", or "both".`,
      };
    }
    mode = rawPatch["mode"];
  }

  const hostInput = rawPatch["vmcHost"] !== undefined ? rawPatch["vmcHost"] : base.vmcHost;
  const hostCheck = validateLoopbackHost(hostInput);
  if (!hostCheck.ok) return hostCheck;

  const portInput = rawPatch["vmcPort"] !== undefined ? rawPatch["vmcPort"] : base.vmcPort;
  const portCheck = validateLoopbackPort(portInput);
  if (!portCheck.ok) return portCheck;

  const vtsUrlInput = rawPatch["vtsUrl"] !== undefined ? rawPatch["vtsUrl"] : base.vtsUrl;
  const vtsUrlCheck = validateLoopbackWsUrl(vtsUrlInput);
  if (!vtsUrlCheck.ok) return vtsUrlCheck;

  const vtsPluginName = sanitizeShortLabel(
    rawPatch["vtsPluginName"] !== undefined ? rawPatch["vtsPluginName"] : base.vtsPluginName,
    DEFAULT_VTS_PLUGIN_NAME,
    64,
  );
  const vtsPluginDeveloper = sanitizeShortLabel(
    rawPatch["vtsPluginDeveloper"] !== undefined
      ? rawPatch["vtsPluginDeveloper"]
      : base.vtsPluginDeveloper,
    DEFAULT_VTS_PLUGIN_DEVELOPER,
    64,
  );

  let vtsAuthToken = base.vtsAuthToken;
  if (rawPatch["vtsAuthToken"] !== undefined) {
    if (rawPatch["vtsAuthToken"] === null || rawPatch["vtsAuthToken"] === "") {
      vtsAuthToken = undefined;
    } else if (typeof rawPatch["vtsAuthToken"] === "string") {
      const tok = rawPatch["vtsAuthToken"].trim();
      if (tok.length > 512 || hasControlOrWhitespace(tok)) {
        return { ok: false, reason: "Invalid VTube Studio authentication token format." };
      }
      vtsAuthToken = tok || undefined;
    } else {
      return { ok: false, reason: "VTube Studio authentication token must be a string." };
    }
  }

  let sendNeutralOnStop = base.sendNeutralOnStop;
  if (rawPatch["sendNeutralOnStop"] !== undefined) {
    if (typeof rawPatch["sendNeutralOnStop"] !== "boolean") {
      return { ok: false, reason: "VMC bridge `sendNeutralOnStop` must be a boolean." };
    }
    sendNeutralOnStop = rawPatch["sendNeutralOnStop"];
  }

  return {
    ok: true,
    value: {
      enabled,
      mode,
      vmcHost: hostCheck.normalizedHost,
      vmcPort: portCheck.value,
      vtsUrl: vtsUrlCheck.normalizedUrl,
      vtsPluginName,
      vtsPluginDeveloper,
      ...(vtsAuthToken ? { vtsAuthToken } : {}),
      sendNeutralOnStop,
    },
  };
}

function parseFiniteBoneEuler(raw: unknown, label: string): VmcValidationResult<VmcBoneEuler> {
  if (!isPlainRecord(raw)) {
    return { ok: false, reason: `${label} must be an object with numeric yaw, pitch, roll.` };
  }
  const yaw = raw["yaw"] ?? 0;
  const pitch = raw["pitch"] ?? 0;
  const roll = raw["roll"] ?? 0;
  if (
    typeof yaw !== "number" ||
    !Number.isFinite(yaw) ||
    typeof pitch !== "number" ||
    !Number.isFinite(pitch) ||
    typeof roll !== "number" ||
    !Number.isFinite(roll)
  ) {
    return { ok: false, reason: `${label} yaw, pitch, and roll must be finite numbers.` };
  }
  return { ok: true, value: { yaw, pitch, roll } };
}

function parseFiniteVec3(raw: unknown, label: string): VmcValidationResult<VmcVec3> {
  if (!isPlainRecord(raw)) {
    return { ok: false, reason: `${label} must be an object with numeric x, y, z.` };
  }
  const x = raw["x"] ?? 0;
  const y = raw["y"] ?? 0;
  const z = raw["z"] ?? 0;
  if (
    typeof x !== "number" ||
    !Number.isFinite(x) ||
    typeof y !== "number" ||
    !Number.isFinite(y) ||
    typeof z !== "number" ||
    !Number.isFinite(z)
  ) {
    return { ok: false, reason: `${label} x, y, and z must be finite numbers.` };
  }
  return { ok: true, value: { x, y, z } };
}

const VALID_BLEND_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;

/** Validates and normalizes an incoming avatar frame before encoding to VMC OSC / VTS JSON. */
export function validateVmcAvatarFrame(raw: unknown): VmcValidationResult<VmcAvatarFrame> {
  if (!isPlainRecord(raw)) {
    return { ok: false, reason: "Avatar frame payload must be a plain object." };
  }
  const frame: VmcAvatarFrame = {};

  if (raw["timestampSec"] !== undefined) {
    if (typeof raw["timestampSec"] !== "number" || !Number.isFinite(raw["timestampSec"])) {
      return { ok: false, reason: "timestampSec must be a finite number." };
    }
    frame.timestampSec = Math.max(0, raw["timestampSec"]);
  }

  if (raw["head"] !== undefined) {
    const parsed = parseFiniteBoneEuler(raw["head"], "head");
    if (!parsed.ok) return parsed;
    frame.head = parsed.value;
  }
  if (raw["neck"] !== undefined) {
    const parsed = parseFiniteBoneEuler(raw["neck"], "neck");
    if (!parsed.ok) return parsed;
    frame.neck = parsed.value;
  }
  if (raw["headPosition"] !== undefined) {
    const parsed = parseFiniteVec3(raw["headPosition"], "headPosition");
    if (!parsed.ok) return parsed;
    frame.headPosition = parsed.value;
  }
  if (raw["neckPosition"] !== undefined) {
    const parsed = parseFiniteVec3(raw["neckPosition"], "neckPosition");
    if (!parsed.ok) return parsed;
    frame.neckPosition = parsed.value;
  }

  if (raw["blink"] !== undefined) frame.blink = clampUnitWeight(raw["blink"]);
  if (raw["blinkLeft"] !== undefined) frame.blinkLeft = clampUnitWeight(raw["blinkLeft"]);
  if (raw["blinkRight"] !== undefined) frame.blinkRight = clampUnitWeight(raw["blinkRight"]);

  if (raw["visemes"] !== undefined) {
    if (!isPlainRecord(raw["visemes"])) {
      return { ok: false, reason: "visemes must be an object mapping vowel keys to weights." };
    }
    const visemes: VmcVowelVisemes = {};
    for (const key of VMC_VOWEL_KEYS) {
      if (raw["visemes"][key] !== undefined) {
        visemes[key] = clampUnitWeight(raw["visemes"][key]);
      }
    }
    frame.visemes = visemes;
  }

  if (raw["expressions"] !== undefined) {
    if (!isPlainRecord(raw["expressions"])) {
      return { ok: false, reason: "expressions must be an object mapping blend names to weights." };
    }
    const entries = Object.entries(raw["expressions"]);
    if (entries.length > MAX_VMC_EXPRESSION_ENTRIES) {
      return {
        ok: false,
        reason: `expressions exceeds maximum of ${MAX_VMC_EXPRESSION_ENTRIES} entries.`,
      };
    }
    const expressions: Record<string, number> = {};
    for (const [name, weight] of entries) {
      if (
        name.length === 0 ||
        name.length > MAX_VMC_EXPRESSION_NAME_CHARS ||
        !VALID_BLEND_NAME_RE.test(name) ||
        name === "__proto__" ||
        name === "constructor" ||
        name === "prototype"
      ) {
        return { ok: false, reason: `Invalid blendshape expression name "${name}".` };
      }
      expressions[name] = clampUnitWeight(weight);
    }
    frame.expressions = expressions;
  }

  return { ok: true, value: frame };
}
