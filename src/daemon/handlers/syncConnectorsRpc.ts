import type {
  ErasureCascadeExecutionResult,
  ErasureCascadePreviewResult,
  ErasureCascadeReceipt,
} from "../../core/erasureCascade.ts";
import { parseImportedSkillEntries } from "../../core/importedSkillRecord.ts";
import { requireSingleConnectorKind } from "../../core/memoryConnectors/index.ts";
import type { MemoryOsStore } from "../../core/memoryOs.ts";
import {
  buildMissionLeaseRpcHandlers,
  type MissionExecutorLeaseManager,
} from "../../core/missionLease.ts";
import type {
  EncryptedSyncEnvelope,
  PeerStateSyncEngine,
  SignedRevocationRecord,
} from "../../core/peerSync.ts";
import type { MemorySyncBridge } from "../../core/sync/memorySyncBridge.ts";
import type { SyncPairing } from "../../core/sync/syncPairing.ts";
import {
  buildUniversalClipboardRpcHandlers,
  type UniversalClipboardBridge,
} from "../../core/universalClipboard.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";
import type { MemoryDreamingMigrationController } from "./memoryDreamingMigration.ts";
import type {
  SyncConnectorsController,
  SyncConnectorsHandlerDeps,
  SyncStatusSnapshot,
} from "./syncConnectorsHandlers.ts";

export interface SyncConnectorsRpcContext {
  deps: SyncConnectorsHandlerDeps;
  dreamingMigration: MemoryDreamingMigrationController;
  getSyncEngine: () => PeerStateSyncEngine | null;
  getSyncBridge: () => MemorySyncBridge | null;
  getSyncPairingIfCreated: () => SyncPairing | null;
  getSyncPairing: () => SyncPairing;
  ensureSyncSubsystem: () => { engine: PeerStateSyncEngine; bridge: MemorySyncBridge };
  getSyncStatus: () => SyncStatusSnapshot;
  syncWithPairedPeers: SyncConnectorsController["syncWithPairedPeers"];
  runSyncNow: SyncConnectorsController["runSyncNow"];
  revokeSyncPeer: SyncConnectorsController["revokeSyncPeer"];
  purgeConnectorData: SyncConnectorsController["purgeConnectorData"];
  getMemoryOs: () => MemoryOsStore;
  flushPendingMemoryOsSync: () => Promise<void>;
  executeErasureCascade: (input: {
    targetIds?: readonly string[];
    compartmentId?: string;
    sessionId?: string;
    cassetteId?: string;
    matchTokens?: readonly string[];
    vcrDir?: string;
    evalLogPaths?: readonly string[];
    reason: string;
  }) => Promise<ErasureCascadeExecutionResult>;
  previewErasureCascade: (input: {
    targetIds?: readonly string[];
    compartmentId?: string;
    projectId?: string;
    matchTokens?: readonly string[];
    vcrDir?: string;
    evalLogPaths?: readonly string[];
  }) => Promise<ErasureCascadePreviewResult>;
  listErasureReceipts: () => Promise<ErasureCascadeReceipt[]>;
  resolveMissionLeaseManager: () => MissionExecutorLeaseManager | null;
  resolveUniversalClipboard: () => UniversalClipboardBridge | null;
}

function parseBitemporalQueryParams(params: Record<string, unknown>) {
  return {
    ...(typeof params["entity"] === "string" ? { entity: params["entity"] } : {}),
    ...(typeof params["attribute"] === "string" ? { attribute: params["attribute"] } : {}),
    ...(typeof params["query"] === "string" ? { query: params["query"] } : {}),
    ...(typeof params["asOfValid"] === "string" || typeof params["asOfValid"] === "number"
      ? { asOfValid: params["asOfValid"] }
      : {}),
    ...(typeof params["asOfIngested"] === "string" || typeof params["asOfIngested"] === "number"
      ? { asOfIngested: params["asOfIngested"] }
      : {}),
    ...(typeof params["compartmentId"] === "string"
      ? { compartmentId: params["compartmentId"] }
      : {}),
    ...(params["includeSuperseded"] === true ? { includeSuperseded: true } : {}),
    ...(typeof params["limit"] === "number" ? { limit: params["limit"] } : {}),
  };
}

