import type { EncryptedStore } from "../encryptedStore.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import { tokenize, type MemoryStore } from "../memory.ts";
import { withoutSecrets } from "../secrets.ts";
import { ftsQuery, type HerStore } from "../store.ts";
import { withoutUnseen } from "../unseen.ts";
import type {
  ConnectorContext,
  ConnectorIngestResult,
  ConnectorKind,
  MemoryConnector,
  MemoryConnectorRecord,
} from "./types.ts";

export * from "./types.ts";
export { FilesConnector, type FilesConnectorOptions } from "./files.ts";
export { EmailConnector, type EmailConnectorOptions } from "./email.ts";
export { ChatConnector, type ChatConnectorOptions } from "./chat.ts";
export {
  BrowserHistoryConnector,
  type BrowserHistoryConnectorOptions,
} from "./browserHistory.ts";
export { CalendarConnector, type CalendarConnectorOptions } from "./calendar.ts";
export { TranscriptConnector, type TranscriptConnectorOptions } from "./transcripts.ts";
export {
  ScreenTimelineConnector,
  type ScreenTimelineConnectorOptions,
  type ScreenTimelineEntry,
} from "./screenTimeline.ts";
export { registerMemorySubsystem, type MemorySubsystemDeps } from "../memoryExport.ts";

export interface MemoryConnectorManagerOptions {
  dataDir: string;
  memoryStore: MemoryStore;
  store?: HerStore;
  encryptedStore?: EncryptedStore;
  exclusionPolicy?: ExclusionPolicy;
  connectors: readonly MemoryConnector[];
  workspaceDir?: string;
}

function sanitizeMetadataValue(value: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
  if (depth > 24) return undefined;
  if (typeof value === "string") {
    return withoutSecrets(withoutUnseen(value)).replace(/\s+/g, " ").trim();
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return undefined;
    seen.add(value);
    return value.map((item) => sanitizeMetadataValue(item, seen, depth + 1));
  }
  if (typeof value === "object" && value !== null) {
    if (seen.has(value)) return undefined;
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeMetadataValue(v, seen, depth + 1);
    }
    return out;
  }
  return value;
}

const MAX_META_LEAF_DEPTH = 24;
const MAX_META_LEAF_COUNT = 4096;

function collectNestedMetadataStrings(
  value: unknown,
  stringsOut: string[],
  appsOut: string[],
  seen = new WeakSet<object>(),
  depth = 0,
  keyHint?: string,
): void {
  if (depth > MAX_META_LEAF_DEPTH || stringsOut.length >= MAX_META_LEAF_COUNT) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed) {
      stringsOut.push(trimmed);
      if (keyHint && /^(?:app|application|window)$/i.test(keyHint)) {
        appsOut.push(trimmed);
      }
    }
    return;
  }
  if (typeof value !== "object" || value === null) return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      collectNestedMetadataStrings(item, stringsOut, appsOut, seen, depth + 1);
      if (stringsOut.length >= MAX_META_LEAF_COUNT) break;
    }
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    collectNestedMetadataStrings(v, stringsOut, appsOut, seen, depth + 1, k);
    if (stringsOut.length >= MAX_META_LEAF_COUNT) break;
  }
}

function isConnectorRecordExcluded(
  policy: ExclusionPolicy | undefined,
  record: MemoryConnectorRecord,
): boolean {
  if (!policy) return false;
  const metaStrings: string[] = [];
  const metaApps: string[] = [];
  if (record.metadata) {
    collectNestedMetadataStrings(record.metadata, metaStrings, metaApps);
  }
  if (
    policy.isMemoryExcluded({
      sourceUri: record.sourceUri,
      sourceExcerpt: record.title,
      tags: record.tags,
      text: record.text,
      points: metaStrings.length > 0 ? metaStrings : undefined,
    })
  ) {
    return true;
  }
  for (const app of metaApps) {
    if (policy.isExcluded({ app })) return true;
  }
  for (const leaf of metaStrings) {
    if (policy.isExcluded({ path: leaf, url: leaf })) return true;
  }
  return false;
}

export class MemoryConnectorManager {
  readonly dataDir: string;
  private readonly memoryStore: MemoryStore;
  private readonly store?: HerStore;
  private readonly encryptedStore?: EncryptedStore;
  private exclusionPolicy?: ExclusionPolicy;
  private readonly connectors: readonly MemoryConnector[];
  private readonly workspaceDir?: string;
  private readonly indexedRecords = new Map<string, MemoryConnectorRecord>();

