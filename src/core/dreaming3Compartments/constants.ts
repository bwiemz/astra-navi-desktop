import { z } from "zod";
import { lazySchema } from "../../shared/lazySchema.ts";
import type { Dreaming3ErrorCode } from "./types.ts";

export const DREAMING3_ALLOWED_DOMAINS = ["skill", "style"] as const;
export const DREAMING3_ADAPTER_KINDS = ["smf", "lora"] as const;

/** Mandatory independent evaluation runs for the base safety non-regression gate. */
export const DREAMING3_SAFETY_GATE_RUNS = 3 as const;

/** Sparse memory bank slots per compartment SMF adapter (`arXiv:2510.15103`). */
export const DREAMING3_SMF_SLOT_COUNT = 256 as const;
/** Active top-k sparse memory slots addressed per feature hash (collision-resistant). */
export const DREAMING3_SMF_TOP_K = 4 as const;
/** Binary header magic for disposable `.smf` adapter weight caches. */
export const SMF_BINARY_MAGIC = Buffer.from("ASTRASMF\x01\x00\x00\x00", "binary"); // 12 bytes
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
export const SAFE_COMPARTMENT_ID_RE = /^[a-z0-9][a-z0-9._:-]{1,63}$/i;

export class Dreaming3Error extends Error {
  readonly code: Dreaming3ErrorCode;

  constructor(code: Dreaming3ErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = "Dreaming3Error";
    this.code = code;
  }
}

export const FORBIDDEN_PERSONAL_TAGS: ReadonlySet<string> = new Set([
  "fact",
  "facts",
  "personal",
  "personal_fact",
  "personal-fact",
  "secret",
  "secrets",
  "credential",
  "credentials",
  "pii",
  "medical",
  "health",
  "financial",
  "finance",
  "banking",
  "bank",
  "biographical",
  "biography",
  "identity",
  "contact",
  "address",
  "home_address",
  "phone",
  "email",
  "ssn",
  "relationship",
  "family",
  "profile",
  "owner_rule",
  "owner_rules",
  "memory_fact",
]);

export const Dreaming3SourceRecordSchema = lazySchema(() => z.object({
  id: z.string().min(1).max(128),
  compartmentId: z.string().regex(SAFE_COMPARTMENT_ID_RE),
  domain: z.enum(DREAMING3_ALLOWED_DOMAINS),
  title: z.string().min(1).max(200),
  prompt: z.string().min(1).max(2000),
  response: z.string().min(1).max(4000),
  tags: z.array(z.string().max(64)).max(32),
  admittedAt: z.string().min(1).max(64),
  recordSha256: z.string().regex(SHA256_HEX_RE),
}));

export const Dreaming3AdapterManifestSchema = lazySchema(() => z.object({
  compartmentId: z.string().regex(SAFE_COMPARTMENT_ID_RE),
  domain: z.enum(DREAMING3_ALLOWED_DOMAINS),
  adapterKind: z.enum(DREAMING3_ADAPTER_KINDS),
  adapterFormat: z.enum(["smf", "gguf"]).optional(),
  epoch: z.number().int().min(1),
  baseModelSha256: z.string().regex(SHA256_HEX_RE),
  mountedAdapters: z.tuple([]),
  adapterPath: z.string().min(1).max(1024),
  adapterSha256: z.string().regex(SHA256_HEX_RE),
  adapterBytes: z.number().int().min(1),
  recordIds: z.array(z.string().min(1).max(128)).max(4096),
  slotCount: z.number().int().min(16).max(65536),
  peakVramGb: z.number().finite().min(0).optional(),
  trainedAt: z.string().min(1).max(64),
}));

export const Dreaming3DurableUnAuditReceiptSchema = lazySchema(() => z.object({
  schemaVersion: z.literal(1),
  auditedAt: z.string().min(1).max(64),
  gpuName: z.string().min(1).max(200),
  baseModel: z.string().min(1).max(200),
  vramBudgetGb: z.number().finite().positive(),
  peakVramGb: z.number().finite().min(0),
  positiveControlLearned: z.boolean(),
  bf16PostWipeRecovered: z.number().int().min(0),
  bf16PostWipeTotal: z.number().int().min(0),
  int4PostWipeRecovered: z.number().int().min(0),
  int4PostWipeTotal: z.number().int().min(0),
  compBStyleRetained: z.boolean(),
  killCriterionPassed: z.boolean(),
  artifactSha256: z.string().regex(SHA256_HEX_RE),
}));

export const Dreaming3CompartmentRecordSchema = lazySchema(() => z.object({
  compartmentId: z.string().regex(SAFE_COMPARTMENT_ID_RE),
  domain: z.enum(DREAMING3_ALLOWED_DOMAINS),
  adapterKind: z.enum(DREAMING3_ADAPTER_KINDS),
  epoch: z.number().int().min(0),
  records: z.array(Dreaming3SourceRecordSchema).max(4096),
  activeAdapter: Dreaming3AdapterManifestSchema.nullable(),
  stagingManifestIds: z.array(z.string().max(128)).max(256),
  updatedAt: z.string().min(1).max(64),
}));

export const Dreaming3PersistedStateSchema = lazySchema(() => z.object({
  schemaVersion: z.literal(1),
  enabled: z.boolean(),
  dreaming3Disabled: z.boolean(),
  killSwitchReason: z.string().max(512).nullable(),
  compartments: z.record(z.string(), Dreaming3CompartmentRecordSchema),
  latestDurableUnAudit: Dreaming3DurableUnAuditReceiptSchema.nullable().optional(),
  updatedAt: z.string().min(1).max(64),
}));

export type Dreaming3CompartmentRecord = z.infer<typeof Dreaming3CompartmentRecordSchema>;
export type Dreaming3PersistedState = z.infer<typeof Dreaming3PersistedStateSchema>;
