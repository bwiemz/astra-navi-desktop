import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Socket } from "node:net";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { PluginPermissionScope } from "./pluginSdk.ts";
import { inspectWasmBinary } from "./pluginWasmMeta.ts";
import {
  PROOF_CARRYING_WASI_TRUST_TIER,
  verifyProofCarryingWasiBundle,
  type ProofCarryingWasiBundle,
} from "./proofCarryingWasi.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";
import { computeSha256Hex, constantTimeSha256Equal } from "./signedRuntimeManifest.ts";
import {
  AirgappedDirRefusedError,
  assertSafeAirgappedDir,
  readRegularFileInsideAirgappedDir,
} from "./wasmRegistry/airgappedDir.ts";
import {
  canonicalIpKey,
  isAllowedAirgappedLanIp,
  resolveAirgappedLanTarget,
} from "./wasmRegistry/airgappedTarget.ts";
import {
  capabilityLockEntryFromRegistryEntry,
  diffPluginCapabilities,
} from "./wasmRegistry/capabilityDiff.ts";
import {
  ALLOWED_WASM_REGISTRY_WASI_TARGETS,
  DEFAULT_AIRGAPPED_HTTPS_TIMEOUT_MS,
  DEFAULT_WASM_REGISTRY_CLOCK_SKEW_MS,
  MAX_WASM_REGISTRY_COMPONENT_BYTES,
  MAX_WASM_REGISTRY_INDEX_BYTES,
  MAX_WASM_REGISTRY_LIFETIME_DAYS,
  MAX_WASM_REGISTRY_LIFETIME_MS,
  MAX_WASM_REGISTRY_SIG_BYTES,
  SAFE_KEY_ID_RE,
  WASM_REGISTRY_ENTRY_CONTEXT,
  WASM_REGISTRY_INDEX_CONTEXT,
  WASM_REGISTRY_INDEX_FILE,
  WASM_REGISTRY_SCHEMA_VERSION,
  WASM_REGISTRY_SIG_FILE,
} from "./wasmRegistry/constants.ts";
import {
  canonicalizeJsonUtf8,
  dedupeSortedStrings,
  hasControlChars,
  WasmCapabilityLockEntrySchema,
  WasmCapabilityLockfileDataSchema,
  WasmRegistryEntrySchema,
  WasmRegistryEntryUnsignedSchema,
  WasmRegistryFloorStateSchema,
  WasmRegistryIndexSchema,
  type WasmCapabilityLockEntry,
  type WasmRegistryEntry,
  type WasmRegistryEntryUnsigned,
  type WasmRegistryFloorState,
  type WasmRegistryIndex,
} from "./wasmRegistry/schemas.ts";
import type {
  AirgappedHttpsCatalogConfig,
  AirgappedLookupAllFn,
  PinnedLanHttpsResponse,
  ResolvedAirgappedLanTarget,
  RevocationCheckResult,
  VerifyWasmComponentProofOptions,
  VerifyWasmRegistryIndexOptions,
  VerifyWasmRegistryIndexResult,
  WasmCapabilityDiff,
  WasmCapabilityLockfileOptions,
  WasmCapabilityUpdateDecision,
  WasmRegistryCrl,
  WasmRegistryFailureCode,
  WasmRegistryFloorEntry,
  WasmRegistryFloorStoreOptions,
  WasmRegistryWasiTarget,
} from "./wasmRegistry/types.ts";
import {
  canonicalizeWasmRegistryEntryPayload,
  canonicalizeWasmRegistryIndexPayload,
  isPluginRevoked,
  resolveRegistryPlugin,
  signWasmRegistryEntry,
  signWasmRegistryIndex,
  verifyWasmRegistryEntrySignature,
  verifyWasmRegistryIndex,
} from "./wasmRegistry/verification.ts";

/**
 * Phase 6 `P6-4` (`WASM-5.2`): Curated Signed Community WASM Registry, MCP03 Capability-Diff
 * Lockfile, Sealed TUF Anti-Rollback Floor, CRL Enforcement, and Air-Gapped LAN Catalogs.
 *
 * Security invariants (strictly fail-closed):
 * 1. Canonical JSON + Ed25519 detached `.sig` verification against pinned root/curator keys.
 * 2. TUF freshness (`expiresAt <= 30 days` validity window, rejecting expired and far-future `>30 d`
 *    indexes) + monotonic `version` persisted strictly sealed in `wasm-registry-floor.enc`
 *    (`EncryptedStore` / `SealedDocument`, ZERO plaintext in `dataDir`).
 * 3. Signed CRL enforcement supporting `pluginId@version`, `pluginId@*`, and
 *    `publisherFingerprintSha256` revocations.
 * 4. Strictly WASM-only enforcement: hard-rejects any entry not targeting
 *    `runtime: "wasm-component"` with `wasiTarget: "wasm32-wasip2" | "wasm32-wasip3"`, any raw
 *    writable `--dir` preopen declaration, or any missing/invalid 64-hex SHA-256 or publisher sig.
 * 5. MCP03 capability-diff lockfile (`WasmCapabilityLockfile` + `diffPluginCapabilities`) blocking
 *    silent privilege escalation across plugin updates.
 * 6. Air-gapped LAN catalogs:
 *    - Private-LAN / pinned-Tailscale HTTPS with pre-transmit 64-hex DER SHA-256 TLS cert pinning,
 *      DNS-rebinding-free pinned `lookup`, zero plaintext `http://`, zero public-IP SSRF, and zero
 *      `169.254.0.0/16` metadata IP access.
 *    - Offline local directory mirror (`airgappedDir`) strictly refusing paths/symlinks inside
 *      sealed `dataDir` via `isInsideDataDir` + symlink ancestor walk + `openNoFollow`.
 */

