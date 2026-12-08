import { randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { PolicyContext } from "./permissions.ts";
import {
  canonicalJsonBytes,
  getPluginRuntime,
  PluginManifestSchema,
  runPluginBundledEvals,
  verifyPluginSignature,
  type PluginManifest,
} from "./pluginSdk.ts";
import {
  computeBufferSha256Hex,
  DEFAULT_TRUSTED_PLUGIN_KEYS_PEM,
  inspectPluginDirectory,
  validateAndFingerprintEd25519PublicKey,
  verifySignedPlugin,
  type PluginBundleTrustInput,
  type PluginTrustVerificationResult,
  type PluginTrustVerifier,
  type TrustedNamedPublicKey,
} from "./pluginSigning.ts";
import { SealedDocument } from "./sealedFile.ts";
import { inspectWasmBinary } from "./wasmPluginHost.ts";
import { isPrivateLanHost } from "./workerMesh.ts";
import {
  COMMUNITY_PUBLISHER_KEY_SCOPE,
  DEV_UNSIGNED_LOCKED_CAPABILITIES,
  getCommunityPublisherKeyStatus,
  PC_LOCAL_CALLER_ORIGIN,
  type CommunityKeyCallerOrigin,
  type CommunityKeyringSummaryView,
  type CommunityPublisherKeyView,
  type DevUnsignedLockedCapabilitiesTuple,
  type DevUnsignedWasmPinView,
  type RedactedCommunityKeysSupportView,
} from "../shared/wasmCommunityIpc.ts";

/**
 * PC-Only Sealed WASM-Only Community Publisher Keys & Unsigned Dev `.wasm` Quarantine (`T-6b`).
 *
 * Security invariants (fail-closed):
 * 1. Sealed at rest strictly via `EncryptedStore` (`SealedDocument` at
 *    `community-publisher-keys.enc`) using durable atomic `0o600` writes — zero plaintext
 *    fallback, fails closed whenever the keyring is locked or unavailable.
 * 2. PC-only mutations: `addPublisherKey`, `revokePublisherKey`, `removePublisherKey`,
 *    `pinDevUnsignedWasm`, and `unpinDevUnsignedWasm` strictly require
 *    `callerOrigin === "pc-local"` (refusing `"station"`, `"phone"`, `"remote"`, `"plugin"`,
 *    `"mcp"`, `"a2a"`, or missing origins).
 * 3. Strict Ed25519 SPKI public-key validation: rejects private keys, RSA/EC/Ed448/X25519
 *    keys, malformed PEMs, and duplicate fingerprints; stores canonical re-encoded SPKI PEM
 *    and 64-hex lowercase DER SHA-256 fingerprint.
 * 4. WASM-only scope: community publisher keys and dev-unsigned pins NEVER authorize native
 *    JS plugins (`runtime !== "wasm"` always requires a first-party Astra release signature).
 * 5. Dev-unsigned hard-lock: unsigned dev `.wasm` plugins require an exact constant-time
 *    SHA-256 match on BOTH the `.wasm` entry bytes and `manifest.json` bytes AND declare
 *    zero `network` / `hosts` / `secrets` / `env` / `http` / `ws` capabilities.
 */

/** Sealed filename inside `EncryptedStore`'s data directory. */
export const COMMUNITY_PUBLISHER_KEYS_FILE = "community-publisher-keys.enc" as const;

const PERSISTED_SCHEMA_VERSION = 1 as const;
const MAX_PUBLISHER_KEYS = 128;
const MAX_DEV_UNSIGNED_PINS = 64;
const MAX_ALLOWED_PLUGIN_IDS = 64;
const MAX_LABEL_CHARS = 80;
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const KEY_ID_RE = /^cpk-[0-9a-f]{16}$/;

/**
 * Strict permission allowlist for unsigned local dev `.wasm` plugins.
 * Explicitly excludes `write_workspace`, `read_web`, `connect_mcp`, and any
 * network/host/secret/env/HTTP/WS scope — unsigned dev `.wasm` plugins strictly
 * get read-only VFS + sealed KV (+ pure tools/themes/local embed) only.
 */
const DEV_UNSIGNED_ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set([
  "register_tool",
  "register_theme",
  "read_workspace",
  "emit_notification",
  "read_active_window",
  "kv",
  "embed",
  "vfs_read",
  "ro_vfs",
]);

/** Safe non-network, non-secret keys allowed under an optional `capabilities` manifest block. */
const DEV_UNSIGNED_SAFE_CAPABILITY_KEYS: ReadonlySet<string> = new Set([
  "kv",
  "embed",
  "localEmbed",
  "local_embed",
  "vfs",
  "vfsRead",
  "vfs_read",
  "roVfs",
  "ro_vfs",
  "pure",
  "tools",
  "ui",
  "theme",
  "notifications",
]);

/** Lowercase forbidden top-level or nested manifest capability keys for unsigned dev `.wasm` plugins. */
const DEV_UNSIGNED_FORBIDDEN_FIELD_KEYS_LOWER: ReadonlySet<string> = new Set([
  "network",
  "net",
  "hosts",
  "host",
  "allowedhosts",
  "allowed_hosts",
  "networkdestinations",
  "network_destinations",
  "endpoints",
  "endpointhost",
  "endpoint_host",
  "mcpserver",
  "mcp_server",
  "secrets",
  "secret",
  "secretkeys",
  "secret_keys",
  "requiredsecrets",
  "required_secrets",
  "credentials",
  "keyring",
  "env",
  "envvars",
  "env_vars",
  "inheritenv",
  "inherit_env",
  "http",
  "https",
  "host_http",
  "hosthttp",
  "allowhttp",
  "allow_http",
  "ws",
  "wss",
  "websocket",
  "websockets",
  "host_ws",
  "hostws",
  "allowws",
  "allow_ws",
  "sockets",
  "socket",
  "tcp",
  "udp",
  "tls",
  "outbound",
  "egress",
  "write_workspace",
  "writeworkspace",
  "vfs_write",
  "vfswrite",
  "rw_vfs",
  "rwvfs",
  "fs_write",
  "fswrite",
]);

function isForbiddenCapabilityKey(key: string): boolean {
  return DEV_UNSIGNED_FORBIDDEN_FIELD_KEYS_LOWER.has(key.trim().toLowerCase());
}

export type CommunityPublisherKeyringErrorCode =
  | "PC_LOCAL_ONLY"
  | "KEYRING_LOCKED"
  | "INVALID_KEY"
  | "DUPLICATE_KEY"
  | "INVALID_LABEL"
  | "INVALID_EXPIRY"
  | "INVALID_PLUGIN_ID"
  | "INVALID_DIGEST"
  | "NOT_FOUND"
  | "CORRUPT_STORE"
  | "DEV_UNSIGNED_CAPABILITY_LOCKED"
  | "LIMIT_EXCEEDED";

export class CommunityPublisherKeyringError extends Error {
  readonly code: CommunityPublisherKeyringErrorCode;
  constructor(code: CommunityPublisherKeyringErrorCode, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "CommunityPublisherKeyringError";
    this.code = code;
  }
}

interface StoredPublisherKeyRecord {
  id: string;
  label: string;
  publicKeyPem: string;
  fingerprintSha256: string;
  addedAt: string;
  expiresAt?: string;
  revokedAt?: string;
  allowedPluginIds?: string[];
  scope: "wasm-only";
  origin: "pc-local";
}

interface StoredDevUnsignedPinRecord {
  pluginId: string;
  entrySha256: string;
  manifestSha256: string;
  pinnedAt: string;
  origin: "pc-local";
  lockedCapabilities: DevUnsignedLockedCapabilitiesTuple;
}

interface PersistedCommunityKeyring {
  version: typeof PERSISTED_SCHEMA_VERSION;
  scope: "wasm-only";
  keys: StoredPublisherKeyRecord[];
  devUnsignedPins: StoredDevUnsignedPinRecord[];
  updatedAt: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256EqualConstantTime(aHex: string, bHex: string): boolean {
  if (!SHA256_HEX_RE.test(aHex) || !SHA256_HEX_RE.test(bHex)) return false;
  const aBuf = Buffer.from(aHex.toLowerCase(), "hex");
  const bBuf = Buffer.from(bHex.toLowerCase(), "hex");
  return aBuf.length === 32 && bBuf.length === 32 && timingSafeEqual(aBuf, bBuf);
}

function normalizeDigestHex(raw: string, fieldName: string): string {
  if (typeof raw !== "string") {
    throw new CommunityPublisherKeyringError(
      "INVALID_DIGEST",
      `${fieldName} must be a 64-character hexadecimal SHA-256 digest.`,
    );
  }
  const trimmed = raw.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(trimmed)) {
    throw new CommunityPublisherKeyringError(
      "INVALID_DIGEST",
      `${fieldName} must be a valid 64-character hexadecimal SHA-256 digest.`,
    );
  }
  return trimmed;
}

function normalizePluginId(raw: string, fieldName = "pluginId"): string {
  if (typeof raw !== "string") {
    throw new CommunityPublisherKeyringError(
      "INVALID_PLUGIN_ID",
      `${fieldName} must be a valid plugin identifier.`,
    );
  }
  const trimmed = raw.trim();
  if (!PLUGIN_ID_RE.test(trimmed)) {
    throw new CommunityPublisherKeyringError(
      "INVALID_PLUGIN_ID",
      `Invalid ${fieldName} "${trimmed}": must match /^[a-z0-9][a-z0-9._-]{1,63}$/.`,
    );
  }
  return trimmed;
}

function sanitizeLabel(raw: string): string {
  if (typeof raw !== "string") {
    throw new CommunityPublisherKeyringError("INVALID_LABEL", "Publisher key label must be a string.");
  }
  let cleaned = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) cleaned += raw[i];
  }
  const trimmed = cleaned.replace(/\s+/g, " ").trim();
  if (!trimmed || trimmed.length > MAX_LABEL_CHARS) {
    throw new CommunityPublisherKeyringError(
      "INVALID_LABEL",
      `Publisher key label must be 1..${MAX_LABEL_CHARS} printable characters.`,
    );
  }
  return trimmed;
}

