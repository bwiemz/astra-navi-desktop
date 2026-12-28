import type { EncryptedStore } from "../../encryptedStore.ts";
import { lookupKey, metaNumber, metaText, openMeta, sealMeta } from "../../sealedColumns.ts";
import type {
  OfflinePhoneTurnRecord,
  PeerCopyState,
  PushedVersion,
  SyncAppliedNamespace,
  SyncStorageEnv,
} from "./types.ts";
import {
  appliedMapKey,
  isRecord,
  MAX_STORED_OFFLINE_TURNS,
  OFFLINE_TURNS_META_KEY,
} from "./validation.ts";

/** All that the settings of the bridge need, so they can be read without a running one. */
export type SyncMetaEnv = Pick<SyncStorageEnv, "store" | "encryptedStore">;

/** The key the rows of the sync tables are sealed with, when there is one. */
export function rowEnc(env: SyncMetaEnv): EncryptedStore | null {
  return env.encryptedStore ?? null;
}

/** What the sync tables hold in place of a device id: its keyed digest (see `LOOKUP_COLUMNS`). */
export function nodeKey(env: SyncStorageEnv, nodeId: string): string {
  return lookupKey(rowEnc(env), "sync-node", nodeId);
}

/** What the sync tables hold in place of a record's key: its keyed digest. */
export function recordKeyOf(env: SyncStorageEnv, key: string): string {
  return lookupKey(rowEnc(env), "sync-key", key);
}

/** One of this bridge's own settings, kept sealed under the keyed digest of its name. */
export function readSyncMeta(env: SyncMetaEnv, name: string): string | null {
  const key = lookupKey(rowEnc(env), "sync-meta", name);
  const row = env.store.one<{ meta: string }>("SELECT meta FROM sync_meta WHERE key = ?", key);
  return row ? metaText(openMeta(rowEnc(env), "sync_meta", [key], row.meta), "value") : null;
}

export function writeSyncMeta(env: SyncMetaEnv, name: string, value: string): void {
  const key = lookupKey(rowEnc(env), "sync-meta", name);
  env.store.run(
    "INSERT OR REPLACE INTO sync_meta (key, meta) VALUES (?, ?)",
    key,
    sealMeta(rowEnc(env), "sync_meta", [key], {
      key: name,
      value,
      updatedAt: new Date().toISOString(),
    }),
  );
}

export function deleteSyncMeta(env: SyncStorageEnv, name: string): void {
  if (!env.store.isOpen || !env.store.hasTable("sync_meta")) return;
  const key = lookupKey(rowEnc(env), "sync-meta", name);
  env.store.run("DELETE FROM sync_meta WHERE key = ?", key);
}

/** A record forgotten on `originNodeId`, kept so the forget outlasts a restart. */
export function writeTombstone(
  env: SyncStorageEnv,
  key: string,
  deletedAt: string,
  originNodeId: string,
  namespace: "memory" | "episode" = "memory",
): void {
  const id = recordKeyOf(env, key);
  env.store.run(
    "INSERT OR REPLACE INTO sync_tombstones (id, namespace, origin_node_id, meta) VALUES (?, ?, ?, ?)",
    id,
    namespace,
    nodeKey(env, originNodeId),
    sealMeta(rowEnc(env), "sync_tombstones", [id, namespace], {
      id: key,
      deletedAt,
      originNodeId,
    }),
  );
}

export function readAppliedVersion(
  env: SyncStorageEnv,
  namespace: string,
  nKey: string,
  rKey: string,
): number | null {
  const row = env.store.one<{ meta: string }>(
    "SELECT meta FROM sync_applied WHERE namespace = ? AND origin_node_id = ? AND record_key = ?",
    namespace,
    nKey,
    rKey,
  );
  if (!row) return null;
  return (
    metaNumber(openMeta(rowEnc(env), "sync_applied", [namespace, nKey, rKey], row.meta), "updatedAtMs") ??
    0
  );
}