export const WASM_REGISTRY_FLOOR_SEALED_FILE = "wasm-registry-floor.enc" as const;
export const WASM_CAPABILITY_LOCKFILE_SEALED_FILE = "wasm-capability-lockfile.enc" as const;

export {
  WASM_REGISTRY_SCHEMA_VERSION,
  WASM_REGISTRY_INDEX_FILE,
  WASM_REGISTRY_SIG_FILE,
  WASM_REGISTRY_INDEX_CONTEXT,
  WASM_REGISTRY_ENTRY_CONTEXT,
  MAX_WASM_REGISTRY_LIFETIME_DAYS,
  MAX_WASM_REGISTRY_LIFETIME_MS,
  DEFAULT_WASM_REGISTRY_CLOCK_SKEW_MS,
  MAX_WASM_REGISTRY_INDEX_BYTES,
  MAX_WASM_REGISTRY_SIG_BYTES,
  MAX_WASM_REGISTRY_COMPONENT_BYTES,
  DEFAULT_AIRGAPPED_HTTPS_TIMEOUT_MS,
  ALLOWED_WASM_REGISTRY_WASI_TARGETS,
  canonicalizeJsonUtf8,
  WasmRegistryEntryUnsignedSchema,
  WasmRegistryEntrySchema,
  WasmRegistryIndexSchema,
  canonicalizeWasmRegistryIndexPayload,
  canonicalizeWasmRegistryEntryPayload,
  signWasmRegistryEntry,
  signWasmRegistryIndex,
  verifyWasmRegistryEntrySignature,
  isPluginRevoked,
  verifyWasmRegistryIndex,
  resolveRegistryPlugin,
  WasmCapabilityLockEntrySchema,
  capabilityLockEntryFromRegistryEntry,
  diffPluginCapabilities,
  isAllowedAirgappedLanIp,
  resolveAirgappedLanTarget,
  AirgappedDirRefusedError,
  assertSafeAirgappedDir,
};

export type {
  WasmRegistryWasiTarget,
  WasmRegistryEntryUnsigned,
  WasmRegistryEntry,
  WasmRegistryIndex,
  WasmRegistryCrl,
  WasmRegistryFailureCode,
  RevocationCheckResult,
  WasmRegistryFloorEntry,
  VerifyWasmRegistryIndexOptions,
  VerifyWasmRegistryIndexResult,
  VerifyWasmComponentProofOptions,
  WasmRegistryFloorState,
  WasmRegistryFloorStoreOptions,
  WasmCapabilityLockEntry,
  WasmCapabilityDiff,
  WasmCapabilityLockfileOptions,
  WasmCapabilityUpdateDecision,
  AirgappedLookupAllFn,
  AirgappedHttpsCatalogConfig,
  ResolvedAirgappedLanTarget,
  PinnedLanHttpsResponse,
};

// ---------- Component & Proof Verification ----------

