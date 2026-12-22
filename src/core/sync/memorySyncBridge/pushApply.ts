import type { EpisodeRecord, EpisodicGraph } from "../../episodic.ts";
import {
  detectMemoryPoisoning,
  inferProvenanceClass,
  isUntrustedOrLocalOnlyMemory,
  MEMORY_KINDS,
  type Memory,
  type MemoryKind,
} from "../../memory.ts";
import type { SyncRecord } from "../../peerSync.ts";
import {
  nodeKey,
  notePushed,
  peerCopyState,
  readEpisodeCopy,
  readOwnTombstones,
  recordKeyOf,
  setPeerCopyState,
  writeEpisodeCopy,
  writeTombstone,
} from "./storage.ts";
import type { ApplyOutcome, SyncPushApplyEnv, SyncRecordIssue } from "./types.ts";
import {
  CONTINUITY_ID_RE,
  detectForbiddenSyncTaintImpl,
  EPISODE_KEY_RE,
  EPISODE_PUSH_WINDOW,
  episodeSyncKeyImpl,
  episodeWithheld,
  errorMessage,
  isRecord,
  MAX_DATE_MS,
  MAX_FUTURE_SKEW_MS,
  parsePeerEpisode,
  parseSyncedCompanionState,
  parseSyncedMissionInboxSummary,
  parseSyncedOpenLoop,
  pushedDigest,
  pushIssue,
  scrubField,
  sharedEpisodePayload,
} from "./validation.ts";

/** True when the episode sent under `key` is still here, still that episode, and may be sent. */
function episodeStillShared(
  env: SyncPushApplyEnv,
  graph: EpisodicGraph,
  key: string,
): boolean {
  const id = Number(/^ep-(\d{1,15})-/.exec(key)?.[1]);
  if (!Number.isSafeInteger(id)) return false;
  const ep = graph.getEpisode(id);
  if (!ep || episodeSyncKeyImpl(ep) !== key) return false;
  return episodeWithheld(ep, env.exclusionPolicy) === null;
}

function pushOneEpisode(
  env: SyncPushApplyEnv,
  ep: EpisodeRecord,
  key: string,
  ownTombstones: Map<string, number>,
): void {
  const payload = sharedEpisodePayload(ep);
  const digest = pushedDigest(payload);
  const prev = env.pushedEpisodes.get(key);
  let tsMs: number;
  if (prev && prev.digest === digest) {
    // Unchanged since the last push: the same version, never re-stamped.
    tsMs = prev.ts;
  } else {
    // A first version is dated when the episode happened, a change when it is sent; neither
    // ahead of now, and always after the version already sent.
    const nowMs = Date.now();
    const atMs = Date.parse(ep.at);
    const base = !prev && Number.isFinite(atMs) ? Math.min(atMs, nowMs) : nowMs;
    tsMs = Math.max(
      base,
      (prev?.ts ?? -1) + 1,
      (env.syncEngine.get("episode", key)?.updatedAtMs ?? -1) + 1,
    );
  }
  const tombstonedAt = ownTombstones.get(key);
  if (tombstonedAt !== undefined) {
    // Withdrawn earlier (say while excluded) and shareable again: it must outrank its tombstone.
    tsMs = Math.max(tsMs, tombstonedAt + 1);
    ownTombstones.delete(key);
    env.store.run(
      "DELETE FROM sync_tombstones WHERE id = ? AND namespace = 'episode' AND origin_node_id = ?",
      recordKeyOf(env, key),
      nodeKey(env, env.syncEngine.nodeId),
    );
  }
  env.syncEngine.put(key, "episode", payload, tsMs);
  notePushed(key, { ts: tsMs, digest }, env.pushedEpisodes);
}

/**
 * Puts this device's newest episodes that may leave it into the CRDT, and a tombstone for each
 * one sent before that has since been deleted or may no longer leave (excluded, no longer
 * current). One that only fell out of the newest window stays sent. Tombstones are kept in
 * `sync_tombstones` and announced again on every push, like a forgotten note's.
 */
