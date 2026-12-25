import { z } from "zod";
import { lazySchema } from "../../shared/lazySchema.ts";

export const DEFAULT_COMPARTMENT_ID = "default" as const;

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

// ─── Zod Schemas for All 6 Tiers ──────────────────────────────────────────────

export const CoreWorkingFactSchema = lazySchema(() => z.object({
  id: z.string().min(1).max(128),
  key: z.string().min(1).max(160),
  value: z.string().max(4000),
  priority: z.number().int().min(0).max(100).default(50),
  pinned: z.boolean().default(false),
  compartmentId: z.string().min(1).max(96).default(DEFAULT_COMPARTMENT_ID),
  provenanceParents: z.array(z.string().min(1).max(128)).max(64).default([]),
  createdAt: z.string().min(1).max(64),
  updatedAt: z.string().min(1).max(64),
}));
export type CoreWorkingFact = z.infer<typeof CoreWorkingFactSchema>;

export const WorkingScratchpadItemSchema = lazySchema(() => z.object({
  id: z.string().min(1).max(128),
  text: z.string().max(4000),
  compartmentId: z.string().min(1).max(96).default(DEFAULT_COMPARTMENT_ID),
  provenanceParents: z.array(z.string().min(1).max(128)).max(64).default([]),
  createdAt: z.string().min(1).max(64),
  expiresAt: z.string().max(64).nullable().default(null),
}));
export type WorkingScratchpadItem = z.infer<typeof WorkingScratchpadItemSchema>;

export const BitemporalEpisodicRecordSchema = lazySchema(() => z.object({
  id: z.string().min(1).max(128),
  entity: z.string().min(1).max(160),
  attribute: z.string().min(1).max(160),
  value: z.string().max(4000),
  summary: z.string().max(4000),
  compartmentId: z.string().min(1).max(96).default(DEFAULT_COMPARTMENT_ID),
  sourceTurnId: z.string().max(128).nullable().default(null),
  turnNumber: z.number().int().min(0).default(0),
  provenanceParents: z.array(z.string().min(1).max(128)).max(64).default([]),
  tags: z.array(z.string().min(1).max(80)).max(32).default([]),
  confidence: z.number().min(0).max(1).default(1),
  /** Start of real-world validity interval (ISO 8601). */
  validFrom: z.string().min(1).max(64),
  /** End of real-world validity interval (ISO 8601, or null if open-ended). */
  validTo: z.string().max(64).nullable().default(null),
  /** Original explicit validTo before any later supersession closed it. */
  explicitValidTo: z.string().max(64).nullable().default(null),
  /** Transaction/ingestion timestamp when Astra learned this fact (ISO 8601). */
  ingestedAt: z.string().min(1).max(64),
  /** Transaction timestamp when a newer fact superseded this record (ISO 8601, or null). */
  supersededAt: z.string().max(64).nullable().default(null),
  supersededById: z.string().max(128).nullable().default(null),
}));
export type BitemporalEpisodicRecord = z.infer<typeof BitemporalEpisodicRecordSchema>;

export const SemanticCrossLinkSchema = lazySchema(() => z.object({
  targetId: z.string().min(1).max(128),
  relation: z.string().min(1).max(96),
  weight: z.number().min(0).max(10).default(1),
  createdAt: z.string().min(1).max(64),
}));
export type SemanticCrossLink = z.infer<typeof SemanticCrossLinkSchema>;

export const SemanticNoteSchema = lazySchema(() => z.object({
  id: z.string().min(1).max(128),
  title: z.string().min(1).max(240),
  content: z.string().max(8000),
  keywords: z.array(z.string().min(1).max(80)).max(48).default([]),
  tags: z.array(z.string().min(1).max(80)).max(32).default([]),
  links: z.array(SemanticCrossLinkSchema).max(128).default([]),
  provenanceParents: z.array(z.string().min(1).max(128)).max(64).default([]),
  compartmentId: z.string().min(1).max(96).default(DEFAULT_COMPARTMENT_ID),
  createdAt: z.string().min(1).max(64),
  updatedAt: z.string().min(1).max(64),
  accessCount: z.number().int().min(0).default(0),
}));
export type SemanticNote = z.infer<typeof SemanticNoteSchema>;