/** Verifies downloaded/loaded `.wasm` bytes against a registry entry's SHA-256, WASM Component header, and optional `"verified-proof-carrying"` WASI 0.3 proof bundle. */
export function verifyWasmComponentBytes(
  entry: WasmRegistryEntry,
  bytes: Uint8Array,
  options: VerifyWasmComponentProofOptions = {},
):
  | {
      ok: true;
      actualSha256: string;
      byteLength: number;
      trustTier: "community-publisher" | typeof PROOF_CARRYING_WASI_TRUST_TIER;
      proofCommitmentSha256?: string;
    }
  | { ok: false; code: WasmRegistryFailureCode; reason: string } {
  const inspected = inspectWasmBinary(bytes);
  if (!inspected.ok) {
    return { ok: false, code: "INVALID_WASM_BINARY", reason: inspected.reason };
  }
  if (inspected.format !== "component") {
    return {
      ok: false,
      code: "INVALID_WASM_BINARY",
      reason: `Refused plugin "${entry.pluginId}": expected a WebAssembly Component Model binary (got "${inspected.format}").`,
    };
  }
  const actualSha256 = computeSha256Hex(bytes);
  if (!constantTimeSha256Equal(actualSha256, entry.sha256)) {
    return {
      ok: false,
      code: "ARTIFACT_HASH_MISMATCH",
      reason: `SHA-256 mismatch for plugin "${entry.pluginId}" (expected ${entry.sha256}, got ${actualSha256}).`,
    };
  }

  const requiresPcc =
    options.requireProofCarrying === true || entry.trustTier === PROOF_CARRYING_WASI_TRUST_TIER;
  if (requiresPcc) {
    // Gate 1: Ed25519 publisher signature remains strictly mandatory.
    const sigCheck = verifyWasmRegistryEntrySignature(entry);
    if (!sigCheck.ok) {
      return sigCheck;
    }
    if (entry.wasiTarget !== "wasm32-wasip3") {
      return {
        ok: false,
        code: "PROOF_CARRYING_REQUIRES_WASI03",
        reason: `Registry plugin "${entry.pluginId}" requested verified-proof-carrying tier without wasm32-wasip3 target.`,
      };
    }
    const { publisherSignature: _sig, proofCarryingBundle: _bundle, ...entryCore } = entry;
    void _sig;
    void _bundle;
    const entryManifestSha = computeSha256Hex(canonicalizeJsonUtf8(entryCore));
    const pccRes = verifyProofCarryingWasiBundle({
      bundle: entry.proofCarryingBundle,
      wasmBytes: bytes,
      manifestSha256: entryManifestSha,
      expectedPluginId: entry.pluginId,
      expectedVersion: entry.version,
      trustedAuthorityPublicKeysPem: options.trustedProofAuthorityPublicKeysPem ?? [],
      ...(options.revokedProofCertIds ? { revokedCertIds: options.revokedProofCertIds } : {}),
      ...(options.revokedProofAuthorityFingerprints
        ? { revokedAuthorityFingerprints: options.revokedProofAuthorityFingerprints }
        : {}),
      ...(options.proofArtifactBytes ? { proofArtifactBytes: options.proofArtifactBytes } : {}),
      ...(options.quintSpecBytes ? { quintSpecBytes: options.quintSpecBytes } : {}),
      ...(options.quintTraceBytes ? { quintTraceBytes: options.quintTraceBytes } : {}),
      ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    });
    if (!pccRes.ok) {
      return { ok: false, code: pccRes.code, reason: pccRes.reason };
    }
    return {
      ok: true,
      actualSha256,
      byteLength: bytes.byteLength,
      trustTier: PROOF_CARRYING_WASI_TRUST_TIER,
      proofCommitmentSha256: pccRes.proofCommitmentSha256,
    };
  }

  return {
    ok: true,
    actualSha256,
    byteLength: bytes.byteLength,
    trustTier: "community-publisher",
  };
}

/** Convenience helper computing the canonical manifest SHA-256 of a `WasmRegistryEntry` excluding `publisherSignature` and `proofCarryingBundle`. */
export function computeWasmRegistryEntryProofManifestSha256(
  entry: Omit<WasmRegistryEntryUnsigned, "proofCarryingBundle"> & {
    proofCarryingBundle?: ProofCarryingWasiBundle;
  },
): string {
  const { proofCarryingBundle: _bundle, ...core } = entry;
  void _bundle;
  return computeSha256Hex(canonicalizeJsonUtf8(core));
}

// ---------- Sealed TUF Anti-Rollback Floor (`wasm-registry-floor.enc`) ----------

/**
 * Monotonic TUF anti-rollback floor persisted exclusively sealed inside
 * `wasm-registry-floor.enc` via `EncryptedStore` / `SealedDocument` (matching `UpdateFloorStore`).
 */
export class WasmRegistryFloorStore {
  private readonly enc: EncryptedStore;
  private readonly doc: SealedDocument;
  private readonly nowMs: () => number;

  constructor(options: WasmRegistryFloorStoreOptions) {
    this.enc = options.encryptedStore;
    this.nowMs = options.nowMs ?? Date.now;
    this.doc = new SealedDocument(
      join(this.enc.dataDir, "wasm-registry-floor.json"),
      this.enc,
      WASM_REGISTRY_FLOOR_SEALED_FILE,
    );
  }