export function pushEpisodesImpl(
  env: SyncPushApplyEnv,
  graph: EpisodicGraph,
  failures: SyncRecordIssue[],
): { exported: number; withheld: number; tombstones: number } {
  let exported = 0;
  let withheld = 0;
  let tombstones = 0;
  const nodeId = env.syncEngine.nodeId;
  const ownTombstones = readOwnTombstones(env, nodeId, "episode");
  const current = new Set<string>();
  // Another device's episodes are left out before the window is counted: they are never sent
  // on as this one's, never tombstoned from here, and never crowd out this device's own.
  // A row that cannot be opened is reported and skipped; the others are still sent.
  const own = graph.listActive(EPISODE_PUSH_WINDOW, {
    ownOnly: true,
    onUnreadable: (id, error) =>
      pushIssue(failures, {
        key: `episode row ${id}`,
        originNodeId: nodeId,
        reason: `Episode could not be read: ${errorMessage(error)}`,
      }),
  });
  for (const ep of own) {
    if (ep.syncOriginNodeId !== undefined || ep.provenanceClass === "peer_synced") continue;
    const key = episodeSyncKeyImpl(ep);
    try {
      if (episodeWithheld(ep, env.exclusionPolicy) !== null) {
        withheld += 1;
        continue;
      }
      current.add(key);
      pushOneEpisode(env, ep, key, ownTombstones);
      exported += 1;
    } catch (error) {
      // One episode that cannot be prepared must not stop the rest, nor be tombstoned.
      current.add(key);
      withheld += 1;
      pushIssue(failures, { key, originNodeId: nodeId, reason: errorMessage(error) });
    }
  }

  for (const [key, lastPushed] of [...env.pushedEpisodes]) {
    if (current.has(key)) continue;
    try {
      if (episodeStillShared(env, graph, key)) continue;
      // Outranks the last version sent, even one stamped by a clock that ran ahead.
      const deletedAtMs = Math.max(
        Date.now(),
        lastPushed.ts + 1,
        (env.syncEngine.get("episode", key)?.updatedAtMs ?? 0) + 1,
      );
      // Durable first: if this write fails, the key stays pushed and is retried next push.
      writeTombstone(env, key, new Date(deletedAtMs).toISOString(), nodeId, "episode");
      env.syncEngine.delete(key, "episode", deletedAtMs);
      env.pushedEpisodes.delete(key);
      ownTombstones.set(key, deletedAtMs);
      tombstones += 1;
    } catch (error) {
      pushIssue(failures, {
        key,
        originNodeId: nodeId,
        reason: `Deletion not sent yet: ${errorMessage(error)}`,
      });
    }
  }

  // The CRDT lives in RAM: every deletion this device made is announced again, so it reaches
  // a peer that syncs after a restart and beats any older copy of the episode.
  for (const [key, deletedAtMs] of ownTombstones) {
    env.syncEngine.delete(key, "episode", deletedAtMs);
  }
  return { exported, withheld, tombstones };
}

/**
 * Puts one local memory into the CRDT when it may leave this device: "withheld" when it is
 * untrusted, local-only, or excluded; "peer_copy" for another device's record (never re-sent).
 */