function normalizeAllowedPluginIds(ids: readonly string[] | undefined): string[] | undefined {
  if (ids === undefined) return undefined;
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new CommunityPublisherKeyringError(
      "INVALID_PLUGIN_ID",
      "allowedPluginIds, when specified, must be a non-empty list of valid plugin IDs.",
    );
  }
  if (ids.length > MAX_ALLOWED_PLUGIN_IDS) {
    throw new CommunityPublisherKeyringError(
      "LIMIT_EXCEEDED",
      `allowedPluginIds exceeds maximum allowed count (${MAX_ALLOWED_PLUGIN_IDS}).`,
    );
  }
  const unique = new Set<string>();
  for (const id of ids) {
    unique.add(normalizePluginId(id, "allowedPluginIds entry"));
  }
  return [...unique].sort((a, b) => a.localeCompare(b));
}

function normalizeExpiresAt(
  raw: string | undefined,
  nowMs: number,
  options: { allowPast?: boolean } = {},
): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new CommunityPublisherKeyringError(
      "INVALID_EXPIRY",
      "expiresAt must be a valid ISO-8601 timestamp string.",
    );
  }
  const parsedMs = Date.parse(raw.trim());
  if (!Number.isFinite(parsedMs)) {
    throw new CommunityPublisherKeyringError(
      "INVALID_EXPIRY",
      `Invalid expiresAt timestamp "${raw}".`,
    );
  }
  if (!options.allowPast && parsedMs <= nowMs) {
    throw new CommunityPublisherKeyringError(
      "INVALID_EXPIRY",
      "Refused already-expired publisher key: expiresAt must be in the future.",
    );
  }
  return new Date(parsedMs).toISOString();
}

function defaultPersisted(now: Date): PersistedCommunityKeyring {
  return {
    version: PERSISTED_SCHEMA_VERSION,
    scope: COMMUNITY_PUBLISHER_KEY_SCOPE,
    keys: [],
    devUnsignedPins: [],
    updatedAt: now.toISOString(),
  };
}

function clonePersisted(state: PersistedCommunityKeyring): PersistedCommunityKeyring {
  return {
    version: state.version,
    scope: state.scope,
    updatedAt: state.updatedAt,
    keys: state.keys.map((k) => ({
      ...k,
      ...(k.allowedPluginIds ? { allowedPluginIds: [...k.allowedPluginIds] } : {}),
    })),
    devUnsignedPins: state.devUnsignedPins.map((p) => ({
      ...p,
      lockedCapabilities: [...DEV_UNSIGNED_LOCKED_CAPABILITIES] as DevUnsignedLockedCapabilitiesTuple,
    })),
  };
}

function toPublisherKeyView(record: StoredPublisherKeyRecord): CommunityPublisherKeyView {
  return {
    id: record.id,
    label: record.label,
    fingerprintSha256: record.fingerprintSha256,
    addedAt: record.addedAt,
    ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
    ...(record.revokedAt ? { revokedAt: record.revokedAt } : {}),
    ...(record.allowedPluginIds ? { allowedPluginIds: [...record.allowedPluginIds] } : {}),
    scope: COMMUNITY_PUBLISHER_KEY_SCOPE,
    origin: PC_LOCAL_CALLER_ORIGIN,
  };
}

function toDevUnsignedPinView(record: StoredDevUnsignedPinRecord): DevUnsignedWasmPinView {
  return {
    pluginId: record.pluginId,
    entrySha256: record.entrySha256,
    manifestSha256: record.manifestSha256,
    pinnedAt: record.pinnedAt,
    origin: PC_LOCAL_CALLER_ORIGIN,
    lockedCapabilities: [...DEV_UNSIGNED_LOCKED_CAPABILITIES] as DevUnsignedLockedCapabilitiesTuple,
  };
}

/**
 * Enforces PC-only origin on every mutating community publisher keyring operation.
 * Rejects `"station"`, `"phone"`, `"remote"`, `"plugin"`, `"mcp"`, `"a2a"`, or missing origins.
 */
export function assertPcLocalOrigin(
  callerOrigin: unknown,
  action: string,
): asserts callerOrigin is typeof PC_LOCAL_CALLER_ORIGIN {
  if (callerOrigin !== PC_LOCAL_CALLER_ORIGIN) {
    const shown =
      typeof callerOrigin === "string" && callerOrigin.trim().length > 0
        ? callerOrigin.trim()
        : "<missing>";
    throw new CommunityPublisherKeyringError(
      "PC_LOCAL_ONLY",
      `Refused "${action}": community publisher keys and dev-unsigned WASM pins may only be mutated from PC-local UI/CLI ("pc-local"); rejected callerOrigin="${shown}".`,
    );
  }
}

function isCapabilityValueEnabled(value: unknown, depth = 0): boolean {
  if (depth > 8) return true; // Fail closed on deeply nested capability objects.
  if (value === undefined || value === null || value === false) return false;
  if (value === true) return true;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainRecord(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) return false;
    return entries.some(([, v]) => isCapabilityValueEnabled(v, depth + 1));
  }
  return true;
}