  async load(): Promise<WasmRegistryFloorState | null> {
    let rawBytes: Buffer;
    try {
      rawBytes = await this.enc.readEncrypted(WASM_REGISTRY_FLOOR_SEALED_FILE);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw new Error(
        `Failed to unseal ${WASM_REGISTRY_FLOOR_SEALED_FILE} (fail-closed): ${withoutSecrets(
          error instanceof Error ? error.message : String(error),
        )}`,
        { cause: error },
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBytes.toString("utf8"));
    } catch {
      throw new Error(`Corrupt JSON inside sealed ${WASM_REGISTRY_FLOOR_SEALED_FILE} (fail-closed).`);
    }

    const validated = WasmRegistryFloorStateSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new Error(
        `Invalid schema inside sealed ${WASM_REGISTRY_FLOOR_SEALED_FILE} (fail-closed): ${validated.error.message}`,
      );
    }
    return validated.data;
  }

  async getFloor(registryId: string): Promise<WasmRegistryFloorEntry | null> {
    const state = await this.load();
    return state?.registries[registryId] ?? null;
  }

  async advanceFloor(next: {
    registryId: string;
    version: number;
    issuedAt: string;
  }): Promise<WasmRegistryFloorEntry> {
    if (!SAFE_KEY_ID_RE.test(next.registryId)) {
      throw new Error("Registry floor registryId is invalid.");
    }
    if (!Number.isSafeInteger(next.version) || next.version < 1) {
      throw new Error("Registry floor version must be a positive integer.");
    }
    const nextIssuedMs = Date.parse(next.issuedAt);
    if (!Number.isFinite(nextIssuedMs)) {
      throw new Error("Registry floor issuedAt must be a valid ISO timestamp.");
    }

    const state: WasmRegistryFloorState = (await this.load()) ?? {
      schemaVersion: 1,
      registries: {},
    };
    const existing = state.registries[next.registryId];
    if (existing) {
      if (next.version < existing.version) {
        throw new Error(
          `Refused lowering sealed WASM registry floor version for "${next.registryId}" from ${existing.version} to ${next.version}.`,
        );
      }
      const existingIssuedMs = Date.parse(existing.lastIssuedAt);
      if (Number.isFinite(existingIssuedMs) && nextIssuedMs < existingIssuedMs) {
        throw new Error(
          `Refused lowering sealed WASM registry floor issuedAt for "${next.registryId}" from ${existing.lastIssuedAt} to ${next.issuedAt}.`,
        );
      }
    }

    const updated: WasmRegistryFloorEntry = {
      registryId: next.registryId,
      version: next.version,
      lastIssuedAt: next.issuedAt,
      updatedAt: new Date(this.nowMs()).toISOString(),
    };
    state.registries[next.registryId] = updated;
    await this.doc.write(`${JSON.stringify(state, null, 2)}\n`);
    return updated;
  }

  async verifyAndRecordIndex(
    rawIndex: unknown,
    detachedSignatureBase64: string | null | undefined,
    options: Omit<VerifyWasmRegistryIndexOptions, "floorEntry"> & { recordFloor?: boolean } = {},
  ): Promise<VerifyWasmRegistryIndexResult & { floor?: WasmRegistryFloorEntry | null }> {
    const rawId =
      rawIndex && typeof rawIndex === "object" && !Array.isArray(rawIndex)
        ? (rawIndex as Record<string, unknown>)["registryId"]
        : undefined;
    const existingFloor = typeof rawId === "string" ? await this.getFloor(rawId) : null;
    const verified = verifyWasmRegistryIndex(rawIndex, detachedSignatureBase64, {
      ...options,
      floorEntry: existingFloor,
    });
    if (!verified.ok) {
      return { ...verified, floor: existingFloor };
    }
    if (options.recordFloor !== false) {
      const nextFloor = await this.advanceFloor({
        registryId: verified.index.registryId,
        version: verified.index.version,
        issuedAt: verified.index.issuedAt,
      });
      return { ...verified, floor: nextFloor };
    }
    return { ...verified, floor: existingFloor };
  }
}

// ---------- MCP03 Capability-Diff Lockfile (`WasmCapabilityLockfile`) ----------

/**
 * MCP03 per-plugin capability lockfile locking `(pluginId, version, sha256,
 * publisherFingerprintSha256, permissions[], allowedHosts[], tools[])` with optional
 * sealed persistence inside `EncryptedStore` (`wasm-capability-lockfile.enc`, ZERO plaintext).
 */
export class WasmCapabilityLockfile {
  private readonly enc: EncryptedStore | null;
  private readonly doc: SealedDocument | null;
  private readonly nowMs: () => number;
  private readonly entries = new Map<string, WasmCapabilityLockEntry>();

  constructor(options: WasmCapabilityLockfileOptions = {}) {
    this.enc = options.encryptedStore ?? null;
    this.nowMs = options.nowMs ?? Date.now;
    this.doc = this.enc
      ? new SealedDocument(
          join(this.enc.dataDir, "wasm-capability-lockfile.json"),
          this.enc,
          WASM_CAPABILITY_LOCKFILE_SEALED_FILE,
        )
      : null;
  }

  get(pluginId: string): WasmCapabilityLockEntry | undefined {
    return this.entries.get(pluginId);
  }

  has(pluginId: string): boolean {
    return this.entries.has(pluginId);
  }

  list(): WasmCapabilityLockEntry[] {
    return [...this.entries.values()];
  }