export function pushOneMemoryImpl(
  env: SyncPushApplyEnv,
  memory: Memory,
  currentIds: Set<string>,
  ownTombstones: Map<string, number>,
): "exported" | "withheld" | "peer_copy" {
  const prov = inferProvenanceClass(memory);
  if (prov === "peer_synced") {
    // Another device owns this record; never re-stamp it with this node's origin.
    currentIds.add(memory.id);
    return "peer_copy";
  }
  if (isUntrustedOrLocalOnlyMemory(memory)) return "withheld";
  if (env.exclusionPolicy?.isMemoryExcluded(memory)) return "withheld";
  // The old version an edit keeps is this device's undo history: sent under a fresh id, it
  // would bring back to a peer the very words that peer may have forgotten.
  if (memory.setAside?.by === "owner_edit") return "withheld";
  if (memory.heldForReview === true) return "withheld"; // a guess waiting on his review list

  currentIds.add(memory.id);
  const payload = {
    id: memory.id,
    kind: memory.kind,
    text: scrubField(memory.text),
    points: memory.points.map((p) => scrubField(p)),
    tags: memory.tags.map((t) => scrubField(t)),
    ...(memory.pinned !== undefined ? { pinned: memory.pinned } : {}),
    ...(memory.source !== undefined ? { source: memory.source } : {}),
    provenanceClass: prov,
    ...(memory.reason ? { reason: scrubField(memory.reason) } : {}),
    ...(memory.sourceExcerpt ? { sourceExcerpt: scrubField(memory.sourceExcerpt) } : {}),
    ...(memory.namespace !== undefined ? { namespace: memory.namespace } : {}),
    ...(memory.subject !== undefined ? { subject: scrubField(memory.subject) } : {}),
    ...(memory.field !== undefined ? { field: scrubField(memory.field) } : {}),
    ...(memory.value !== undefined ? { value: scrubField(memory.value) } : {}),
    validFrom: memory.validFrom ?? memory.createdAt,
    validUntil: memory.validUntil ?? null,
    ingestedAt: memory.ingestedAt ?? memory.createdAt,
    invalidatedByEpisodeId: memory.invalidatedByEpisodeId ?? null,
    createdAt: memory.createdAt,
    updatedAt: memory.updatedAt,
    hits: memory.hits,
  };
  const digest = pushedDigest(payload);
  const prev = env.pushedIds.get(memory.id);
  let tsMs: number;
  if (prev && prev.digest === digest) {
    // Unchanged since the last push: the same version, never re-stamped.
    tsMs = prev.ts;
  } else {
    // A new version is never dated ahead of now (it would outrank every later edit and
    // forget) and always outranks the version already sent, whatever the clocks said then.
    const nowMs = Date.now();
    const updatedMs = Date.parse(memory.updatedAt);
    tsMs = Math.max(
      Number.isFinite(updatedMs) ? Math.min(updatedMs, nowMs) : nowMs,
      (prev?.ts ?? -1) + 1,
      (env.syncEngine.get("memory", memory.id)?.updatedAtMs ?? -1) + 1,
    );
  }
  const tombstonedAt = ownTombstones.get(memory.id);
  if (tombstonedAt !== undefined) {
    // Withheld earlier (e.g. excluded, then the rule was lifted): the live record must outrank
    // its own tombstone or it would never reach peers again.
    tsMs = Math.max(tsMs, tombstonedAt + 1);
    ownTombstones.delete(memory.id);
    if (env.store.isOpen) {
      env.store.run(
        "DELETE FROM sync_tombstones WHERE id = ? AND namespace = 'memory' AND origin_node_id = ?",
        recordKeyOf(env, memory.id),
        nodeKey(env, env.syncEngine.nodeId),
      );
    }
  }
  env.syncEngine.put(memory.id, "memory", payload, tsMs);
  notePushed(memory.id, { ts: tsMs, digest }, env.pushedIds);
  return "exported";
}

/**
 * A record whose time is no real date is refused for good. One dated more than five minutes
 * ahead waits, unapplied: recording its version would freeze every later version of it.
 */
export function checkRecordTime(rec: SyncRecord): ApplyOutcome | null {
  if (!Number.isFinite(rec.updatedAtMs) || Math.abs(rec.updatedAtMs) > MAX_DATE_MS) {
    return { kind: "rejected", reason: "Record time is not a valid date.", final: true };
  }
  if (rec.updatedAtMs > Date.now() + MAX_FUTURE_SKEW_MS) {
    return {
      kind: "rejected",
      reason: `Record is dated ${new Date(rec.updatedAtMs).toISOString()}, more than five minutes ahead; check that device's clock.`,
      final: false,
    };
  }
  return null;
}

