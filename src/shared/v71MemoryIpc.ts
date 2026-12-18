import type { ErasureCascadeReceipt } from "../core/erasureCascade.ts";
import type { ProvenanceClass } from "../core/memory.ts";
import type { ProvenanceEnvelopeClass } from "../core/memoryProvenance.ts";
import type { CompiledSkillStatus } from "../core/skillCompiler.ts";
import type { StaleConflictDecision, StaleConflictDiffItem } from "../core/sleepTimeDreaming.ts";

/**
 * Shared IPC channels & view contracts for Phase v7.1 Track 2 Settings
 * *Memory, Skills & Visual History* panel (`src/shared/v71MemoryIpc.ts`).
 *
 * Strictly zero Node/Electron value imports so `src/preload/settings.ts` stays chunk-free.
 */

export const MEMORY_V7_IPC_CHANNELS = {
  snapshot: "settings:memory-v7-snapshot",
  ratifySkill: "settings:memory-v7-skill-ratify",
  revokeSkill: "settings:memory-v7-skill-revoke",
  recalibrateSkill: "settings:memory-v7-skill-recalibrate",
  configureVisual: "settings:memory-v7-visual-configure",
  forgetVisualRecent: "settings:memory-v7-visual-forget-recent",
  forgetVisualApp: "settings:memory-v7-visual-forget-app",
  shredVisual: "settings:memory-v7-visual-shred",
  resolveConflict: "settings:memory-v7-conflict-resolve",
} as const;

export interface MemoryV7ProceduralSkillView {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly description: string;
  readonly semanticTrigger: string;
  readonly state: CompiledSkillStatus;
  readonly componentSha256: string;
  readonly skillDigest: string;
  readonly successCount: number;
  readonly failCount: number;
  readonly verifiedRuns: number;
  readonly stepCount: number;
  readonly requiredCapabilities: readonly string[];
  readonly driftReason: string | null;
  readonly ratifiedAt: string | null;
  readonly updatedAt: string;
}

export interface MemoryV7VisualStatusView {
  readonly enabled: boolean;
  readonly active: boolean;
  readonly visualThumbnailsEnabled: boolean;
  readonly visualRetentionDays: number;
  readonly maxThumbnailRingBytes: number;
  readonly thumbnailCount: number;
  readonly thumbnailBytesUsed: number;
  readonly persistedEpisodeCount: number;
  readonly ramEntryCount: number;
  readonly compartmentId: "visual_episodic";
  readonly compartmentEpoch: number;
  readonly recentApps: readonly string[];
}

export interface MemoryV7ErasureReceiptView {
  readonly receipt: ErasureCascadeReceipt;
  readonly verified: boolean;
  readonly scope: "last_minutes" | "app" | "shred_all";
  readonly purgedRows: number;
  readonly purgedVectors: number;
  readonly purgedThumbnails: number;
  readonly hkdfKeyShredded: boolean;
  readonly residualRows: number;
}

export interface MemoryV7ProvenanceNoteView {
  readonly id: string;
  readonly kind: string;
  readonly text: string;
  readonly badgeClass: ProvenanceEnvelopeClass;
  readonly badge: string;
  readonly writeAuthority: number;
  readonly provenanceClass: ProvenanceClass;
  readonly updatedAt: string;
  readonly supersededById: string | null;
}

export interface MemoryV7ProvenanceSummaryView {
  readonly totalActive: number;
  readonly countsByBadgeClass: Readonly<Record<ProvenanceEnvelopeClass, number>>;
  readonly notes: readonly MemoryV7ProvenanceNoteView[];
  readonly staleConflicts: readonly StaleConflictDiffItem[];
  readonly precomputedBriefAvailable: boolean;
  readonly sqliteIndexedNotes: number;
}

export interface MemoryV7ConflictResolveInput {
  readonly ownerNoteId: string;
  readonly challengerNoteId: string;
  readonly decision: StaleConflictDecision;
}

export interface MemoryV7ConflictResolveResult {
  readonly ok: boolean;
  readonly resolved?: boolean;
  readonly decision?: StaleConflictDecision;
  readonly setAsideIds?: readonly string[];
  readonly snapshot?: MemoryV7SnapshotView;
  readonly error?: string;
}

export interface MemoryV7SnapshotView {
  readonly locked: boolean;
  readonly skills: readonly MemoryV7ProceduralSkillView[];
  readonly visual: MemoryV7VisualStatusView;
  readonly lastReceipt: MemoryV7ErasureReceiptView | null;
  readonly provenance: MemoryV7ProvenanceSummaryView;
}

export interface MemoryV7SkillActionResult {
  readonly ok: boolean;
  readonly skill?: MemoryV7ProceduralSkillView;
  readonly snapshot?: MemoryV7SnapshotView;
  readonly error?: string;
}

export interface MemoryV7VisualConfigureInput {
  readonly enabled?: boolean;
  readonly visualThumbnailsEnabled?: boolean;
  readonly visualRetentionDays?: number;
}

export interface MemoryV7VisualConfigureResult {
  readonly ok: boolean;
  readonly visual?: MemoryV7VisualStatusView;
  readonly snapshot?: MemoryV7SnapshotView;
  readonly error?: string;
}

export interface MemoryV7VisualErasureActionResult {
  readonly ok: boolean;
  readonly result?: MemoryV7ErasureReceiptView;
  readonly snapshot?: MemoryV7SnapshotView;
  readonly error?: string;
}

export interface MemoryV7Bridge {
  snapshot(): Promise<MemoryV7SnapshotView>;
  ratifySkill(input: { id: string; expectedComponentSha256?: string }): Promise<MemoryV7SkillActionResult>;
  revokeSkill(input: { id: string; reason?: string }): Promise<MemoryV7SkillActionResult>;
  recalibrateSkill(input: { id: string; reason?: string }): Promise<MemoryV7SkillActionResult>;
  configureVisual(input: MemoryV7VisualConfigureInput): Promise<MemoryV7VisualConfigureResult>;
  forgetVisualRecent(input?: { minutes?: number }): Promise<MemoryV7VisualErasureActionResult>;
  forgetVisualApp(input: { app: string }): Promise<MemoryV7VisualErasureActionResult>;
  shredVisual(): Promise<MemoryV7VisualErasureActionResult>;
  resolveConflict(input: MemoryV7ConflictResolveInput): Promise<MemoryV7ConflictResolveResult>;
}
