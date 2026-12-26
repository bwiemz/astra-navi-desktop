import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ConversationArchive } from "../../core/archive.ts";
import type { Brain } from "../../core/brain.ts";
import type { CompanionStateStore } from "../../core/companionState.ts";
import type { Config, ConfigStore } from "../../core/config.ts";
import type { Dreaming3CompartmentManager } from "../../core/dreaming3Compartments.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import type { LocalEngine } from "../../core/engine.ts";
import type { EpisodicGraph } from "../../core/episodic.ts";
import {
  ErasureReceiptStore,
  executeCryptographicErasure,
  previewCryptographicErasure,
  type CausalGroundErasureSurface,
  type ErasureCascadeExecutionResult,
  type ErasureCascadePreviewResult,
  type ErasureCascadeReceipt,
  type FastWeightShadowErasureSurface,
  type RoomDigitalTwinErasureSurface,
  type SpatialObjectMemoryErasureSurface,
} from "../../core/erasureCascade.ts";
import { erasedHolding } from "../../core/erasureLiveSurfaces.ts";
import type { GameWatch } from "../../core/gameWatch.ts";
import type { HostRamKvTierManager } from "../../core/hostRamKvTiering.ts";
import type { InterruptionTelemetryStore } from "../../core/interruptionTelemetry.ts";
import type { Learner } from "../../core/learner.ts";
import type { ImportedSkillEntry, ImportedSkillRecord } from "../../core/importedSkillRecord.ts";
import type { ListenersRuntimeStatus } from "../../core/localApiServer.ts";
import type { MemoryStore } from "../../core/memory.ts";
import { compileErasureTokenMatcher } from "../../core/memory/policy.ts";
import type {
  ConnectorKind,
  ConnectorOptInState,
  ConnectorPurgeResult,
  MemoryConnectorManager,
  ScreenTimelineConnector,
} from "../../core/memoryConnectors/index.ts";
import type {
  DreamingReport,
  DreamingWindowState,
  MemoryDreamer,
} from "../../core/memoryDreamer.ts";
import { MEMORY_OS_SEALED_FILE, MemoryOsStore } from "../../core/memoryOs.ts";
import type { OpenLoopTracker } from "../../core/openLoops.ts";
import type { WordPlacesSurface } from "../../core/erasurePlaces.ts";
import type { MigrationImportReport, MigrationSourceKind } from "../../core/migrationImport.ts";
import {
  buildMissionLeaseRpcHandlers,
  createMissionExecutorLeaseManager,
  MISSION_LEASE_FILENAME,
  type MissionExecutorLeaseManager,
  type MissionExecutorLeaseManagerOptions,
} from "../../core/missionLease.ts";
import {
  parseSyncEndpointTarget,
  PeerStateSyncEngine,
  syncWithLanPeer,
} from "../../core/peerSync.ts";
import {
  buildUniversalClipboardRpcHandlers,
  createUniversalClipboardBridge,
  type UniversalClipboardBridge,
  type UniversalClipboardBridgeOptions,
} from "../../core/universalClipboard.ts";
import type { LessonsStore } from "../../core/lessons.ts";
import type { ProjectKnowledgeGraphStore } from "../../core/projectKnowledgeGraph.ts";
import type { ProjectLoraAdapterManager } from "../../core/projectLoraAdapters.ts";
import type { PlatformAdapter } from "../../core/platform/adapter.ts";
import type { Recall } from "../../core/recall.ts";
import type { SkillIndexEntry, SkillMdLoader } from "../../core/skillMdLoader.ts";
import type { HerStore } from "../../core/store.ts";
import {
  ensureKeyBoundSyncNodeId,
  loadOrCreateUserSyncIdentity,
  MemorySyncBridge,
} from "../../core/sync/memorySyncBridge.ts";
import {
  SyncPairing,
  syncKeyFingerprint,
  type SyncPairingStateSnapshot,
} from "../../core/sync/syncPairing.ts";
import type { DaemonIpcServer, DaemonRpcHandler } from "../ipcServer.ts";
import { createMemoryDreamingMigrationController } from "./memoryDreamingMigration.ts";
import { buildSyncConnectorsRpcHandlers } from "./syncConnectorsRpc.ts";

export interface SyncStatusSnapshot {
  initialized: boolean;
  nodeId: string | null;
  fingerprint: string | null;
  pairedPeers: number;
  peers: Array<{
    nodeId: string;
    label: string;
    endpoint: string;
    fingerprint: string;
    pairedAt: string;
    lastSyncedAt: string | null;
  }>;
  recordCount: number;
  lastSyncAt: string | null;
  listenerEnabled: boolean;
  listenerRunning: boolean;
  listenerUrl: string | null;
  listenerHost: string;
  listenerPort: number;
  listenerLanOptIn: boolean;
  listenerError: string | null;
  activeCode: SyncPairingStateSnapshot["activeCode"];
  pendingIncoming: SyncPairingStateSnapshot["pendingIncoming"];
  pendingOutgoing: SyncPairingStateSnapshot["pendingOutgoing"];
  identity: ReturnType<MemorySyncBridge["getIdentity"]> | null;
  recentRejections: ReturnType<MemorySyncBridge["recentRejections"]>;
}

export interface DreamingStatusSnapshot {
  enabled: boolean;
  localOnly: true;
  running: boolean;
  lastCheckedAt: string | null;
  lastReport: DreamingReport | null;
  lastWindow: DreamingWindowState | null;
}

