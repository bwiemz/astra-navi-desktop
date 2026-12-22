import {
  DEFAULT_DELTA_CHUNK_BYTES,
  MAX_DELTA_CHUNK_BYTES,
  MIN_DELTA_CHUNK_BYTES,
} from "./cryptoAndValidation.ts";
import type {
  DeltaEnvelopeChunk,
  EncryptedSyncEnvelope,
  ExportDeltaEnvelopesOptions,
  SignedErasureTombstone,
  SyncRecord,
} from "./types.ts";

export function extractRecordCompartment(
  rec: Pick<SyncRecord, "namespace" | "value">,
): string | null {
  if (rec.value && typeof rec.value === "object" && !Array.isArray(rec.value)) {
    const obj = rec.value as Record<string, unknown>;
    if (typeof obj["compartmentId"] === "string" && obj["compartmentId"].trim().length > 0) {
      return obj["compartmentId"].trim();
    }
    if (typeof obj["compartment"] === "string" && obj["compartment"].trim().length > 0) {
      return obj["compartment"].trim();
    }
  }
  return null;
}

export function isRecordSuppressedByErasure(
  rec: Pick<SyncRecord, "key" | "namespace" | "value" | "updatedAtMs">,
  erasureNamespace: string,
  erasureKeyWatermarks: ReadonlyMap<string, number>,
  erasureCompartmentWatermarks: ReadonlyMap<string, number>,
  hashToken: (raw: string) => string,
): boolean {
  if (rec.namespace === erasureNamespace) return false;
  const keyDigest = hashToken(rec.key);
  const keyWm = erasureKeyWatermarks.get(keyDigest);
  if (keyWm !== undefined && rec.updatedAtMs <= keyWm) return true;

  const nsDigest = hashToken(rec.namespace);
  const nsWm = erasureCompartmentWatermarks.get(nsDigest);
  if (nsWm !== undefined && rec.updatedAtMs <= nsWm) return true;

  const comp = extractRecordCompartment(rec);
  if (comp) {
    const compWm = erasureCompartmentWatermarks.get(hashToken(comp));
    if (compWm !== undefined && rec.updatedAtMs <= compWm) return true;
  }
  return false;
}

export function purgeMatchingRecordsForTombstone(
  records: Map<string, SyncRecord>,
  tombstone: SignedErasureTombstone,
  erasureNamespace: string,
  hashToken: (raw: string) => string,
): number {
  const targetDigests = new Set(tombstone.targetKeyDigests);
  let purged = 0;
  for (const [sk, rec] of records.entries()) {
    if (rec.namespace === erasureNamespace) continue;
    if (rec.updatedAtMs > tombstone.erasedAtMs) continue;
    const keyMatches = targetDigests.has(hashToken(rec.key));
    const nsMatches =
      tombstone.compartmentDigest !== null &&
      hashToken(rec.namespace) === tombstone.compartmentDigest;
    const comp = extractRecordCompartment(rec);
    const compMatches =
      tombstone.compartmentDigest !== null &&
      comp !== null &&
      hashToken(comp) === tombstone.compartmentDigest;
    if (keyMatches || nsMatches || compMatches) {
      records.delete(sk);
      purged += 1;
    }
  }
  return purged;
}

export function findMaxMatchingUpdatedAtMs(
  records: Iterable<SyncRecord>,
  targetDigestSet: ReadonlySet<string>,
  compartmentDigest: string | null,
  erasureNamespace: string,
  hashToken: (raw: string) => string,
): number {
  let maxMatchingUpdatedAtMs = 0;
  for (const rec of records) {
    if (rec.namespace === erasureNamespace) continue;
    const keyMatches = targetDigestSet.has(hashToken(rec.key));
    const nsMatches =
      compartmentDigest !== null && hashToken(rec.namespace) === compartmentDigest;
    const comp = extractRecordCompartment(rec);
    const compMatches =
      compartmentDigest !== null &&
      comp !== null &&
      hashToken(comp) === compartmentDigest;
    if ((keyMatches || nsMatches || compMatches) && rec.updatedAtMs > maxMatchingUpdatedAtMs) {
      maxMatchingUpdatedAtMs = rec.updatedAtMs;
    }
  }
  return maxMatchingUpdatedAtMs;
}