export function buildSyncConnectorsRpcHandlers(
  ctx: SyncConnectorsRpcContext,
): Record<string, DaemonRpcHandler> {
  const {
    deps,
    dreamingMigration,
    getSyncEngine,
    getSyncBridge,
    getSyncPairingIfCreated,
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
  } = ctx;

  return {
    "connectors.list": () => {
      return deps.getConnectorManager()?.listConnectors() ?? [];
    },
    "connectors.scope": (params) => {
      const cm = deps.getConnectorManager();
      if (!cm) throw new Error("MemoryConnectorManager is not initialized.");
      const kind = requireSingleConnectorKind(params["kind"]);
      return cm.getScopePrompt(kind);
    },
    "connectors.enable": async (params) => {
      const cm = deps.getConnectorManager();
      if (!cm) throw new Error("MemoryConnectorManager is not initialized.");
      const kind = requireSingleConnectorKind(params["kind"]);
      const sources = Array.isArray(params["sources"])
        ? params["sources"].filter((s): s is string => typeof s === "string")
        : undefined;
      const approvedRoots = Array.isArray(params["approvedRoots"])
        ? params["approvedRoots"].filter((s): s is string => typeof s === "string")
        : undefined;
      return cm.enableConnector(kind, {
        scopePromptConfirmed: params["scopePromptConfirmed"],
        sources,
        approvedRoots,
      });
    },
    "connectors.disable": async (params) => {
      const cm = deps.getConnectorManager();
      if (!cm) throw new Error("MemoryConnectorManager is not initialized.");
      const kind = requireSingleConnectorKind(params["kind"]);
      return cm.disableConnector(kind);
    },
    "connectors.ingest": async (params) => {
      const cm = deps.getConnectorManager();
      if (!cm) throw new Error("MemoryConnectorManager is not initialized.");
      const kind = requireSingleConnectorKind(params["kind"]);
      return cm.ingestConnector(kind);
    },
    "connectors.search": (params) => {
      const cm = deps.getConnectorManager();
      if (!cm) throw new Error("MemoryConnectorManager is not initialized.");
      const query = typeof params["query"] === "string" ? params["query"] : "";
      const limit = typeof params["limit"] === "number" ? params["limit"] : 10;
      return {
        results: cm.search(query, limit),
      };
    },
    "connectors.purge": (params) => purgeConnectorData({ kind: params["kind"] }),
    "connectors.purgeItem": (params) => purgeConnectorData({ item: params["id"] }),
    "connectors.setAside.status": () => {
      const cm = deps.getConnectorManager();
      if (!cm) throw new Error("MemoryConnectorManager is not initialized.");
      return { count: cm.setAsideCount() };
    },
    "connectors.setAside.purge": () => purgeConnectorData({ setAside: true }),
    "connectors.screenTimeline.status": () => {
      const screenTimeline = deps.getScreenTimeline();
      return {
        enabled: Boolean(
          deps.getConnectorManager()?.isConnectorEnabled("screen_timeline") &&
            screenTimeline?.enabled,
        ),
        active: Boolean(screenTimeline?.isActive),
        ramEntries: screenTimeline?.entries().length ?? 0,
        ramOnly: true,
      };
    },
    "connectors.screenTimeline.entries": () => {
      const screenTimeline = deps.getScreenTimeline();
      if (
        !deps.getConnectorManager()?.isConnectorEnabled("screen_timeline") ||
        !screenTimeline?.enabled
      ) {
        throw new Error("screen_timeline connector is disabled or lacks scope confirmation.");
      }
      return {
        ramOnly: true,
        entries: screenTimeline.entries(),
      };
    },
    "connectors.screenTimeline.record": async (params) => {
      const screenTimeline = deps.getScreenTimeline();
      if (
        !deps.getConnectorManager()?.isConnectorEnabled("screen_timeline") ||
        !screenTimeline?.enabled
      ) {
        throw new Error("screen_timeline connector is disabled or lacks scope confirmation.");
      }
      const app = typeof params["app"] === "string" ? params["app"] : "";
      const title = typeof params["title"] === "string" ? params["title"] : "";
      const url = typeof params["url"] === "string" ? params["url"] : undefined;
      const path = typeof params["path"] === "string" ? params["path"] : undefined;
      const timestamp =
        typeof params["timestamp"] === "string" ? params["timestamp"] : new Date().toISOString();
      return screenTimeline.recordActivity({ app, title, url, path, timestamp });
    },
    "connectors.screenTimeline.clear": () => {
      deps.getScreenTimeline()?.clear();
      return { ok: true, ramEntries: 0 };
    },
    "dreaming.status": () => dreamingMigration.getDreamingStatus(),
    "dreaming.setEnabled": async (params) => {
      if (typeof params["enabled"] !== "boolean") {
        throw new Error('dreaming.setEnabled requires boolean "enabled".');
      }
      return dreamingMigration.setDreamingEnabled(params["enabled"]);
    },
    "dreaming.run": () => dreamingMigration.runDreamingNow(),
    "dreaming.journal.list": (params) => {
      const dreamer = deps.getMemoryDreamer();
      if (!dreamer) return [];
      const memory = deps.getMemoryStore();
      const exclusion = memory?.getExclusionPolicy();
      const limit =
        typeof params["limit"] === "number" && Number.isFinite(params["limit"])
          ? Math.max(1, Math.min(200, Math.round(params["limit"])))
          : 100;
      const kind = typeof params["kind"] === "string" ? params["kind"] : undefined;
      return dreamer
        .getJournal()
        .list({ limit, ...(kind ? { kind: kind as never } : {}) })
        .map((entry) => {
          const mem = entry.memoryId ? memory?.get(entry.memoryId) : undefined;
          const excluded = mem !== undefined && exclusion?.isMemoryExcluded(mem) === true;
          return {
            ...entry,
            ...(excluded
              ? { summary: "Excluded memory", value: null, liveMemoryText: null }
              : { liveMemoryText: mem?.text ?? null }),
          };
        });
    },
    "dreaming.journal.forget": async (params) => {
      const entryId = typeof params["entryId"] === "string" ? params["entryId"].trim() : "";
      if (!entryId) return { ok: false, tombstoned: false, error: 'Requires non-empty "entryId".' };
      const dreamer = deps.getMemoryDreamer();
      const memory = deps.getMemoryStore();
      if (!dreamer || !memory) {
        return { ok: false, tombstoned: false, error: "Dreaming journal is not initialized." };
      }
      const res = await dreamer.getJournal().forgetEntry(entryId, {
        memory,
        recall: deps.getRecall() ?? undefined,
      });
      if (!res.ok || !res.entry) return res;
      const exclusion = memory.getExclusionPolicy();
      const mem = res.entry.memoryId ? memory.get(res.entry.memoryId) : undefined;
      const excluded = mem !== undefined && exclusion?.isMemoryExcluded(mem) === true;
      return {
        ...res,
        entry: {
          ...res.entry,
          ...(excluded
            ? { summary: "Excluded memory", value: null, liveMemoryText: null }
            : { liveMemoryText: mem?.text ?? null }),
        },
      };
    },
    "dreaming.journal.restore": async (params) => {
      const entryId = typeof params["entryId"] === "string" ? params["entryId"].trim() : "";
      if (!entryId) return { ok: false, error: 'Requires non-empty "entryId".' };
      const dreamer = deps.getMemoryDreamer();
      const memory = deps.getMemoryStore();
      if (!dreamer || !memory) {
        return { ok: false, error: "Dreaming journal is not initialized." };
      }
      const res = await dreamer.getJournal().restoreEntry(entryId, {
        memory,
        openLoops: deps.getOpenLoops?.() ?? null,
        recall: deps.getRecall() ?? undefined,
      });
      if (!res.ok || !res.entry) return res;
      const exclusion = memory.getExclusionPolicy();
      const mem = res.entry.memoryId ? memory.get(res.entry.memoryId) : undefined;
      const excluded = mem !== undefined && exclusion?.isMemoryExcluded(mem) === true;
      return {
        ...res,
        entry: {
          ...res.entry,
          ...(excluded
            ? { summary: "Excluded memory", value: null, liveMemoryText: null }
            : { liveMemoryText: mem?.text ?? null }),
        },
      };
    },
    "skills.list": () => dreamingMigration.listSkills(),
    "skills.recordImported": async (params) => {
      await dreamingMigration.recordImportedSkills(parseImportedSkillEntries(params["skills"]));
      return { recorded: true };
    },
    "migration.preview": (params) => {
      const from = params["from"];
      if (from !== "openclaw" && from !== "hermes") {
        throw new Error('migration.preview requires "from" ("openclaw" | "hermes").');
      }
      const sourceDir =
        typeof params["sourceDir"] === "string" && params["sourceDir"].trim()
          ? params["sourceDir"].trim()
          : undefined;
      return dreamingMigration.previewMigration({ from, ...(sourceDir ? { sourceDir } : {}) });
    },
    "migration.apply": (params) => {
      const from = params["from"];
      if (from !== "openclaw" && from !== "hermes") {
        throw new Error('migration.apply requires "from" ("openclaw" | "hermes").');
      }
      const sourceDir =
        typeof params["sourceDir"] === "string" && params["sourceDir"].trim()
          ? params["sourceDir"].trim()
          : undefined;
      return dreamingMigration.applyMigration({
        from,
        ...(sourceDir ? { sourceDir } : {}),
        applySoul: params["applySoul"] === true,
        applyMemories: params["applyMemories"] === true,
        applyMcpServers: params["applyMcpServers"] === true,
      });
    },
    "sync.status": () => getSyncStatus(),
    "sync.push": async () => {
      const { bridge } = ensureSyncSubsystem();
      return bridge.pushLocalChanges();
    },
    "sync.pull": async () => {
      const { bridge } = ensureSyncSubsystem();
      return bridge.applyRemoteChanges();
    },
    "sync.exportEnvelope": async (params) => {
      const { engine, bridge } = ensureSyncSubsystem();
      const peerId = typeof params["peerId"] === "string" ? params["peerId"].trim() : "";
      if (!peerId) throw new Error('sync.exportEnvelope requires the paired "peerId" it is for.');
      await bridge.pushLocalChanges();
      return {
        nodeId: engine.nodeId,
        envelope: engine.exportEncryptedEnvelope(undefined, { recipientNodeId: peerId }),
      };
    },
    "sync.importEnvelope": async (params) => {
      const envelope = params["envelope"];
      if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)) {
        throw new Error('sync.importEnvelope requires an "envelope" object.');
      }
      const { engine, bridge } = ensureSyncSubsystem();
      const imported = engine.importEncryptedEnvelope(envelope as EncryptedSyncEnvelope);
      const applied = imported.ok
        ? await bridge.applyRemoteChanges()
        : { applied: 0, rejected: 0, rejections: [] };
      return {
        ok: imported.ok,
        reason: imported.reason,
        recordsImported: imported.applied,
        recordsRefused: imported.rejectedRecords,
        applied: applied.applied,
        rejected: applied.rejected,
        rejections: applied.rejections,
      };
    },
    "sync.syncPeers": async () => syncWithPairedPeers(),
    "sync.run": async () => runSyncNow(),
    "sync.pairBegin": async (params) =>
      getSyncPairing().begin({
        requireLocalConfirm: params["requireLocalConfirm"] === true,
      }),
    "sync.pairConfirmIncoming": async (params) => {
      const nodeId = typeof params["nodeId"] === "string" ? params["nodeId"].trim() : undefined;
      return getSyncPairing().confirmIncoming(nodeId || undefined);
    },
    "sync.pairRejectIncoming": (params) => {
      const nodeId = typeof params["nodeId"] === "string" ? params["nodeId"].trim() : undefined;
      return { rejected: getSyncPairingIfCreated()?.rejectIncoming(nodeId || undefined) ?? false };
    },
    "sync.pairJoinStart": async (params) => {
      const endpoint = typeof params["endpoint"] === "string" ? params["endpoint"] : "";
      const code = typeof params["code"] === "string" ? params["code"] : "";
      if (!endpoint || !code) {
        throw new Error('sync.pairJoinStart requires "endpoint" and "code".');
      }
      const label = typeof params["label"] === "string" ? params["label"] : undefined;
      const tlsCertSha256 =
        typeof params["tlsCertSha256"] === "string" ? params["tlsCertSha256"] : undefined;
      return getSyncPairing().startJoin({
        endpoint,
        code,
        ...(label ? { label } : {}),
        ...(tlsCertSha256 ? { tlsCertSha256 } : {}),
      });
    },
    "sync.pairJoinConfirm": async (params) => {
      const ticket = typeof params["ticket"] === "string" ? params["ticket"].trim() : "";
      if (!ticket) throw new Error('sync.pairJoinConfirm requires "ticket".');
      return getSyncPairing().confirmJoin(ticket);
    },
    "sync.pairJoinCancel": (params) => {
      const ticket = typeof params["ticket"] === "string" ? params["ticket"].trim() : undefined;
      return { cancelled: getSyncPairingIfCreated()?.cancelJoin(ticket || undefined) ?? false };
    },
    "sync.pairJoin": async (params) => {
      const endpoint = typeof params["endpoint"] === "string" ? params["endpoint"] : "";
      const code = typeof params["code"] === "string" ? params["code"] : "";
      if (!endpoint || !code) throw new Error('sync.pairJoin requires "endpoint" and "code".');
      const label = typeof params["label"] === "string" ? params["label"] : undefined;
      const tlsCertSha256 =
        typeof params["tlsCertSha256"] === "string" ? params["tlsCertSha256"] : undefined;
      return getSyncPairing().join({
        endpoint,
        code,
        ...(label ? { label } : {}),
        ...(tlsCertSha256 ? { tlsCertSha256 } : {}),
      });
    },
    "sync.pairCancel": () => ({ cancelled: getSyncPairingIfCreated()?.cancel() ?? false }),
    "sync.revokePeer": async (params) => {
      const peerId = typeof params["peerId"] === "string" ? params["peerId"].trim() : "";
      return revokeSyncPeer(peerId);
    },
    "sync.revocations": () => {
      return {
        revocations: getSyncEngine()?.gossipRevocations() ?? [],
      };
    },
    "sync.applyRevocation": (params) => {
      const record = params["record"] as SignedRevocationRecord;
      const { engine } = ensureSyncSubsystem();
      return engine.applyRevocationRecord(record);
    },
    "sync.versionVector": () => {
      return {
        versionVector: getSyncEngine()?.getVersionVector() ?? {},
      };
    },
    "memoryOs.stats": async () => {
      await flushPendingMemoryOsSync();
      return getMemoryOs().getStats();
    },
    "memoryOs.queryBitemporal": async (params) => {
      await flushPendingMemoryOsSync();
      return getMemoryOs().queryBitemporal(parseBitemporalQueryParams(params));
    },
    "memoryOs.queryTimeline": async (params) => {
      await flushPendingMemoryOsSync();
      return getMemoryOs().queryTimeline(parseBitemporalQueryParams(params));
    },
    "memory.erasureCascadePreview": async (params) => {
      const targetIds = Array.isArray(params["targetIds"])
        ? params["targetIds"].filter((x): x is string => typeof x === "string")
        : [];
      const matchTokens = Array.isArray(params["matchTokens"])
        ? params["matchTokens"].filter((x): x is string => typeof x === "string")
        : [];
      return previewErasureCascade({
        targetIds,
        matchTokens,
        ...(typeof params["compartmentId"] === "string"
          ? { compartmentId: params["compartmentId"] }
          : {}),
        ...(typeof params["projectId"] === "string" ? { projectId: params["projectId"] } : {}),
        ...(typeof params["vcrDir"] === "string" ? { vcrDir: params["vcrDir"] } : {}),
      });
    },
    "memory.erasureCascade": async (params) => {
      const reason =
        typeof params["reason"] === "string" && params["reason"].trim().length > 0
          ? params["reason"]
          : "Owner requested cryptographic erasure cascade";
      const targetIds = Array.isArray(params["targetIds"])
        ? params["targetIds"].filter((x): x is string => typeof x === "string")
        : [];
      const matchTokens = Array.isArray(params["matchTokens"])
        ? params["matchTokens"].filter((x): x is string => typeof x === "string")
        : [];
      try {
        return await executeErasureCascade({
          targetIds,
          matchTokens,
          ...(typeof params["compartmentId"] === "string"
            ? { compartmentId: params["compartmentId"] }
            : {}),
          ...(typeof params["sessionId"] === "string" ? { sessionId: params["sessionId"] } : {}),
          ...(typeof params["cassetteId"] === "string" ? { cassetteId: params["cassetteId"] } : {}),
          ...(typeof params["vcrDir"] === "string" ? { vcrDir: params["vcrDir"] } : {}),
          reason,
        });
      } finally {
        // An open window reads what was said again: what it shows may hold what was erased.
        if (matchTokens.length > 0) deps.getIpcServer?.()?.broadcastEvent("chat:forgotten", {});
      }
    },
    "memory.erasureReceipts": () => listErasureReceipts(),
    "exclusions.list": () => {
      const policy = deps.getMemoryStore()?.getExclusionPolicy();
      if (!policy) return { ok: false, rules: [], error: "Memory store is locked or unavailable." };
      return { ok: true, rules: policy.listRules() };
    },
    "exclusions.add": (params) => {
      const policy = deps.getMemoryStore()?.getExclusionPolicy();
      if (!policy) return { ok: false, error: "Memory store is locked or unavailable." };
      const strList = (key: string): string[] =>
        Array.isArray(params[key])
          ? params[key].filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim())
          : [];
      const apps = strList("apps");
      const urls = strList("urls");
      const paths = strList("paths");
      const reason = typeof params["reason"] === "string" && params["reason"].trim() ? params["reason"].trim() : undefined;
      if (apps.length === 0 && urls.length === 0 && paths.length === 0) {
        return { ok: false, error: "Provide at least one app, URL, or path exclusion pattern." };
      }
      const rule = policy.addRule({
        ...(apps.length > 0 ? { apps } : {}),
        ...(urls.length > 0 ? { urls } : {}),
        ...(paths.length > 0 ? { paths } : {}),
        ...(reason ? { reason } : {}),
      });
      return { ok: true, rule, rules: policy.listRules() };
    },
    "exclusions.remove": (params) => {
      const policy = deps.getMemoryStore()?.getExclusionPolicy();
      if (!policy) return { ok: false, error: "Memory store is locked or unavailable." };
      const id = typeof params["id"] === "string" ? params["id"].trim() : "";
      if (!id) return { ok: false, error: 'Missing required "id".' };
      const target = policy.listRules().find((r) => r.id === id);
      if (target?.locked) return { ok: false, error: "Locked default exclusion rules cannot be removed." };
      const removed = policy.removeRule(id);
      return { ok: removed, removed, rules: policy.listRules(), ...(removed ? {} : { error: `Exclusion rule "${id}" not found.` }) };
    },
    "sync.continuityReplicas": () => {
      const syncBridge = getSyncBridge();
      return {
        companionStates: syncBridge?.getReplicatedCompanionStates() ?? [],
        openLoops: syncBridge?.getReplicatedOpenLoops() ?? [],
        missionInbox: syncBridge?.getReplicatedMissionInboxSummaries() ?? [],
      };
    },
    ...(buildMissionLeaseRpcHandlers(() => resolveMissionLeaseManager()) as Record<
      string,
      DaemonRpcHandler
    >),
    ...(buildUniversalClipboardRpcHandlers(() => resolveUniversalClipboard()) as Record<
      string,
      DaemonRpcHandler
    >),
  };
}