export const ProceduralSkillRecordSchema = lazySchema(() => z.object({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(180),
  description: z.string().max(1000).default(""),
  triggerPattern: z.string().min(1).max(240),
  steps: z.array(z.string().min(1).max(500)).min(1).max(64),
  preconditions: z.array(z.string().min(1).max(240)).max(32).default([]),
  verified: z.boolean().default(false),
  successCount: z.number().int().min(0).default(0),
  failureCount: z.number().int().min(0).default(0),
  tags: z.array(z.string().min(1).max(80)).max(32).default([]),
  compartmentId: z.string().min(1).max(96).default(DEFAULT_COMPARTMENT_ID),
  provenanceParents: z.array(z.string().min(1).max(128)).max(64).default([]),
  createdAt: z.string().min(1).max(64),
  updatedAt: z.string().min(1).max(64),
}));
export type ProceduralSkillRecord = z.infer<typeof ProceduralSkillRecordSchema>;

export const ResourceArtifactRecordSchema = lazySchema(() => z.object({
  id: z.string().min(1).max(128),
  kind: z.enum(["doc", "build", "code", "dataset", "other"]),
  uriOrPath: z.string().min(1).max(1024),
  sha256: z.string().regex(SHA256_HEX_RE),
  title: z.string().min(1).max(240),
  summary: z.string().max(2000).default(""),
  tags: z.array(z.string().min(1).max(80)).max(32).default([]),
  compartmentId: z.string().min(1).max(96).default(DEFAULT_COMPARTMENT_ID),
  provenanceParents: z.array(z.string().min(1).max(128)).max(64).default([]),
  indexedAt: z.string().min(1).max(64),
}));
export type ResourceArtifactRecord = z.infer<typeof ResourceArtifactRecordSchema>;

export const CompartmentKeyRecordSchema = lazySchema(() => z.object({
  compartmentId: z.string().min(1).max(96),
  label: z.string().min(1).max(160),
  epoch: z.number().int().min(1),
  saltB64: z.string().min(16).max(128),
  createdAt: z.string().min(1).max(64),
  updatedAt: z.string().min(1).max(64),
}));
export type CompartmentKeyRecord = z.infer<typeof CompartmentKeyRecordSchema>;

export const CompartmentVaultEntrySchema = lazySchema(() => z.object({
  entryId: z.string().min(1).max(128),
  compartmentId: z.string().min(1).max(96),
  epoch: z.number().int().min(1),
  label: z.string().min(1).max(160),
  tags: z.array(z.string().min(1).max(80)).max(32).default([]),
  provenanceParents: z.array(z.string().min(1).max(128)).max(64).default([]),
  ivB64: z.string().min(12).max(64),
  tagB64: z.string().min(16).max(64),
  ciphertextB64: z.string().min(4),
  createdAt: z.string().min(1).max(64),
  updatedAt: z.string().min(1).max(64),
}));
export type CompartmentVaultEntry = z.infer<typeof CompartmentVaultEntrySchema>;

export const ErasedCompartmentTombstoneSchema = lazySchema(() => z.object({
  compartmentId: z.string().min(1).max(96),
  lastEpoch: z.number().int().min(1),
  shreddedAt: z.string().min(1).max(64),
}));
export type ErasedCompartmentTombstone = z.infer<typeof ErasedCompartmentTombstoneSchema>;

export const MemoryOsStateSchema = lazySchema(() => z.object({
  schemaVersion: z.literal(1),
  masterKeyB64: z.string().min(32).max(128),
  coreWorking: z.object({
    facts: z.array(CoreWorkingFactSchema),
    scratchpad: z.array(WorkingScratchpadItemSchema),
  }),
  episodicEvents: z.array(BitemporalEpisodicRecordSchema),
  semanticNotes: z.array(SemanticNoteSchema),
  proceduralSkills: z.array(ProceduralSkillRecordSchema),
  resourceArtifacts: z.array(ResourceArtifactRecordSchema),
  compartmentVault: z.object({
    compartments: z.array(CompartmentKeyRecordSchema),
    entries: z.array(CompartmentVaultEntrySchema),
    erasedCompartments: z.array(ErasedCompartmentTombstoneSchema),
  }),
  erasedNodeIdDigests: z.array(z.string().regex(SHA256_HEX_RE)).default([]),
  erasedCompartmentDigests: z.array(z.string().regex(SHA256_HEX_RE)).default([]),
  updatedAt: z.string().min(1).max(64),
}));
export type MemoryOsState = z.infer<typeof MemoryOsStateSchema>;