/** Records a version as handled; the stored version only ever moves forward. */
export function writeAppliedVersion(
  env: SyncStorageEnv,
  namespace: string,
  originNodeId: string,
  rKey: string,
  plainKey: string,
  updatedAtMs: number,
): void {
  const nKey = nodeKey(env, originNodeId);
  env.store.together(() => {
    const prev = readAppliedVersion(env, namespace, nKey, rKey);
    if (prev !== null && prev >= updatedAtMs) return;
    env.store.run(
      "INSERT OR REPLACE INTO sync_applied (namespace, origin_node_id, record_key, meta) VALUES (?, ?, ?, ?)",
      namespace,
      nKey,
      rKey,
      sealMeta(rowEnc(env), "sync_applied", [namespace, nKey, rKey], {
        originNodeId,
        recordKey: plainKey,
        updatedAtMs,
      }),
    );
  });
}

export function readPeerCopyState(
  env: SyncStorageEnv,
  nKey: string,
  rKey: string,
): PeerCopyState | null {
  const row = env.store.one<{ meta: string }>(
    "SELECT meta FROM sync_peer_copies WHERE origin_node_id = ? AND record_key = ?",
    nKey,
    rKey,
  );
  if (!row) return null;
  const state = metaText(openMeta(rowEnc(env), "sync_peer_copies", [nKey, rKey], row.meta), "state");
  return state === "held" || state === "suppressed" ? state : null;
}

/**
 * After a node id migration (`ensureKeyBoundSyncNodeId`), moves stored forgets, applied
 * versions, and copy states from former ids to the key-bound ones. Idempotent.
 */
export function carryOverAliasedRows(
  env: SyncStorageEnv,
  aliases: Record<string, string> | undefined,
): void {
  for (const [from, to] of Object.entries(aliases ?? {})) {
    if (from === to) continue;
    const enc = rowEnc(env);
    const fromKey = nodeKey(env, from);
    const toKey = nodeKey(env, to);
    env.store.together(() => {
      // Tombstones are keyed by (id, namespace), so moving their owner cannot collide.
      for (const row of env.store.all<{ id: string; namespace: string; meta: string }>(
        "SELECT id, namespace, meta FROM sync_tombstones WHERE origin_node_id = ?",
        fromKey,
      )) {
        const keys = [row.id, row.namespace];
        env.store.run(
          "UPDATE sync_tombstones SET origin_node_id = ?, meta = ? WHERE id = ? AND namespace = ?",
          toKey,
          sealMeta(enc, "sync_tombstones", keys, {
            ...openMeta(enc, "sync_tombstones", keys, row.meta),
            originNodeId: to,
          }),
          row.id,
          row.namespace,
        );
      }
      // Should rows exist under both ids, they are merged, never replaced: the newer applied
      // version wins, and a suppressed copy stays suppressed.
      for (const row of env.store.all<{ namespace: string; record_key: string; meta: string }>(
        "SELECT namespace, record_key, meta FROM sync_applied WHERE origin_node_id = ?",
        fromKey,
      )) {
        const meta = openMeta(enc, "sync_applied", [row.namespace, fromKey, row.record_key], row.meta);
        writeAppliedVersion(
          env,
          row.namespace,
          to,
          row.record_key,
          metaText(meta, "recordKey") ?? "",
          metaNumber(meta, "updatedAtMs") ?? 0,
        );
      }
      env.store.run("DELETE FROM sync_applied WHERE origin_node_id = ?", fromKey);
      for (const row of env.store.all<{ record_key: string; meta: string }>(
        "SELECT record_key, meta FROM sync_peer_copies WHERE origin_node_id = ?",
        fromKey,
      )) {
        const meta = openMeta(enc, "sync_peer_copies", [fromKey, row.record_key], row.meta);
        const moved = metaText(meta, "state");
        const there = readPeerCopyState(env, toKey, row.record_key);
        const state = there === "suppressed" || moved === "suppressed" ? "suppressed" : moved;
        if (state !== "held" && state !== "suppressed") continue;
        env.store.run(
          "INSERT OR REPLACE INTO sync_peer_copies (origin_node_id, record_key, meta) VALUES (?, ?, ?)",
          toKey,
          row.record_key,
          // The rest of what the row says (an episode copy's local row id) moves with it.
          sealMeta(enc, "sync_peer_copies", [toKey, row.record_key], {
            ...meta,
            originNodeId: to,
            recordKey: metaText(meta, "recordKey") ?? "",
            state,
          }),
        );
      }
      env.store.run("DELETE FROM sync_peer_copies WHERE origin_node_id = ?", fromKey);
    });
  }
}