export function buildDeltaEnvelopeChunks(params: {
  allRecords: SyncRecord[];
  localNodeId: string;
  peerId?: string;
  peerVector: Readonly<Record<string, number>>;
  options: ExportDeltaEnvelopesOptions;
  encryptBatch: (subset: readonly SyncRecord[], opts: { recipientNodeId?: string }) => EncryptedSyncEnvelope;
}): DeltaEnvelopeChunk[] {
  const maxChunkBytes = Math.max(
    MIN_DELTA_CHUNK_BYTES,
    Math.min(MAX_DELTA_CHUNK_BYTES, Math.trunc(params.options.maxChunkBytes ?? DEFAULT_DELTA_CHUNK_BYTES)),
  );
  const ackSeq = Math.max(0, Math.trunc(params.peerVector[params.localNodeId] ?? 0));
  const deltaRecords = params.allRecords
    .filter(
      (r) =>
        r.originNodeId === params.localNodeId &&
        (r.seq === undefined ? ackSeq === 0 : r.seq > ackSeq),
    )
    .sort(
      (a, b) =>
        (a.seq ?? 0) - (b.seq ?? 0) ||
        a.updatedAtMs - b.updatedAtMs ||
        a.namespace.localeCompare(b.namespace) ||
        a.key.localeCompare(b.key),
    );

  if (deltaRecords.length === 0) return [];

  const recipientOpts = params.peerId ? { recipientNodeId: params.peerId } : {};
  // Reserve headroom for AES-GCM envelope JSON wrapper + base64 (4/3) expansion.
  const targetPlaintextBytes = Math.max(512, Math.floor(((maxChunkBytes - 2048) * 3) / 4));

  const rawBatches: SyncRecord[][] = [];
  let currentBatch: SyncRecord[] = [];
  let currentPlainBytes = 2; // "[]"

  for (const rec of deltaRecords) {
    const recBytes = Buffer.byteLength(JSON.stringify(rec), "utf8") + (currentBatch.length > 0 ? 1 : 0);
    if (currentBatch.length > 0 && currentPlainBytes + recBytes > targetPlaintextBytes) {
      rawBatches.push(currentBatch);
      currentBatch = [rec];
      currentPlainBytes = 2 + Buffer.byteLength(JSON.stringify(rec), "utf8");
    } else {
      currentBatch.push(rec);
      currentPlainBytes += recBytes;
    }
  }
  if (currentBatch.length > 0) rawBatches.push(currentBatch);

  const built: Array<{
    envelope: EncryptedSyncEnvelope;
    records: SyncRecord[];
    byteLength: number;
  }> = [];

  const queue = [...rawBatches];
  while (queue.length > 0) {
    const batch = queue.shift();
    if (!batch || batch.length === 0) continue;
    const envelope = params.encryptBatch(batch, recipientOpts);
    const byteLength = Buffer.byteLength(JSON.stringify(envelope), "utf8");
    if (byteLength > maxChunkBytes && batch.length > 1) {
      const mid = Math.ceil(batch.length / 2);
      queue.unshift(batch.slice(0, mid), batch.slice(mid));
      continue;
    }
    built.push({ envelope, records: batch, byteLength });
  }

  const totalChunks = built.length;
  return built.map((item, idx) => {
    const firstSeq = item.records[0]?.seq ?? 0;
    const lastSeq = item.records[item.records.length - 1]?.seq ?? firstSeq;
    return {
      envelope: item.envelope,
      chunkIndex: idx,
      totalChunks,
      recordCount: item.records.length,
      byteLength: item.byteLength,
      fromSeq: firstSeq,
      toSeq: lastSeq,
      hasMore: idx < totalChunks - 1,
    };
  });
}