  async load(): Promise<void> {
    if (!this.enc) return;
    let rawBytes: Buffer;
    try {
      rawBytes = await this.enc.readEncrypted(WASM_CAPABILITY_LOCKFILE_SEALED_FILE);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.entries.clear();
        return;
      }
      throw new Error(
        `Failed to unseal ${WASM_CAPABILITY_LOCKFILE_SEALED_FILE} (fail-closed): ${withoutSecrets(
          error instanceof Error ? error.message : String(error),
        )}`,
        { cause: error },
      );
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBytes.toString("utf8"));
    } catch {
      throw new Error(
        `Corrupt JSON inside sealed ${WASM_CAPABILITY_LOCKFILE_SEALED_FILE} (fail-closed).`,
      );
    }
    const validated = WasmCapabilityLockfileDataSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new Error(
        `Invalid schema inside sealed ${WASM_CAPABILITY_LOCKFILE_SEALED_FILE} (fail-closed): ${validated.error.message}`,
      );
    }
    this.entries.clear();
    for (const [id, entry] of Object.entries(validated.data.entries)) {
      this.entries.set(id, entry);
    }
  }

  async save(): Promise<void> {
    if (!this.doc) return;
    const entriesObj: Record<string, WasmCapabilityLockEntry> = {};
    for (const [id, entry] of [...this.entries.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      entriesObj[id] = entry;
    }
    const payload = {
      schemaVersion: 1 as const,
      entries: entriesObj,
    };
    await this.doc.write(`${JSON.stringify(payload, null, 2)}\n`);
  }

  /** Evaluates a candidate against the current lock entry without mutating the lockfile. */
  evaluateCandidate(candidate: WasmCapabilityLockEntry): {
    locked: WasmCapabilityLockEntry | null;
    diff: WasmCapabilityDiff | null;
    requiresExplicitReapproval: boolean;
  } {
    const parsed = WasmCapabilityLockEntrySchema.parse(candidate);
    const locked = this.entries.get(parsed.pluginId) ?? null;
    if (!locked) {
      return { locked: null, diff: null, requiresExplicitReapproval: true };
    }
    const diff = diffPluginCapabilities(locked, parsed);
    return { locked, diff, requiresExplicitReapproval: diff.requiresExplicitReapproval };
  }

  /**
   * Locks an initial installation or applies a plugin update.
   * Refuses any update that adds permissions/hosts/tools or changes the publisher key unless
   * `explicitReapproval: true` is passed by an interactive user confirmation path.
   */
  async applyUpdate(
    candidate: WasmCapabilityLockEntry,
    options: { explicitReapproval?: boolean } = {},
  ): Promise<WasmCapabilityUpdateDecision> {
    const parsed = WasmCapabilityLockEntrySchema.parse(candidate);
    const normalized: WasmCapabilityLockEntry = {
      ...parsed,
      permissions: [...new Set(parsed.permissions)].sort() as PluginPermissionScope[],
      allowedHosts: dedupeSortedStrings(parsed.allowedHosts, (h) => h.trim().toLowerCase()),
      tools: dedupeSortedStrings(parsed.tools),
      approvedAt: parsed.approvedAt ?? new Date(this.nowMs()).toISOString(),
    };

    const existing = this.entries.get(normalized.pluginId);
    if (!existing) {
      this.entries.set(normalized.pluginId, normalized);
      await this.save();
      return { allowed: true, status: "installed-new", entry: normalized, diff: null };
    }

    const diff = diffPluginCapabilities(existing, normalized);
    if (diff.requiresExplicitReapproval && options.explicitReapproval !== true) {
      return {
        allowed: false,
        status: "reapproval-required",
        diff,
        reason: `Blocked silent privilege escalation for "${normalized.pluginId}": ${diff.reasons.join("; ")}.`,
      };
    }

    this.entries.set(normalized.pluginId, normalized);
    await this.save();
    return {
      allowed: true,
      status: diff.requiresExplicitReapproval ? "updated-reapproved" : "updated-no-escalation",
      entry: normalized,
      diff,
    };
  }

  async remove(pluginId: string): Promise<boolean> {
    const removed = this.entries.delete(pluginId);
    if (removed) await this.save();
    return removed;
  }
}

// ---------- Air-Gapped LAN HTTPS Catalog (Pre-Transmit TLS Pin + Strict Private/Tailscale IP) ----------

/**
 * Fetches a single resource over pre-transmit 64-hex DER SHA-256 pinned HTTPS from a validated
 * private-LAN / Tailscale catalog. Holds `req.end()` until `secureConnect` verifies BOTH peer IP
 * AND leaf TLS certificate SHA-256 via `timingSafeEqual` (**0 HTTP bytes flushed to a MITM**).
 * Never follows redirects.
 */
