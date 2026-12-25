import { createPrivateKey, sign as cryptoSign } from "node:crypto";
import { resolve } from "node:path";
import type { z } from "zod";
import type { EncryptedStore } from "../encryptedStore.ts";
import type { EpisodicGraph } from "../episodic.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import { MemoryContractError, type MemoryStore } from "../memory.ts";
import {
  isValidRevocationRecord,
  type PairedPeerKeys,
  type PeerStateSyncEngine,
  type SignedRevocationRecord,
  type SyncRecord,
} from "../peerSync.ts";
import type { HerStore } from "../store.ts";
import {
  deriveSharedSecretFromX25519,
  ensureKeyBoundSyncNodeId,
  loadOrCreateUserSyncIdentity,
  MAX_PAIRED_PEERS,
  nodeIdMatchesKey,
  sameKey,
  saveUserSyncIdentity,
  syncNodeIdForKey,
} from "./memorySyncBridge/identity.ts";
import { ingestOfflinePhoneTurnsImpl } from "./memorySyncBridge/offlineTurns.ts";
import {
  applyOneRemoteCompanionState,
  applyOneRemoteEpisode,
  applyOneRemoteMemory,
  applyOneRemoteMissionInbox,
  applyOneRemoteOpenLoop,
  checkRecordTime,
  pushEpisodesImpl,
  pushOneMemoryImpl,
} from "./memorySyncBridge/pushApply.ts";
import {
  carryOverAliasedRows,
  deleteSyncMeta,
  lastAppliedVersion,
  loadPushedVersions,
  markAppliedVersion,
  nodeKey,
  peerCopyState,
  readOfflineTurnsLedger,
  readOwnTombstones,
  readSyncMeta,
  recordKeyOf,
  setPeerCopyState,
  writeSyncMeta,
  writeTombstone,
} from "./memorySyncBridge/storage.ts";
import type {
  ApplyOutcome,
  ApplyRemoteChangesResult,
  MemorySyncBridgeOptions,
  OfflinePhoneTurnRecord,
  OfflineTurnSyncResult,
  PeerCopyState,
  PinnedSyncPeer,
  PublishCompanionStateInput,
  PublishContinuityResult,
  PublishMissionInboxInput,
  PublishOpenLoopInput,
  PushChangesResult,
  PushedVersion,
  SyncedCompanionState,
  SyncedMissionInboxSummary,
  SyncedOpenLoop,
  SyncPushApplyEnv,
  SyncRecordIssue,
  UserSyncIdentity,
} from "./memorySyncBridge/types.ts";
import {
  CONTINUITY_ID_RE,
  detectForbiddenSyncTaintImpl,
  episodeSyncKeyImpl,
  errorMessage,
  isRecord,
  MAX_REPLICATED_CONTINUITY_ENTRIES,
  MAX_REPORTED_ISSUES,
  MAX_STORED_OFFLINE_TURNS,
  OfflinePhoneTurnInputSchema,
  OfflineTurnMemoryInputSchema,
  parseSyncedCompanionState,
  parseSyncedMissionInboxSummary,
  parseSyncedOpenLoop,
  PinnedPeerSchema,
  PUSHED_EPISODE_KEYS_META_KEY,
  PUSHED_MEMORY_IDS_META_KEY,
  pushedDigest,
  pushIssue,
  REPLICATED_COMPANION_STATE_META_KEY,
  REPLICATED_MISSION_INBOX_META_KEY,
  REPLICATED_OPEN_LOOPS_META_KEY,
  REVOCATION_RECORDS_META_KEY,
  SYNC_NODE_ID_RE,
} from "./memorySyncBridge/validation.ts";

export {
  SYNC_NODE_ID_RE,
  OfflineTurnMemoryInputSchema,
  OfflinePhoneTurnInputSchema,
  syncNodeIdForKey,
  nodeIdMatchesKey,
  saveUserSyncIdentity,
  ensureKeyBoundSyncNodeId,
  loadOrCreateUserSyncIdentity,
  deriveSharedSecretFromX25519,
};
export {
  detectForbiddenSyncTaintImpl as detectForbiddenSyncTaint,
  episodeSyncKeyImpl as episodeSyncKey,
};
export type OfflineTurnMemoryInput = z.input<typeof OfflineTurnMemoryInputSchema>;
export type OfflinePhoneTurnInput = z.input<typeof OfflinePhoneTurnInputSchema>;
export type {
  PinnedSyncPeer,
  UserSyncIdentity,
  SyncRecordIssue,
  MemorySyncBridgeOptions,
  PushChangesResult,
  ApplyRemoteChangesResult,
  OfflinePhoneTurnRecord,
  OfflineTurnSyncResult,
  SyncContinuityTaintMeta,
  SyncedCompanionState,
  PublishCompanionStateInput,
  SyncedOpenLoop,
  PublishOpenLoopInput,
  SyncedMissionInboxStatus,
  SyncedMissionInboxSummary,
  PublishMissionInboxInput,
  PublishContinuityResult,
  SyncAppliedNamespace,
} from "./memorySyncBridge/types.ts";