export function applyOneRemoteCompanionState(env: SyncPushApplyEnv, rec: SyncRecord): ApplyOutcome {
  const mapKey = `${rec.originNodeId}\u0000${rec.key}`;
  if (rec.deleted) {
    return env.replicatedCompanionStates.delete(mapKey) ? { kind: "applied" } : { kind: "noop" };
  }
  if (!CONTINUITY_ID_RE.test(rec.key)) {
    return { kind: "rejected", reason: "Invalid companion_state key.", final: true };
  }
  const parsed = parseSyncedCompanionState(rec.value, env.exclusionPolicy);
  if (typeof parsed === "string") {
    return { kind: "rejected", reason: parsed, final: true };
  }
  env.replicatedCompanionStates.set(mapKey, {
    ...parsed,
    originNodeId: rec.originNodeId,
    key: rec.key,
  });
  return { kind: "applied" };
}

export function applyOneRemoteOpenLoop(env: SyncPushApplyEnv, rec: SyncRecord): ApplyOutcome {
  const mapKey = `${rec.originNodeId}\u0000${rec.key}`;
  if (rec.deleted) {
    return env.replicatedOpenLoops.delete(mapKey) ? { kind: "applied" } : { kind: "noop" };
  }
  const parsed = parseSyncedOpenLoop(rec.value, rec.key, env.exclusionPolicy);
  if (typeof parsed === "string") {
    return { kind: "rejected", reason: parsed, final: true };
  }
  env.replicatedOpenLoops.set(mapKey, {
    ...parsed,
    originNodeId: rec.originNodeId,
  });
  return { kind: "applied" };
}

export function applyOneRemoteMissionInbox(env: SyncPushApplyEnv, rec: SyncRecord): ApplyOutcome {
  const mapKey = `${rec.originNodeId}\u0000${rec.key}`;
  if (rec.deleted) {
    return env.replicatedMissionInbox.delete(mapKey) ? { kind: "applied" } : { kind: "noop" };
  }
  const parsed = parseSyncedMissionInboxSummary(rec.value, rec.key, env.exclusionPolicy);
  if (typeof parsed === "string") {
    return { kind: "rejected", reason: parsed, final: true };
  }
  env.replicatedMissionInbox.set(mapKey, {
    ...parsed,
    originNodeId: rec.originNodeId,
  });
  return { kind: "applied" };
}

/**
 * Decides and applies one peer episode record (an upsert or a tombstone) under the rules a
 * peer's note is held to: refused when marked untrusted, tainted, local-only or
 * connector-sourced, of a kind that is not shared, over a size cap, suspected poisoning, or
 * excluded here; secrets scrubbed; kept as `peer_synced`. The peer's key never names a local
 * row: its copy is found through `sync_peer_copies`, so a peer reaches only its own copies.
 */