export async function fetchPinnedLanHttpsResource(
  config: AirgappedHttpsCatalogConfig,
  relativeResourcePath: string,
  options: { maxBytes: number } = { maxBytes: MAX_WASM_REGISTRY_INDEX_BYTES },
): Promise<PinnedLanHttpsResponse> {
  const cleanRel = relativeResourcePath.trim().replace(/^\/+/, "");
  if (
    !cleanRel ||
    hasControlChars(cleanRel) ||
    cleanRel.includes("..") ||
    cleanRel.includes("\\") ||
    /%2e/i.test(cleanRel)
  ) {
    throw new Error(`Refused unsafe air-gapped catalog resource path "${relativeResourcePath}".`);
  }

  const resolved = await resolveAirgappedLanTarget(config);
  const allowLoopback = config.allowLoopback ?? true;
  const expectedPinBuf = Buffer.from(resolved.certFingerprintSha256, "hex");
  const pinnedIpKeys = new Set<string>(
    resolved.addresses
      .map((entry) => canonicalIpKey(entry.address))
      .filter((k): k is string => k !== null),
  );
  const reqPath = `${resolved.basePath}/${cleanRel}`.replace(/\/{2,}/g, "/");
  const timeoutMs = config.timeoutMs ?? DEFAULT_AIRGAPPED_HTTPS_TIMEOUT_MS;
  const maxBytes = Math.max(1024, options.maxBytes);

  return new Promise<PinnedLanHttpsResponse>((resolveReq, rejectReq) => {
    let settled = false;
    let requestSent = false;
    let verifiedRemoteAddress = resolved.primaryAddress;
    let verifiedCertSha256 = resolved.certFingerprintSha256;

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      rejectReq(err);
    };
    const succeed = (resp: PinnedLanHttpsResponse): void => {
      if (settled) return;
      settled = true;
      resolveReq(resp);
    };

    const customCreateConnection = config.createConnection;
    const req = httpsRequest(
      {
        hostname: resolved.host,
        port: resolved.port,
        path: reqPath,
        method: "GET",
        ...(config.caCertPem ? { ca: config.caCertPem } : {}),
        ...(config.clientCertPem ? { cert: config.clientCertPem } : {}),
        ...(config.clientKeyPem ? { key: config.clientKeyPem } : {}),
        rejectUnauthorized: Boolean(config.caCertPem),
        ...(config.caCertPem
          ? {
              checkServerIdentity: (_hostname, cert) => {
                if (!cert.raw || cert.raw.length === 0) {
                  return new Error("Air-gapped catalog server presented no TLS certificate.");
                }
                const actual = createHash("sha256").update(cert.raw).digest();
                if (actual.length !== expectedPinBuf.length || !timingSafeEqual(actual, expectedPinBuf)) {
                  return new Error(
                    `Air-gapped catalog TLS certificate pin mismatch for "${resolved.host}:${resolved.port}".`,
                  );
                }
                return undefined;
              },
            }
          : {}),
        timeout: timeoutMs,
        lookup: resolved.lookup,
        ...(resolved.servername ? { servername: resolved.servername } : {}),
        ...(customCreateConnection
          ? {
              createConnection: () =>
                customCreateConnection({
                  host: resolved.primaryAddress,
                  port: resolved.port,
                  servername: resolved.servername,
                  lookup: resolved.lookup,
                  addresses: resolved.addresses,
                }),
            }
          : { agent: false }),
        headers: {
          Accept: "application/octet-stream, application/json, text/plain",
        },
      },
      (res: IncomingMessage) => {
        const statusCode = res.statusCode ?? 0;
        if (statusCode >= 300 && statusCode < 400) {
          const err = new Error(
            `Refused HTTP redirect (${statusCode}) from air-gapped catalog "${resolved.host}:${resolved.port}".`,
          );
          req.destroy(err);
          fail(err);
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > maxBytes) {
            const err = new Error(
              `Air-gapped catalog response exceeded ${maxBytes} byte cap for "${cleanRel}".`,
            );
            req.destroy(err);
            fail(err);
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", (err) => fail(err));
        res.on("end", () => {
          succeed({
            statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
            remoteAddress: verifiedRemoteAddress,
            certSha256: verifiedCertSha256,
          });
        });
      },
    );

    const verifyAndSend = (tlsSocket: TLSSocket): void => {
      if (settled || requestSent) return;
      const remoteAddress = tlsSocket.remoteAddress ?? "";
      if (!customCreateConnection) {
        const key = canonicalIpKey(remoteAddress);
        if (
          !remoteAddress ||
          !isAllowedAirgappedLanIp(remoteAddress, { allowLoopback }) ||
          !key ||
          !pinnedIpKeys.has(key)
        ) {
          const err = new Error(
            `Refused air-gapped catalog "${resolved.host}": connected to unpinned/disallowed IP "${remoteAddress || "unknown"}".`,
          );
          tlsSocket.destroy(err);
          req.destroy(err);
          fail(err);
          return;
        }
        verifiedRemoteAddress = remoteAddress;
      } else if (remoteAddress) {
        verifiedRemoteAddress = remoteAddress;
      }

      const cert = tlsSocket.getPeerCertificate(false);
      const raw = cert?.raw;
      if (!raw || !Buffer.isBuffer(raw) || raw.byteLength === 0) {
        const err = new Error(
          `Air-gapped catalog "${resolved.host}:${resolved.port}" presented no TLS certificate.`,
        );
        tlsSocket.destroy(err);
        req.destroy(err);
        fail(err);
        return;
      }
      const actualPin = createHash("sha256").update(raw).digest();
      if (actualPin.length !== expectedPinBuf.length || !timingSafeEqual(actualPin, expectedPinBuf)) {
        const err = new Error(
          `TLS certificate fingerprint mismatch for air-gapped catalog "${resolved.host}:${resolved.port}" (0 HTTP bytes sent).`,
        );
        tlsSocket.destroy(err);
        req.destroy(err);
        fail(err);
        return;
      }

      verifiedCertSha256 = actualPin.toString("hex").toUpperCase();
      requestSent = true;
      // Flush HTTP request line & headers ONLY after pre-transmit IP + DER SHA-256 pin pass!
      req.end();
    };

    const attachSocket = (socket: Socket): void => {
      const tlsSocket = socket as TLSSocket;
      if (tlsSocket.encrypted && tlsSocket.getPeerCertificate(false).raw?.length) {
        verifyAndSend(tlsSocket);
      } else {
        tlsSocket.once("secureConnect", () => verifyAndSend(tlsSocket));
      }
    };

    if (req.socket) {
      attachSocket(req.socket);
    } else {
      req.once("socket", attachSocket);
    }

    req.on("timeout", () => {
      const err = new Error(
        `Air-gapped catalog request to "${resolved.host}:${resolved.port}" timed out after ${timeoutMs} ms.`,
      );
      req.destroy(err);
      fail(err);
    });
    req.on("error", (err) => fail(err));
  });
}