function scanValueForForbiddenCapabilities(
  value: unknown,
  pathPrefix: string,
  depth = 0,
): string | null {
  if (depth > 6) return `${pathPrefix} (exceeds max nesting depth)`;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = scanValueForForbiddenCapabilities(value[i], `${pathPrefix}[${i}]`, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (isPlainRecord(value)) {
    return scanObjectForForbiddenCapabilities(value, pathPrefix, depth);
  }
  return null;
}

function scanObjectForForbiddenCapabilities(
  obj: Record<string, unknown>,
  pathPrefix: string,
  depth = 0,
): string | null {
  if (depth > 6) return `${pathPrefix} (exceeds max nesting depth)`;
  for (const [key, val] of Object.entries(obj)) {
    const qualified = pathPrefix ? `${pathPrefix}.${key}` : key;
    if (isForbiddenCapabilityKey(key)) {
      if (isCapabilityValueEnabled(val)) {
        return qualified;
      }
      continue;
    }
    if (isPlainRecord(val) || Array.isArray(val)) {
      const nestedHit = scanValueForForbiddenCapabilities(val, qualified, depth + 1);
      if (nestedHit) return nestedHit;
    }
  }
  return null;
}

/**
 * Hard-lock capability check for unsigned local developer `.wasm` plugins (`trustTier: "dev-unsigned"`).
 *
 * Throws `CommunityPublisherKeyringError("DEV_UNSIGNED_CAPABILITY_LOCKED")` fail-closed if the
 * manifest is not `runtime: "wasm"` OR declares ANY network, host, HTTP, WebSocket, MCP, env,
 * or secret capability (whether via `permissions`, `mcpServer`, `tools[*].endpointHost`,
 * top-level `network`/`hosts`/`secrets`/`env`/`http`/`ws`, or a nested `capabilities` block).
 */
export function enforceDevUnsignedCapabilityLock(
  manifest: PluginManifest | Record<string, unknown>,
): void {
  if (!isPlainRecord(manifest)) {
    throw new CommunityPublisherKeyringError(
      "DEV_UNSIGNED_CAPABILITY_LOCKED",
      "Dev-unsigned capability lock requires a valid plugin manifest object.",
    );
  }
  const record: Record<string, unknown> = manifest;

  if (record["runtime"] !== "wasm") {
    throw new CommunityPublisherKeyringError(
      "DEV_UNSIGNED_CAPABILITY_LOCKED",
      `Dev-unsigned quarantine is strictly WASM-only; refused runtime="${String(record["runtime"] ?? "node")}".`,
    );
  }

  const rawPermissions = record["permissions"];
  if (!Array.isArray(rawPermissions)) {
    throw new CommunityPublisherKeyringError(
      "DEV_UNSIGNED_CAPABILITY_LOCKED",
      "Dev-unsigned WASM manifest must declare an explicit permissions array.",
    );
  }

  for (const scope of rawPermissions) {
    if (typeof scope !== "string" || !DEV_UNSIGNED_ALLOWED_PERMISSIONS.has(scope)) {
      throw new CommunityPublisherKeyringError(
        "DEV_UNSIGNED_CAPABILITY_LOCKED",
        `Dev-unsigned WASM plugin refused locked capability permission "${String(scope)}": write_workspace, network, hosts, HTTP, WebSocket, MCP, env, and secrets are hard-locked for unsigned dev plugins.`,
      );
    }
  }

  if (record["mcpServer"] !== undefined && record["mcpServer"] !== null) {
    throw new CommunityPublisherKeyringError(
      "DEV_UNSIGNED_CAPABILITY_LOCKED",
      'Dev-unsigned WASM plugin cannot declare "mcpServer": network and external bridges are hard-locked.',
    );
  }

  const rawTools = record["tools"];
  if (Array.isArray(rawTools)) {
    for (const tool of rawTools) {
      if (!isPlainRecord(tool)) continue;
      if (typeof tool["endpointHost"] === "string" && tool["endpointHost"].trim().length > 0) {
        throw new CommunityPublisherKeyringError(
          "DEV_UNSIGNED_CAPABILITY_LOCKED",
          `Dev-unsigned WASM tool "${String(tool["name"] ?? "unknown")}" cannot declare endpointHost: network hosts are hard-locked.`,
        );
      }
      if (
        typeof tool["requiredScope"] === "string" &&
        !DEV_UNSIGNED_ALLOWED_PERMISSIONS.has(tool["requiredScope"])
      ) {
        throw new CommunityPublisherKeyringError(
          "DEV_UNSIGNED_CAPABILITY_LOCKED",
          `Dev-unsigned WASM tool "${String(tool["name"] ?? "unknown")}" requires locked scope "${tool["requiredScope"]}".`,
        );
      }
      const toolHit = scanObjectForForbiddenCapabilities(tool, `tools.${String(tool["name"] ?? "tool")}`);
      if (toolHit) {
        throw new CommunityPublisherKeyringError(
          "DEV_UNSIGNED_CAPABILITY_LOCKED",
          `Dev-unsigned WASM plugin refused forbidden capability "${toolHit}".`,
        );
      }
    }
  }

  for (const key of Object.keys(record)) {
    if (isForbiddenCapabilityKey(key) && isCapabilityValueEnabled(record[key])) {
      throw new CommunityPublisherKeyringError(
        "DEV_UNSIGNED_CAPABILITY_LOCKED",
        `Dev-unsigned WASM plugin cannot request "${key}": network, hosts, HTTP, WebSocket, env, and secrets are hard-locked.`,
      );
    }
  }

  const capabilities = record["capabilities"];
  if (capabilities !== undefined && capabilities !== null) {
    if (Array.isArray(capabilities)) {
      for (const cap of capabilities) {
        if (
          typeof cap !== "string" ||
          (!DEV_UNSIGNED_ALLOWED_PERMISSIONS.has(cap) && !DEV_UNSIGNED_SAFE_CAPABILITY_KEYS.has(cap))
        ) {
          throw new CommunityPublisherKeyringError(
            "DEV_UNSIGNED_CAPABILITY_LOCKED",
            `Dev-unsigned WASM plugin refused locked capability "${String(cap)}".`,
          );
        }
      }
    } else if (isPlainRecord(capabilities)) {
      for (const [capKey, capVal] of Object.entries(capabilities)) {
        if (isForbiddenCapabilityKey(capKey) && isCapabilityValueEnabled(capVal)) {
          throw new CommunityPublisherKeyringError(
            "DEV_UNSIGNED_CAPABILITY_LOCKED",
            `Dev-unsigned WASM plugin cannot request "capabilities.${capKey}": network, hosts, HTTP, WebSocket, env, and secrets are hard-locked.`,
          );
        }
        if (!DEV_UNSIGNED_SAFE_CAPABILITY_KEYS.has(capKey) && isCapabilityValueEnabled(capVal)) {
          throw new CommunityPublisherKeyringError(
            "DEV_UNSIGNED_CAPABILITY_LOCKED",
            `Dev-unsigned WASM plugin refused non-allowlisted capability "capabilities.${capKey}".`,
          );
        }
        if (isPlainRecord(capVal)) {
          const nestedHit = scanObjectForForbiddenCapabilities(capVal, `capabilities.${capKey}`);
          if (nestedHit) {
            throw new CommunityPublisherKeyringError(
              "DEV_UNSIGNED_CAPABILITY_LOCKED",
              `Dev-unsigned WASM plugin refused forbidden capability "${nestedHit}".`,
            );
          }
        }
      }
    } else if (isCapabilityValueEnabled(capabilities)) {
      throw new CommunityPublisherKeyringError(
        "DEV_UNSIGNED_CAPABILITY_LOCKED",
        'Dev-unsigned WASM plugin declared an invalid "capabilities" entry.',
      );
    }
  }

  for (const containerKey of ["wasi", "sandbox"] as const) {
    const container = record[containerKey];
    if (isPlainRecord(container)) {
      const nestedHit = scanObjectForForbiddenCapabilities(container, containerKey);
      if (nestedHit) {
        throw new CommunityPublisherKeyringError(
          "DEV_UNSIGNED_CAPABILITY_LOCKED",
          `Dev-unsigned WASM plugin refused forbidden capability "${nestedHit}".`,
        );
      }
    }
  }
}

function parsePersistedKeyring(rawText: string, where: string): PersistedCommunityKeyring {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new CommunityPublisherKeyringError(
      "CORRUPT_STORE",
      `Failed to parse sealed community publisher keyring "${where}": malformed JSON.`,
      err,
    );
  }
  if (
    !isPlainRecord(parsed) ||
    parsed["version"] !== PERSISTED_SCHEMA_VERSION ||
    parsed["scope"] !== COMMUNITY_PUBLISHER_KEY_SCOPE ||
    !Array.isArray(parsed["keys"]) ||
    !Array.isArray(parsed["devUnsignedPins"])
  ) {
    throw new CommunityPublisherKeyringError(
      "CORRUPT_STORE",
      `Invalid or tampered community publisher keyring format in "${where}".`,
    );
  }

  const seenFingerprints = new Set<string>();
  const seenIds = new Set<string>();
  const keys: StoredPublisherKeyRecord[] = [];

  for (const rawKey of parsed["keys"]) {
    if (!isPlainRecord(rawKey)) {
      throw new CommunityPublisherKeyringError(
        "CORRUPT_STORE",
        `Corrupt publisher key record in "${where}".`,
      );
    }
    const id = typeof rawKey["id"] === "string" && KEY_ID_RE.test(rawKey["id"]) ? rawKey["id"] : null;
    if (!id || seenIds.has(id)) {
      throw new CommunityPublisherKeyringError(
        "CORRUPT_STORE",
        `Invalid or duplicate publisher key id in "${where}".`,
      );
    }
    if (rawKey["scope"] !== COMMUNITY_PUBLISHER_KEY_SCOPE || rawKey["origin"] !== PC_LOCAL_CALLER_ORIGIN) {
      throw new CommunityPublisherKeyringError(
        "CORRUPT_STORE",
        `Invalid scope or origin on publisher key "${id}" in "${where}".`,
      );
    }
    const label = sanitizeLabel(rawKey["label"] as string);
    let validatedKey: { fingerprintSha256: string; normalizedPublicKeyPem: string };
    try {
      validatedKey = validateAndFingerprintEd25519PublicKey(rawKey["publicKeyPem"] as string);
    } catch (err) {
      throw new CommunityPublisherKeyringError(
        "CORRUPT_STORE",
        `Invalid Ed25519 public key stored under "${id}" in "${where}".`,
        err,
      );
    }
    if (
      typeof rawKey["fingerprintSha256"] !== "string" ||
      !sha256EqualConstantTime(rawKey["fingerprintSha256"], validatedKey.fingerprintSha256)
    ) {
      throw new CommunityPublisherKeyringError(
        "CORRUPT_STORE",
        `Fingerprint mismatch for stored publisher key "${id}" in "${where}".`,
      );
    }
    if (seenFingerprints.has(validatedKey.fingerprintSha256)) {
      throw new CommunityPublisherKeyringError(
        "CORRUPT_STORE",
        `Duplicate publisher key fingerprint in "${where}".`,
      );
    }
    const addedAt =
      typeof rawKey["addedAt"] === "string" && Number.isFinite(Date.parse(rawKey["addedAt"]))
        ? rawKey["addedAt"]
        : null;
    if (!addedAt) {
      throw new CommunityPublisherKeyringError(
        "CORRUPT_STORE",
        `Invalid addedAt timestamp on publisher key "${id}" in "${where}".`,
      );
    }
    const expiresAt =
      rawKey["expiresAt"] !== undefined
        ? normalizeExpiresAt(rawKey["expiresAt"] as string, 0, { allowPast: true })
        : undefined;
    const revokedAt =
      rawKey["revokedAt"] !== undefined
        ? normalizeExpiresAt(rawKey["revokedAt"] as string, 0, { allowPast: true })
        : undefined;
    const allowedPluginIds =
      rawKey["allowedPluginIds"] !== undefined
        ? normalizeAllowedPluginIds(rawKey["allowedPluginIds"] as string[])
        : undefined;

    seenIds.add(id);
    seenFingerprints.add(validatedKey.fingerprintSha256);
    keys.push({
      id,
      label,
      publicKeyPem: validatedKey.normalizedPublicKeyPem,
      fingerprintSha256: validatedKey.fingerprintSha256,
      addedAt,
      ...(expiresAt ? { expiresAt } : {}),
      ...(revokedAt ? { revokedAt } : {}),
      ...(allowedPluginIds ? { allowedPluginIds } : {}),
      scope: COMMUNITY_PUBLISHER_KEY_SCOPE,
      origin: PC_LOCAL_CALLER_ORIGIN,
    });
  }

  const seenPinPlugins = new Set<string>();
  const devUnsignedPins: StoredDevUnsignedPinRecord[] = [];

  for (const rawPin of parsed["devUnsignedPins"]) {
    if (!isPlainRecord(rawPin)) {
      throw new CommunityPublisherKeyringError(
        "CORRUPT_STORE",
        `Corrupt dev-unsigned pin record in "${where}".`,
      );
    }
    if (rawPin["origin"] !== PC_LOCAL_CALLER_ORIGIN) {
      throw new CommunityPublisherKeyringError(
        "CORRUPT_STORE",
        `Invalid origin on dev-unsigned pin in "${where}".`,
      );
    }
    const pluginId = normalizePluginId(rawPin["pluginId"] as string);
    if (seenPinPlugins.has(pluginId)) {
      throw new CommunityPublisherKeyringError(
        "CORRUPT_STORE",
        `Duplicate dev-unsigned pin for "${pluginId}" in "${where}".`,
      );
    }
    const entrySha256 = normalizeDigestHex(rawPin["entrySha256"] as string, "entrySha256");
    const manifestSha256 = normalizeDigestHex(rawPin["manifestSha256"] as string, "manifestSha256");
    const pinnedAt =
      typeof rawPin["pinnedAt"] === "string" && Number.isFinite(Date.parse(rawPin["pinnedAt"]))
        ? rawPin["pinnedAt"]
        : null;
    if (!pinnedAt) {
      throw new CommunityPublisherKeyringError(
        "CORRUPT_STORE",
        `Invalid pinnedAt timestamp for dev-unsigned pin "${pluginId}" in "${where}".`,
      );
    }
    seenPinPlugins.add(pluginId);
    devUnsignedPins.push({
      pluginId,
      entrySha256,
      manifestSha256,
      pinnedAt,
      origin: PC_LOCAL_CALLER_ORIGIN,
      lockedCapabilities: [...DEV_UNSIGNED_LOCKED_CAPABILITIES] as DevUnsignedLockedCapabilitiesTuple,
    });
  }

  const updatedAt =
    typeof parsed["updatedAt"] === "string" && Number.isFinite(Date.parse(parsed["updatedAt"]))
      ? parsed["updatedAt"]
      : new Date(0).toISOString();

  return {
    version: PERSISTED_SCHEMA_VERSION,
    scope: COMMUNITY_PUBLISHER_KEY_SCOPE,
    keys,
    devUnsignedPins,
    updatedAt,
  };
}