export interface SyncConnectorsHandlerDeps {
  config: ConfigStore;
  dataPath: string;
  getWorkspaceDir: () => string;
  getStore: () => HerStore | null;
  getMemoryStore: () => MemoryStore | null;
  getEncryptedStore: () => EncryptedStore | null;
  getEpisodicGraph: () => EpisodicGraph | null;
  getCompanionState?: () => CompanionStateStore | null;
  wordPlaces?: WordPlacesSurface;
  getIpcServer?: () => DaemonIpcServer | null;
  getLearner?: () => Learner | null;
  getBrain: () => Brain | null;
  getArchive?: () => ConversationArchive | null;
  getEngine: () => LocalEngine | null;
  getRecall: () => Recall | null;
  getGameWatch: () => GameWatch | null;
  getPlatformAdapter: () => PlatformAdapter | null;
  getConnectorManager: () => MemoryConnectorManager | null;
  getScreenTimeline: () => ScreenTimelineConnector | null;
  getMemoryDreamer: () => MemoryDreamer | null;
  getOpenLoops?: () => OpenLoopTracker | null;
  getInterruptionTelemetry?: () => InterruptionTelemetryStore | null;
  getHostRamKvTier?: () => HostRamKvTierManager | null;
  getDreaming3Compartments?: () => Dreaming3CompartmentManager | null;
  getProjectKnowledgeGraph?: () => ProjectKnowledgeGraphStore | null;
  getProjectLoraAdapters?: () => ProjectLoraAdapterManager | null;
  getSpatialObjectMemory?: () => SpatialObjectMemoryErasureSurface | null;
  getCausalGround?: () => CausalGroundErasureSurface | null;
  getFastWeightShadow?: () => FastWeightShadowErasureSurface | null;
  getRoomDigitalTwin?: () => RoomDigitalTwinErasureSurface | null;
  getLessons?: () => LessonsStore | null;
  getSkillLoader: () => SkillMdLoader | null;
  getImportedSkillRecord: () => ImportedSkillRecord | null;
  getListenersStatus: () => ListenersRuntimeStatus;
  getStopSignal: () => AbortSignal;
  getLastTurnEndedAtMs: () => number;
  syncDreamingTimer: () => void;
  /** Optional lazy getter for the Ed25519 fenced mission lease manager (wired by integrator). */
  getMissionLeaseManager?: () => MissionExecutorLeaseManager | null;
  /** Optional lazy getter for the opt-in RAM-only Universal Clipboard bridge (wired by integrator). */
  getUniversalClipboard?: () => UniversalClipboardBridge | null;
  /** Optional live hands-off predicate wired into `MissionExecutorLeaseManager` execution guards. */
  isHandsOff?: () => boolean;
  /** Optional live vault-locked predicate wired into `MissionExecutorLeaseManager` execution guards. */
  isVaultLocked?: () => boolean;
  dreamingProbe?: () => Promise<Partial<DreamingWindowState>>;
  onError?: (source: string, error: unknown) => void;
}