  constructor(options: MemoryConnectorManagerOptions) {
    this.dataDir = options.dataDir;
    this.memoryStore = options.memoryStore;
    this.store = options.store;
    this.encryptedStore = options.encryptedStore ?? options.store?.getEncryptedStore() ?? undefined;
    this.exclusionPolicy = options.exclusionPolicy;
    this.connectors = options.connectors;
    this.workspaceDir = options.workspaceDir;
  }

  setExclusionPolicy(policy: ExclusionPolicy | undefined): void {
    this.exclusionPolicy = policy;
  }

  async ingestAll(): Promise<ConnectorIngestResult> {
    const allRecords: MemoryConnectorRecord[] = [];
    const errors: string[] = [];
    let skipped = 0;

    const context: ConnectorContext = {
      exclusionPolicy: this.exclusionPolicy,
      workspaceDir: this.workspaceDir,
    };

    if (this.store && this.store.isOpen) {
      this.store.ensureM2Tables();
    }

    for (const connector of this.connectors) {
      const res = await connector.ingest(context);
      skipped += res.skipped;
      errors.push(...res.errors);

      for (const record of res.records) {
        if (isConnectorRecordExcluded(this.exclusionPolicy, record)) {
          skipped += 1;
          continue;
        }

        const kind =
          record.sourceKind === "calendar" || record.sourceKind === "transcript"
            ? "episode"
            : "fact";
        try {
          await this.memoryStore.save({
            kind,
            text: `${record.text} (${record.sourceUri})`,
            source: "imported",
            provenanceClass: record.provenanceClass,
            reason: `Ingested via ${record.sourceKind} connector`,
            sourceExcerpt: `${record.sourceUri} — ${record.text}`.slice(0, 240),
            tags: [...new Set([record.sourceKind, record.sourceUri, ...record.tags])],
            validFrom: record.timestamp,
            ingestedAt: record.timestamp,
            enforcePoisonCheck: true,
          });
        } catch (error) {
          skipped += 1;
          errors.push(error instanceof Error ? error.message : String(error));
          continue;
        }

        const sanitizedTags = record.tags.map((t) =>
          withoutSecrets(withoutUnseen(t)).replace(/\s+/g, " ").trim(),
        );
        const sanitizedMeta = record.metadata
          ? (sanitizeMetadataValue(record.metadata) as Record<string, unknown>)
          : undefined;
        const cleanRecord: MemoryConnectorRecord = {
          ...record,
          ...(record.title
            ? { title: withoutSecrets(withoutUnseen(record.title)).replace(/\s+/g, " ").trim() }
            : {}),
          tags: sanitizedTags,
          ...(sanitizedMeta ? { metadata: sanitizedMeta } : {}),
        };

        this.indexedRecords.set(cleanRecord.id, cleanRecord);
        if (this.store && this.store.isOpen) {
          const enc = this.encryptedStore ?? this.store.getEncryptedStore() ?? undefined;
          const storedSourceUri = enc
            ? enc.sealField(cleanRecord.sourceUri, `conn:${cleanRecord.id}:source_uri`)
            : cleanRecord.sourceUri;
          const storedText = enc
            ? enc.sealField(cleanRecord.text, `conn:${cleanRecord.id}:text`)
            : cleanRecord.text;
          const storedTitle =
            enc && cleanRecord.title
              ? enc.sealField(cleanRecord.title, `conn:${cleanRecord.id}:title`)
              : (cleanRecord.title ?? "");
          const tagsJson = JSON.stringify(cleanRecord.tags);
          const storedTagsJson = enc
            ? enc.sealField(tagsJson, `conn:${cleanRecord.id}:tags`)
            : tagsJson;
          const metaJson = JSON.stringify(cleanRecord.metadata ?? {});
          const storedMetaJson = enc
            ? enc.sealField(metaJson, `conn:${cleanRecord.id}:metadata`)
            : metaJson;
          this.store.run(
            `INSERT OR REPLACE INTO connector_items (
              id, source_kind, source_uri, timestamp, title, text, provenance_class, tags_json, metadata_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            cleanRecord.id,
            cleanRecord.sourceKind,
            storedSourceUri,
            cleanRecord.timestamp,
            storedTitle,
            storedText,
            cleanRecord.provenanceClass,
            storedTagsJson,
            storedMetaJson,
          );
          this.store.run("DELETE FROM connector_words WHERE id = ?", cleanRecord.id);
          const rawForIndex = `${cleanRecord.title ?? ""} ${cleanRecord.text} ${cleanRecord.sourceUri}`;
          const words = enc
            ? tokenize(rawForIndex).map((t) => enc.blindToken(t)).filter(Boolean).join(" ")
            : `${rawForIndex} ${tokenize(rawForIndex).join(" ")}`.trim();
          if (words) {
            this.store.run("INSERT INTO connector_words (id, words) VALUES (?, ?)", cleanRecord.id, words);
          }
        }
        allRecords.push(cleanRecord);
      }
    }

    return {
      ingested: allRecords.length,
      skipped,
      errors,
      records: allRecords,
    };
  }

  search(
    query: string,
    limit = 10,
    exclusionOverride?: ExclusionPolicy,
  ): MemoryConnectorRecord[] {
    const policy = exclusionOverride ?? this.exclusionPolicy;
    const tokens = tokenize(query);
    if (tokens.length === 0) return [];
    const safeLimit = Math.max(1, Math.min(50, Math.round(limit)));

    const candidates = new Map<string, MemoryConnectorRecord>();
    for (const rec of this.indexedRecords.values()) {
      candidates.set(rec.id, rec);
    }

    if (this.store && this.store.isOpen && this.store.hasTable("connector_items")) {
      const enc = this.encryptedStore ?? this.store.getEncryptedStore() ?? undefined;
      const ftsTokens = enc ? tokens.map((t) => enc.blindToken(t)).filter(Boolean) : tokens;
      const expr = ftsQuery(ftsTokens);
      if (expr && this.store.hasTable("connector_words")) {
        const matched = this.store.all<{ id: string }>(
          "SELECT id FROM connector_words WHERE connector_words MATCH ? LIMIT 40",
          expr,
        );
        for (const row of matched) {
          if (candidates.has(row.id)) continue;
          const item = this.store.one<{
            id: string;
            source_kind: string;
            source_uri: string;
            timestamp: string;
            title: string;
            text: string;
            provenance_class: string;
            tags_json: string;
            metadata_json: string;
          }>(
            "SELECT id, source_kind, source_uri, timestamp, title, text, provenance_class, tags_json, metadata_json FROM connector_items WHERE id = ?",
            row.id,
          );
          if (!item) continue;
          const decode = (val: string, ctx: string): string =>
            enc && val && enc.isSealedField(val) ? enc.unsealField(val, ctx) : val;
          const decodedSourceUri = decode(item.source_uri, `conn:${item.id}:source_uri`);
          const decodedText = decode(item.text, `conn:${item.id}:text`);
          const decodedTitle = decode(item.title, `conn:${item.id}:title`);
          const decodedTagsJson = decode(item.tags_json, `conn:${item.id}:tags`);
          const decodedMetaJson = decode(item.metadata_json, `conn:${item.id}:metadata`);
          let parsedTags: string[] = [];
          try {
            const rawTags = JSON.parse(decodedTagsJson);
            if (Array.isArray(rawTags)) parsedTags = rawTags.filter((t): t is string => typeof t === "string");
          } catch {
            parsedTags = [];
          }
          let parsedMeta: Record<string, unknown> | undefined;
          try {
            const rawMeta = JSON.parse(decodedMetaJson);
            if (typeof rawMeta === "object" && rawMeta !== null && !Array.isArray(rawMeta)) {
              parsedMeta = rawMeta as Record<string, unknown>;
            }
          } catch {
            parsedMeta = undefined;
          }
          candidates.set(item.id, {
            id: item.id,
            sourceKind: item.source_kind as ConnectorKind,
            sourceUri: decodedSourceUri,
            title: decodedTitle || undefined,
            text: decodedText,
            timestamp: item.timestamp,
            provenanceClass: item.provenance_class as MemoryConnectorRecord["provenanceClass"],
            tags: parsedTags,
            ...(parsedMeta && Object.keys(parsedMeta).length > 0 ? { metadata: parsedMeta } : {}),
          });
        }
      }
    }

    const qSet = new Set(tokens);
    const scored: { rec: MemoryConnectorRecord; score: number }[] = [];
    for (const rec of candidates.values()) {
      if (isConnectorRecordExcluded(policy, rec)) {
        continue;
      }
      const hay = new Set(tokenize(`${rec.title ?? ""} ${rec.text} ${rec.sourceUri}`));
      let hits = 0;
      for (const t of qSet) if (hay.has(t)) hits += 1;
      if (hits > 0) scored.push({ rec, score: hits / qSet.size });
    }
    return scored
      .sort((a, b) => b.score - a.score || b.rec.timestamp.localeCompare(a.rec.timestamp))
      .slice(0, safeLimit)
      .map((entry) => entry.rec);
  }
}