/**
 * Bridges `MemoryStore`, `HerStore`, and `EpisodicGraph` deltas and tombstones into
 * `PeerStateSyncEngine` under user-held keys, enforcing taint, quarantine, exclusion,
 * poison screening, and `owner_direct`/pinned immutability guards.
 *
 * Ownership: a memory record belongs to the device that wrote it. A peer's record lands under
 * its CRDT key as a `peer_synced` copy stamped with the peer's node id, and only that peer can
 * later update or delete the copy. A record aimed at any other local memory, or whose body
 * names a different id than its signed key, is refused and reported, never applied.
 *
 * Episodes travel the same way. A peer's episode lands in a new local row (`peer_synced`,
 * stamped with the peer's node id and key), found again through `sync_peer_copies`; the key a
 * peer sends never names a local row, so a peer can only change or delete its own copies.
 */
export class MemorySyncBridge {
  readonly dataDir: string | null;
  private readonly store: HerStore;
  private readonly memoryStore: MemoryStore;
  private readonly episodicGraph?: EpisodicGraph;
  private readonly syncEngine: PeerStateSyncEngine;
  private readonly exclusionPolicy?: ExclusionPolicy;
  private readonly encryptedStore?: EncryptedStore;
  private identity: UserSyncIdentity;
  /** Own memories put into the CRDT: id -> the last version pushed (persisted in sync_meta). */
  private readonly pushedIds = new Map<string, PushedVersion>();
  /** Own episodes put into the CRDT: key -> the last version pushed (persisted in sync_meta). */
  private readonly pushedEpisodes = new Map<string, PushedVersion>();
  private readonly pairwiseKeyCache = new Map<string, Buffer>();
  /** Fallback for `sync_peer_copies` when the HerStore is closed. */
  private readonly peerCopiesInMemory = new Map<string, PeerCopyState>();
  /** Fallback for `sync_applied` when the HerStore is closed. */
  private readonly appliedVersionsInMemory = new Map<string, number>();
  /** Latest refused peer records (newest last), for status views; RAM only. */
  private readonly recentRejectionsLog: SyncRecordIssue[] = [];
  /** Fallback store for synced offline phone turns when `HerStore` is closed. */
  private offlineTurnsInMemory: OfflinePhoneTurnRecord[] = [];
  /** Verified remote companion continuity snapshots keyed by `${originNodeId}\0${key}`. */
  private readonly replicatedCompanionStates = new Map<
    string,
    SyncedCompanionState & { originNodeId: string; key: string }
  >();
  /** Verified remote open loops keyed by `${originNodeId}\0${id}`. */
  private readonly replicatedOpenLoops = new Map<
    string,
    SyncedOpenLoop & { originNodeId: string }
  >();
  /** Verified remote read-only mission inbox summaries keyed by `${originNodeId}\0${taskId}`. */
  private readonly replicatedMissionInbox = new Map<
    string,
    SyncedMissionInboxSummary & { originNodeId: string }
  >();
  /** Tail of the running `applyRemoteChanges` calls, which run one at a time. */
  private applyQueue: Promise<void> = Promise.resolve();
  private aliasedCopiesCarried: Promise<void> | null = null;
  private readonly env: SyncPushApplyEnv;

  constructor(options: MemorySyncBridgeOptions) {
    this.dataDir = options.dataDir ? resolve(options.dataDir) : null;
    this.store = options.store;
    this.memoryStore = options.memoryStore;
    this.episodicGraph = options.episodicGraph;
    this.syncEngine = options.syncEngine;
    this.exclusionPolicy = options.exclusionPolicy ?? options.memoryStore.getExclusionPolicy() ?? undefined;
    this.encryptedStore =
      options.encryptedStore ??
      options.store.getEncryptedStore() ??
      options.memoryStore.getEncryptedStore() ??
      undefined;
    this.env = {
      store: this.store,
      memoryStore: this.memoryStore,
      episodicGraph: this.episodicGraph,
      syncEngine: this.syncEngine,
      exclusionPolicy: this.exclusionPolicy,
      encryptedStore: this.encryptedStore,
      pushedIds: this.pushedIds,
      pushedEpisodes: this.pushedEpisodes,
      peerCopiesInMemory: this.peerCopiesInMemory,
      appliedVersionsInMemory: this.appliedVersionsInMemory,
      replicatedCompanionStates: this.replicatedCompanionStates,
      replicatedOpenLoops: this.replicatedOpenLoops,
      replicatedMissionInbox: this.replicatedMissionInbox,
      getOfflineTurnsInMemory: () => this.offlineTurnsInMemory,
      setOfflineTurnsInMemory: (turns) => {
        this.offlineTurnsInMemory = turns;
      },
      logRejection: (issue) => this.logRejection(issue),
    };
    this.identity = loadOrCreateUserSyncIdentity(
      options.syncEngine.nodeId,
      this.dataDir ?? undefined,
      this.encryptedStore,
    );
    if (this.store.isOpen) {
      this.store.ensureM2Tables();
      carryOverAliasedRows(this.env, this.identity.nodeIdAliases);
      this.loadPersistedPushedIds();
      this.loadPersistedRevocations();
      this.loadPersistedContinuityReplicas();
    }
    this.seedPushedIdsFromEngine();
  }

