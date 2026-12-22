import type {
  CompanionEnergy,
  CompanionMood,
  CompanionTrustTier,
} from "../../companionState.ts";
import type { EncryptedStore } from "../../encryptedStore.ts";
import type { EpisodicGraph } from "../../episodic.ts";
import type { ExclusionPolicy } from "../../exclusionPolicy.ts";
import type { MemoryKind, MemoryStore } from "../../memory.ts";
import type { PeerStateSyncEngine, SyncRecord } from "../../peerSync.ts";
import type { HerStore } from "../../store.ts";

/** A device paired through the one-time code flow, pinned inside the sealed sync identity. */
export interface PinnedSyncPeer {
  nodeId: string;
  label: string;
  ed25519PublicKeyPem: string;
  x25519PublicKeyPem: string;
  pairedAt: string;
}

export interface UserSyncIdentity {
  nodeId: string;
  /**
   * Unused: sync keys are made per paired device (X25519 + HKDF), so there is no shared root
   * key to back up. Still generated and read so existing identity files keep loading.
   */
  rootKeyHex: string;
  ed25519PublicKeyPem: string;
  ed25519PrivateKeyPem: string;
  x25519PublicKeyPem: string;
  x25519PrivateKeyPem: string;
  createdAt: string;
  /** Devices paired with this one; their keys are pinned here, never taken from config. */
  pairedPeers: PinnedSyncPeer[];
  /** Former node ids (this device's and its peers') -> their key-bound ids. */
  nodeIdAliases?: Record<string, string>;
}

/** One record that sync left out, and why. */
export interface SyncRecordIssue {
  key: string;
  originNodeId: string;
  reason: string;
}

export interface MemorySyncBridgeOptions {
  dataDir?: string;
  store: HerStore;
  memoryStore: MemoryStore;
  episodicGraph?: EpisodicGraph;
  syncEngine: PeerStateSyncEngine;
  exclusionPolicy?: ExclusionPolicy;
  encryptedStore?: EncryptedStore;
}

export interface PushChangesResult {
  exported: number;
  skipped: number;
  tombstones: number;
  /** This device's own episodes put into the CRDT (withheld ones count in `skipped`). */
  episodesExported: number;
  /** Deletions (and withdrawals) of episodes sent before. */
  episodeTombstones: number;
  /** Local memories and episodes that could not be prepared for sync; the rest were pushed. */
  failures: SyncRecordIssue[];
}

export interface ApplyRemoteChangesResult {
  applied: number;
  rejected: number;
  /** Peer records that were refused or kept back (first 50), so nothing is dropped silently. */
  rejections: SyncRecordIssue[];
}

export interface OfflineTurnMemoryInput {
  id?: string | undefined;
  kind?: MemoryKind | undefined;
  text: string;
  tags?: string[] | undefined;
}

export interface OfflinePhoneTurnInput {
  id: string;
  said: string;
  reply: string;
  at: string;
  mood?: string | undefined;
  model?: string | undefined;
  memories?: OfflineTurnMemoryInput[] | undefined;
}

export interface OfflinePhoneTurnRecord {
  id: string;
  deviceId: string;
  deviceName: string;
  said: string;
  reply: string;
  at: string;
  syncedAt: string;
  mood?: string;
  model?: string;
}

export interface OfflineTurnSyncResult {
  accepted: number;
  duplicates: number;
  rejected: number;
  memoriesSynced: number;
  episodesSynced: number;
  issues: SyncRecordIssue[];
  syncedTurnIds: string[];
}

export type SyncContinuityTaintMeta = {
  localOnly?: boolean;
  classification?: string;
  readOutsideText?: boolean;
  audioTaint?: boolean;
  visualTaint?: boolean;
  contextPulseTaint?: boolean;
  tainted?: boolean;
  trust?: string;
  provenanceClass?: string;
  connectorKind?: unknown;
  turnOfferedMcp?: boolean;
  taintFlags?: readonly string[];
};

