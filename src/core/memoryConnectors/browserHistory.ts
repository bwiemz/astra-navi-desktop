import { basename } from "node:path";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import { withoutSecrets } from "../secrets.ts";
import { withoutUnseen } from "../unseen.ts";
import {
  hasRawTraversalSegment,
  isSafeHttpUrl,
  makeConnectorRecordId,
  readBoundedSourceText,
  sanitizeAndScreenConnectorText,
  SourceIdentities,
  validateLocalSourcePath,
  type ConnectorContext,
  type ConnectorIngestResult,
  type MemoryConnector,
  type MemoryConnectorRecord,
} from "./types.ts";

export interface BrowserHistoryConnectorOptions {
  sources: readonly string[];
  exclusionPolicy?: ExclusionPolicy;
  enabled?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class BrowserHistoryConnector implements MemoryConnector {
  readonly kind = "browser" as const;
  readonly enabled?: boolean;
  private readonly sources: readonly string[];
  private readonly exclusionPolicy?: ExclusionPolicy;

  constructor(options: BrowserHistoryConnectorOptions) {
    this.sources = options.sources;
    this.exclusionPolicy = options.exclusionPolicy;
    this.enabled = options.enabled;
  }

  async ingest(context: ConnectorContext = {}): Promise<ConnectorIngestResult> {
    if (this.enabled === false) {
      return {
        ingested: 0,
        skipped: 0,
        errors: ["browser connector is disabled."],
        records: [],
      };
    }
    const policy = context.exclusionPolicy ?? this.exclusionPolicy;
    const records: MemoryConnectorRecord[] = [];
    const errors: string[] = [];
    let skipped = 0;

    for (const source of this.sources) {
      const check = validateLocalSourcePath(source, { ...context, exclusionPolicy: policy });
      if (!check.ok) {
        skipped += 1;
        errors.push(check.reason);
        continue;
      }
      const raw = readBoundedSourceText(check.realPath);
      if (!raw) {
        skipped += 1;
        errors.push(`Unreadable browser history "${basename(source)}".`);
        continue;
      }

      let entries: unknown[] = [];
      const trimmed = raw.trim();
      if (trimmed.startsWith("[")) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) entries = parsed;
        } catch {
          skipped += 1;
          errors.push(`Malformed browser history JSON in "${basename(source)}".`);
          continue;
        }
      } else {
        for (const line of trimmed.split(/\r?\n/)) {
          const clean = line.trim();
          if (!clean) continue;
          try {
            entries.push(JSON.parse(clean));
          } catch {
            skipped += 1;
            errors.push(`Malformed browser history line in "${basename(source)}".`);
          }
        }
      }

      const identities = new SourceIdentities();
      for (const entry of entries) {
        if (!isRecord(entry)) {
          skipped += 1;
          continue;
        }
        const rawUrl = typeof entry["url"] === "string" ? entry["url"].trim() : "";
        // A visit: the page and when it was visited (numbered when the time is missing).
        const visitedAt =
          typeof entry["visitedAt"] === "string"
            ? entry["visitedAt"]
            : typeof entry["timestamp"] === "string"
              ? entry["timestamp"]
              : "";
        const identity = identities.next(rawUrl, visitedAt);
        const title = typeof entry["title"] === "string" ? entry["title"].trim() : "";
        if (!rawUrl || hasRawTraversalSegment(rawUrl) || !isSafeHttpUrl(rawUrl)) {
          skipped += 1;
          errors.push(`Blocked unsafe or non-HTTP browser history URL "${rawUrl}".`);
          continue;
        }
        const composed = title ? `Visited ${title} (${rawUrl})` : `Visited ${rawUrl}`;
        if (
          policy?.isExcluded({ url: rawUrl }) ||
          policy?.isMemoryExcluded({
            sourceUri: rawUrl,
            text: composed,
            sourceExcerpt: title || undefined,
          })
        ) {
          skipped += 1;
          continue;
        }
        const screened = sanitizeAndScreenConnectorText(composed);
        if (!screened.ok) {
          skipped += 1;
          errors.push(screened.reason);
          continue;
        }
        const cleanUrl = withoutSecrets(withoutUnseen(rawUrl)).replace(/\s+/g, " ").trim();
        const cleanTitle = withoutSecrets(withoutUnseen(title)).replace(/\s+/g, " ").trim();
        const parsedTs = visitedAt ? Date.parse(visitedAt) : NaN;
        const ts = Number.isFinite(parsedTs)
          ? new Date(parsedTs).toISOString()
          : new Date().toISOString();
        records.push({
          id: makeConnectorRecordId("browser", ...identity),
          sourceKind: "browser",
          sourceUri: cleanUrl,
          title: cleanTitle || cleanUrl,
          text: screened.text,
          timestamp: ts,
          provenanceClass: "imported",
          trust: "untrusted",
          tainted: true,
          classification: "local-only",
          tags: ["browser", `url:${cleanUrl}`],
        });
      }
    }

    return {
      ingested: records.length,
      skipped,
      errors,
      records,
    };
  }
}