  /**
   * Re-owns peer copies still stamped with a former node id. Done once per run when it works; a
   * copy that could not be moved is reported in `recentRejections` and tried again next round.
   */
  private carryOverAliasedCopies(): Promise<void> {
    this.aliasedCopiesCarried ??= (async () => {
      const aliases = this.identity.nodeIdAliases ?? {};
      if (Object.keys(aliases).length === 0) return;
      let failed = false;
      for (const memory of [...this.memoryStore.allHistory()]) {
        const to = memory.syncOriginNodeId ? aliases[memory.syncOriginNodeId] : undefined;
        if (!to) continue;
        try {
          // The same memory with only its owner's id moved to that owner's new id, so a pinned
          // copy may be rewritten: nothing else about it changes, and it stays pinned.
          await this.memoryStore.applyExternalRecord(
            { ...memory, syncOriginNodeId: to },
            { allowOverwriteProtected: true },
          );
        } catch (error) {
          failed = true;
          this.logRejection({
            key: memory.id,
            originNodeId: to,
            reason: `Could not move this copy to its owner's new device id, so its owner's changes are refused: ${errorMessage(error)}`,
          });
        }
      }
      if (failed) this.aliasedCopiesCarried = null;
    })();
    return this.aliasedCopiesCarried;
  }

  private loadPersistedPushedIds(): void {
    if (!this.store.isOpen || !this.store.hasTable("sync_meta")) return;
    loadPushedVersions(this.env, PUSHED_MEMORY_IDS_META_KEY, this.pushedIds);
    loadPushedVersions(this.env, PUSHED_EPISODE_KEYS_META_KEY, this.pushedEpisodes);
  }

  private notePushed(
    id: string,
    version: PushedVersion,
    into: Map<string, PushedVersion> = this.pushedIds,
  ): void {
    const prev = into.get(id);
    if (!prev || version.ts >= prev.ts) into.set(id, version);
  }

  private seedPushedIdsFromEngine(): void {
    for (const rec of this.syncEngine.allRecords(false)) {
      if (rec.originNodeId !== this.syncEngine.nodeId) continue;
      const version = { ts: rec.updatedAtMs, digest: pushedDigest(rec.value) };
      if (rec.namespace === "memory") this.notePushed(rec.key, version);
      else if (rec.namespace === "episode") this.notePushed(rec.key, version, this.pushedEpisodes);
    }
  }

  private persistPushedIds(): void {
    if (!this.store.isOpen || !this.store.hasTable("sync_meta")) return;
    const encode = (versions: Map<string, PushedVersion>): string =>
      JSON.stringify(Object.fromEntries([...versions].map(([id, v]) => [id, [v.ts, v.digest]])));
    writeSyncMeta(this.env, PUSHED_MEMORY_IDS_META_KEY, encode(this.pushedIds));
    writeSyncMeta(this.env, PUSHED_EPISODE_KEYS_META_KEY, encode(this.pushedEpisodes));
  }

  /** Public half of this device's sync identity; `nodeId` is the id used on the wire. */
  getIdentity(): Pick<
    UserSyncIdentity,
    "nodeId" | "ed25519PublicKeyPem" | "x25519PublicKeyPem" | "createdAt"
  > {
    return {
      nodeId: this.syncEngine.nodeId,
      ed25519PublicKeyPem: this.identity.ed25519PublicKeyPem,
      x25519PublicKeyPem: this.identity.x25519PublicKeyPem,
      createdAt: this.identity.createdAt,
    };
  }

  /**
   * X25519 + HKDF-SHA256 secret shared with one peer. With `peerNodeId` the HKDF salt also binds
   * both node ids, which is how pairwise sync keys are made.
   */
  derivePeerSyncSecret(peerX25519PublicKeyPem: string, peerNodeId?: string): Buffer {
    if (!peerNodeId) {
      return deriveSharedSecretFromX25519(
        this.identity.x25519PrivateKeyPem,
        peerX25519PublicKeyPem,
      );
    }
    const pair = [this.syncEngine.nodeId, peerNodeId].sort().join("|");
    return deriveSharedSecretFromX25519(
      this.identity.x25519PrivateKeyPem,
      peerX25519PublicKeyPem,
      `astranavi-sync-pairwise-v1|${pair}`,
    );
  }

  /** Devices pinned by the pairing flow. */
  listPinnedPeers(): readonly PinnedSyncPeer[] {
    return this.identity.pairedPeers.map((p) => ({ ...p }));
  }