export interface CommunityPublisherKeyringOptions {
  /**
   * Required `EncryptedStore` backing `community-publisher-keys.enc`.
   * Passing `null`/`undefined` places the keyring in fail-closed locked state (zero plaintext fallback).
   */
  encryptedStore?: EncryptedStore | null;
  /** Optional live lock-state callback (e.g. `() => encryptionLockState().locked`). */
  isLocked?: () => boolean;
  /** Injectable clock for expiry and timestamp testing. */
  now?: () => Date;
}

export interface AddPublisherKeyInput {
  callerOrigin: CommunityKeyCallerOrigin;
  label: string;
  publicKeyPem: string;
  expiresAt?: string;
  allowedPluginIds?: readonly string[];
}

export interface RevokePublisherKeyInput {
  callerOrigin: CommunityKeyCallerOrigin;
  keyId: string;
}

export interface RemovePublisherKeyInput {
  callerOrigin: CommunityKeyCallerOrigin;
  keyId: string;
}

export interface PinDevUnsignedWasmInput {
  callerOrigin: CommunityKeyCallerOrigin;
  pluginId: string;
  entrySha256: string;
  manifestSha256: string;
  /** Optional manifest to enforce `enforceDevUnsignedCapabilityLock` eagerly at pin time. */
  manifest?: PluginManifest | Record<string, unknown>;
}

export interface PinDevUnsignedWasmDirectoryInput {
  callerOrigin: CommunityKeyCallerOrigin;
  pluginDir: string;
}

export interface UnpinDevUnsignedWasmInput {
  callerOrigin: CommunityKeyCallerOrigin;
  pluginId: string;
}

export interface VerifyPluginWithTrustTiersOptions {
  keyring?: CommunityPublisherKeyring | null;
  firstPartyPublicKeysPem?: readonly string[];
  evalContext?: PolicyContext;
  runBundledEval?: () => Promise<{ ok: boolean; reason?: string }>;
  now?: Date;
}

/**
 * PC-Only Sealed WASM-Only Community Publisher Keyring & Dev-Unsigned `.wasm` Quarantine.
 */
export class CommunityPublisherKeyring implements PluginTrustVerifier {
  private readonly encryptedStore: EncryptedStore | null;
  private readonly doc: SealedDocument | null;
  private readonly isLockedCallback: (() => boolean) | undefined;
  private readonly now: () => Date;
  private state: PersistedCommunityKeyring;
  private loaded = false;
  private opChain: Promise<void> = Promise.resolve();

  constructor(options: CommunityPublisherKeyringOptions = {}) {
    this.encryptedStore = options.encryptedStore ?? null;
    this.isLockedCallback = options.isLocked;
    this.now = options.now ?? (() => new Date());
    this.doc = this.encryptedStore
      ? new SealedDocument(
          join(this.encryptedStore.dataDir, "community-publisher-keys.json"),
          this.encryptedStore,
          COMMUNITY_PUBLISHER_KEYS_FILE,
        )
      : null;
    this.state = defaultPersisted(this.now());
  }

  /** True when backed by an `EncryptedStore` (always false if constructed without one). */
  get sealed(): boolean {
    return this.doc !== null && this.doc.sealed;
  }

  /** True when the backing keyring is absent, externally locked, or its encryption key is unavailable. */
  isLocked(): boolean {
    if (!this.encryptedStore || !this.doc) return true;
    if (this.isLockedCallback?.()) return true;
    return !this.encryptedStore.getKeyStatus().available;
  }

