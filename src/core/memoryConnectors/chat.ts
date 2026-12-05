import { basename } from "node:path";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import { withoutSecrets } from "../secrets.ts";
import { withoutUnseen } from "../unseen.ts";
import {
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

export interface ChatConnectorOptions {
  sources: readonly string[];
  exclusionPolicy?: ExclusionPolicy;
  enabled?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A field of a chat item as text: a string as it is, a number written out, else "". */
function fieldText(item: Record<string, unknown>, ...names: readonly string[]): string {
  for (const name of names) {
    const value = item[name];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return "";
}

export class ChatConnector implements MemoryConnector {
  readonly kind = "chat" as const;
  readonly enabled?: boolean;
  private readonly sources: readonly string[];
  private readonly exclusionPolicy?: ExclusionPolicy;

  constructor(options: ChatConnectorOptions) {
    this.sources = options.sources;
    this.exclusionPolicy = options.exclusionPolicy;
    this.enabled = options.enabled;
  }

  async ingest(context: ConnectorContext = {}): Promise<ConnectorIngestResult> {
    if (this.enabled === false) {
      return {
        ingested: 0,
        skipped: 0,
        errors: ["chat connector is disabled."],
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
        errors.push(`Unreadable chat log "${basename(source)}".`);
        continue;
      }

      const items: unknown[] = [];
      const trimmed = raw.trim();
      if (trimmed.startsWith("[")) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) items.push(...parsed);
        } catch {
          skipped += 1;
          errors.push(`Malformed JSON chat array in "${basename(source)}".`);
          continue;
        }
      } else {
        for (const line of trimmed.split(/\r?\n/)) {
          const clean = line.trim();
          if (!clean) continue;
          try {
            items.push(JSON.parse(clean));
          } catch {
            skipped += 1;
            errors.push(`Malformed JSONL chat line in "${basename(source)}".`);
          }
        }
      }

      const identities = new SourceIdentities();
      for (const item of items) {
        if (!isRecord(item)) {
          skipped += 1;
          continue;
        }
        // What the message is in its file: its id, or else who wrote it where and when.
        const messageId = fieldText(item, "id", "message_id", "messageId");
        const identity = identities.next(
          ...(messageId
            ? ["id", messageId]
            : [
                "at",
                fieldText(item, "ts", "timestamp"),
                fieldText(item, "sender"),
                fieldText(item, "channel"),
              ]),
        );
        const textRaw =
          typeof item["text"] === "string"
            ? item["text"]
            : typeof item["message"] === "string"
              ? item["message"]
              : "";
        if (!textRaw.trim()) {
          skipped += 1;
          errors.push(`Missing chat message text in "${basename(source)}".`);
          continue;
        }
        const sender = withoutSecrets(
          withoutUnseen(typeof item["sender"] === "string" ? item["sender"] : ""),
        )
          .replace(/\s+/g, " ")
          .trim();
        const channel = withoutSecrets(
          withoutUnseen(typeof item["channel"] === "string" ? item["channel"] : ""),
        )
          .replace(/\s+/g, " ")
          .trim();
        if (sender && policy?.isExcluded({ app: sender })) {
          skipped += 1;
          continue;
        }
        const composed = [
          channel ? `[${channel}]` : "",
          sender ? `${sender}:` : "",
          textRaw.trim(),
        ]
          .filter(Boolean)
          .join(" ");
        const screened = sanitizeAndScreenConnectorText(composed);
        if (!screened.ok) {
          skipped += 1;
          errors.push(screened.reason);
          continue;
        }
        const tags = ["chat", basename(check.realPath).toLowerCase()];
        if (
          policy?.isExcluded({ app: channel }) ||
          policy?.isMemoryExcluded({
            sourceUri: check.realPath,
            sourceExcerpt: channel || undefined,
            tags,
            text: composed,
            points: [textRaw.trim(), sender, channel, screened.text].filter(Boolean),
          })
        ) {
          skipped += 1;
          errors.push(`Skipped excluded chat message in "${basename(source)}".`);
          continue;
        }
        const rawTs =
          typeof item["ts"] === "string"
            ? item["ts"]
            : typeof item["timestamp"] === "string"
              ? item["timestamp"]
              : "";
        const parsedTs = rawTs ? Date.parse(rawTs) : NaN;
        const ts = Number.isFinite(parsedTs)
          ? new Date(parsedTs).toISOString()
          : new Date().toISOString();
        records.push({
          id: makeConnectorRecordId("chat", check.realPath, ...identity),
          sourceKind: "chat",
          sourceUri: check.realPath,
          title: channel || basename(check.realPath),
          text: screened.text,
          timestamp: ts,
          provenanceClass: "imported",
          trust: "untrusted",
          tainted: true,
          classification: "local-only",
          tags,
          metadata: { sender, channel },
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