export function notePushed(
  id: string,
  version: PushedVersion,
  into: Map<string, PushedVersion>,
): void {
  const prev = into.get(id);
  if (!prev || version.ts >= prev.ts) into.set(id, version);
}

export function loadPushedVersions(
  env: SyncStorageEnv,
  name: string,
  into: Map<string, PushedVersion>,
): void {
  try {
    const stored = readSyncMeta(env, name);
    if (stored === null) return;
    const parsed: unknown = JSON.parse(stored);
    // Older builds stored a plain id list; newer ones map id -> [version time, content digest].
    const entries: [unknown, unknown][] = Array.isArray(parsed)
      ? parsed.map((id) => [id, null])
      : isRecord(parsed)
        ? Object.entries(parsed)
        : [];
    for (const [id, version] of entries) {
      if (typeof id !== "string" || !id.trim()) continue;
      const [ts, digest] = Array.isArray(version) ? version : [];
      notePushed(
        id,
        {
          ts: typeof ts === "number" && Number.isFinite(ts) ? ts : 0,
          digest: typeof digest === "string" ? digest : "",
        },
        into,
      );
    }
  } catch {
    // Ignore malformed persisted set and recover from syncEngine/current state.
  }
}

export function peerCopyState(
  env: SyncStorageEnv,
  originNodeId: string,
  key: string,
): PeerCopyState | null {
  if (env.store.isOpen && env.store.hasTable("sync_peer_copies")) {
    return readPeerCopyState(env, nodeKey(env, originNodeId), recordKeyOf(env, key));
  }
  return env.peerCopiesInMemory.get(`${originNodeId}\u0000${key}`) ?? null;
}

export function setPeerCopyState(
  env: SyncStorageEnv,
  originNodeId: string,
  key: string,
  state: PeerCopyState | null,
): void {
  if (env.store.isOpen && env.store.hasTable("sync_peer_copies")) {
    const nKey = nodeKey(env, originNodeId);
    const rKey = recordKeyOf(env, key);
    if (state === null) {
      env.store.run(
        "DELETE FROM sync_peer_copies WHERE origin_node_id = ? AND record_key = ?",
        nKey,
        rKey,
      );
    } else {
      env.store.run(
        "INSERT OR REPLACE INTO sync_peer_copies (origin_node_id, record_key, meta) VALUES (?, ?, ?)",
        nKey,
        rKey,
        sealMeta(rowEnc(env), "sync_peer_copies", [nKey, rKey], {
          originNodeId,
          recordKey: key,
          state,
        }),
      );
    }
    return;
  }
  const mapKey = `${originNodeId}\u0000${key}`;
  if (state === null) env.peerCopiesInMemory.delete(mapKey);
  else env.peerCopiesInMemory.set(mapKey, state);
}

export function lastAppliedVersion(
  env: SyncStorageEnv,
  originNodeId: string,
  key: string,
  namespace: SyncAppliedNamespace = "memory",
): number | null {
  if (env.store.isOpen && env.store.hasTable("sync_applied")) {
    return readAppliedVersion(env, namespace, nodeKey(env, originNodeId), recordKeyOf(env, key));
  }
  return env.appliedVersionsInMemory.get(appliedMapKey(namespace, originNodeId, key)) ?? null;
}

/** Records the version as handled; the stored version only ever moves forward. */
export function markAppliedVersion(
  env: SyncStorageEnv,
  originNodeId: string,
  key: string,
  updatedAtMs: number,
  namespace: SyncAppliedNamespace = "memory",
): void {
  if (env.store.isOpen && env.store.hasTable("sync_applied")) {
    writeAppliedVersion(env, namespace, originNodeId, recordKeyOf(env, key), key, updatedAtMs);
    return;
  }
  const mapKey = appliedMapKey(namespace, originNodeId, key);
  const prev = env.appliedVersionsInMemory.get(mapKey);
  env.appliedVersionsInMemory.set(
    mapKey,
    prev === undefined ? updatedAtMs : Math.max(prev, updatedAtMs),
  );
}