  private assertUnlocked(): { store: EncryptedStore; doc: SealedDocument } {
    if (!this.encryptedStore || !this.doc) {
      throw new CommunityPublisherKeyringError(
        "KEYRING_LOCKED",
        "Community publisher keyring is locked or has no EncryptedStore; refusing operation fail-closed.",
      );
    }
    if (this.isLockedCallback?.()) {
      throw new CommunityPublisherKeyringError(
        "KEYRING_LOCKED",
        "Community publisher keyring is locked; unlock encryption before reading or modifying trust keys.",
      );
    }
    // Throws `KeyUnavailableError` when OS keyring is locked, missing, or passphrase is wrong.
    this.encryptedStore.verifyKeyAccess();
    return { store: this.encryptedStore, doc: this.doc };
  }

  private assertReadableUnlocked(): void {
    if (!this.encryptedStore || !this.doc) {
      throw new CommunityPublisherKeyringError(
        "KEYRING_LOCKED",
        "Community publisher keyring is locked or has no EncryptedStore; refusing operation fail-closed.",
      );
    }
    if (this.isLockedCallback?.()) {
      throw new CommunityPublisherKeyringError(
        "KEYRING_LOCKED",
        "Community publisher keyring is locked; unlock encryption before accessing trust keys.",
      );
    }
    if (!this.loaded || !this.encryptedStore.getKeyStatus().available) {
      this.encryptedStore.verifyKeyAccess();
    }
  }

  private async loadInternal(): Promise<void> {
    const { doc } = this.assertUnlocked();
    const raw = await doc.read();
    if (raw === null) {
      this.state = defaultPersisted(this.now());
    } else {
      this.state = parsePersistedKeyring(raw, COMMUNITY_PUBLISHER_KEYS_FILE);
    }
    this.loaded = true;
  }