  /** Ed25519 signature (base64) by this device's sync key, proving the pairing peer holds it. */
  signAsThisDevice(payload: Buffer): string {
    return cryptoSign(null, payload, createPrivateKey(this.identity.ed25519PrivateKeyPem)).toString(
      "base64",
    );
  }

  /**
   * Pins a paired device's keys inside the sealed identity. Refuses without an EncryptedStore so
   * pairing state never lands in a plaintext file, refuses an id not derived from the device's
   * own signing key, and never replaces a pin: a device already pinned under this id with other
   * keys must be unpaired first (`astra sync unpair <nodeId>`). Re-pinning identical keys only
   * refreshes the label. Returns true when the pin is new.
   */
  pinPeer(peer: PinnedSyncPeer): boolean {
    if (!this.encryptedStore) {
      throw new Error(
        "Pairing needs the encrypted store: pinned devices live in sync-identity.enc.",
      );
    }
    const clean = PinnedPeerSchema.parse(peer);
    if (clean.nodeId === this.syncEngine.nodeId) {
      throw new Error("A device cannot pair with itself (same sync node id).");
    }
    if (!nodeIdMatchesKey(clean.nodeId, clean.ed25519PublicKeyPem)) {
      throw new Error(`Device id "${clean.nodeId}" is not derived from its signing key.`);
    }
    const existing = this.identity.pairedPeers.find((p) => p.nodeId === clean.nodeId);
    if (
      existing &&
      !(
        sameKey(existing.ed25519PublicKeyPem, clean.ed25519PublicKeyPem) &&
        sameKey(existing.x25519PublicKeyPem, clean.x25519PublicKeyPem)
      )
    ) {
      throw new Error(
        `Device "${clean.nodeId}" is already paired with different keys; unpair it first.`,
      );
    }
    const others = this.identity.pairedPeers.filter((p) => p.nodeId !== clean.nodeId);
    if (others.length >= MAX_PAIRED_PEERS) {
      throw new Error(`Maximum of ${MAX_PAIRED_PEERS} paired devices reached.`);
    }
    const pin = existing ? { ...existing, label: clean.label } : clean;
    const next: UserSyncIdentity = { ...this.identity, pairedPeers: [...others, pin] };
    saveUserSyncIdentity(next, this.dataDir ?? undefined, this.encryptedStore);
    this.identity = next;
    this.pairwiseKeyCache.delete(clean.nodeId);
    return !existing;
  }

  /** Removes a pinned device. Returns true when one was pinned. */
  unpinPeer(peerNodeId: string): boolean {
    const others = this.identity.pairedPeers.filter((p) => p.nodeId !== peerNodeId);
    this.pairwiseKeyCache.delete(peerNodeId);
    if (others.length === this.identity.pairedPeers.length) return false;
    const next: UserSyncIdentity = { ...this.identity, pairedPeers: others };
    saveUserSyncIdentity(next, this.dataDir ?? undefined, this.encryptedStore);
    this.identity = next;
    return true;
  }

  /** Pinned Ed25519 key and pairwise AES key for a paired device, or null when not paired. */
  pairedPeerKeys(peerNodeId: string): PairedPeerKeys | null {
    const pin = this.identity.pairedPeers.find((p) => p.nodeId === peerNodeId);
    // Every envelope is checked against this key, so a sender id is honoured only for the key
    // it was derived from.
    if (!pin || !nodeIdMatchesKey(peerNodeId, pin.ed25519PublicKeyPem)) return null;
    let key = this.pairwiseKeyCache.get(peerNodeId);
    if (!key) {
      key = this.derivePeerSyncSecret(pin.x25519PublicKeyPem, peerNodeId);
      this.pairwiseKeyCache.set(peerNodeId, key);
    }
    return { ed25519PublicKeyPem: pin.ed25519PublicKeyPem, sharedKey: key };
  }

  revokeDevice(peerNodeId: string, reason = "Revoked by owner"): boolean {
    const revoked = this.syncEngine.revokePeer(peerNodeId, reason);
    this.unpinPeer(peerNodeId);
    if (this.store.isOpen) {
      this.store.ensureM2Tables();
      writeSyncMeta(this.env, `revoked:${peerNodeId}`, "true");
      this.persistRevocations();
    }
    return revoked;
  }

  /** Unpins and persists a peer revocation received via verified revocation epoch gossip. */
  handleRemoteRevocation(record: SignedRevocationRecord): void {
    this.unpinPeer(record.revokedNodeId);
    if (this.store.isOpen) {
      this.store.ensureM2Tables();
      writeSyncMeta(this.env, `revoked:${record.revokedNodeId}`, "true");
      this.persistRevocations();
    }
  }

