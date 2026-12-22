import type { EncryptedStore } from "../encryptedStore.ts";
import type { HerStore } from "../store.ts";
import type {
  BitemporalEpisodicRecord,
  MemoryOsState,
  ProceduralSkillRecord,
  ResourceArtifactRecord,
  SemanticNote,
  CoreWorkingFact,
  WorkingScratchpadItem,
} from "./schemas.ts";

export interface BitemporalQueryOptions {
  readonly entity?: string;
  readonly attribute?: string;
  readonly query?: string;
  /** Point-in-time valid timestamp (ISO string or epoch ms). Defaults to latest currently valid. */
  readonly asOfValid?: string | number;
  /** Point-in-time ingestion/knowledge timestamp (ISO string or epoch ms). Defaults to now/all ingested. */
  readonly asOfIngested?: string | number;
  readonly compartmentId?: string;
  readonly includeSuperseded?: boolean;
  readonly limit?: number;
}

export interface SemanticTraversalHit {
  readonly note: SemanticNote;
  readonly hopDistance: number;
  readonly path: readonly string[];
  readonly score: number;
}

export interface CompartmentShredResult {
  readonly compartmentId: string;
  readonly keyDestroyed: boolean;
  readonly bumpedEpoch: number;
  readonly purgedVaultEntries: number;
  readonly purgedCoreFacts: number;
  readonly purgedScratchpad: number;
  readonly purgedEpisodicEvents: number;
  readonly purgedSemanticNotes: number;
  readonly purgedProceduralSkills: number;
  readonly purgedResourceArtifacts: number;
  readonly purgedIds: readonly string[];
  readonly shreddedAt: string;
}

export interface ProvenanceSubgraphPurgeResult {
  readonly rootIds: readonly string[];
  readonly descendantIds: readonly string[];
  readonly totalPurgedCount: number;
  readonly purgedByTier: {
    readonly coreFacts: number;
    readonly scratchpad: number;
    readonly episodicEvents: number;
    readonly semanticNotes: number;
    readonly proceduralSkills: number;
    readonly resourceArtifacts: number;
    readonly vaultEntries: number;
  };
}

export interface MemoryOsStats {
  readonly coreFactCount: number;
  readonly scratchpadCount: number;
  readonly episodicTotalCount: number;
  readonly episodicActiveCount: number;
  readonly semanticNoteCount: number;
  readonly semanticLinkCount: number;
  readonly proceduralSkillCount: number;
  readonly resourceArtifactCount: number;
  readonly activeCompartmentCount: number;
  readonly vaultEntryCount: number;
  readonly erasedCompartmentCount: number;
  readonly erasedNodeDigestCount: number;
}

export interface MemoryOsPortableExportSnapshot {
  readonly coreWorking: MemoryOsState["coreWorking"];
  readonly episodicEvents: BitemporalEpisodicRecord[];
  readonly semanticNotes: SemanticNote[];
  readonly proceduralSkills: ProceduralSkillRecord[];
  readonly resourceArtifacts: ResourceArtifactRecord[];
  readonly activeCompartments: Array<{
    readonly compartmentId: string;
    readonly label: string;
    readonly epoch: number;
    readonly createdAt: string;
    readonly updatedAt: string;
  }>;
  readonly decryptedVaultEntries: Array<{
    readonly entryId: string;
    readonly compartmentId: string;
    readonly label: string;
    readonly tags: readonly string[];
    readonly provenanceParents: readonly string[];
    readonly payloadJson: string;
    readonly createdAt: string;
    readonly updatedAt: string;
  }>;
  readonly erasedCompartmentDigests: readonly string[];
  readonly erasedNodeIdDigests: readonly string[];
}

export interface MemoryOsStoreOptions {
  /** Sealed store (`EncryptedStore`) for zero-plaintext `memory-os.enc` persistence. */
  readonly encryptedStore?: EncryptedStore | null;
  /** Optional encrypted `HerStore` SQLite DB backing `memory_os_notes`, `entity_edges`, and `synonymy_edges` (`v7.1`). */
  readonly db?: HerStore | null;
  /** Plain JSON fallback path used ONLY when `encryptedStore` is omitted (test rigs/scripts). */
  readonly plainFilePath?: string;
  readonly nowMs?: () => number;
  /** Optional pre-read barrier awaiting any in-flight `MemoryStore` -> `MemoryOsStore` auto-sync. */
  readonly beforeRead?: () => Promise<void>;
}

export interface MemoryOsIndexes {
  readonly episodicBySlot: Map<string, BitemporalEpisodicRecord[]>;
  readonly episodicByEntity: Map<string, BitemporalEpisodicRecord[]>;
  readonly episodicById: Map<string, BitemporalEpisodicRecord>;
  readonly semanticById: Map<string, SemanticNote>;
  readonly semanticTokenIndex: Map<string, Set<string>>;
  readonly episodicTokenIndex: Map<string, Set<string>>;
}

export interface MemoryOsInspectionSnapshot {
  stats: MemoryOsStats;
  tiers: {
    coreFacts: CoreWorkingFact[];
    scratchpad: WorkingScratchpadItem[];
    episodicEvents: BitemporalEpisodicRecord[];
    semanticNotes: SemanticNote[];
    proceduralSkills: ProceduralSkillRecord[];
    resourceArtifacts: ResourceArtifactRecord[];
    compartments: Array<{
      compartmentId: string;
      label: string;
      epoch: number;
      entryCount: number;
      createdAt: string;
      updatedAt: string;
    }>;
    erasedCompartmentCount: number;
  };
}