  private runSerialized<T>(work: () => Promise<T>): Promise<T> {
    const run = this.opChain.catch(() => undefined).then(work);
    this.opChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async persistAndCommit(nextState: PersistedCommunityKeyring): Promise<void> {
    const { doc } = this.assertUnlocked();
    const serialized = `${JSON.stringify(nextState, null, 2)}\n`;
    // Atomic durable encrypted write BEFORE committing in-memory state so a locked/failed
    // write never leaves phantom in-memory keys or pins.
    await doc.write(serialized);
    this.state = nextState;
    this.loaded = true;
  }

  /** Loads and strictly validates the sealed keyring from `community-publisher-keys.enc`. */
  async load(): Promise<CommunityKeyringSummaryView> {
    return this.runSerialized(async () => {
      await this.loadInternal();
      return this.buildSummary(this.now());
    });
  }

  /** Adds a new PC-local, WASM-only Ed25519 community publisher public key. */
  async addPublisherKey(input: AddPublisherKeyInput): Promise<CommunityPublisherKeyView> {
    assertPcLocalOrigin(input?.callerOrigin, "addPublisherKey");
    return this.runSerialized(async () => {
      this.assertUnlocked();
      if (!this.loaded) {
        await this.loadInternal();
      }
      if (this.state.keys.length >= MAX_PUBLISHER_KEYS) {
        throw new CommunityPublisherKeyringError(
          "LIMIT_EXCEEDED",
          `Community publisher keyring reached its maximum capacity (${MAX_PUBLISHER_KEYS} keys).`,
        );
      }

      const label = sanitizeLabel(input.label);
      let validated: { fingerprintSha256: string; normalizedPublicKeyPem: string };
      try {
        validated = validateAndFingerprintEd25519PublicKey(input.publicKeyPem);
      } catch (err) {
        throw new CommunityPublisherKeyringError(
          "INVALID_KEY",
          err instanceof Error ? err.message : "Invalid Ed25519 public key PEM.",
          err,
        );
      }

      if (this.state.keys.some((k) => k.fingerprintSha256 === validated.fingerprintSha256)) {
        throw new CommunityPublisherKeyringError(
          "DUPLICATE_KEY",
          `Publisher key with fingerprint ${validated.fingerprintSha256.slice(0, 12)}... is already registered.`,
        );
      }

      const nowDate = this.now();
      const expiresAt = normalizeExpiresAt(input.expiresAt, nowDate.getTime());
      const allowedPluginIds = normalizeAllowedPluginIds(input.allowedPluginIds);

      const record: StoredPublisherKeyRecord = {
        id: `cpk-${randomBytes(8).toString("hex")}`,
        label,
        publicKeyPem: validated.normalizedPublicKeyPem,
        fingerprintSha256: validated.fingerprintSha256,
        addedAt: nowDate.toISOString(),
        ...(expiresAt ? { expiresAt } : {}),
        ...(allowedPluginIds ? { allowedPluginIds } : {}),
        scope: COMMUNITY_PUBLISHER_KEY_SCOPE,
        origin: PC_LOCAL_CALLER_ORIGIN,
      };

      const next = clonePersisted(this.state);
      next.keys.push(record);
      next.updatedAt = nowDate.toISOString();
      await this.persistAndCommit(next);
      return toPublisherKeyView(record);
    });
  }

  /** Immediately revokes an existing community publisher key (PC-local only). */
  async revokePublisherKey(input: RevokePublisherKeyInput): Promise<CommunityPublisherKeyView> {
    assertPcLocalOrigin(input?.callerOrigin, "revokePublisherKey");
    return this.runSerialized(async () => {
      this.assertUnlocked();
      if (!this.loaded) {
        await this.loadInternal();
      }
      const keyId = typeof input.keyId === "string" ? input.keyId.trim() : "";
      const existing = this.state.keys.find((k) => k.id === keyId);
      if (!existing) {
        throw new CommunityPublisherKeyringError(
          "NOT_FOUND",
          `Community publisher key "${keyId}" was not found.`,
        );
      }
      if (existing.revokedAt) {
        return toPublisherKeyView(existing);
      }

      const nowIso = this.now().toISOString();
      const next = clonePersisted(this.state);
      const target = next.keys.find((k) => k.id === keyId);
      if (!target) {
        throw new CommunityPublisherKeyringError(
          "NOT_FOUND",
          `Community publisher key "${keyId}" was not found.`,
        );
      }
      target.revokedAt = nowIso;
      next.updatedAt = nowIso;
      await this.persistAndCommit(next);
      return toPublisherKeyView(target);
    });
  }

  /** Permanently removes a community publisher key from the sealed keyring (PC-local only). */
  async removePublisherKey(input: RemovePublisherKeyInput): Promise<boolean> {
    assertPcLocalOrigin(input?.callerOrigin, "removePublisherKey");
    return this.runSerialized(async () => {
      this.assertUnlocked();
      if (!this.loaded) {
        await this.loadInternal();
      }
      const keyId = typeof input.keyId === "string" ? input.keyId.trim() : "";
      const idx = this.state.keys.findIndex((k) => k.id === keyId);
      if (idx === -1) return false;

      const next = clonePersisted(this.state);
      next.keys.splice(idx, 1);
      next.updatedAt = this.now().toISOString();
      await this.persistAndCommit(next);
      return true;
    });
  }

  /**
   * Pins an unsigned local developer `.wasm` plugin by exact `entrySha256` AND `manifestSha256`
   * (PC-local only). Network, hosts, HTTP, WebSocket, env, and secrets remain hard-locked.
   */
  async pinDevUnsignedWasm(input: PinDevUnsignedWasmInput): Promise<DevUnsignedWasmPinView> {
    assertPcLocalOrigin(input?.callerOrigin, "pinDevUnsignedWasm");
    return this.runSerialized(async () => {
      this.assertUnlocked();
      if (!this.loaded) {
        await this.loadInternal();
      }

      const pluginId = normalizePluginId(input.pluginId);
      const entrySha256 = normalizeDigestHex(input.entrySha256, "entrySha256");
      const manifestSha256 = normalizeDigestHex(input.manifestSha256, "manifestSha256");

      if (input.manifest !== undefined) {
        enforceDevUnsignedCapabilityLock(input.manifest);
      }

      const existingIdx = this.state.devUnsignedPins.findIndex((p) => p.pluginId === pluginId);
      if (existingIdx === -1 && this.state.devUnsignedPins.length >= MAX_DEV_UNSIGNED_PINS) {
        throw new CommunityPublisherKeyringError(
          "LIMIT_EXCEEDED",
          `Dev-unsigned WASM pin list reached its maximum capacity (${MAX_DEV_UNSIGNED_PINS} pins).`,
        );
      }

      const nowIso = this.now().toISOString();
      const record: StoredDevUnsignedPinRecord = {
        pluginId,
        entrySha256,
        manifestSha256,
        pinnedAt: nowIso,
        origin: PC_LOCAL_CALLER_ORIGIN,
        lockedCapabilities: [...DEV_UNSIGNED_LOCKED_CAPABILITIES] as DevUnsignedLockedCapabilitiesTuple,
      };

      const next = clonePersisted(this.state);
      if (existingIdx >= 0) {
        next.devUnsignedPins[existingIdx] = record;
      } else {
        next.devUnsignedPins.push(record);
      }
      next.updatedAt = nowIso;
      await this.persistAndCommit(next);
      return toDevUnsignedPinView(record);
    });
  }

  /**
   * Convenience PC-local helper that inspects a local dev `.wasm` directory, validates its WASM
   * header, manifest digest, and dev-unsigned capability lock, and pins exact file hashes.
   */
  async pinDevUnsignedWasmDirectory(
    input: PinDevUnsignedWasmDirectoryInput,
  ): Promise<DevUnsignedWasmPinView> {
    assertPcLocalOrigin(input?.callerOrigin, "pinDevUnsignedWasm");
    const inspected = await inspectPluginDirectory(input.pluginDir, { requireSignature: false });
    if (!inspected.ok) {
      throw new CommunityPublisherKeyringError("INVALID_PLUGIN_ID", inspected.reason);
    }
    enforceDevUnsignedCapabilityLock(inspected.rawManifest as Record<string, unknown>);
    enforceDevUnsignedCapabilityLock(inspected.manifest);
    const wasmCheck = inspectWasmBinary(inspected.entryBytes);
    if (!wasmCheck.ok) {
      throw new CommunityPublisherKeyringError("INVALID_KEY", wasmCheck.reason);
    }
    if (!sha256EqualConstantTime(inspected.entrySha256, inspected.manifest.sha256)) {
      throw new CommunityPublisherKeyringError(
        "INVALID_DIGEST",
        "Plugin entry file SHA-256 digest does not match manifest.sha256.",
      );
    }
    return this.pinDevUnsignedWasm({
      callerOrigin: input.callerOrigin,
      pluginId: inspected.manifest.id,
      entrySha256: inspected.entrySha256,
      manifestSha256: inspected.manifestSha256,
      manifest: inspected.rawManifest as Record<string, unknown>,
    });
  }

  /** Removes a dev-unsigned `.wasm` pin (PC-local only). */
  async unpinDevUnsignedWasm(input: UnpinDevUnsignedWasmInput): Promise<boolean> {
    assertPcLocalOrigin(input?.callerOrigin, "unpinDevUnsignedWasm");
    return this.runSerialized(async () => {
      this.assertUnlocked();
      if (!this.loaded) {
        await this.loadInternal();
      }
      const pluginId = normalizePluginId(input.pluginId);
      const idx = this.state.devUnsignedPins.findIndex((p) => p.pluginId === pluginId);
      if (idx === -1) return false;

      const next = clonePersisted(this.state);
      next.devUnsignedPins.splice(idx, 1);
      next.updatedAt = this.now().toISOString();
      await this.persistAndCommit(next);
      return true;
    });
  }

  /** Lists safe public views of registered community publisher keys (never includes raw PEMs). */
  listPublisherKeys(options: { activeOnly?: boolean; now?: Date } = {}): CommunityPublisherKeyView[] {
    this.assertReadableUnlocked();
    const nowMs = (options.now ?? this.now()).getTime();
    const views = this.state.keys.map(toPublisherKeyView);
    if (!options.activeOnly) return views;
    return views.filter((key) => getCommunityPublisherKeyStatus(key, nowMs) === "active");
  }

  /** Lists safe public views of SHA-256-pinned unsigned dev `.wasm` entries. */
  listDevUnsignedPins(): DevUnsignedWasmPinView[] {
    this.assertReadableUnlocked();
    return this.state.devUnsignedPins.map(toDevUnsignedPinView);
  }

  private buildSummary(nowDate: Date): CommunityKeyringSummaryView {
    const nowMs = nowDate.getTime();
    let activeKeyCount = 0;
    let revokedKeyCount = 0;
    let expiredKeyCount = 0;
    const keys = this.state.keys.map((record) => {
      const view = toPublisherKeyView(record);
      const status = getCommunityPublisherKeyStatus(view, nowMs);
      if (status === "active") activeKeyCount += 1;
      else if (status === "revoked") revokedKeyCount += 1;
      else expiredKeyCount += 1;
      return view;
    });
    const devPins = this.state.devUnsignedPins.map(toDevUnsignedPinView);
    return {
      sealed: this.sealed,
      scope: COMMUNITY_PUBLISHER_KEY_SCOPE,
      activeKeyCount,
      revokedKeyCount,
      expiredKeyCount,
      devPinCount: devPins.length,
      keys,
      devPins,
    };
  }

  /** Returns the current non-secret keyring summary for Settings UI & RPC responses. */
  getSummary(now?: Date): CommunityKeyringSummaryView {
    this.assertReadableUnlocked();
    return this.buildSummary(now ?? this.now());
  }

  /** Returns a support-bundle-safe redacted summary containing zero PEMs, labels, or plugin IDs. */
  getRedactedSupportSummary(now?: Date): RedactedCommunityKeysSupportView {
    return redactCommunityKeysForSupportBundle(this, now ?? this.now());
  }

  /** Ensures sealed state has been loaded and the keyring is unlocked before verification. */
  async ensureLoadedForVerification(): Promise<void> {
    this.assertUnlocked();
    if (!this.loaded) {
      await this.load();
    }
  }

  /** Internal helper exposing stored key records for trust-tier signature verification. */
  getStoredKeyRecordsForVerification(): readonly StoredPublisherKeyRecord[] {
    this.assertUnlocked();
    return this.state.keys.map((k) => ({
      ...k,
      ...(k.allowedPluginIds ? { allowedPluginIds: [...k.allowedPluginIds] } : {}),
    }));
  }

  /** Internal helper exposing stored dev-unsigned pin for a plugin ID during verification. */
  getDevUnsignedPinForVerification(pluginId: string): DevUnsignedWasmPinView | null {
    this.assertUnlocked();
    const found = this.state.devUnsignedPins.find((p) => p.pluginId === pluginId);
    return found ? toDevUnsignedPinView(found) : null;
  }

  /** Verifies a plugin directory against 3 trust tiers: first-party -> WASM community -> WASM dev-unsigned. */
  async verifyPluginDirectory(
    pluginDir: string,
    options: Omit<VerifyPluginWithTrustTiersOptions, "keyring"> = {},
  ): Promise<PluginTrustVerificationResult> {
    return verifyPluginWithTrustTiers(pluginDir, {
      ...options,
      keyring: this,
    });
  }

  /** Verifies an in-memory plugin bundle against 3 trust tiers (ready for `PluginSandbox` integration). */
  async verifyPluginBundle(
    bundle: PluginBundleTrustInput,
    options: { firstPartyPublicKeysPem?: readonly string[] } = {},
  ): Promise<PluginTrustVerificationResult> {
    return verifyPluginBundleWithTrustTiers(bundle, {
      keyring: this,
      ...(options.firstPartyPublicKeysPem
        ? { firstPartyPublicKeysPem: options.firstPartyPublicKeysPem }
        : {}),
    });
  }
}

/** Alias exported for interoperability with `PluginSandboxOptions.communityKeyStore`. */
export { CommunityPublisherKeyring as CommunityPublisherKeyStore };

/**
 * Produces a strictly redacted, aggregate summary safe for inclusion in `src/core/supportBundle.ts`.
 * Excludes raw PEMs, user labels, full fingerprints, plugin IDs, and all `FORBIDDEN_BUNDLE_FIELDS`.
 */
export function redactCommunityKeysForSupportBundle(
  source:
    | CommunityPublisherKeyring
    | CommunityKeyringSummaryView
    | {
        sealed: boolean;
        keys: readonly CommunityPublisherKeyView[];
        devPins: readonly DevUnsignedWasmPinView[];
      }
    | null
    | undefined,
  now: Date = new Date(),
): RedactedCommunityKeysSupportView {
  if (!source) {
    return {
      sealed: false,
      scope: COMMUNITY_PUBLISHER_KEY_SCOPE,
      activeCount: 0,
      revokedCount: 0,
      expiredCount: 0,
      scopedKeyCount: 0,
      devUnsignedPinCount: 0,
      activeFingerprintPrefixes: [],
    };
  }

  let sealed: boolean;
  let keys: readonly CommunityPublisherKeyView[];
  let devPins: readonly DevUnsignedWasmPinView[];

  if (source instanceof CommunityPublisherKeyring) {
    if (source.isLocked()) {
      return {
        sealed: source.sealed,
        scope: COMMUNITY_PUBLISHER_KEY_SCOPE,
        activeCount: 0,
        revokedCount: 0,
        expiredCount: 0,
        scopedKeyCount: 0,
        devUnsignedPinCount: 0,
        activeFingerprintPrefixes: [],
      };
    }
    const summary = source.getSummary(now);
    sealed = summary.sealed;
    keys = summary.keys;
    devPins = summary.devPins;
  } else {
    sealed = Boolean(source.sealed);
    keys = source.keys;
    devPins = source.devPins;
  }

  const nowMs = now.getTime();
  let activeCount = 0;
  let revokedCount = 0;
  let expiredCount = 0;
  let scopedKeyCount = 0;
  const activeFingerprintPrefixes: string[] = [];

  for (const key of keys) {
    if (key.allowedPluginIds && key.allowedPluginIds.length > 0) {
      scopedKeyCount += 1;
    }
    const status = getCommunityPublisherKeyStatus(key, nowMs);
    if (status === "active") {
      activeCount += 1;
      activeFingerprintPrefixes.push(key.fingerprintSha256.slice(0, 8));
    } else if (status === "revoked") {
      revokedCount += 1;
    } else {
      expiredCount += 1;
    }
  }

  activeFingerprintPrefixes.sort();
  return {
    sealed,
    scope: COMMUNITY_PUBLISHER_KEY_SCOPE,
    activeCount,
    revokedCount,
    expiredCount,
    scopedKeyCount,
    devUnsignedPinCount: devPins.length,
    activeFingerprintPrefixes,
  };
}

async function verifyBundleCore(params: {
  id: string;
  dir?: string;
  rawManifest: unknown;
  manifest: PluginManifest;
  manifestSha256: string;
  entryBytes: Buffer;
  entryPath?: string;
  entrySha256: string;
  signatureFilePresent: boolean;
  signature: string | null;
  keyring?: CommunityPublisherKeyring | null;
  firstPartyPublicKeysPem?: readonly string[];
  evalContext?: PolicyContext;
  runBundledEval?: () => Promise<{ ok: boolean; reason?: string }>;
  now: Date;
}): Promise<PluginTrustVerificationResult> {
  const location = {
    id: params.id,
    ...(params.dir ? { dir: params.dir } : {}),
  };
  const optionalPaths = {
    ...(params.dir ? { dir: params.dir } : {}),
    ...(params.entryPath ? { entryPath: params.entryPath } : {}),
  };

  if (params.signatureFilePresent && (!params.signature || !params.signature.trim())) {
    return {
      ok: false,
      code: "EMPTY_SIGNATURE",
      ...location,
      reason: `Empty manifest.sig for plugin "${params.manifest.id}".`,
    };
  }

  const sig = params.signature?.trim() || null;
  const firstPartyKeys = params.firstPartyPublicKeysPem ?? DEFAULT_TRUSTED_PLUGIN_KEYS_PEM;

  // Tier 1: Pinned first-party Astra release key (unchanged for ALL native & bundled plugins).
  if (sig && firstPartyKeys.length > 0) {
    const firstParty = await verifySignedPlugin({
      manifest: params.rawManifest,
      signature: sig,
      entryBytes: params.entryBytes,
      trustedPublicKeysPem: firstPartyKeys,
      ...(params.evalContext ? { evalContext: params.evalContext } : {}),
      ...(params.runBundledEval ? { runBundledEval: params.runBundledEval } : {}),
    });
    if (firstParty.ok) {
      return {
        ok: true,
        trustTier: "first-party",
        id: firstParty.manifest.id,
        ...optionalPaths,
        manifest: firstParty.manifest,
        signature: sig,
        entryBytes: params.entryBytes,
        entrySha256: params.entrySha256,
        manifestSha256: params.manifestSha256,
        publisherKeyId: firstParty.matchedKeyId,
        publisherFingerprintSha256: firstParty.matchedFingerprintSha256,
      };
    }
    if (firstParty.code === "BUNDLE_INTEGRITY_FAILED") {
      return {
        ok: false,
        code: "BUNDLE_INTEGRITY_FAILED",
        ...location,
        reason: firstParty.reason,
      };
    }
  }

  // Critical WASM-only invariant: native JS plugins (`runtime !== "wasm"`) MUST fail closed
  // unless verified by the pinned first-party Astra release key.
  if (getPluginRuntime(params.manifest) !== "wasm") {
    return {
      ok: false,
      code: "NATIVE_REQUIRES_FIRST_PARTY",
      ...location,
      reason: `Native JS plugin "${params.manifest.id}" requires a valid first-party Astra release signature; community publisher keys and dev-unsigned pins are strictly WASM-only.`,
    };
  }

  // Beyond first-party verification, community keys and dev-unsigned pins require an unlocked keyring.
  if (!params.keyring) {
    return {
      ok: false,
      code: sig ? "SIGNATURE_FAILED" : "UNSIGNED_NOT_PINNED",
      ...location,
      reason: sig
        ? `WebAssembly plugin "${params.manifest.id}" failed first-party signature verification and no community publisher keyring is configured.`
        : `Unsigned WebAssembly plugin "${params.manifest.id}" has no manifest.sig and no community keyring is configured.`,
    };
  }

  let storedKeys: readonly StoredPublisherKeyRecord[];
  try {
    await params.keyring.ensureLoadedForVerification();
    storedKeys = params.keyring.getStoredKeyRecordsForVerification();
  } catch (err) {
    return {
      ok: false,
      code: "KEYRING_LOCKED",
      ...location,
      reason: err instanceof Error ? err.message : "Community publisher keyring is locked.",
    };
  }

  // Tier 2: Active, non-revoked, non-expired, scope-matched community publisher keys (WASM-only).
  if (sig) {
    const nowMs = params.now.getTime();
    const activeKeys: TrustedNamedPublicKey[] = [];
    const inactiveKeys: StoredPublisherKeyRecord[] = [];

    for (const key of storedKeys) {
      const status = getCommunityPublisherKeyStatus(key, nowMs);
      if (status === "active") {
        activeKeys.push({
          id: key.id,
          publicKeyPem: key.publicKeyPem,
          fingerprintSha256: key.fingerprintSha256,
          ...(key.allowedPluginIds ? { allowedPluginIds: key.allowedPluginIds } : {}),
        });
      } else {
        inactiveKeys.push(key);
      }
    }

    if (activeKeys.length > 0) {
      const community = await verifySignedPlugin({
        manifest: params.rawManifest,
        signature: sig,
        entryBytes: params.entryBytes,
        trustedKeys: activeKeys,
        ...(params.evalContext ? { evalContext: params.evalContext } : {}),
        ...(params.runBundledEval ? { runBundledEval: params.runBundledEval } : {}),
      });
      if (community.ok) {
        return {
          ok: true,
          trustTier: "community-publisher",
          id: community.manifest.id,
          ...optionalPaths,
          manifest: community.manifest,
          signature: sig,
          entryBytes: params.entryBytes,
          entrySha256: params.entrySha256,
          manifestSha256: params.manifestSha256,
          publisherKeyId: community.matchedKeyId,
          publisherFingerprintSha256: community.matchedFingerprintSha256,
        };
      }
      if (community.code === "KEY_SCOPE_MISMATCH") {
        return {
          ok: false,
          code: "PUBLISHER_KEY_SCOPE_MISMATCH",
          ...location,
          reason: community.reason,
        };
      }
      if (community.code === "BUNDLE_INTEGRITY_FAILED") {
        return {
          ok: false,
          code: "BUNDLE_INTEGRITY_FAILED",
          ...location,
          reason: community.reason,
        };
      }
    }

    // Check if the signature matched a revoked or expired key to return an explicit refusal code
    // without executing any evals or trusting the bundle.
    for (const inactive of inactiveKeys) {
      if (verifyPluginSignature(params.manifest, sig, [inactive.publicKeyPem])) {
        const status = getCommunityPublisherKeyStatus(inactive, nowMs);
        if (status === "revoked") {
          return {
            ok: false,
            code: "PUBLISHER_KEY_REVOKED",
            ...location,
            reason: `Community publisher key "${inactive.id}" has been revoked and cannot authorize "${params.manifest.id}".`,
          };
        }
        return {
          ok: false,
          code: "PUBLISHER_KEY_EXPIRED",
          ...location,
          reason: `Community publisher key "${inactive.id}" has expired and cannot authorize "${params.manifest.id}".`,
        };
      }
    }

    return {
      ok: false,
      code: "SIGNATURE_FAILED",
      ...location,
      reason: `WebAssembly plugin "${params.manifest.id}" signature failed Ed25519 verification against first-party and active community publisher keys.`,
    };
  }

  // Tier 3: Unsigned local dev `.wasm` quarantine (exact entry + manifest SHA-256 pin AND zero network/secrets).
  let pin: DevUnsignedWasmPinView | null;
  try {
    pin = params.keyring.getDevUnsignedPinForVerification(params.manifest.id);
  } catch (err) {
    return {
      ok: false,
      code: "KEYRING_LOCKED",
      ...location,
      reason: err instanceof Error ? err.message : "Community publisher keyring is locked.",
    };
  }

  if (!pin) {
    return {
      ok: false,
      code: "UNSIGNED_NOT_PINNED",
      ...location,
      reason: `Unsigned WebAssembly plugin "${params.manifest.id}" has no manifest.sig and is not pinned in dev-unsigned quarantine.`,
    };
  }

  if (!sha256EqualConstantTime(params.entrySha256, pin.entrySha256)) {
    return {
      ok: false,
      code: "DEV_PIN_ENTRY_MISMATCH",
      ...location,
      reason: `Dev-unsigned WASM plugin "${params.manifest.id}" failed verification: .wasm entry SHA-256 drifted from pinned digest.`,
    };
  }

  if (!sha256EqualConstantTime(params.manifestSha256, pin.manifestSha256)) {
    return {
      ok: false,
      code: "DEV_PIN_MANIFEST_MISMATCH",
      ...location,
      reason: `Dev-unsigned WASM plugin "${params.manifest.id}" failed verification: manifest.json SHA-256 drifted from pinned digest.`,
    };
  }

  if (!sha256EqualConstantTime(params.entrySha256, params.manifest.sha256)) {
    return {
      ok: false,
      code: "BUNDLE_INTEGRITY_FAILED",
      ...location,
      reason: "Plugin entry file SHA-256 digest mismatch.",
    };
  }

  const wasmCheck = inspectWasmBinary(params.entryBytes);
  if (!wasmCheck.ok) {
    return {
      ok: false,
      code: "INVALID_WASM_BINARY",
      ...location,
      reason: wasmCheck.reason,
    };
  }

  // Enforce hard capability lock on BOTH raw manifest JSON (pre-Zod-strip) and parsed manifest.
  try {
    enforceDevUnsignedCapabilityLock(params.rawManifest as Record<string, unknown>);
    enforceDevUnsignedCapabilityLock(params.manifest);
  } catch (err) {
    return {
      ok: false,
      code: "DEV_UNSIGNED_CAPABILITY_LOCKED",
      ...location,
      reason:
        err instanceof Error
          ? err.message
          : `Dev-unsigned WASM plugin "${params.manifest.id}" requested a locked capability.`,
    };
  }

  for (const tool of params.manifest.tools ?? []) {
    if (tool.endpointHost && !isPrivateLanHost(tool.endpointHost)) {
      return {
        ok: false,
        code: "DEV_UNSIGNED_CAPABILITY_LOCKED",
        ...location,
        reason: `Refused bridge endpoint host "${tool.endpointHost}" in unsigned dev plugin tool "${tool.name}".`,
      };
    }
  }

  if (params.manifest.evalCases && params.manifest.evalCases.length > 0 && params.evalContext) {
    const evalRes = await runPluginBundledEvals(params.manifest, params.evalContext);
    if (!evalRes.ok) {
      return {
        ok: false,
        code: "EVAL_FAILED",
        ...location,
        reason: `Bundled plugin evals failed: ${evalRes.failures.join("; ")}`,
      };
    }
  }

  if (params.runBundledEval) {
    const evalOutcome = await params.runBundledEval();
    if (!evalOutcome.ok) {
      return {
        ok: false,
        code: "EVAL_FAILED",
        ...location,
        reason: evalOutcome.reason ?? "Plugin bundled safety evaluation failed.",
      };
    }
  }

  return {
    ok: true,
    trustTier: "dev-unsigned",
    id: params.manifest.id,
    ...optionalPaths,
    manifest: params.manifest,
    signature: null,
    entryBytes: params.entryBytes,
    entrySha256: params.entrySha256,
    manifestSha256: params.manifestSha256,
    lockedCapabilities: [...DEV_UNSIGNED_LOCKED_CAPABILITIES] as DevUnsignedLockedCapabilitiesTuple,
  };
}

/**
 * Verifies a plugin directory across Astra Navi's 3-tier trust hierarchy:
 * 1. `"first-party"`: pinned Astra Ed25519 release key (native JS & WASM).
 * 2. Native JS fail-closed gate: `runtime !== "wasm"` NEVER accepts community keys or dev pins.
 * 3. `"community-publisher"` (WASM-only): active, non-revoked, non-expired, scope-matched key.
 * 4. `"dev-unsigned"` (WASM-only): exact entry + manifest SHA-256 pin AND zero network/secrets.
 */
export async function verifyPluginWithTrustTiers(
  pluginDir: string,
  options: VerifyPluginWithTrustTiersOptions = {},
): Promise<PluginTrustVerificationResult> {
  const inspected = await inspectPluginDirectory(pluginDir, { requireSignature: false });
  if (!inspected.ok) {
    return {
      ok: false,
      code: "DIRECTORY_ERROR",
      id: inspected.id,
      dir: inspected.dir,
      reason: inspected.reason,
    };
  }

  return verifyBundleCore({
    id: inspected.id,
    dir: inspected.dir,
    rawManifest: inspected.rawManifest,
    manifest: inspected.manifest,
    manifestSha256: inspected.manifestSha256,
    entryBytes: inspected.entryBytes,
    entryPath: inspected.entryPath,
    entrySha256: inspected.entrySha256,
    signatureFilePresent: inspected.signatureFilePresent,
    signature: inspected.signature,
    keyring: options.keyring,
    firstPartyPublicKeysPem: options.firstPartyPublicKeysPem,
    evalContext: options.evalContext,
    runBundledEval: options.runBundledEval,
    now: options.now ?? new Date(),
  });
}

/**
 * Verifies an in-memory plugin bundle across the exact same 3-tier trust hierarchy
 * (ready for `PluginSandbox` integration during Track 4 unification).
 */
export async function verifyPluginBundleWithTrustTiers(
  bundle: PluginBundleTrustInput,
  options: Pick<VerifyPluginWithTrustTiersOptions, "keyring" | "firstPartyPublicKeysPem"> = {},
): Promise<PluginTrustVerificationResult> {
  const parsed = PluginManifestSchema.safeParse(bundle.manifest);
  if (!parsed.success) {
    return {
      ok: false,
      code: "INVALID_MANIFEST",
      id:
        isPlainRecord(bundle.manifest) && typeof bundle.manifest["id"] === "string"
          ? bundle.manifest["id"]
          : "unknown",
      reason: `Invalid plugin manifest: ${parsed.error.message}`,
    };
  }
  const manifest = parsed.data;
  const entryBuffer = Buffer.isBuffer(bundle.entryBytes)
    ? bundle.entryBytes
    : Buffer.from(bundle.entryBytes);
  const manifestBytes = bundle.manifestBytes
    ? Buffer.from(bundle.manifestBytes)
    : canonicalJsonBytes(bundle.manifest);
  const hasExplicitSignature = typeof bundle.signature === "string" && bundle.signature.length > 0;
  return verifyBundleCore({
    id: manifest.id,
    rawManifest: bundle.manifest,
    manifest,
    manifestSha256: computeBufferSha256Hex(manifestBytes),
    entryBytes: entryBuffer,
    entrySha256: computeBufferSha256Hex(entryBuffer),
    signatureFilePresent: hasExplicitSignature,
    signature: hasExplicitSignature ? bundle.signature ?? null : null,
    keyring: options.keyring,
    firstPartyPublicKeysPem: options.firstPartyPublicKeysPem,
    evalContext: bundle.evalContext,
    runBundledEval: bundle.runBundledEval,
    now: bundle.now ?? new Date(),
  });
}
