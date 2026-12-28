import {
  createDecipheriv,
  createHash,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { lstat, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import { lazySchema } from "../shared/lazySchema.ts";
import {
  ANLIFE_LEGACY_CIPHER_SUITE,
  ANLIFE_PQC_HYBRID_CIPHER_SUITE,
  AnlifePqcHybridBlockSchema,
  ML_KEM_768_CIPHERTEXT_BYTES,
  generateAnlifeHybridKeyPair,
  openHybridAnlifePayload,
  sealHybridAnlifePayload,
  type AnlifeHybridKeyPair,
  type AnlifeHybridRecipientPrivateKey,
  type AnlifeHybridRecipientPublicKey,
  type AnlifePqcHybridBlock,
} from "./anlifePqcEnvelope.ts";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { ErasureReceiptStore } from "./erasureCascade.ts";
import { assertExportTargetOutsideDataDir } from "./exportFiles.ts";
import {
  BitemporalEpisodicRecordSchema,
  CoreWorkingFactSchema,
  digestErasureIdentifier,
  MemoryOsStore,
  ProceduralSkillRecordSchema,
  ResourceArtifactRecordSchema,
  SemanticNoteSchema,
  WorkingScratchpadItemSchema,
  type MemoryOsPortableExportSnapshot,
  type MemoryOsStats,
} from "./memoryOs.ts";
import { PRIVATE_KEY_HEADER_TEST_RE, withoutSecrets } from "./secrets.ts";

/**
 * Phase v5.1 Portable `.anlife` (`astra.companion.v2`) Encrypted Companion Bundle.
 *
 * Security & Portability Invariants:
 * 1. Schema-validated `schema: "astra.companion.v2"` archive encrypted with scrypt KDF +
 *    AES-256-GCM + authenticated AAD bound to `magic|schema|manifestSha256` + constant-time
 *    SHA-256 manifest digest verification.
 * 2. Hard bounded decompression cap (`MAX_ANLIFE_UNCOMPRESSED_BYTES`, configurable lower bound)
 *    blocking gzip bombs fail-closed before JSON parsing.
 * 3. Bundles the 6-tier Memory OS, bitemporal graph, persona/soul state, and active compartment
 *    metadata while STRICTLY EXCLUDING:
 *    - erased/tombstoned records & shredded compartments (carries SHA-256 anti-resurrection digests only),
 *    - machine-bound credentials (`key-slots.json`, `sync-identity.enc`, `station-tls.enc`,
 *      `a2a-identity.enc`, `config-secrets.enc`, raw API keys / PEM private keys),
 *    - unredacted crash logs (`crash-health.enc`).
 * 4. Destination import re-seals all active compartments under freshly generated local HKDF keys.
 */

export {
  ANLIFE_LEGACY_CIPHER_SUITE,
  ANLIFE_PQC_HYBRID_CIPHER_SUITE,
  ML_KEM_768_CIPHERTEXT_BYTES,
  generateAnlifeHybridKeyPair,
  type AnlifeHybridKeyPair,
  type AnlifeHybridRecipientPrivateKey,
  type AnlifeHybridRecipientPublicKey,
  type AnlifePqcHybridBlock,
};

export const ANLIFE_SCHEMA_VERSION = "astra.companion.v2" as const;
export const ANLIFE_ENVELOPE_MAGIC = "ASTRANAVI_ANLIFE_V2" as const;
export const ANLIFE_EXTENSION = ".anlife" as const;

export const MAX_ANLIFE_COMPRESSED_BYTES = 64 * 1024 * 1024;
export const MAX_ANLIFE_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;

export const ANLIFE_DEFAULT_SCRYPT_PARAMS = {
  N: 2 ** 16,
  r: 8,
  p: 1,
  maxmem: 256 * 1024 * 1024,
} as const;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

const FORBIDDEN_CREDENTIAL_RE =
  /\b(?:sk-(?:live-|proj-)?[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|ANRK1-[A-Z0-9-]{10,})\b/;

const EXCLUDED_MACHINE_FILES: readonly string[] = [
  "key-slots.json",
  "config-secrets.enc",
  "sync-identity.enc",
  "station-tls.enc",
  "station-devices.enc",
  "station-account.enc",
  "a2a-identity.enc",
  "crash-health.enc",
  "workflows-signing-key.enc",
  "sdft-signing-key.enc",
  "skill-evolution-signing-key.enc",
  "portal-tokens.enc",
  "household-member-vaults.enc",
  "project-knowledge-graph.enc",
];

// ─── Schemas ──────────────────────────────────────────────────────────────────

export const AnlifePersonaSoulSchema = lazySchema(() => z.object({
  characterName: z.string().min(1).max(120).default("Astra Navi"),
  userAddress: z.string().min(1).max(120).default("Captain"),
  toneSummary: z.string().max(1000).default(""),
  mood: z.string().max(64).optional(),
  energy: z.string().max(64).optional(),
  trustTier: z.string().max(64).optional(),
  recentTopic: z.string().max(240).nullable().optional(),
  rapportStyle: z.string().max(240).nullable().optional(),
  ownerRules: z
    .array(
      z.object({
        id: z.string().min(1).max(128),
        text: z.string().min(1).max(1000),
        createdAt: z.string().min(1).max(64),
        updatedAt: z.string().min(1).max(64),
      }),
    )
    .max(256)
    .default([]),
}));
export type AnlifePersonaSoul = z.infer<typeof AnlifePersonaSoulSchema>;

const AnlifePortableMemoryOsSchema = lazySchema(() => z.object({
  coreWorking: z.object({
    facts: z.array(CoreWorkingFactSchema),
    scratchpad: z.array(WorkingScratchpadItemSchema),
  }),
  episodicEvents: z.array(BitemporalEpisodicRecordSchema),
  semanticNotes: z.array(SemanticNoteSchema),
  proceduralSkills: z.array(ProceduralSkillRecordSchema),
  resourceArtifacts: z.array(ResourceArtifactRecordSchema),
  activeCompartments: z.array(
    z.object({
      compartmentId: z.string().min(1).max(96),
      label: z.string().min(1).max(160),
      epoch: z.number().int().min(1),
      createdAt: z.string().min(1).max(64),
      updatedAt: z.string().min(1).max(64),
    }),
  ),
  decryptedVaultEntries: z.array(
    z.object({
      entryId: z.string().min(1).max(128),
      compartmentId: z.string().min(1).max(96),
      label: z.string().min(1).max(160),
      tags: z.array(z.string().max(80)).max(32),
      provenanceParents: z.array(z.string().max(128)).max(64),
      payloadJson: z.string(),
      createdAt: z.string().min(1).max(64),
      updatedAt: z.string().min(1).max(64),
    }),
  ),
}));

export const AnlifeManifestCountsSchema = lazySchema(() => z.object({
  coreFacts: z.number().int().min(0),
  scratchpad: z.number().int().min(0),
  episodicEvents: z.number().int().min(0),
  semanticNotes: z.number().int().min(0),
  proceduralSkills: z.number().int().min(0),
  resourceArtifacts: z.number().int().min(0),
  activeCompartments: z.number().int().min(0),
  vaultEntries: z.number().int().min(0),
  ownerRules: z.number().int().min(0),
}));
export type AnlifeManifestCounts = z.infer<typeof AnlifeManifestCountsSchema>;

export const AnlifeCompanionV2PayloadSchema = lazySchema(() => z.object({
  schema: z.literal(ANLIFE_SCHEMA_VERSION),
  bundleId: z.string().min(1).max(64),
  exportedAt: z.string().min(1).max(64),
  personaSoul: AnlifePersonaSoulSchema,
  memoryOs: AnlifePortableMemoryOsSchema,
  erasureAntiResurrection: z.object({
    erasedCompartmentDigests: z.array(z.string().regex(SHA256_HEX_RE)),
    erasedNodeIdDigests: z.array(z.string().regex(SHA256_HEX_RE)),
    receiptDigests: z.array(z.string().regex(SHA256_HEX_RE)),
  }),
  exclusionsAudit: z.object({
    excludedErasedRecords: z.literal(true),
    excludedMachineCredentials: z.literal(true),
    excludedUnredactedCrashLogs: z.literal(true),
    excludedArtifacts: z.array(z.string().min(1).max(128)),
  }),
  manifest: z.object({
    counts: AnlifeManifestCountsSchema,
    payloadSha256: z.string().regex(SHA256_HEX_RE),
  }),
}));
export type AnlifeCompanionV2Payload = z.infer<typeof AnlifeCompanionV2PayloadSchema>;

export const AnlifeEncryptedEnvelopeSchema = lazySchema(() => z.object({
  magic: z.literal(ANLIFE_ENVELOPE_MAGIC),
  schema: z.literal(ANLIFE_SCHEMA_VERSION),
  version: z.literal(2),
  alg: z.literal("aes-256-gcm"),
  cipherSuite: z
    .enum([ANLIFE_PQC_HYBRID_CIPHER_SUITE, ANLIFE_LEGACY_CIPHER_SUITE])
    .optional(),
  kdf: z.literal("scrypt"),
  kdfParams: z.object({
    N: z.number().int().min(2 ** 12).max(2 ** 20),
    r: z.number().int().min(1).max(32),
    p: z.number().int().min(1).max(16),
    keyLength: z.literal(32),
  }),
  compression: z.literal("gzip"),
  saltB64: z.string().min(16).max(128),
  ivB64: z.string().min(12).max(64),
  tagB64: z.string().min(16).max(64),
  manifestSha256: z.string().regex(SHA256_HEX_RE),
  ciphertextB64: z.string().min(4),
  pqcHybrid: AnlifePqcHybridBlockSchema.optional(),
}));
export type AnlifeEncryptedEnvelope = z.infer<typeof AnlifeEncryptedEnvelopeSchema>;

// ─── Canonical Digest & Crypto Helpers ────────────────────────────────────────

function requirePassphrase(passphrase: unknown): string {
  if (typeof passphrase !== "string" || passphrase.trim().length < 6) {
    throw new Error(
      "Portable .anlife bundle requires a non-empty passphrase of at least 6 characters.",
    );
  }
  return passphrase;
}

function buildAnlifeAad(manifestSha256: string): Buffer {
  return Buffer.from(
    `${ANLIFE_ENVELOPE_MAGIC}|${ANLIFE_SCHEMA_VERSION}|${manifestSha256.toLowerCase()}`,
    "utf8",
  );
}

function computePayloadDigest(
  body: Omit<AnlifeCompanionV2Payload, "manifest">,
): string {
  return createHash("sha256").update(JSON.stringify(body), "utf8").digest("hex");
}

function constantTimeHexEqual(a: string, b: string): boolean {
  const ca = a.trim().toLowerCase();
  const cb = b.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(ca) || !SHA256_HEX_RE.test(cb)) return false;
  return timingSafeEqual(Buffer.from(ca, "hex"), Buffer.from(cb, "hex"));
}

function assertNoForbiddenCredentials(persona: AnlifePersonaSoul, memoryOs: AnlifeCompanionV2Payload["memoryOs"]): void {
  const personaStr = JSON.stringify(persona);
  if (PRIVATE_KEY_HEADER_TEST_RE.test(personaStr) || FORBIDDEN_CREDENTIAL_RE.test(personaStr)) {
    throw new Error(
      "Refused .anlife export: detected raw private key or machine credential material inside persona/soul payload.",
    );
  }
  const allTiersStr = JSON.stringify({
    coreWorking: memoryOs.coreWorking,
    episodicEvents: memoryOs.episodicEvents,
    semanticNotes: memoryOs.semanticNotes,
    proceduralSkills: memoryOs.proceduralSkills,
    resourceArtifacts: memoryOs.resourceArtifacts,
    decryptedVaultEntries: memoryOs.decryptedVaultEntries,
  });
  if (PRIVATE_KEY_HEADER_TEST_RE.test(allTiersStr) || FORBIDDEN_CREDENTIAL_RE.test(allTiersStr)) {
    throw new Error(
      "Refused .anlife export: detected raw private key, recovery key, or API credential inside Memory OS tiers.",
    );
  }
}

// ─── Export / Verify / Import APIs ────────────────────────────────────────────

export interface ExportAnlifeBundleOptions {
  readonly outputPath: string;
  readonly passphrase?: string;
  readonly recipientPublicKey?: AnlifeHybridRecipientPublicKey;
  readonly recoveryMasterSecret?: Uint8Array;
  readonly memoryOs: MemoryOsStore;
  readonly personaSoul?: Partial<AnlifePersonaSoul>;
  readonly receiptStore?: ErasureReceiptStore | null;
  readonly extraErasedIdDigests?: readonly string[];
  readonly dataDir?: string;
  readonly nowMs?: () => number;
}

export interface AnlifeExportSummary {
  readonly schema: typeof ANLIFE_SCHEMA_VERSION;
  readonly bundleId: string;
  readonly outputPath: string;
  readonly exportedAt: string;
  readonly manifestSha256: string;
  readonly compressedBytes: number;
  readonly cipherSuite: typeof ANLIFE_PQC_HYBRID_CIPHER_SUITE;
  readonly pqcHybrid: true;
  readonly mlKemCiphertextBytes: number;
  readonly counts: AnlifeManifestCounts;
  readonly exclusionsAudit: AnlifeCompanionV2Payload["exclusionsAudit"];
}

export interface AnlifeVerifyOptions {
  readonly maxUncompressedBytes?: number;
  readonly recipientPrivateKey?: AnlifeHybridRecipientPrivateKey;
  readonly recoveryMasterSecret?: Uint8Array;
}

export interface AnlifeVerifyResult {
  readonly ok: true;
  readonly schema: typeof ANLIFE_SCHEMA_VERSION;
  readonly bundleId: string;
  readonly exportedAt: string;
  readonly manifestSha256: string;
  readonly cipherSuite: typeof ANLIFE_PQC_HYBRID_CIPHER_SUITE | typeof ANLIFE_LEGACY_CIPHER_SUITE;
  readonly pqcHybrid: boolean;
  readonly mlKemCiphertextBytes: number;
  readonly counts: AnlifeManifestCounts;
  readonly exclusionsAudit: AnlifeCompanionV2Payload["exclusionsAudit"];
  readonly payload: AnlifeCompanionV2Payload;
}

export interface ImportAnlifeBundleOptions {
  readonly inputPath: string;
  readonly passphrase?: string;
  readonly recipientPrivateKey?: AnlifeHybridRecipientPrivateKey;
  readonly recoveryMasterSecret?: Uint8Array;
  readonly targetMemoryOs: MemoryOsStore;
  readonly onRestorePersonaSoul?: (persona: AnlifePersonaSoul) => Promise<void> | void;
  readonly maxUncompressedBytes?: number;
}

export interface AnlifeImportSummary {
  readonly ok: true;
  readonly schema: typeof ANLIFE_SCHEMA_VERSION;
  readonly bundleId: string;
  readonly manifestSha256: string;
  readonly cipherSuite: typeof ANLIFE_PQC_HYBRID_CIPHER_SUITE | typeof ANLIFE_LEGACY_CIPHER_SUITE;
  readonly pqcHybrid: boolean;
  readonly importedStats: MemoryOsStats;
  readonly personaRestored: boolean;
  readonly antiResurrectionDigestsCount: number;
}

/**
 * Exports a portable, encrypted `.anlife` (`astra.companion.v2`) companion archive containing
 * the 6-tier Memory OS, bitemporal graph, persona/soul state, and active compartment metadata
 * while strictly excluding erased/tombstoned records, machine-bound credentials, and crash logs.
 */
export async function exportAnlifeBundle(
  options: ExportAnlifeBundleOptions,
): Promise<AnlifeExportSummary> {
  const validPassphrase = options.recipientPublicKey
    ? typeof options.passphrase === "string" && options.passphrase.trim().length > 0
      ? requirePassphrase(options.passphrase)
      : undefined
    : requirePassphrase(options.passphrase);
  if (options.dataDir) {
    await assertExportTargetOutsideDataDir(options.outputPath, options.dataDir);
  }

  const nowMs = (options.nowMs ?? Date.now)();
  const exportedAt = new Date(nowMs).toISOString();
  const bundleId = `anlife-${randomUUID().slice(0, 12)}`;

  const rawMemSnapshot = await options.memoryOs.exportPortableSnapshot();
  const receipts = options.receiptStore ? await options.receiptStore.listReceipts() : [];

  const erasedNodeDigestSet = new Set<string>([
    ...rawMemSnapshot.erasedNodeIdDigests,
    ...(options.extraErasedIdDigests ?? []),
  ]);
  const erasedCompDigestSet = new Set<string>(rawMemSnapshot.erasedCompartmentDigests);
  const receiptDigests: string[] = [];

  for (const r of receipts) {
    receiptDigests.push(r.receiptHash);
    for (const d of r.targetIdDigests) erasedNodeDigestSet.add(d);
    if (r.compartmentDigest) erasedCompDigestSet.add(r.compartmentDigest);
  }

  const isErased = (id: string, compId: string): boolean =>
    erasedNodeDigestSet.has(digestErasureIdentifier(id)) ||
    erasedCompDigestSet.has(digestErasureIdentifier(compId));

  // Filter strictly against all erasure digests before bundling.
  const filteredMemoryOs: AnlifeCompanionV2Payload["memoryOs"] = {
    coreWorking: {
      facts: rawMemSnapshot.coreWorking.facts.filter((f) => !isErased(f.id, f.compartmentId)),
      scratchpad: rawMemSnapshot.coreWorking.scratchpad.filter(
        (s) => !isErased(s.id, s.compartmentId),
      ),
    },
    episodicEvents: rawMemSnapshot.episodicEvents.filter((e) => !isErased(e.id, e.compartmentId)),
    semanticNotes: rawMemSnapshot.semanticNotes.filter((n) => !isErased(n.id, n.compartmentId)),
    proceduralSkills: rawMemSnapshot.proceduralSkills.filter(
      (sk) => !isErased(sk.id, sk.compartmentId),
    ),
    resourceArtifacts: rawMemSnapshot.resourceArtifacts.filter(
      (r) => !isErased(r.id, r.compartmentId),
    ),
    activeCompartments: rawMemSnapshot.activeCompartments.filter(
      (c) => !erasedCompDigestSet.has(digestErasureIdentifier(c.compartmentId)),
    ),
    decryptedVaultEntries: rawMemSnapshot.decryptedVaultEntries
      .filter((v) => !isErased(v.entryId, v.compartmentId))
      .map((v) => ({
        ...v,
        tags: [...v.tags],
        provenanceParents: [...v.provenanceParents],
      })),
  };

  // Fail-closed check on raw caller persona input BEFORE redaction so raw credentials are refused.
  if (options.personaSoul) {
    const rawPersonaStr = JSON.stringify(options.personaSoul);
    if (PRIVATE_KEY_HEADER_TEST_RE.test(rawPersonaStr) || FORBIDDEN_CREDENTIAL_RE.test(rawPersonaStr)) {
      throw new Error(
        "Refused .anlife export: detected raw private key or machine credential material inside persona/soul payload.",
      );
    }
  }

  const personaSoul = AnlifePersonaSoulSchema.parse({
    characterName: withoutSecrets(options.personaSoul?.characterName ?? "Astra Navi"),
    userAddress: withoutSecrets(options.personaSoul?.userAddress ?? "Captain"),
    toneSummary: withoutSecrets(options.personaSoul?.toneSummary ?? ""),
    ...(options.personaSoul?.mood ? { mood: options.personaSoul.mood } : {}),
    ...(options.personaSoul?.energy ? { energy: options.personaSoul.energy } : {}),
    ...(options.personaSoul?.trustTier ? { trustTier: options.personaSoul.trustTier } : {}),
    ...(options.personaSoul?.recentTopic !== undefined
      ? { recentTopic: options.personaSoul.recentTopic ? withoutSecrets(options.personaSoul.recentTopic) : null }
      : {}),
    ...(options.personaSoul?.rapportStyle !== undefined
      ? { rapportStyle: options.personaSoul.rapportStyle ? withoutSecrets(options.personaSoul.rapportStyle) : null }
      : {}),
    ownerRules: (options.personaSoul?.ownerRules ?? []).map((r) => ({
      ...r,
      text: withoutSecrets(r.text),
    })),
  });

  assertNoForbiddenCredentials(personaSoul, filteredMemoryOs);

  const counts: AnlifeManifestCounts = {
    coreFacts: filteredMemoryOs.coreWorking.facts.length,
    scratchpad: filteredMemoryOs.coreWorking.scratchpad.length,
    episodicEvents: filteredMemoryOs.episodicEvents.length,
    semanticNotes: filteredMemoryOs.semanticNotes.length,
    proceduralSkills: filteredMemoryOs.proceduralSkills.length,
    resourceArtifacts: filteredMemoryOs.resourceArtifacts.length,
    activeCompartments: filteredMemoryOs.activeCompartments.length,
    vaultEntries: filteredMemoryOs.decryptedVaultEntries.length,
    ownerRules: personaSoul.ownerRules.length,
  };

  const bodyWithoutManifest: Omit<AnlifeCompanionV2Payload, "manifest"> = {
    schema: ANLIFE_SCHEMA_VERSION,
    bundleId,
    exportedAt,
    personaSoul,
    memoryOs: filteredMemoryOs,
    erasureAntiResurrection: {
      erasedCompartmentDigests: [...erasedCompDigestSet].sort(),
      erasedNodeIdDigests: [...erasedNodeDigestSet].sort(),
      receiptDigests: [...new Set(receiptDigests)].sort(),
    },
    exclusionsAudit: {
      excludedErasedRecords: true,
      excludedMachineCredentials: true,
      excludedUnredactedCrashLogs: true,
      excludedArtifacts: [...EXCLUDED_MACHINE_FILES],
    },
  };

  const payloadSha256 = computePayloadDigest(bodyWithoutManifest);
  const fullPayload = AnlifeCompanionV2PayloadSchema.parse({
    ...bodyWithoutManifest,
    manifest: {
      counts,
      payloadSha256,
    },
  });

  const plainBytes = Buffer.from(JSON.stringify(fullPayload), "utf8");
  if (plainBytes.byteLength > MAX_ANLIFE_UNCOMPRESSED_BYTES) {
    throw new Error(
      `Refused .anlife export: uncompressed payload (${plainBytes.byteLength} bytes) exceeds ${MAX_ANLIFE_UNCOMPRESSED_BYTES} byte ceiling.`,
    );
  }
  const compressed = gzipSync(plainBytes, { level: 6 });
  plainBytes.fill(0);

  let sealed: ReturnType<typeof sealHybridAnlifePayload>;
  try {
    sealed = sealHybridAnlifePayload({
      compressedPayload: compressed,
      magic: ANLIFE_ENVELOPE_MAGIC,
      schema: ANLIFE_SCHEMA_VERSION,
      version: 2,
      manifestSha256: payloadSha256,
      ...(validPassphrase ? { passphrase: validPassphrase } : {}),
      scryptParams: ANLIFE_DEFAULT_SCRYPT_PARAMS,
      ...(options.recipientPublicKey ? { recipientPublicKey: options.recipientPublicKey } : {}),
      ...(options.recoveryMasterSecret ? { recoveryMasterSecret: options.recoveryMasterSecret } : {}),
    });
  } finally {
    compressed.fill(0);
  }

  const envelope = AnlifeEncryptedEnvelopeSchema.parse({
    magic: ANLIFE_ENVELOPE_MAGIC,
    schema: ANLIFE_SCHEMA_VERSION,
    version: 2,
    alg: "aes-256-gcm",
    cipherSuite: sealed.cipherSuite,
    kdf: "scrypt",
    kdfParams: {
      N: ANLIFE_DEFAULT_SCRYPT_PARAMS.N,
      r: ANLIFE_DEFAULT_SCRYPT_PARAMS.r,
      p: ANLIFE_DEFAULT_SCRYPT_PARAMS.p,
      keyLength: 32,
    },
    compression: "gzip",
    saltB64: sealed.saltB64,
    ivB64: sealed.ivB64,
    tagB64: sealed.tagB64,
    manifestSha256: payloadSha256,
    ciphertextB64: sealed.ciphertextB64,
    pqcHybrid: sealed.pqcHybrid,
  });

  const envelopeBytes = Buffer.from(`${JSON.stringify(envelope, null, 2)}\n`, "utf8");
  await mkdir(dirname(options.outputPath), { recursive: true, mode: 0o700 });
  if (options.dataDir) {
    await assertExportTargetOutsideDataDir(options.outputPath, options.dataDir);
  }
  await writeFileDurably(options.outputPath, envelopeBytes);

  return {
    schema: ANLIFE_SCHEMA_VERSION,
    bundleId,
    outputPath: options.outputPath,
    exportedAt,
    manifestSha256: payloadSha256,
    compressedBytes: envelopeBytes.byteLength,
    cipherSuite: ANLIFE_PQC_HYBRID_CIPHER_SUITE,
    pqcHybrid: true,
    mlKemCiphertextBytes: ML_KEM_768_CIPHERTEXT_BYTES,
    counts,
    exclusionsAudit: fullPayload.exclusionsAudit,
  };
}

/**
 * Verifies, decrypts, decompresses (with bounded gzip-bomb protection), schema-validates,
 * and SHA-256-authenticates a `.anlife` (`astra.companion.v2`) bundle (strictly fail-closed).
 * Supports hybrid `X25519 + ML-KEM-768` v2 envelopes as well as backward-compatible v1/v2 scrypt envelopes.
 */
export async function verifyAnlifeBundle(
  inputPath: string,
  passphrase = "",
  options: AnlifeVerifyOptions = {},
): Promise<AnlifeVerifyResult> {
  const hasPassphrase = typeof passphrase === "string" && passphrase.trim().length > 0;
  const validPassphrase =
    hasPassphrase || (!options.recipientPrivateKey && !options.recoveryMasterSecret)
      ? requirePassphrase(passphrase)
      : undefined;
  const st = await lstat(inputPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refused non-regular or symlink .anlife archive: "${inputPath}".`);
  }
  if (st.size > MAX_ANLIFE_COMPRESSED_BYTES) {
    throw new Error(
      `Refused .anlife archive (${st.size} bytes): exceeds ${MAX_ANLIFE_COMPRESSED_BYTES} byte compressed limit.`,
    );
  }

  const rawText = await readFile(inputPath, "utf8");
  const parsedJson = JSON.parse(rawText) as unknown;
  const envelope = AnlifeEncryptedEnvelopeSchema.parse(parsedJson);

  const maxUncompressed = Math.max(
    1024,
    Math.min(
      MAX_ANLIFE_UNCOMPRESSED_BYTES,
      Math.trunc(options.maxUncompressedBytes ?? MAX_ANLIFE_UNCOMPRESSED_BYTES),
    ),
  );

  const isPqcHybrid = Boolean(envelope.pqcHybrid);
  const cipherSuite: typeof ANLIFE_PQC_HYBRID_CIPHER_SUITE | typeof ANLIFE_LEGACY_CIPHER_SUITE =
    isPqcHybrid ? ANLIFE_PQC_HYBRID_CIPHER_SUITE : ANLIFE_LEGACY_CIPHER_SUITE;
  let compressed: Buffer;

  if (envelope.pqcHybrid) {
    try {
      compressed = openHybridAnlifePayload({
        magic: envelope.magic,
        schema: envelope.schema,
        version: envelope.version,
        cipherSuite: envelope.cipherSuite ?? ANLIFE_PQC_HYBRID_CIPHER_SUITE,
        manifestSha256: envelope.manifestSha256,
        saltB64: envelope.saltB64,
        ivB64: envelope.ivB64,
        tagB64: envelope.tagB64,
        ciphertextB64: envelope.ciphertextB64,
        pqcHybrid: envelope.pqcHybrid,
        scryptParams: {
          N: envelope.kdfParams.N,
          r: envelope.kdfParams.r,
          p: envelope.kdfParams.p,
          maxmem: ANLIFE_DEFAULT_SCRYPT_PARAMS.maxmem,
        },
        ...(validPassphrase ? { passphrase: validPassphrase } : {}),
        ...(options.recipientPrivateKey ? { recipientPrivateKey: options.recipientPrivateKey } : {}),
        ...(options.recoveryMasterSecret ? { recoveryMasterSecret: options.recoveryMasterSecret } : {}),
      });
    } catch (err) {
      throw new Error(
        `Failed to decrypt or authenticate hybrid PQC .anlife archive (wrong key/passphrase or tampered X25519+ML-KEM-768 envelope/AAD): ${
          err instanceof Error ? err.message : String(err)
        }`,
        { cause: err },
      );
    }
  } else {
    if (envelope.cipherSuite === ANLIFE_PQC_HYBRID_CIPHER_SUITE) {
      throw new Error("Refused malformed hybrid .anlife archive: missing pqcHybrid KEM block.");
    }
    const legacyPass = requirePassphrase(passphrase);
    const salt = Buffer.from(envelope.saltB64, "base64");
    const iv = Buffer.from(envelope.ivB64, "base64");
    const tag = Buffer.from(envelope.tagB64, "base64");
    const ciphertext = Buffer.from(envelope.ciphertextB64, "base64");
    if (salt.length !== 32 || iv.length !== 12 || tag.length !== 16) {
      throw new Error("Invalid .anlife cryptographic envelope parameter lengths.");
    }
    const key = scryptSync(legacyPass, salt, 32, {
      N: envelope.kdfParams.N,
      r: envelope.kdfParams.r,
      p: envelope.kdfParams.p,
      maxmem: ANLIFE_DEFAULT_SCRYPT_PARAMS.maxmem,
    });
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAAD(buildAnlifeAad(envelope.manifestSha256));
      decipher.setAuthTag(tag);
      compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch (err) {
      throw new Error(
        `Failed to decrypt or authenticate .anlife archive (wrong passphrase or tampered envelope/AAD): ${
          err instanceof Error ? err.message : String(err)
        }`,
        { cause: err },
      );
    } finally {
      key.fill(0);
    }
  }

  let plainBuf: Buffer;
  try {
    plainBuf = gunzipSync(compressed, { maxOutputLength: maxUncompressed });
  } catch (err) {
    throw new Error(
      `Refused .anlife archive decompression (possible gzip bomb or corrupt stream > ${maxUncompressed} bytes): ${
        err instanceof Error ? err.message : String(err)
      }`,
      { cause: err },
    );
  } finally {
    compressed.fill(0);
  }

  const payloadJson = JSON.parse(plainBuf.toString("utf8")) as unknown;
  plainBuf.fill(0);
  const payload = AnlifeCompanionV2PayloadSchema.parse(payloadJson);

  const { manifest, ...bodyWithoutManifest } = payload;
  const computedDigest = computePayloadDigest(bodyWithoutManifest);
  if (
    !constantTimeHexEqual(computedDigest, manifest.payloadSha256) ||
    !constantTimeHexEqual(computedDigest, envelope.manifestSha256)
  ) {
    throw new Error(
      "Refused .anlife archive: SHA-256 manifest digest mismatch (tampered payload).",
    );
  }

  const expectedCounts: AnlifeManifestCounts = {
    coreFacts: payload.memoryOs.coreWorking.facts.length,
    scratchpad: payload.memoryOs.coreWorking.scratchpad.length,
    episodicEvents: payload.memoryOs.episodicEvents.length,
    semanticNotes: payload.memoryOs.semanticNotes.length,
    proceduralSkills: payload.memoryOs.proceduralSkills.length,
    resourceArtifacts: payload.memoryOs.resourceArtifacts.length,
    activeCompartments: payload.memoryOs.activeCompartments.length,
    vaultEntries: payload.memoryOs.decryptedVaultEntries.length,
    ownerRules: payload.personaSoul.ownerRules.length,
  };
  for (const [k, expectedCount] of Object.entries(expectedCounts) as Array<
    [keyof AnlifeManifestCounts, number]
  >) {
    if (manifest.counts[k] !== expectedCount) {
      throw new Error(
        `Refused .anlife archive: manifest count mismatch for "${k}" (manifest=${manifest.counts[k]}, actual=${expectedCount}).`,
      );
    }
  }

  return {
    ok: true,
    schema: payload.schema,
    bundleId: payload.bundleId,
    exportedAt: payload.exportedAt,
    manifestSha256: computedDigest,
    cipherSuite,
    pqcHybrid: isPqcHybrid,
    mlKemCiphertextBytes: isPqcHybrid ? ML_KEM_768_CIPHERTEXT_BYTES : 0,
    counts: payload.manifest.counts,
    exclusionsAudit: payload.exclusionsAudit,
    payload,
  };
}

/**
 * Verifies and imports a `.anlife` (`astra.companion.v2`) bundle into a clean or existing
 * `MemoryOsStore`, freshly generating destination HKDF compartment keys and refusing to
 * resurrect any erased/tombstoned records.
 */
export async function importAnlifeBundle(
  options: ImportAnlifeBundleOptions,
): Promise<AnlifeImportSummary> {
  const verified = await verifyAnlifeBundle(options.inputPath, options.passphrase ?? "", {
    ...(options.maxUncompressedBytes !== undefined
      ? { maxUncompressedBytes: options.maxUncompressedBytes }
      : {}),
    ...(options.recipientPrivateKey ? { recipientPrivateKey: options.recipientPrivateKey } : {}),
    ...(options.recoveryMasterSecret ? { recoveryMasterSecret: options.recoveryMasterSecret } : {}),
  });

  const portableSnapshot: MemoryOsPortableExportSnapshot = {
    coreWorking: verified.payload.memoryOs.coreWorking,
    episodicEvents: verified.payload.memoryOs.episodicEvents,
    semanticNotes: verified.payload.memoryOs.semanticNotes,
    proceduralSkills: verified.payload.memoryOs.proceduralSkills,
    resourceArtifacts: verified.payload.memoryOs.resourceArtifacts,
    activeCompartments: verified.payload.memoryOs.activeCompartments,
    decryptedVaultEntries: verified.payload.memoryOs.decryptedVaultEntries,
    erasedCompartmentDigests: verified.payload.erasureAntiResurrection.erasedCompartmentDigests,
    erasedNodeIdDigests: verified.payload.erasureAntiResurrection.erasedNodeIdDigests,
  };

  const importedStats = await options.targetMemoryOs.importPortableSnapshot(portableSnapshot);
  let personaRestored = false;
  if (options.onRestorePersonaSoul) {
    await options.onRestorePersonaSoul(verified.payload.personaSoul);
    personaRestored = true;
  }

  return {
    ok: true,
    schema: verified.schema,
    bundleId: verified.bundleId,
    manifestSha256: verified.manifestSha256,
    cipherSuite: verified.cipherSuite,
    pqcHybrid: verified.pqcHybrid,
    importedStats,
    personaRestored,
    antiResurrectionDigestsCount:
      verified.payload.erasureAntiResurrection.erasedCompartmentDigests.length +
      verified.payload.erasureAntiResurrection.erasedNodeIdDigests.length,
  };
}

/**
 * Opens sealed Memory OS & Erasure Receipt stores for `dataDir` (strictly fail-closed against
 * writing plaintext `memory-os.json` / `erasure-receipts.json` inside `dataDir`).
 */
export function openAnlifeStoresForDataDir(options: {
  dataDir: string;
  encryptedStore: EncryptedStore | null;
}): { memoryOs: MemoryOsStore; receiptStore: ErasureReceiptStore } {
  if (!options.encryptedStore) {
    throw new Error(
      `Refused plaintext .anlife storage inside "${options.dataDir}": an unlocked EncryptedStore is required to seal memory-os.enc and erasure-receipts.enc.`,
    );
  }
  return {
    memoryOs: new MemoryOsStore({ encryptedStore: options.encryptedStore }),
    receiptStore: new ErasureReceiptStore({ encryptedStore: options.encryptedStore }),
  };
}