  /** Persists all current signed revocation records into sealed `sync_meta`. */
  persistRevocations(): void {
    if (!this.store.isOpen || !this.store.hasTable("sync_meta")) return;
    const records = this.syncEngine.gossipRevocations();
    writeSyncMeta(this.env, REVOCATION_RECORDS_META_KEY, JSON.stringify(records));
  }

  /**
   * Clears persisted revocation markers for a peer explicitly re-paired by the owner
   * (`allowReTrustRevoked: true`) so restart and subsequent revocation gossip do not
   * re-revoke the re-trusted peer.
   */
  clearPeerRevocation(peerNodeId: string): void {
    const clean = peerNodeId.trim();
    if (!clean) return;
    if (this.store.isOpen && this.store.hasTable("sync_meta")) {
      deleteSyncMeta(this.env, `revoked:${clean}`);
      this.persistRevocations();
    }
  }

  private loadPersistedRevocations(): void {
    if (!this.store.isOpen || !this.store.hasTable("sync_meta")) return;
    try {
      const raw = readSyncMeta(this.env, REVOCATION_RECORDS_META_KEY);
      if (!raw) return;
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      const valid = parsed.filter((entry): entry is SignedRevocationRecord =>
        isValidRevocationRecord(entry),
      );
      if (valid.length > 0) {
        this.syncEngine.hydrateRevocationRecords(valid);
      }
    } catch {
      // Ignore malformed persisted revocations; fail closed on any active engine revocation.
    }
  }

  private loadPersistedContinuityReplicas(): void {
    if (!this.store.isOpen || !this.store.hasTable("sync_meta")) return;
    const loadMap = <T extends { originNodeId: string }>(
      metaKey: string,
      keyOf: (item: T) => string,
      into: Map<string, T>,
      validate: (item: unknown) => T | null,
    ): void => {
      try {
        const raw = readSyncMeta(this.env, metaKey);
        if (!raw) return;
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return;
        for (const entry of parsed) {
          const valid = validate(entry);
          if (valid) into.set(keyOf(valid), valid);
        }
      } catch {
        // Ignore malformed sealed continuity replica cache.
      }
    };

    loadMap(
      REPLICATED_COMPANION_STATE_META_KEY,
      (item) => `${item.originNodeId}\u0000${item.key}`,
      this.replicatedCompanionStates,
      (entry) => {
        if (!isRecord(entry) || typeof entry["originNodeId"] !== "string" || typeof entry["key"] !== "string") {
          return null;
        }
        const parsed = parseSyncedCompanionState(entry, this.exclusionPolicy);
        if (typeof parsed === "string") return null;
        return { ...parsed, originNodeId: entry["originNodeId"], key: entry["key"] };
      },
    );

    loadMap(
      REPLICATED_OPEN_LOOPS_META_KEY,
      (item) => `${item.originNodeId}\u0000${item.id}`,
      this.replicatedOpenLoops,
      (entry) => {
        if (!isRecord(entry) || typeof entry["originNodeId"] !== "string" || typeof entry["id"] !== "string") {
          return null;
        }
        const parsed = parseSyncedOpenLoop(entry, entry["id"], this.exclusionPolicy);
        if (typeof parsed === "string") return null;
        return { ...parsed, originNodeId: entry["originNodeId"] };
      },
    );

    loadMap(
      REPLICATED_MISSION_INBOX_META_KEY,
      (item) => `${item.originNodeId}\u0000${item.taskId}`,
      this.replicatedMissionInbox,
      (entry) => {
        if (!isRecord(entry) || typeof entry["originNodeId"] !== "string" || typeof entry["taskId"] !== "string") {
          return null;
        }
        const parsed = parseSyncedMissionInboxSummary(entry, entry["taskId"], this.exclusionPolicy);
        if (typeof parsed === "string") return null;
        return { ...parsed, originNodeId: entry["originNodeId"] };
      },
    );
  }

  /** After what is saved of them was changed (`wordsPassedOn.ts`). */
  readContinuityReplicasAgain(): void {
    this.replicatedCompanionStates.clear();
    this.replicatedOpenLoops.clear();
    this.replicatedMissionInbox.clear();
    this.loadPersistedContinuityReplicas();
  }

  private persistContinuityReplicas(): void {
    if (!this.store.isOpen || !this.store.hasTable("sync_meta")) return;
    writeSyncMeta(
      this.env,
      REPLICATED_COMPANION_STATE_META_KEY,
      JSON.stringify([...this.replicatedCompanionStates.values()].slice(-MAX_REPLICATED_CONTINUITY_ENTRIES)),
    );
    writeSyncMeta(
      this.env,
      REPLICATED_OPEN_LOOPS_META_KEY,
      JSON.stringify([...this.replicatedOpenLoops.values()].slice(-MAX_REPLICATED_CONTINUITY_ENTRIES)),
    );
    writeSyncMeta(
      this.env,
      REPLICATED_MISSION_INBOX_META_KEY,
      JSON.stringify([...this.replicatedMissionInbox.values()].slice(-MAX_REPLICATED_CONTINUITY_ENTRIES)),
    );
  }

