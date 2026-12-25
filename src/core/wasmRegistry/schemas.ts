import { z } from "zod";
import { lazySchema } from "../../shared/lazySchema.ts";
import { PLUGIN_PERMISSION_SCOPES } from "../pluginSdk.ts";
import {
  PROOF_CARRYING_WASI_TRUST_TIER,
  ProofCarryingWasiBundleSchema,
} from "../proofCarryingWasi.ts";
import { parseRuntimeSemver } from "../signedRuntimeManifest.ts";
import {
  ALLOWED_WASM_REGISTRY_WASI_TARGETS,
  MAX_WASM_REGISTRY_COMPONENT_BYTES,
  REVOKED_PLUGIN_SPEC_RE,
  SAFE_KEY_ID_RE,
  SAFE_PLUGIN_ID_RE,
  SAFE_TOOL_NAME_RE,
  SHA256_HEX_RE,
  WASM_REGISTRY_SCHEMA_VERSION,
} from "./constants.ts";

/**
 * Canonical JSON serialization, input hygiene helpers, and Zod schemas for `wasmRegistry`.
 */

// ---------- Canonical JSON Serialization ----------

function canonicalSortValue(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(canonicalSortValue);
  if (val && typeof val === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(val as Record<string, unknown>).sort()) {
      const entry = (val as Record<string, unknown>)[key];
      if (entry !== undefined) {
        sorted[key] = canonicalSortValue(entry);
      }
    }
    return sorted;
  }
  return val;
}

export function canonicalizeJsonUtf8(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(canonicalSortValue(value)), "utf8");
}

export function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function isSafeRelativeWasmPath(relPath: string): boolean {
  if (!relPath || hasControlChars(relPath) || relPath.includes("\0")) return false;
  if (relPath.startsWith("/") || relPath.startsWith("\\") || /^[A-Za-z]:/.test(relPath)) {
    return false;
  }
  if (relPath.includes("\\") || relPath.includes(":")) return false;
  const parts = relPath.split("/");
  if (parts.length === 0) return false;
  for (const part of parts) {
    if (!part || part === "." || part === "..") return false;
  }
  return /\.wasm$/i.test(relPath);
}

export function normalizeHostRule(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 255 || hasControlChars(trimmed)) return null;
  if (trimmed.includes("*") || trimmed.includes("?") || /\s/.test(trimmed)) return null;
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("@")) return null;
  return trimmed;
}

export function dedupeSortedStrings(
  items: readonly string[],
  normalize?: (s: string) => string,
): string[] {
  const out = new Set<string>();
  for (const item of items) {
    const val = normalize ? normalize(item) : item.trim();
    if (val) out.add(val);
  }
  return [...out].sort();
}

// ---------- Registry Schemas ----------

export const WasmRegistryEntryUnsignedSchema = lazySchema(() => z
  .object({
    pluginId: z.string().regex(SAFE_PLUGIN_ID_RE, "Invalid pluginId format"),
    name: z.string().trim().min(1).max(80),
    version: z
      .string()
      .refine((v) => parseRuntimeSemver(v) !== null, "version must be valid SemVer 2.0.0"),
    description: z.string().trim().min(1).max(400),
    runtime: z.literal("wasm-component"),
    wasiTarget: z.enum(ALLOWED_WASM_REGISTRY_WASI_TARGETS),
    componentPath: z
      .string()
      .min(1)
      .max(240)
      .refine(isSafeRelativeWasmPath, "componentPath must be a safe relative .wasm path"),
    sha256: z
      .string()
      .regex(SHA256_HEX_RE, "sha256 must be a 64-character hex digest")
      .transform((v) => v.toLowerCase()),
    sizeBytes: z.number().int().positive().max(MAX_WASM_REGISTRY_COMPONENT_BYTES).optional(),
    publisherKeyId: z.string().regex(SAFE_KEY_ID_RE, "Invalid publisherKeyId"),
    publisherPublicKeyPem: z.string().min(1).max(4096),
    publisherFingerprintSha256: z
      .string()
      .regex(SHA256_HEX_RE, "publisherFingerprintSha256 must be a 64-character hex digest")
      .transform((v) => v.toLowerCase()),
    permissions: z.array(z.enum(PLUGIN_PERMISSION_SCOPES)).max(16),
    allowedHosts: z
      .array(
        z
          .string()
          .min(1)
          .max(255)
          .refine((h) => normalizeHostRule(h) !== null, "Invalid allowedHost entry"),
      )
      .max(32)
      .default([]),
    tools: z.array(z.string().regex(SAFE_TOOL_NAME_RE, "Invalid tool name")).max(32).default([]),
    wasmMaxMemoryMb: z.number().int().min(4).max(512).optional(),
    /** Optional Phase v5.4 additive trust tier ("verified-proof-carrying" requires WASI 0.3 + Verus/Dafny + Quint proof bundle). */
    trustTier: z.enum(["community-publisher", PROOF_CARRYING_WASI_TRUST_TIER]).optional(),
    /** Optional signed Verus/Dafny + Quint proof-carrying WASI 0.3 bundle. */
    proofCarryingBundle: ProofCarryingWasiBundleSchema.optional(),
  })
  .strict());