export interface FetchAirgappedCatalogOptions extends VerifyWasmRegistryIndexOptions {
  /** Optional sealed rollback floor store; when given, verifies against and advances floor. */
  floorStore?: WasmRegistryFloorStore;
  recordFloor?: boolean;
}

/**
 * Fetches `registry-index.json` + `registry-index.json.sig` from a private-LAN / pinned-Tailscale
 * HTTPS catalog and verifies Ed25519 signature, TUF freshness, rollback floor, WASM-only rules,
 * publisher signatures, and CRL.
 */
export async function fetchAirgappedHttpsCatalog(
  config: AirgappedHttpsCatalogConfig,
  options: FetchAirgappedCatalogOptions = {},
): Promise<VerifyWasmRegistryIndexResult & { certSha256?: string }> {
  const [indexResp, sigResp] = await Promise.all([
    fetchPinnedLanHttpsResource(config, WASM_REGISTRY_INDEX_FILE, {
      maxBytes: MAX_WASM_REGISTRY_INDEX_BYTES,
    }),
    fetchPinnedLanHttpsResource(config, WASM_REGISTRY_SIG_FILE, {
      maxBytes: MAX_WASM_REGISTRY_SIG_BYTES,
    }),
  ]);
  if (indexResp.statusCode < 200 || indexResp.statusCode >= 300) {
    return {
      ok: false,
      code: "INVALID_SCHEMA",
      reason: `Air-gapped catalog returned HTTP ${indexResp.statusCode} for ${WASM_REGISTRY_INDEX_FILE}.`,
    };
  }
  if (sigResp.statusCode < 200 || sigResp.statusCode >= 300) {
    return {
      ok: false,
      code: "MISSING_SIGNATURE",
      reason: `Air-gapped catalog returned HTTP ${sigResp.statusCode} for ${WASM_REGISTRY_SIG_FILE}.`,
    };
  }

  let parsedIndex: unknown;
  try {
    parsedIndex = JSON.parse(indexResp.body.toString("utf8"));
  } catch {
    return {
      ok: false,
      code: "INVALID_SCHEMA",
      reason: `Malformed JSON in ${WASM_REGISTRY_INDEX_FILE}.`,
    };
  }
  const sigText = sigResp.body.toString("utf8").trim();
  const verified = options.floorStore
    ? await options.floorStore.verifyAndRecordIndex(parsedIndex, sigText, options)
    : verifyWasmRegistryIndex(parsedIndex, sigText, options);

  return { ...verified, certSha256: indexResp.certSha256 };
}

/**
 * Downloads a verified `.wasm` component blob from a private-LAN / pinned-Tailscale HTTPS catalog,
 * enforcing CRL, 64-hex SHA-256 digest match, and WebAssembly Component Model binary header check.
 */