  /**
   * Publishes a clean, untainted `companion_state` continuity snapshot (`mood`, `energy`,
   * `recentTopic`, `trustTier` — zero raw private prose) into the sync CRDT. Strictly blocks
   * any `localOnly`, tainted, poisoned, excluded, or secret-bearing payload.
   */
  publishCompanionState(input: PublishCompanionStateInput): PublishContinuityResult {
    const key = (input.key?.trim() || "current").slice(0, 120);
    if (!CONTINUITY_ID_RE.test(key)) {
      return { ok: false, reason: "Invalid companion_state key." };
    }
    const validated = parseSyncedCompanionState(input, this.exclusionPolicy);
    if (typeof validated === "string") {
      return { ok: false, reason: validated };
    }
    const updatedMs = Date.parse(validated.updatedAt);
    const tsMs = Math.max(
      Number.isFinite(updatedMs) ? Math.min(updatedMs, Date.now()) : Date.now(),
      (this.syncEngine.get("companion_state", key)?.updatedAtMs ?? -1) + 1,
    );
    const record = this.syncEngine.put(key, "companion_state", validated, tsMs);
    return { ok: true, record };
  }

  /**
   * Publishes a clean, non-`localOnly` `open_loop` reminder/follow-up into the sync CRDT.
   * Strictly blocks any `localOnly`, tainted, poisoned, excluded, or secret-bearing payload.
   */
  publishOpenLoop(input: PublishOpenLoopInput): PublishContinuityResult {
    const key = input.id.trim();
    if (!CONTINUITY_ID_RE.test(key)) {
      return { ok: false, reason: "Invalid open_loop id." };
    }
    const candidate = {
      ...input,
      id: key,
      status: input.status ?? "active",
    };
    const validated = parseSyncedOpenLoop(candidate, key, this.exclusionPolicy);
    if (typeof validated === "string") {
      return { ok: false, reason: validated };
    }
    const updatedMs = Date.parse(validated.updatedAt);
    const tsMs = Math.max(
      Number.isFinite(updatedMs) ? Math.min(updatedMs, Date.now()) : Date.now(),
      (this.syncEngine.get("open_loop", key)?.updatedAtMs ?? -1) + 1,
    );
    const record = this.syncEngine.put(key, "open_loop", validated, tsMs);
    return { ok: true, record };
  }

  /** Emits a CRDT tombstone removing an open loop this device previously published. */
  deleteOpenLoop(id: string): SyncRecord {
    const key = id.trim();
    const tsMs = Math.max(
      Date.now(),
      (this.syncEngine.get("open_loop", key)?.updatedAtMs ?? 0) + 1,
    );
    return this.syncEngine.delete(key, "open_loop", tsMs);
  }

  /**
   * Publishes a clean, untainted read-only mirrored `mission_inbox` summary into the sync CRDT.
   * Strictly blocks any `localOnly`, tainted, poisoned, excluded, or secret-bearing payload.
   */
  publishMissionInboxSummary(input: PublishMissionInboxInput): PublishContinuityResult {
    const key = input.taskId.trim();
    if (!CONTINUITY_ID_RE.test(key)) {
      return { ok: false, reason: "Invalid mission_inbox taskId." };
    }
    const candidate = {
      ...input,
      taskId: key,
      summary: input.summary ?? "",
      progress: input.progress ?? "",
      readOnlyMirror: true as const,
    };
    const validated = parseSyncedMissionInboxSummary(candidate, key, this.exclusionPolicy);
    if (typeof validated === "string") {
      return { ok: false, reason: validated };
    }
    const updatedMs = Date.parse(validated.updatedAt);
    const tsMs = Math.max(
      Number.isFinite(updatedMs) ? Math.min(updatedMs, Date.now()) : Date.now(),
      (this.syncEngine.get("mission_inbox", key)?.updatedAtMs ?? -1) + 1,
    );
    const record = this.syncEngine.put(key, "mission_inbox", validated, tsMs);
    return { ok: true, record };
  }

  /** Emits a CRDT tombstone removing a mission inbox summary this device previously published. */
  deleteMissionInboxSummary(taskId: string): SyncRecord {
    const key = taskId.trim();
    const tsMs = Math.max(
      Date.now(),
      (this.syncEngine.get("mission_inbox", key)?.updatedAtMs ?? 0) + 1,
    );
    return this.syncEngine.delete(key, "mission_inbox", tsMs);
  }

  /** Verified remote companion continuity snapshots received from paired PCs. */
  getReplicatedCompanionStates(): Array<SyncedCompanionState & { originNodeId: string; key: string }> {
    return [...this.replicatedCompanionStates.values()].map((item) => ({ ...item }));
  }

  /** Verified remote clean open loops received from paired PCs. */
  getReplicatedOpenLoops(): Array<SyncedOpenLoop & { originNodeId: string }> {
    return [...this.replicatedOpenLoops.values()].map((item) => ({ ...item }));
  }