export type WasmRegistryEntryUnsigned = z.infer<typeof WasmRegistryEntryUnsignedSchema>;

export const WasmRegistryEntrySchema = lazySchema(() => WasmRegistryEntryUnsignedSchema.extend({
  publisherSignature: z.string().min(1).max(512),
}).strict());

export type WasmRegistryEntry = z.infer<typeof WasmRegistryEntrySchema>;

export const WasmRegistryIndexSchema = lazySchema(() => z
  .object({
    schemaVersion: z.literal(WASM_REGISTRY_SCHEMA_VERSION),
    registryId: z.string().regex(SAFE_KEY_ID_RE, "Invalid registryId"),
    version: z.number().int().min(1),
    issuedAt: z.string().min(1).max(64),
    expiresAt: z.string().min(1).max(64),
    curatorKeyId: z.string().regex(SAFE_KEY_ID_RE).optional(),
    revokedPlugins: z
      .array(
        z
          .string()
          .regex(REVOKED_PLUGIN_SPEC_RE, "revokedPlugins entries must match pluginId@version or pluginId@*"),
      )
      .max(4096)
      .default([]),
    revokedPublishers: z
      .array(
        z
          .string()
          .regex(SHA256_HEX_RE, "revokedPublishers entries must be 64-hex SHA-256 fingerprints")
          .transform((v) => v.toLowerCase()),
      )
      .max(4096)
      .default([]),
    plugins: z.array(WasmRegistryEntrySchema).max(2048),
  })
  .strict());

export type WasmRegistryIndex = z.infer<typeof WasmRegistryIndexSchema>;

// ---------- Sealed Floor & Capability Lockfile Schemas ----------

export const WasmRegistryFloorEntrySchema = lazySchema(() => z.object({
  registryId: z.string().regex(SAFE_KEY_ID_RE),
  version: z.number().int().min(1),
  lastIssuedAt: z.string().min(1).max(64),
  updatedAt: z.string().min(1).max(64),
}));

export const WasmRegistryFloorStateSchema = lazySchema(() => z.object({
  schemaVersion: z.literal(1),
  registries: z.record(z.string(), WasmRegistryFloorEntrySchema),
}));

export type WasmRegistryFloorState = z.infer<typeof WasmRegistryFloorStateSchema>;

export const WasmCapabilityLockEntrySchema = lazySchema(() => z.object({
  pluginId: z.string().regex(SAFE_PLUGIN_ID_RE),
  version: z.string().refine((v) => parseRuntimeSemver(v) !== null, "version must be valid SemVer"),
  sha256: z
    .string()
    .regex(SHA256_HEX_RE)
    .transform((v) => v.toLowerCase()),
  publisherFingerprintSha256: z
    .string()
    .regex(SHA256_HEX_RE)
    .transform((v) => v.toLowerCase()),
  permissions: z.array(z.enum(PLUGIN_PERMISSION_SCOPES)).max(16),
  allowedHosts: z.array(z.string().min(1).max(255)).max(32),
  tools: z.array(z.string().regex(SAFE_TOOL_NAME_RE)).max(32),
  approvedAt: z.string().max(64).optional(),
}));

export type WasmCapabilityLockEntry = z.infer<typeof WasmCapabilityLockEntrySchema>;

export const WasmCapabilityLockfileDataSchema = lazySchema(() => z.object({
  schemaVersion: z.literal(1),
  entries: z.record(z.string(), WasmCapabilityLockEntrySchema),
}));