export interface SyncConnectorsController {
  getSyncEngine(): PeerStateSyncEngine | null;
  getSyncBridge(): MemorySyncBridge | null;
  getMissionLeaseManager(): MissionExecutorLeaseManager | null;
  getActiveMissionLeaseManager(): MissionExecutorLeaseManager | null;
  getUniversalClipboard(): UniversalClipboardBridge | null;
  getMemoryOs(): MemoryOsStore;
  getMemoryOsIfUnlocked(): MemoryOsStore | null;
  getErasureReceiptStore(): ErasureReceiptStore;
  getErasureReceiptStoreIfUnlocked(): ErasureReceiptStore | null;
  bindMemoryStore(memoryStore: MemoryStore): Promise<void>;
  flushPendingMemoryOsSync(): Promise<void>;
  executeErasureCascade(input: {
    targetIds?: readonly string[];
    compartmentId?: string;
    sessionId?: string;
    cassetteId?: string;
    matchTokens?: readonly string[];
    vcrDir?: string;
    evalLogPaths?: readonly string[];
    reason: string;
  }): Promise<ErasureCascadeExecutionResult>;
  previewErasureCascade(input: {
    targetIds?: readonly string[];
    compartmentId?: string;
    projectId?: string;
    matchTokens?: readonly string[];
    vcrDir?: string;
    evalLogPaths?: readonly string[];
  }): Promise<ErasureCascadePreviewResult>;
  listErasureReceipts(): Promise<ErasureCascadeReceipt[]>;
  ensureSyncSubsystem(): { engine: PeerStateSyncEngine; bridge: MemorySyncBridge };
  onSyncStateChange(listener: () => void): () => void;
  notifySyncStateChange(): void;
  noteSyncPeerMerged(peerNodeId: string): void;
  cancelSyncPairingIfActive(): boolean;
  getSyncPairing(): SyncPairing;
  getSyncStatus(): SyncStatusSnapshot;
  syncWithPairedPeers(): Promise<{
    syncedPeers: number;
    appliedFromPeers: number;
    errors: string[];
    memory?: Awaited<ReturnType<MemorySyncBridge["applyRemoteChanges"]>>;
  }>;
  runSyncNow(): Promise<{
    exported: number;
    skipped: number;
    tombstones: number;
    episodesExported: number;
    episodeTombstones: number;
    syncedPeers: number;
    appliedFromPeers: number;
    memoryApplied: number;
    memoryRejected: number;
    errors: string[];
  }>;
  revokeSyncPeer(peerId: string): Promise<{
    ok: boolean;
    peerId: string;
    revokedInEngine: boolean;
    removedFromConfig: boolean;
  }>;
  resetSyncHandles(): void;
  purgeConnectorData(
    target: { kind: unknown } | { item: unknown } | { setAside: true },
  ): Promise<ConnectorPurgeResult>;
  connectorStatesFromConfig(
    cfg: Config,
  ): Partial<Record<ConnectorKind, Partial<ConnectorOptInState>>>;
  persistConnectorStatesToConfig(states: Record<ConnectorKind, ConnectorOptInState>): Promise<void>;
  syncConnectorsFromConfig(): Promise<void>;
  isDreamingEnabled(): boolean;
  getDreamingStatus(): DreamingStatusSnapshot;
  setDreamingEnabled(enabled: boolean): Promise<DreamingStatusSnapshot>;
  runDreamingNow(): Promise<DreamingReport>;
  listSkills(): Promise<SkillIndexEntry[]>;
  previewMigration(opts: {
    from: MigrationSourceKind;
    sourceDir?: string;
  }): Promise<MigrationImportReport>;
  recordImportedSkills(skills: readonly ImportedSkillEntry[]): Promise<void>;
  disownImportedSkill(folder: string): Promise<number>;
  applyMigration(opts: {
    from: MigrationSourceKind;
    sourceDir?: string;
    applySoul?: boolean;
    applyMemories?: boolean;
    applyMcpServers?: boolean;
  }): Promise<
    MigrationImportReport & {
      appliedSoul: false;
      soulHeldForReview: boolean;
      appliedMemories: number;
      appliedMcpServers: number;
    }
  >;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

export function createSyncConnectorsHandlers(
  deps: SyncConnectorsHandlerDeps,
): SyncConnectorsController {
  let syncEngine: PeerStateSyncEngine | null = null;
  let syncBridge: MemorySyncBridge | null = null;
  let memoryOsStore: MemoryOsStore | null = null;
  let boundMemoryOsEnc: EncryptedStore | null = null;
  let erasureReceiptStore: ErasureReceiptStore | null = null;
  let boundErasureEnc: EncryptedStore | null = null;
  let boundMemoryStore: MemoryStore | null = null;
  let unbindMemoryStoreHook: (() => void) | null = null;
  let memoryOsSyncChain: Promise<void> = Promise.resolve();
  let syncIdentityKeys: {
    nodeId: string;
    ed25519PrivateKeyPem: string;
    ed25519PublicKeyPem: string;
  } | null = null;
  let syncPairing: SyncPairing | null = null;
  let multiPcMesh: ReturnType<typeof createMultiPcMeshSubsystems> | null = null;
  let syncLastSyncedAt: string | null = null;
  let localRevokeInProgress = false;
  const syncPeerLastSyncedAt = new Map<string, string>();
  const syncStateListeners = new Set<() => void>();
  const dreamingMigration = createMemoryDreamingMigrationController(deps);

  function onSyncStateChange(listener: () => void): () => void {
    syncStateListeners.add(listener);
    return () => {
      syncStateListeners.delete(listener);
    };
  }

  function notifySyncStateChange(): void {
    for (const listener of [...syncStateListeners]) {
      try {
        listener();
      } catch {
        // Never break sync paths on UI notification errors.
      }
    }
  }

  function noteSyncPeerMerged(peerNodeId: string): void {
    const clean = peerNodeId.trim();
    const nowIso = new Date().toISOString();
    if (clean) syncPeerLastSyncedAt.set(clean, nowIso);
    syncLastSyncedAt = nowIso;
    notifySyncStateChange();
  }

  function ensureSyncSubsystem(): { engine: PeerStateSyncEngine; bridge: MemorySyncBridge } {
    const store = deps.getStore();
    const memoryStore = deps.getMemoryStore();
    if (!store || !memoryStore) {
      throw new Error("Sync subsystem cannot initialize before core stores.");
    }
    if (!syncEngine || !syncBridge) {
      const enc = deps.getEncryptedStore() ?? store.getEncryptedStore() ?? undefined;
      const identity = ensureKeyBoundSyncNodeId(
        loadOrCreateUserSyncIdentity(undefined, deps.dataPath, enc),
        deps.dataPath,
        enc,
      );
      const { nodeId } = identity;
      syncIdentityKeys = {
        nodeId: identity.nodeId,
        ed25519PrivateKeyPem: identity.ed25519PrivateKeyPem,
        ed25519PublicKeyPem: identity.ed25519PublicKeyPem,
      };
      const aliases = identity.nodeIdAliases ?? {};
      const lanPeers = deps.config.value.wave2.lanPeers;
      if (lanPeers.some((p) => aliases[p.id])) {
        void deps.config
          .update({
            wave2: {
              ...deps.config.value.wave2,
              lanPeers: lanPeers.map((p) => ({ ...p, id: aliases[p.id] ?? p.id })),
            },
          })
          .catch((error: unknown) => {
            deps.onError?.("sync", error);
          });
      }
      syncEngine = new PeerStateSyncEngine({
        nodeId,
        privateKeyPem: identity.ed25519PrivateKeyPem,
        publicKeyPem: identity.ed25519PublicKeyPem,
        pairedPeerKeys: (peerId) => {
          const listed = deps.config.value.wave2.lanPeers.find(
            (p) => (aliases[p.id] ?? p.id) === peerId,
          );
          const keys = syncBridge?.pairedPeerKeys(peerId) ?? null;
          if (!listed || !keys) return null;
          return listed.publicKeyPem.trim() === keys.ed25519PublicKeyPem.trim() ? keys : null;
        },
        onPeerRevoked: (record) => {
          if (localRevokeInProgress) return;
          syncBridge?.handleRemoteRevocation(record);
          syncPeerLastSyncedAt.delete(record.revokedNodeId);
          const currentPeers = deps.config.value.wave2.lanPeers;
          const remaining = currentPeers.filter((p) => p.id !== record.revokedNodeId);
          if (remaining.length !== currentPeers.length) {
            void deps.config
              .update({
                wave2: { ...deps.config.value.wave2, lanPeers: remaining },
              })
              .catch((error: unknown) => {
                deps.onError?.("sync", error);
              });
          }
          notifySyncStateChange();
        },
      });
      syncBridge = new MemorySyncBridge({
        dataDir: deps.dataPath,
        store,
        memoryStore,
        episodicGraph: deps.getEpisodicGraph() ?? undefined,
        syncEngine,
        exclusionPolicy: memoryStore.getExclusionPolicy() ?? undefined,
        encryptedStore: enc,
      });
    } else {
      for (const peer of deps.config.value.wave2.lanPeers) {
        if (!syncEngine.isPeerRevoked(peer.id)) {
          syncEngine.trustPeer(peer.id, peer.publicKeyPem);
        }
      }
    }
    return { engine: syncEngine, bridge: syncBridge };
  }

  function ensureMultiPcMesh(): ReturnType<typeof createMultiPcMeshSubsystems> | null {
    if (multiPcMesh) return multiPcMesh;
    try {
      ensureSyncSubsystem();
      if (!syncIdentityKeys) return null;
      const enc = deps.getEncryptedStore() ?? deps.getStore()?.getEncryptedStore() ?? null;
      multiPcMesh = createMultiPcMeshSubsystems({
        lease: {
          nodeId: syncIdentityKeys.nodeId,
          privateKeyPem: syncIdentityKeys.ed25519PrivateKeyPem,
          publicKeyPem: syncIdentityKeys.ed25519PublicKeyPem,
          encryptedStore: enc,
          isHandsOff: () => deps.isHandsOff?.() === true || deps.config.value.handsOff === true,
          isVaultLocked: () => deps.isVaultLocked?.() === true,
          peerPublicKeys: (peerId) =>
            deps.config.value.wave2.lanPeers.find((p) => p.id === peerId)?.publicKeyPem ?? null,
        },
      });
      void multiPcMesh.missionLease.ensureLoaded().catch(() => undefined);
      return multiPcMesh;
    } catch {
      return null;
    }
  }

  function resolveMissionLeaseManager(): MissionExecutorLeaseManager | null {
    return deps.getMissionLeaseManager?.() ?? ensureMultiPcMesh()?.missionLease ?? null;
  }

  function resolveActiveMissionLeaseManager(): MissionExecutorLeaseManager | null {
    if (deps.getMissionLeaseManager) return deps.getMissionLeaseManager();
    if (
      multiPcMesh !== null ||
      syncEngine !== null ||
      existsSync(join(deps.dataPath, MISSION_LEASE_FILENAME)) ||
      existsSync(join(deps.dataPath, "sync-identity.enc"))
    ) {
      return ensureMultiPcMesh()?.missionLease ?? null;
    }
    return null;
  }

  function resolveUniversalClipboard(): UniversalClipboardBridge | null {
    return deps.getUniversalClipboard?.() ?? ensureMultiPcMesh()?.universalClipboard ?? null;
  }

  function syncCompanionStateWithBridge(bridge: MemorySyncBridge): void {
    const companionState = deps.getCompanionState?.();
    if (!companionState) return;
    const exclusionPolicy = deps.getMemoryStore()?.getExclusionPolicy() ?? null;
    const payload = companionState.toSyncablePayload({ exclusionPolicy });
    bridge.publishCompanionState({
      mood: payload.mood,
      energy: payload.energy,
      trustTier: payload.trustTier,
      recentTopic: payload.recentTopic,
      updatedAt: payload.updatedAt,
    });
  }

  async function mergeCompanionStateReplicasFromBridge(bridge: MemorySyncBridge): Promise<void> {
    const companionState = deps.getCompanionState?.();
    if (!companionState) return;
    const exclusionPolicy = deps.getMemoryStore()?.getExclusionPolicy() ?? null;
    for (const replica of bridge.getReplicatedCompanionStates()) {
      await companionState
        .mergeFromPeer(
          { ...replica, version: 1 },
          { exclusionPolicy, peerNodeId: replica.originNodeId },
        )
        .catch(() => undefined);
    }
  }

  function cancelSyncPairingIfActive(): boolean {
    return syncPairing?.cancel() ?? false;
  }

  function getSyncPairing(): SyncPairing {
    syncPairing ??= new SyncPairing({
      ensureSync: () => ensureSyncSubsystem(),
      config: deps.config,
      listenerUrl: () => deps.getListenersStatus().sync?.baseUrl ?? null,
      onStateChange: () => notifySyncStateChange(),
    });
    return syncPairing;
  }

  function getSyncStatus(): SyncStatusSnapshot {
    const ls = deps.getListenersStatus().sync;
    const sc = deps.config.value.listeners.sync;
    const identity = syncBridge?.getIdentity() ?? null;
    const trustedListed = deps.config.value.wave2.lanPeers.filter(
      (peer) => syncEngine?.isPeerTrusted(peer.id) === true,
    );
    const peers = trustedListed.map((peer) => ({
      nodeId: peer.id,
      label: peer.label,
      endpoint: peer.endpoint,
      fingerprint: syncKeyFingerprint(peer.publicKeyPem),
      pairedAt: peer.pairedAt,
      lastSyncedAt: syncPeerLastSyncedAt.get(peer.id) ?? null,
    }));
    const pairingState: SyncPairingStateSnapshot = syncPairing?.getState() ?? {
      activeCode: null,
      pendingIncoming: null,
      pendingOutgoing: null,
    };
    return {
      initialized: Boolean(syncEngine && syncBridge),
      nodeId: syncEngine?.nodeId ?? null,
      fingerprint: identity ? syncKeyFingerprint(identity.ed25519PublicKeyPem) : null,
      pairedPeers: peers.length,
      peers,
      recordCount: syncEngine?.allRecords(false).length ?? 0,
      lastSyncAt: syncLastSyncedAt,
      listenerEnabled: ls?.enabled ?? sc.enabled,
      listenerRunning: ls?.running ?? false,
      listenerUrl: ls?.baseUrl ?? null,
      listenerHost: ls?.host ?? sc.host,
      listenerPort: ls?.port ?? sc.port,
      listenerLanOptIn: ls?.lanOptIn ?? sc.lanOptIn,
      listenerError: ls?.error ?? null,
      activeCode: pairingState.activeCode,
      pendingIncoming: pairingState.pendingIncoming,
      pendingOutgoing: pairingState.pendingOutgoing,
      identity,
      recentRejections: syncBridge?.recentRejections() ?? [],
    };
  }

  async function syncWithPairedPeers(): Promise<{
    syncedPeers: number;
    appliedFromPeers: number;
    errors: string[];
    memory?: Awaited<ReturnType<MemorySyncBridge["applyRemoteChanges"]>>;
  }> {
    const peers = deps.config.value.wave2.lanPeers;
    if (peers.length === 0) {
      return { syncedPeers: 0, appliedFromPeers: 0, errors: [] };
    }
    const { engine, bridge } = ensureSyncSubsystem();
    syncCompanionStateWithBridge(bridge);
    await bridge.pushLocalChanges();
    let syncedPeers = 0;
    let appliedFromPeers = 0;
    const errors: string[] = [];
    for (const peer of peers) {
      if (!peer.endpoint.trim()) continue;
      if (engine.isPeerRevoked(peer.id)) continue;
      try {
        const target = parseSyncEndpointTarget(peer.endpoint);
        if (!target.ok) {
          errors.push(`${peer.id}: ${target.reason}`);
          continue;
        }
        const res = await syncWithLanPeer({
          engine,
          protocol: target.protocol,
          host: target.host,
          port: target.port,
          ...(target.tlsCertSha256 ? { tlsCertSha256: target.tlsCertSha256 } : {}),
          peerNodeId: peer.id,
          timeoutMs: 4000,
        });
        if (res.ok) {
          syncedPeers += 1;
          appliedFromPeers += res.appliedFromPeer;
          noteSyncPeerMerged(peer.id);
        } else {
          errors.push(`${peer.id}: ${res.reason ?? "refused"}`);
        }
      } catch (err) {
        errors.push(`${peer.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const memory = await bridge.applyRemoteChanges();
    await mergeCompanionStateReplicasFromBridge(bridge);
    return { syncedPeers, appliedFromPeers, errors, memory };
  }

  async function runSyncNow(): Promise<{
    exported: number;
    skipped: number;
    tombstones: number;
    episodesExported: number;
    episodeTombstones: number;
    syncedPeers: number;
    appliedFromPeers: number;
    memoryApplied: number;
    memoryRejected: number;
    errors: string[];
  }> {
    const noPeersResult = {
      exported: 0,
      skipped: 0,
      tombstones: 0,
      episodesExported: 0,
      episodeTombstones: 0,
      syncedPeers: 0,
      appliedFromPeers: 0,
      memoryApplied: 0,
      memoryRejected: 0,
      errors: ["No paired devices to sync with yet."],
    };
    if (deps.config.value.wave2.lanPeers.length === 0) {
      return noPeersResult;
    }
    // Initialize the lazy sync subsystem BEFORE checking trust so syncing works immediately
    // after a daemon restart when paired peers exist in config + sealed sync-identity.enc.
    const { engine, bridge } = ensureSyncSubsystem();
    const trustedPeers = deps.config.value.wave2.lanPeers.filter((peer) =>
      engine.isPeerTrusted(peer.id),
    );
    if (trustedPeers.length === 0) {
      return noPeersResult;
    }
    const pushed = await bridge.pushLocalChanges();
    const peerRes = await syncWithPairedPeers();
    const pulled = await bridge.applyRemoteChanges();
    notifySyncStateChange();
    return {
      exported: pushed.exported,
      skipped: pushed.skipped,
      tombstones: pushed.tombstones,
      episodesExported: pushed.episodesExported,
      episodeTombstones: pushed.episodeTombstones,
      syncedPeers: peerRes.syncedPeers,
      appliedFromPeers: peerRes.appliedFromPeers,
      memoryApplied: (peerRes.memory?.applied ?? 0) + pulled.applied,
      memoryRejected: (peerRes.memory?.rejected ?? 0) + pulled.rejected,
      errors: peerRes.errors,
    };
  }

  async function revokeSyncPeer(peerId: string): Promise<{
    ok: boolean;
    peerId: string;
    revokedInEngine: boolean;
    removedFromConfig: boolean;
  }> {
    const clean = peerId.trim();
    if (!clean) throw new Error('sync.revokePeer requires "peerId".');
    localRevokeInProgress = true;
    let revokedInEngine: boolean;
    try {
      revokedInEngine = syncBridge
        ? syncBridge.revokeDevice(clean)
        : (syncEngine?.revokePeer(clean) ?? false);
    } finally {
      localRevokeInProgress = false;
    }
    const remaining = deps.config.value.wave2.lanPeers.filter((p) => p.id !== clean);
    const removedFromConfig = remaining.length !== deps.config.value.wave2.lanPeers.length;
    if (removedFromConfig) {
      await deps.config.update({
        wave2: { ...deps.config.value.wave2, lanPeers: remaining },
      });
    }
    syncPeerLastSyncedAt.delete(clean);
    notifySyncStateChange();
    return {
      ok: revokedInEngine || removedFromConfig,
      peerId: clean,
      revokedInEngine,
      removedFromConfig,
    };
  }

  function resetSyncHandles(): void {
    multiPcMesh?.stop();
    multiPcMesh = null;
    syncIdentityKeys = null;
    syncBridge = null;
    syncEngine = null;
    syncPairing = null;
    unbindMemoryStoreHook?.();
    unbindMemoryStoreHook = null;
    boundMemoryStore = null;
    memoryOsSyncChain = Promise.resolve();
    memoryOsStore = null;
    boundMemoryOsEnc = null;
    erasureReceiptStore = null;
    boundErasureEnc = null;
  }

  async function purgeConnectorData(
    target: { kind: unknown } | { item: unknown } | { setAside: true },
  ): Promise<ConnectorPurgeResult> {
    const connectorManager = deps.getConnectorManager();
    if (!connectorManager) throw new Error("MemoryConnectorManager is not initialized.");
    const result =
      "setAside" in target
        ? connectorManager.purgeSetAside()
        : "kind" in target
          ? await connectorManager.purgeConnector(target.kind)
          : await connectorManager.purgeItem(target.item);
    deps.getRecall()?.drop(result.memoryIds);
    if (result.memoryIds.length > 0) deps.getBrain()?.markInstructionsDirty();
    return result;
  }

  function connectorStatesFromConfig(
    cfg: Config,
  ): Partial<Record<ConnectorKind, Partial<ConnectorOptInState>>> {
    const c = cfg.connectors;
    return {
      files: {
        enabled: c.files.enabled && c.files.scopeConfirmed,
        scopeConfirmed: c.files.scopeConfirmed,
        scopeConfirmedAt: c.files.scopeConfirmedAt,
        sources: [...c.files.sources],
        approvedRoots: [...c.files.approvedRoots],
      },
      email: {
        enabled: c.email.enabled && c.email.scopeConfirmed,
        scopeConfirmed: c.email.scopeConfirmed,
        scopeConfirmedAt: c.email.scopeConfirmedAt,
        sources: [...c.email.sources],
      },
      chat: {
        enabled: c.chat.enabled && c.chat.scopeConfirmed,
        scopeConfirmed: c.chat.scopeConfirmed,
        scopeConfirmedAt: c.chat.scopeConfirmedAt,
        sources: [...c.chat.sources],
      },
      browser: {
        enabled: c.browser.enabled && c.browser.scopeConfirmed,
        scopeConfirmed: c.browser.scopeConfirmed,
        scopeConfirmedAt: c.browser.scopeConfirmedAt,
        sources: [...c.browser.sources],
      },
      calendar: {
        enabled: c.calendar.enabled && c.calendar.scopeConfirmed,
        scopeConfirmed: c.calendar.scopeConfirmed,
        scopeConfirmedAt: c.calendar.scopeConfirmedAt,
        sources: [...c.calendar.sources],
      },
      transcript: {
        enabled: c.transcript.enabled && c.transcript.scopeConfirmed,
        scopeConfirmed: c.transcript.scopeConfirmed,
        scopeConfirmedAt: c.transcript.scopeConfirmedAt,
        sources: [...c.transcript.sources],
      },
      screen_timeline: {
        enabled: c.screenTimeline.enabled && c.screenTimeline.scopeConfirmed,
        scopeConfirmed: c.screenTimeline.scopeConfirmed,
        scopeConfirmedAt: c.screenTimeline.scopeConfirmedAt,
        sources: [...c.screenTimeline.sources],
      },
    };
  }

  async function persistConnectorStatesToConfig(
    states: Record<ConnectorKind, ConnectorOptInState>,
  ): Promise<void> {
    await deps.config.update({
      connectors: {
        files: {
          enabled: states.files.enabled && states.files.scopeConfirmed,
          scopeConfirmed: states.files.scopeConfirmed,
          scopeConfirmedAt: states.files.scopeConfirmedAt,
          sources: [...states.files.sources],
          approvedRoots: [...(states.files.approvedRoots ?? [])],
        },
        email: {
          enabled: states.email.enabled && states.email.scopeConfirmed,
          scopeConfirmed: states.email.scopeConfirmed,
          scopeConfirmedAt: states.email.scopeConfirmedAt,
          sources: [...states.email.sources],
        },
        chat: {
          enabled: states.chat.enabled && states.chat.scopeConfirmed,
          scopeConfirmed: states.chat.scopeConfirmed,
          scopeConfirmedAt: states.chat.scopeConfirmedAt,
          sources: [...states.chat.sources],
        },
        browser: {
          enabled: states.browser.enabled && states.browser.scopeConfirmed,
          scopeConfirmed: states.browser.scopeConfirmed,
          scopeConfirmedAt: states.browser.scopeConfirmedAt,
          sources: [...states.browser.sources],
        },
        calendar: {
          enabled: states.calendar.enabled && states.calendar.scopeConfirmed,
          scopeConfirmed: states.calendar.scopeConfirmed,
          scopeConfirmedAt: states.calendar.scopeConfirmedAt,
          sources: [...states.calendar.sources],
        },
        transcript: {
          enabled: states.transcript.enabled && states.transcript.scopeConfirmed,
          scopeConfirmed: states.transcript.scopeConfirmed,
          scopeConfirmedAt: states.transcript.scopeConfirmedAt,
          sources: [...states.transcript.sources],
        },
        screenTimeline: {
          enabled: states.screen_timeline.enabled && states.screen_timeline.scopeConfirmed,
          scopeConfirmed: states.screen_timeline.scopeConfirmed,
          scopeConfirmedAt: states.screen_timeline.scopeConfirmedAt,
          sources: [...states.screen_timeline.sources],
        },
      },
    });
  }

  async function syncConnectorsFromConfig(): Promise<void> {
    const connectorManager = deps.getConnectorManager();
    if (!connectorManager) return;
    connectorManager.syncStates(connectorStatesFromConfig(deps.config.value));
    const screenTimeline = deps.getScreenTimeline();
    if (screenTimeline) {
      if (connectorManager.isConnectorEnabled("screen_timeline")) {
        screenTimeline.setOptInEnabled(true);
        await screenTimeline.start();
      } else {
        await screenTimeline.stop();
        screenTimeline.setOptInEnabled(false);
      }
    }
  }

  const {
    isDreamingEnabled,
    getDreamingStatus,
    setDreamingEnabled,
    runDreamingNow,
    listSkills,
    previewMigration,
    recordImportedSkills,
    disownImportedSkill,
    applyMigration,
  } = dreamingMigration;

  function scheduleMemoryOsSync(store: MemoryStore): Promise<void> {
    const enc = deps.getEncryptedStore();
    if (!enc) return Promise.resolve();
    const task = memoryOsSyncChain
      .catch(() => undefined)
      .then(async () => {
        if (deps.getEncryptedStore() !== enc) return;
        if (deps.getMemoryStore() !== store) return;
        await getMemoryOs().syncFromMemoryStore(store);
      });
    memoryOsSyncChain = task.catch(() => undefined);
    return task;
  }

  async function bindMemoryStore(memoryStore: MemoryStore): Promise<void> {
    if (boundMemoryStore === memoryStore && unbindMemoryStoreHook !== null) return;
    unbindMemoryStoreHook?.();
    unbindMemoryStoreHook = null;
    boundMemoryStore = memoryStore;
    unbindMemoryStoreHook = memoryStore.onAfterPersist(async () => {
      await scheduleMemoryOsSync(memoryStore);
    });
    const enc = deps.getEncryptedStore();
    if (!enc) return;
    // Catch-up sync & sealed hydration on startup/unlock ONLY when persisted records or
    // memory-os.enc already exist (virgin cold-boot writes zero files, preserving CLM-60). With no
    // note left the file is looked through as well: she may have closed before it lost the last.
    if (
      memoryStore.allHistory().length > 0 ||
      existsSync(join(enc.dataDir, MEMORY_OS_SEALED_FILE))
    ) {
      await scheduleMemoryOsSync(memoryStore);
    }
  }

  async function flushPendingMemoryOsSync(): Promise<void> {
    const mem = deps.getMemoryStore();
    if (mem) await mem.waitForWrites().catch(() => undefined);
    await memoryOsSyncChain.catch(() => undefined);
    if (mem && deps.getEncryptedStore() && boundMemoryStore !== mem) {
      await bindMemoryStore(mem);
    }
  }

  function getMemoryOs(): MemoryOsStore {
    const enc = deps.getEncryptedStore();
    if (!enc) {
      throw new Error(
        "EncryptedStore is unavailable (vault locked): refusing unencrypted memory-os.json inside dataDir.",
      );
    }
    if (!memoryOsStore || boundMemoryOsEnc !== enc) {
      memoryOsStore = new MemoryOsStore({
        encryptedStore: enc,
        beforeRead: () => flushPendingMemoryOsSync(),
      });
      boundMemoryOsEnc = enc;
    }
    return memoryOsStore;
  }

  function getMemoryOsIfUnlocked(): MemoryOsStore | null {
    return deps.getEncryptedStore() ? getMemoryOs() : null;
  }

  function getErasureReceiptStore(): ErasureReceiptStore {
    const enc = deps.getEncryptedStore();
    if (!enc) {
      throw new Error(
        "EncryptedStore is unavailable (vault locked): refusing unencrypted erasure-receipts.json inside dataDir.",
      );
    }
    if (!erasureReceiptStore || boundErasureEnc !== enc) {
      erasureReceiptStore = new ErasureReceiptStore({ encryptedStore: enc });
      boundErasureEnc = enc;
    }
    return erasureReceiptStore;
  }

  function getErasureReceiptStoreIfUnlocked(): ErasureReceiptStore | null {
    return deps.getEncryptedStore() ? getErasureReceiptStore() : null;
  }

  async function executeErasureCascade(input: {
    targetIds?: readonly string[];
    compartmentId?: string;
    projectId?: string;
    sessionId?: string;
    cassetteId?: string;
    matchTokens?: readonly string[];
    vcrDir?: string;
    evalLogPaths?: readonly string[];
    reason: string;
  }): Promise<ErasureCascadeExecutionResult> {
    // A tidying of her memory under way has read what this takes out, and would write it again.
    const erase = (): Promise<ErasureCascadeExecutionResult> => {
      const dreamer = deps.getMemoryDreamer();
      return dreamer ? dreamer.whileStill(() => eraseNow(input)) : eraseNow(input);
    };
    // By id alone there are no words to look for in what she is saying or keeping just now.
    const matcher = compileErasureTokenMatcher(input.matchTokens);
    if (matcher.tokens.length === 0) return erase();
    // A reply being written, an exchange still being kept or a write-up under way would put the
    // words back into a store this had already erased them from. A message sent meanwhile waits.
    // What works on by itself is stopped first, as holding her ends its turn, and it would report.
    const erased = erasedHolding(matcher.tokens);
    if (erased) deps.wordPlaces?.stopWork(erased);
    const brain = deps.getBrain();
    try {
      await brain?.hold();
      deps.getArchive?.()?.eraseWaiting(matcher);
      await deps.getLearner?.()?.settle();
      return await erase();
    } finally {
      brain?.release();
    }
  }

  function eraseNow(
    input: Parameters<typeof executeErasureCascade>[0],
  ): Promise<ErasureCascadeExecutionResult> {
    return executeCryptographicErasure({
      targetIds: input.targetIds,
      ...(input.compartmentId ? { compartmentId: input.compartmentId } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.cassetteId ? { cassetteId: input.cassetteId } : {}),
      matchTokens: input.matchTokens,
      reason: input.reason,
      requestedBy: "owner",
      surfaces: {
        memoryStore: deps.getMemoryStore(),
        herStore: deps.getStore(),
        memoryOs: getMemoryOs(),
        ...(input.vcrDir ? { vcrDir: input.vcrDir } : {}),
        interruptionTelemetry: deps.getInterruptionTelemetry?.() ?? null,
        shadowIfcTracker: deps.getBrain()?.getShadowIfcTracker() ?? null,
        hostRamKvTier: deps.getHostRamKvTier?.() ?? null,
        evalLogPaths: input.evalLogPaths,
        peerSync: syncEngine,
        dataDir: deps.dataPath,
        receiptStore: getErasureReceiptStore(),
        dreaming3Compartments: deps.getDreaming3Compartments?.() ?? null,
        projectKnowledgeGraph: deps.getProjectKnowledgeGraph?.() ?? null,
        projectLoraAdapters: deps.getProjectLoraAdapters?.() ?? null,
        lessonsStore: deps.getLessons?.() ?? null,
        visualEpisodic: deps.getScreenTimeline() ?? null,
        spatialObjectMemory: deps.getSpatialObjectMemory?.() ?? null,
        causalGround: deps.getCausalGround?.() ?? null,
        fastWeightShadow: deps.getFastWeightShadow?.() ?? null,
        roomDigitalTwin: deps.getRoomDigitalTwin?.() ?? null,
        brain: deps.getBrain?.() ?? null,
        learner: deps.getLearner?.() ?? null,
        companionState: deps.getCompanionState?.() ?? null,
        wordPlaces: deps.wordPlaces ?? null,
        encryptedStore: deps.getEncryptedStore?.() ?? null,
      },
    });
  }

  async function previewErasureCascade(input: {
    targetIds?: readonly string[];
    compartmentId?: string;
    projectId?: string;
    matchTokens?: readonly string[];
    vcrDir?: string;
    evalLogPaths?: readonly string[];
  }): Promise<ErasureCascadePreviewResult> {
    return previewCryptographicErasure({
      targetIds: input.targetIds,
      ...(input.compartmentId ? { compartmentId: input.compartmentId } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
      matchTokens: input.matchTokens,
      surfaces: {
        memoryStore: deps.getMemoryStore(),
        herStore: deps.getStore(),
        memoryOs: getMemoryOs(),
        ...(input.vcrDir ? { vcrDir: input.vcrDir } : {}),
        evalLogPaths: input.evalLogPaths,
        projectKnowledgeGraph: deps.getProjectKnowledgeGraph?.() ?? null,
        brain: deps.getBrain?.() ?? null,
        learner: deps.getLearner?.() ?? null,
        companionState: deps.getCompanionState?.() ?? null,
        wordPlaces: deps.wordPlaces ?? null,
        encryptedStore: deps.getEncryptedStore?.() ?? null,
        dataDir: deps.dataPath,
      },
    });
  }

  async function listErasureReceipts(): Promise<ErasureCascadeReceipt[]> {
    return getErasureReceiptStore().listReceipts();
  }

  function buildRpcHandlers(): Record<string, DaemonRpcHandler> {
    return buildSyncConnectorsRpcHandlers({
      deps,
      dreamingMigration,
      getSyncEngine: () => syncEngine,
      getSyncBridge: () => syncBridge,
      getSyncPairingIfCreated: () => syncPairing,
      getSyncPairing,
      ensureSyncSubsystem,
      getSyncStatus,
      syncWithPairedPeers,
      runSyncNow,
      revokeSyncPeer,
      purgeConnectorData,
      getMemoryOs,
      flushPendingMemoryOsSync,
      executeErasureCascade,
      previewErasureCascade,
      listErasureReceipts,
      resolveMissionLeaseManager,
      resolveUniversalClipboard,
    });
  }

  return {
    getSyncEngine: () => syncEngine,
    getSyncBridge: () => syncBridge,
    getMissionLeaseManager: () => resolveMissionLeaseManager(),
    getActiveMissionLeaseManager: () => resolveActiveMissionLeaseManager(),
    getUniversalClipboard: () => resolveUniversalClipboard(),
    getMemoryOs,
    getMemoryOsIfUnlocked,
    getErasureReceiptStore,
    getErasureReceiptStoreIfUnlocked,
    bindMemoryStore,
    flushPendingMemoryOsSync,
    executeErasureCascade,
    previewErasureCascade,
    listErasureReceipts,
    ensureSyncSubsystem,
    onSyncStateChange,
    notifySyncStateChange,
    noteSyncPeerMerged,
    cancelSyncPairingIfActive,
    getSyncPairing,
    getSyncStatus,
    syncWithPairedPeers,
    runSyncNow,
    revokeSyncPeer,
    resetSyncHandles,
    purgeConnectorData,
    connectorStatesFromConfig,
    persistConnectorStatesToConfig,
    syncConnectorsFromConfig,
    isDreamingEnabled,
    getDreamingStatus,
    setDreamingEnabled,
    runDreamingNow,
    listSkills,
    previewMigration,
    recordImportedSkills,
    disownImportedSkill,
    applyMigration,
    buildRpcHandlers,
  };
}

export {
  buildMissionLeaseRpcHandlers,
  buildUniversalClipboardRpcHandlers,
  createMissionExecutorLeaseManager,
  createUniversalClipboardBridge,
  MISSION_LEASE_FILENAME,
};

/**
 * Clean 1-call wiring helper for `runtime.ts` to instantiate the Phase 4 C-3 multi-PC
 * `MissionExecutorLeaseManager` (`mission-lease.enc`) and RAM-only `UniversalClipboardBridge`
 * together and obtain their combined RPC handlers.
 */
export function createMultiPcMeshSubsystems(options: {
  lease: MissionExecutorLeaseManagerOptions;
  clipboard?: UniversalClipboardBridgeOptions;
}): {
  missionLease: MissionExecutorLeaseManager;
  universalClipboard: UniversalClipboardBridge;
  buildRpcHandlers: () => Record<string, DaemonRpcHandler>;
  stop: () => void;
} {
  const missionLease = createMissionExecutorLeaseManager(options.lease);
  const universalClipboard = createUniversalClipboardBridge({
    nodeId: options.lease.nodeId,
    ...options.clipboard,
  });
  return {
    missionLease,
    universalClipboard,
    buildRpcHandlers: () => ({
      ...(buildMissionLeaseRpcHandlers(() => missionLease) as Record<string, DaemonRpcHandler>),
      ...(buildUniversalClipboardRpcHandlers(() => universalClipboard) as Record<
        string,
        DaemonRpcHandler
      >),
    }),
    stop: () => {
      universalClipboard.stop();
    },
  };
}