  /** Verified remote read-only mirrored mission inbox summaries received from paired PCs. */
  getReplicatedMissionInboxSummaries(): Array<SyncedMissionInboxSummary & { originNodeId: string }> {
    return [...this.replicatedMissionInbox.values()].map((item) => ({ ...item }));
  }

  /** Pushes eligible local memory deltas and deletion tombstones into `PeerStateSyncEngine`. */
  async pushLocalChanges(): Promise<PushChangesResult> {
    await this.carryOverAliasedCopies();
    if (this.store.isOpen) {
      this.store.ensureM2Tables();
      this.loadPersistedPushedIds();
    }
    this.seedPushedIdsFromEngine();
    let exported = 0;
    let skipped = 0;
    let tombstones = 0;
    const failures: SyncRecordIssue[] = [];
    const ownTombstones = readOwnTombstones(this.env, this.syncEngine.nodeId);

    const currentIds = new Set<string>();
    const allMemories = this.memoryStore.allHistory();

    for (const memory of allMemories) {
      try {
        const outcome = pushOneMemoryImpl(this.env, memory, currentIds, ownTombstones);
        if (outcome === "exported") exported += 1;
        else if (outcome === "withheld") skipped += 1;
      } catch (error) {
        // One memory that cannot be prepared must not stop the rest (and must not be tombstoned).
        currentIds.add(memory.id);
        skipped += 1;
        pushIssue(failures, {
          key: memory.id,
          originNodeId: this.syncEngine.nodeId,
          reason: errorMessage(error),
        });
      }
    }

    // Emit CRDT tombstones for previously exported memories that were forgotten locally
    for (const [prevId, lastPushed] of [...this.pushedIds]) {
      if (currentIds.has(prevId)) continue;
      // A forget must outrank the last version sent, even one stamped by a clock that ran ahead.
      const nowMs = Math.max(
        Date.now(),
        lastPushed.ts + 1,
        (this.syncEngine.get("memory", prevId)?.updatedAtMs ?? 0) + 1,
      );
      try {
        // Durable first: if this write fails, the id stays in pushedIds and is retried next push.
        if (this.store.isOpen) {
          writeTombstone(this.env, prevId, new Date(nowMs).toISOString(), this.syncEngine.nodeId);
        }
        this.syncEngine.delete(prevId, "memory", nowMs);
        this.pushedIds.delete(prevId);
        ownTombstones.set(prevId, nowMs);
        tombstones += 1;
      } catch (error) {
        pushIssue(failures, {
          key: prevId,
          originNodeId: this.syncEngine.nodeId,
          reason: `Forget not sent yet: ${errorMessage(error)}`,
        });
      }
    }

    // The CRDT lives in RAM, so re-announce every durable tombstone this device wrote: a forget
    // must still reach a peer that syncs after a restart, and must beat older copies of the record.
    for (const [id, deletedAtMs] of ownTombstones) {
      this.syncEngine.delete(id, "memory", deletedAtMs);
    }

    let episodesExported = 0;
    let episodeTombstones = 0;
    if (this.episodicGraph && this.store.isOpen) {
      try {
        const episodes = pushEpisodesImpl(this.env, this.episodicGraph, failures);
        episodesExported = episodes.exported;
        skipped += episodes.withheld;
        episodeTombstones = episodes.tombstones;
      } catch (error) {
        // Episodes that cannot be read this round never hold back the notes, nor the pull.
        pushIssue(failures, {
          key: "episodes",
          originNodeId: this.syncEngine.nodeId,
          reason: `Episodes not sent this round: ${errorMessage(error)}`,
        });
      }
    }

    this.persistPushedIds();

    return { exported, skipped, tombstones, episodesExported, episodeTombstones, failures };
  }