export async function fetchAirgappedHttpsWasmBlob(
  config: AirgappedHttpsCatalogConfig,
  index: WasmRegistryIndex,
  pluginId: string,
  options: { version?: string; extraCrl?: WasmRegistryCrl | null } = {},
): Promise<
  | { ok: true; entry: WasmRegistryEntry; bytes: Buffer; sha256: string; certSha256: string }
  | { ok: false; code: WasmRegistryFailureCode; reason: string }
> {
  const resolved = resolveRegistryPlugin(index, pluginId, options);
  if (!resolved.ok) return resolved;

  const resp = await fetchPinnedLanHttpsResource(config, resolved.entry.componentPath, {
    maxBytes: resolved.entry.sizeBytes ?? MAX_WASM_REGISTRY_COMPONENT_BYTES,
  });
  if (resp.statusCode < 200 || resp.statusCode >= 300) {
    return {
      ok: false,
      code: "PLUGIN_NOT_FOUND",
      reason: `Air-gapped catalog returned HTTP ${resp.statusCode} for "${resolved.entry.componentPath}".`,
    };
  }
  const checked = verifyWasmComponentBytes(resolved.entry, resp.body);
  if (!checked.ok) return checked;
  return {
    ok: true,
    entry: resolved.entry,
    bytes: resp.body,
    sha256: checked.actualSha256,
    certSha256: resp.certSha256,
  };
}

// ---------- Offline Local Directory Mirror (`airgappedDir`) ----------

export interface LoadAirgappedDirCatalogOptions extends FetchAirgappedCatalogOptions {
  /** Sealed `dataDir` boundary that `airgappedDir` must never point into or symlink into. */
  dataDir?: string;
}

/**
 * Loads and cryptographically verifies `registry-index.json` + `registry-index.json.sig` from an
 * offline local mirror directory (`airgappedDir`), enforcing `isInsideDataDir` + symlink ancestor
 * walk + `openNoFollow`, Ed25519 signature, TUF freshness, rollback floor, and CRL.
 */
export async function loadAirgappedDirCatalog(
  airgappedDir: string,
  options: LoadAirgappedDirCatalogOptions = {},
): Promise<VerifyWasmRegistryIndexResult & { airgappedDir?: string }> {
  const safeDir = await assertSafeAirgappedDir(airgappedDir, options.dataDir);
  const indexBytes = await readRegularFileInsideAirgappedDir(
    safeDir,
    WASM_REGISTRY_INDEX_FILE,
    MAX_WASM_REGISTRY_INDEX_BYTES,
    options.dataDir,
  );
  const sigBytes = await readRegularFileInsideAirgappedDir(
    safeDir,
    WASM_REGISTRY_SIG_FILE,
    MAX_WASM_REGISTRY_SIG_BYTES,
    options.dataDir,
  );

  let parsedIndex: unknown;
  try {
    parsedIndex = JSON.parse(indexBytes.toString("utf8"));
  } catch {
    return {
      ok: false,
      code: "INVALID_SCHEMA",
      reason: `Malformed JSON in offline ${WASM_REGISTRY_INDEX_FILE}.`,
      airgappedDir: safeDir,
    };
  }

  const sigText = sigBytes.toString("utf8").trim();
  const verified = options.floorStore
    ? await options.floorStore.verifyAndRecordIndex(parsedIndex, sigText, options)
    : verifyWasmRegistryIndex(parsedIndex, sigText, options);

  return { ...verified, airgappedDir: safeDir };
}

/**
 * Reads and verifies a `.wasm` component binary from an offline local directory mirror
 * (`airgappedDir`) using `isInsideDataDir` + symlink ancestor walk + `openNoFollow` + CRL +
 * SHA-256 digest + WebAssembly Component Model binary header verification.
 */
export async function readAirgappedDirWasmBlob(
  airgappedDir: string,
  index: WasmRegistryIndex,
  pluginId: string,
  options: { version?: string; extraCrl?: WasmRegistryCrl | null; dataDir?: string } = {},
): Promise<
  | { ok: true; entry: WasmRegistryEntry; bytes: Buffer; sha256: string }
  | { ok: false; code: WasmRegistryFailureCode; reason: string }
> {
  const safeDir = await assertSafeAirgappedDir(airgappedDir, options.dataDir);
  const resolved = resolveRegistryPlugin(index, pluginId, options);
  if (!resolved.ok) return resolved;

  const bytes = await readRegularFileInsideAirgappedDir(
    safeDir,
    resolved.entry.componentPath,
    resolved.entry.sizeBytes ?? MAX_WASM_REGISTRY_COMPONENT_BYTES,
    options.dataDir,
  );
  const checked = verifyWasmComponentBytes(resolved.entry, bytes);
  if (!checked.ok) return checked;
  return {
    ok: true,
    entry: resolved.entry,
    bytes,
    sha256: checked.actualSha256,
  };
}