export function applyOneRemoteEpisode(env: SyncPushApplyEnv, rec: SyncRecord): ApplyOutcome {
  const reject = (reason: string): ApplyOutcome => ({ kind: "rejected", reason, final: true });
  if (!EPISODE_KEY_RE.test(rec.key)) {
    return reject("Episode key is not in the shape episodes travel under.");
  }
  const graph = env.episodicGraph;
  if (!graph || !env.store.isOpen || !env.store.hasTable("sync_peer_copies")) {
    return {
      kind: "rejected",
      reason: "Episodes cannot be kept on this device right now.",
      final: false,
    };
  }
  const origin = { nodeId: rec.originNodeId, key: rec.key };
  const copy = readEpisodeCopy(env, rec.originNodeId, rec.key);
  const status =
    copy?.localId != null ? graph.peerCopyStatus(copy.localId, origin) : ("missing" as const);
  if (status === "edited") return reject(`Kept "${rec.key}": it was changed on this device.`);

  if (rec.deleted) {
    if (status === "copy" && copy?.localId != null) {
      // Taken away because its owner deleted it: a later version from the owner (shared
      // again) may bring it back, since nobody forgot it here.
      graph.deleteEpisode(copy.localId);
      writeEpisodeCopy(env, rec.originNodeId, rec.key, null);
      return { kind: "applied" };
    }
    // Forgotten here (suppressed, or held with its row gone): the mark stays, whatever the
    // owner does with the episode later, so no re-sent version brings it back.
    if (copy?.state === "held") {
      writeEpisodeCopy(env, rec.originNodeId, rec.key, { state: "suppressed", localId: null });
    }
    return { kind: "noop" };
  }

  // The user deleted this device's copy: no later version from its owner brings it back.
  if (copy?.state === "suppressed") return { kind: "noop" };
  if (copy?.state === "held" && status === "missing") {
    writeEpisodeCopy(env, rec.originNodeId, rec.key, { state: "suppressed", localId: null });
    return { kind: "noop" };
  }

  const episode = parsePeerEpisode(rec.value);
  if (typeof episode === "string") return reject(episode);
  const ctx = episode.context;
  const poison = detectMemoryPoisoning(episode.summary, [
    episode.activeApp,
    episode.contextBucket,
    episode.mode,
    ...(ctx?.windowTitle ? [ctx.windowTitle] : []),
    ...(ctx?.fileUri ? [ctx.fileUri] : []),
    ...(ctx?.calendarEvent ? [ctx.calendarEvent] : []),
    ...(ctx?.transcriptExcerpt ? [ctx.transcriptExcerpt] : []),
    ...(ctx?.url ? [ctx.url] : []),
    ...(ctx?.participants ?? []),
  ]);
  if (poison.poisoned) return reject(`Suspected memory poisoning (${poison.category}).`);
  if (env.exclusionPolicy?.isEpisodeExcluded(episode)) {
    return reject("Record matches this device's exclusion rules.");
  }

  if (status === "copy" && copy?.localId != null) {
    if (!graph.replacePeerEpisode(copy.localId, episode, origin)) {
      return { kind: "rejected", reason: "The copy changed meanwhile.", final: false };
    }
    return { kind: "applied" };
  }
  // The copy and the note of where it is are written together: a retry after a failed write
  // must not leave a copy no peer record leads to.
  env.store.together(() => {
    const localId = graph.recordPeerEpisode(episode, origin);
    writeEpisodeCopy(env, rec.originNodeId, rec.key, { state: "held", localId });
  });
  return { kind: "applied" };
}