  /**
   * Applies verified remote CRDT records into `MemoryStore` under ownership, poison, exclusion,
   * and provenance guards. Every record is judged on its own: one that is refused is skipped and
   * reported in `rejections`, and the records after it still apply.
   */
  async applyRemoteChanges(): Promise<ApplyRemoteChangesResult> {
    // The listener, the sync loop, and `sync.pull` can all call this; one run at a time keeps an
    // older run from finishing after a newer one and undoing what it applied.
    const run = this.applyQueue.then(() => this.applyRemoteChangesNow());
    this.applyQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async applyRemoteChangesNow(): Promise<ApplyRemoteChangesResult> {
    await this.carryOverAliasedCopies();
    if (this.store.isOpen) {
      this.store.ensureM2Tables();
    }
    let applied = 0;
    let rejected = 0;
    const rejections: SyncRecordIssue[] = [];

    let continuityDirty = false;
    for (const rec of this.syncEngine.allRecords(true)) {
      if (rec.originNodeId === this.syncEngine.nodeId) continue;
      const namespace = rec.namespace;
      if (
        namespace !== "memory" &&
        namespace !== "episode" &&
        namespace !== "companion_state" &&
        namespace !== "open_loop" &&
        namespace !== "mission_inbox"
      ) {
        continue;
      }
      let outcome: ApplyOutcome;
      try {
        // Each version of a peer record is handled once. A copy this device forgot therefore
        // stays forgotten, and a tombstone keeps beating older copies after a restart.
        const lastSeen = lastAppliedVersion(this.env, rec.originNodeId, rec.key, namespace);
        if (lastSeen !== null && rec.updatedAtMs <= lastSeen) continue;
        outcome =
          checkRecordTime(rec) ??
          (namespace === "memory"
            ? await applyOneRemoteMemory(this.env, rec)
            : namespace === "episode"
              ? applyOneRemoteEpisode(this.env, rec)
              : namespace === "companion_state"
                ? applyOneRemoteCompanionState(this.env, rec)
                : namespace === "open_loop"
                  ? applyOneRemoteOpenLoop(this.env, rec)
                  : applyOneRemoteMissionInbox(this.env, rec));
        if (outcome.kind !== "rejected" || outcome.final) {
          markAppliedVersion(this.env, rec.originNodeId, rec.key, rec.updatedAtMs, namespace);
        }
      } catch (error) {
        // Contract refusals are final for this version; anything else (say a locked store) is
        // reported now and retried on the next round.
        outcome = {
          kind: "rejected",
          reason: errorMessage(error),
          final: error instanceof MemoryContractError,
        };
      }
      if (outcome.kind === "rejected") {
        rejected += 1;
        const issue = { key: rec.key, originNodeId: rec.originNodeId, reason: outcome.reason };
        pushIssue(rejections, issue);
        this.logRejection(issue);
      } else if (outcome.kind === "applied") {
        applied += 1;
        if (
          namespace === "companion_state" ||
          namespace === "open_loop" ||
          namespace === "mission_inbox"
        ) {
          continuityDirty = true;
        }
      }
    }

    if (continuityDirty) {
      this.persistContinuityReplicas();
    }

    return { applied, rejected, rejections };
  }

  /**
   * Takes back a forget of another device's record on this device, so its owner's latest version
   * applies again on the next sync. Returns false when that record was not forgotten here.
   */
  unforgetPeerRecord(originNodeId: string, key: string): boolean {
    const state = peerCopyState(this.env, originNodeId, key);
    // A copy forgotten since its owner last sent a version is still "held"; only the next
    // version would mark it suppressed.
    const forgotten =
      state === "suppressed" || (state === "held" && this.memoryStore.get(key) === undefined);
    if (!forgotten) return false;
    setPeerCopyState(this.env, originNodeId, key, null);
    if (this.store.isOpen && this.store.hasTable("sync_applied")) {
      this.store.run(
        "DELETE FROM sync_applied WHERE namespace = 'memory' AND origin_node_id = ? AND record_key = ?",
        nodeKey(this.env, originNodeId),
        recordKeyOf(this.env, key),
      );
    } else {
      this.appliedVersionsInMemory.delete(`${originNodeId}\u0000${key}`);
    }
    return true;
  }

  /** Adds to `recentRejections`; a record refused again (say each round) keeps one entry. */
  private logRejection(issue: SyncRecordIssue): void {
    const seen = this.recentRejectionsLog.findIndex(
      (r) => r.key === issue.key && r.originNodeId === issue.originNodeId,
    );
    if (seen >= 0) this.recentRejectionsLog.splice(seen, 1);
    this.recentRejectionsLog.push(issue);
    if (this.recentRejectionsLog.length > MAX_REPORTED_ISSUES) this.recentRejectionsLog.shift();
  }

  /** Peer records refused in recent rounds (up to 50), including ones applied by the listener. */
  recentRejections(): readonly SyncRecordIssue[] {
    return this.recentRejectionsLog.map((r) => ({ ...r }));
  }

  /** Reads sealed synced offline phone turns from `sync_meta` (or RAM fallback when store is closed). */
  listSyncedOfflineTurns(limit = 50): OfflinePhoneTurnRecord[] {
    const cap = Math.max(1, Math.min(MAX_STORED_OFFLINE_TURNS, Math.trunc(limit)));
    const all = readOfflineTurnsLedger(this.env);
    return all.slice(-cap).reverse();
  }

  /**
   * Idempotently ingests offline conversation turns generated by a paired phone's on-device
   * small model while the PC was unreachable. Screens every turn and extracted memory for
   * secret leakage, exclusion policy, and memory poisoning, deduplicates by `(deviceId, turn.id)`
   * across restarts, and persists transcripts + episodes + `peer_synced` memories.
   */
  async ingestOfflinePhoneTurns(input: {
    deviceId: string;
    deviceName?: string;
    turns: readonly OfflinePhoneTurnInput[];
  }): Promise<OfflineTurnSyncResult> {
    return ingestOfflinePhoneTurnsImpl(this.env, input);
  }
}