/** Clean untainted companion continuity snapshot (zero raw private prose). */
export interface SyncedCompanionState {
  version: 1;
  mood: CompanionMood;
  energy: CompanionEnergy;
  recentTopic: string | null;
  trustTier: CompanionTrustTier;
  updatedAt: string;
}

export interface PublishCompanionStateInput extends SyncContinuityTaintMeta {
  version?: 1;
  key?: string;
  mood: CompanionMood;
  energy: CompanionEnergy;
  recentTopic?: string | null;
  trustTier: CompanionTrustTier;
  updatedAt?: string;
}

/** Clean non-localOnly open loop reminder/follow-up replicated across paired PCs. */
export interface SyncedOpenLoop {
  id: string;
  topic: string;
  status: "active" | "closed" | "expired";
  dueAt?: string | null;
  expiresAt: string;
  updatedAt: string;
}

export interface PublishOpenLoopInput extends SyncContinuityTaintMeta {
  id: string;
  topic: string;
  status?: "active" | "closed" | "expired";
  dueAt?: string | null;
  expiresAt: string;
  updatedAt?: string;
}

export type SyncedMissionInboxStatus =
  | "running"
  | "waiting_decision"
  | "paused"
  | "completed"
  | "stopped"
  | "undone"
  | "failed";

/** Read-only mirrored mission inbox summary replicated across paired PCs. */
export interface SyncedMissionInboxSummary {
  taskId: string;
  missionId?: string;
  title: string;
  summary: string;
  status: SyncedMissionInboxStatus;
  progress: string;
  readOnlyMirror: true;
  updatedAt: string;
}

export interface PublishMissionInboxInput extends SyncContinuityTaintMeta {
  taskId: string;
  missionId?: string;
  title: string;
  summary?: string;
  status: SyncedMissionInboxStatus;
  progress?: string;
  updatedAt?: string;
}

export type PublishContinuityResult =
  | { ok: true; record: SyncRecord }
  | { ok: false; reason: string };

export type SyncAppliedNamespace =
  | "memory"
  | "episode"
  | "offline_turn"
  | "companion_state"
  | "open_loop"
  | "mission_inbox";

/** The last version of an own memory put into the CRDT. */
export interface PushedVersion {
  ts: number;
  /** Digest of the pushed content (see `pushedDigest`); "" when unknown. */
  digest: string;
}

/**
 * A peer record this device holds a copy of ("held"), or one whose copy the user forgot here
 * ("suppressed": no version applies again, whatever its owner sends later, tombstones included,
 * until the user takes it back with `unforgetPeerRecord`; episodes have no take-back).
 */
export type PeerCopyState = "held" | "suppressed";

export type ApplyOutcome =
  | { kind: "applied" }
  | { kind: "noop" }
  | { kind: "rejected"; reason: string; final: boolean };

export interface SyncStorageEnv {
  readonly store: HerStore;
  readonly encryptedStore?: EncryptedStore;
  readonly peerCopiesInMemory: Map<string, PeerCopyState>;
  readonly appliedVersionsInMemory: Map<string, number>;
  getOfflineTurnsInMemory(): OfflinePhoneTurnRecord[];
  setOfflineTurnsInMemory(turns: OfflinePhoneTurnRecord[]): void;
}

export interface SyncPushApplyEnv extends SyncStorageEnv {
  readonly memoryStore: MemoryStore;
  readonly episodicGraph?: EpisodicGraph;
  readonly syncEngine: PeerStateSyncEngine;
  readonly exclusionPolicy?: ExclusionPolicy;
  readonly pushedIds: Map<string, PushedVersion>;
  readonly pushedEpisodes: Map<string, PushedVersion>;
  readonly replicatedCompanionStates: Map<
    string,
    SyncedCompanionState & { originNodeId: string; key: string }
  >;
  readonly replicatedOpenLoops: Map<string, SyncedOpenLoop & { originNodeId: string }>;
  readonly replicatedMissionInbox: Map<
    string,
    SyncedMissionInboxSummary & { originNodeId: string }
  >;
  logRejection(issue: SyncRecordIssue): void;
}