/** Decides and applies one peer memory record (an upsert or a tombstone). */
export async function applyOneRemoteMemory(
  env: SyncPushApplyEnv,
  rec: SyncRecord,
): Promise<ApplyOutcome> {
  const reject = (reason: string): ApplyOutcome => ({ kind: "rejected", reason, final: true });
  const existing = env.memoryStore.get(rec.key);
  if (
    existing &&
    !(existing.provenanceClass === "peer_synced" && existing.syncOriginNodeId === rec.originNodeId)
  ) {
    return reject(
      `Peer "${rec.originNodeId}" does not own local memory "${rec.key}"; it can only change records it wrote.`,
    );
  }

  if (rec.deleted) {
    if (existing?.pinned === true) {
      return reject(`Kept "${rec.key}": it is pinned on this device.`);
    }
    if (!existing) {
      // Forgotten here (suppressed, or held with the copy gone): the mark stays, whatever
      // the owner does with the note later, so no re-sent version brings it back. Only the
      // user can lift it (`unforgetPeerRecord`).
      if (peerCopyState(env, rec.originNodeId, rec.key) === "held") {
        setPeerCopyState(env, rec.originNodeId, rec.key, "suppressed");
      }
      return { kind: "noop" };
    }
    const forgotten = await env.memoryStore.forget(rec.key);
    // Taken away because its owner forgot it: a later version from the owner (shared again)
    // may bring it back, since nobody forgot it here.
    setPeerCopyState(env, rec.originNodeId, rec.key, null);
    if (!forgotten) return { kind: "noop" };
    if (env.store.isOpen) {
      writeTombstone(env, rec.key, new Date(rec.updatedAtMs).toISOString(), rec.originNodeId);
    }
    return { kind: "applied" };
  }

  // The user forgot this device's copy: no later version from its owner brings it back.
  const copyState = peerCopyState(env, rec.originNodeId, rec.key);
  if (copyState === "suppressed") return { kind: "noop" };
  if (copyState === "held" && !existing) {
    setPeerCopyState(env, rec.originNodeId, rec.key, "suppressed");
    return { kind: "noop" };
  }

  if (!isRecord(rec.value)) return reject("Record body is not an object.");
  const val = rec.value;
  if (val["id"] !== undefined && val["id"] !== rec.key) {
    return reject(
      `Record id mismatch: body names "${String(val["id"])}" but the signed key is "${rec.key}".`,
    );
  }
  const text = typeof val["text"] === "string" ? val["text"].trim() : "";
  const kindRaw = typeof val["kind"] === "string" ? val["kind"] : "fact";
  const kind: MemoryKind = (MEMORY_KINDS as readonly string[]).includes(kindRaw)
    ? (kindRaw as MemoryKind)
    : "fact";
  if (!text) return reject("Record has no text.");
  const points = Array.isArray(val["points"])
    ? val["points"].filter((p): p is string => typeof p === "string")
    : [];
  const tags = Array.isArray(val["tags"])
    ? val["tags"].filter((t): t is string => typeof t === "string")
    : [];

  const taintReason = detectForbiddenSyncTaintImpl(val);
  if (taintReason || tags.includes("connector")) {
    return reject(
      taintReason ?? "Record is marked untrusted, tainted, local-only, or connector-sourced.",
    );
  }

  const reason = typeof val["reason"] === "string" ? val["reason"] : undefined;
  const sourceExcerpt =
    typeof val["sourceExcerpt"] === "string" ? val["sourceExcerpt"] : undefined;
  const subject = typeof val["subject"] === "string" ? val["subject"] : undefined;
  const field = typeof val["field"] === "string" ? val["field"] : undefined;
  const valueField = typeof val["value"] === "string" ? val["value"] : undefined;

  const poison = detectMemoryPoisoning(text, [
    ...points,
    ...(reason ? [reason] : []),
    ...(sourceExcerpt ? [sourceExcerpt] : []),
    ...(subject ? [subject] : []),
    ...(field ? [field] : []),
    ...(valueField ? [valueField] : []),
  ]);
  if (poison.poisoned) {
    return reject(`Suspected memory poisoning (${poison.category}).`);
  }

  if (
    env.exclusionPolicy?.isMemoryExcluded({
      sourceExcerpt,
      tags,
      text,
      points,
      reason,
      value: valueField,
      subject,
      field,
    })
  ) {
    return reject("Record matches this device's exclusion rules.");
  }

  const nowIso = new Date(rec.updatedAtMs).toISOString();
  // Trust markers in the body (provenanceClass, pinned, source) are the sender's claims and are
  // ignored: an imported copy is always `peer_synced` / `imported`, owned by its sender, unpinned.
  const incomingMemory: Memory = {
    id: rec.key,
    kind,
    text,
    points,
    tags,
    createdAt: typeof val["createdAt"] === "string" ? val["createdAt"] : nowIso,
    updatedAt: typeof val["updatedAt"] === "string" ? val["updatedAt"] : nowIso,
    hits: typeof val["hits"] === "number" && Number.isFinite(val["hits"]) ? val["hits"] : 0,
    source: "imported",
    provenanceClass: "peer_synced",
    syncOriginNodeId: rec.originNodeId,
    ...(reason !== undefined ? { reason } : {}),
    ...(sourceExcerpt !== undefined ? { sourceExcerpt } : {}),
    ...(typeof val["namespace"] === "string" ? { namespace: val["namespace"] } : {}),
    ...(subject !== undefined ? { subject } : {}),
    ...(field !== undefined ? { field } : {}),
    ...(valueField !== undefined ? { value: valueField } : {}),
    validFrom: typeof val["validFrom"] === "string" ? val["validFrom"] : nowIso,
    validUntil: typeof val["validUntil"] === "string" ? val["validUntil"] : null,
    ingestedAt: typeof val["ingestedAt"] === "string" ? val["ingestedAt"] : nowIso,
    invalidatedByEpisodeId:
      typeof val["invalidatedByEpisodeId"] === "number" ? val["invalidatedByEpisodeId"] : null,
  };

  await env.memoryStore.applyExternalRecord(incomingMemory);
  setPeerCopyState(env, rec.originNodeId, rec.key, "held");
  return { kind: "applied" };
}