/** Where a peer's episode copy is noted in `sync_peer_copies`, apart from its note keys. */
function episodeCopyRowKey(env: SyncStorageEnv, key: string): string {
  return recordKeyOf(env, `episode\u0000${key}`);
}

/** What this device holds of a peer's episode: held (in which local row) or suppressed. */
export function readEpisodeCopy(
  env: SyncStorageEnv,
  originNodeId: string,
  key: string,
): { state: PeerCopyState; localId: number | null } | null {
  const nKey = nodeKey(env, originNodeId);
  const rKey = episodeCopyRowKey(env, key);
  const row = env.store.one<{ meta: string }>(
    "SELECT meta FROM sync_peer_copies WHERE origin_node_id = ? AND record_key = ?",
    nKey,
    rKey,
  );
  if (!row) return null;
  const meta = openMeta(rowEnc(env), "sync_peer_copies", [nKey, rKey], row.meta);
  const state = metaText(meta, "state");
  if (state !== "held" && state !== "suppressed") return null;
  const localId = metaNumber(meta, "localEpisodeId");
  return { state, localId: localId !== null && Number.isSafeInteger(localId) ? localId : null };
}

export function writeEpisodeCopy(
  env: SyncStorageEnv,
  originNodeId: string,
  key: string,
  copy: { state: PeerCopyState; localId: number | null } | null,
): void {
  const nKey = nodeKey(env, originNodeId);
  const rKey = episodeCopyRowKey(env, key);
  if (copy === null) {
    env.store.run(
      "DELETE FROM sync_peer_copies WHERE origin_node_id = ? AND record_key = ?",
      nKey,
      rKey,
    );
    return;
  }
  env.store.run(
    "INSERT OR REPLACE INTO sync_peer_copies (origin_node_id, record_key, meta) VALUES (?, ?, ?)",
    nKey,
    rKey,
    sealMeta(rowEnc(env), "sync_peer_copies", [nKey, rKey], {
      originNodeId,
      recordKey: key,
      namespace: "episode",
      state: copy.state,
      localEpisodeId: copy.localId,
    }),
  );
}

/** Durable tombstones this device wrote for its own records: key -> deleted-at (ms). */
export function readOwnTombstones(
  env: SyncStorageEnv,
  localNodeId: string,
  namespace: "memory" | "episode" = "memory",
): Map<string, number> {
  const out = new Map<string, number>();
  if (!env.store.isOpen || !env.store.hasTable("sync_tombstones")) return out;
  const rows = env.store.all<{ id: string; meta: string }>(
    "SELECT id, meta FROM sync_tombstones WHERE namespace = ? AND origin_node_id = ?",
    namespace,
    nodeKey(env, localNodeId),
  );
  for (const row of rows) {
    const meta = openMeta(rowEnc(env), "sync_tombstones", [row.id, namespace], row.meta);
    const id = metaText(meta, "id");
    const ms = Date.parse(metaText(meta, "deletedAt") ?? "");
    if (id !== null && Number.isFinite(ms)) out.set(id, ms);
  }
  return out;
}

export function readOfflineTurnsLedger(env: SyncStorageEnv): OfflinePhoneTurnRecord[] {
  if (env.store.isOpen && env.store.hasTable("sync_meta")) {
    const raw = readSyncMeta(env, OFFLINE_TURNS_META_KEY);
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (entry): entry is OfflinePhoneTurnRecord =>
          isRecord(entry) &&
          typeof entry["id"] === "string" &&
          typeof entry["said"] === "string" &&
          typeof entry["reply"] === "string" &&
          typeof entry["at"] === "string",
      );
    } catch {
      return [];
    }
  }
  return [...env.getOfflineTurnsInMemory()];
}

export function writeOfflineTurnsLedger(
  env: SyncStorageEnv,
  turns: readonly OfflinePhoneTurnRecord[],
): void {
  const trimmed = turns.slice(-MAX_STORED_OFFLINE_TURNS);
  if (env.store.isOpen && env.store.hasTable("sync_meta")) {
    writeSyncMeta(env, OFFLINE_TURNS_META_KEY, JSON.stringify(trimmed));
    return;
  }
  env.setOfflineTurnsInMemory([...trimmed]);
}
