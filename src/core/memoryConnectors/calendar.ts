import { basename } from "node:path";
import { parseCalendar, type WallTime } from "../calendarFile.ts";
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

export interface CalendarConnectorOptions {
  sources: readonly string[];
  exclusionPolicy?: ExclusionPolicy;
  enabled?: boolean;
}

function wallTimeToIso(w: WallTime): string {
  const d =
    w.zone === "UTC"
      ? new Date(Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second))
      : new Date(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return Number.isFinite(d.getTime()) ? d.toISOString() : new Date().toISOString();
}

/** A wall time as written in the file, the same on every reading (no clock, no local zone). */
function wallTimeKey(w: WallTime): string {
  return JSON.stringify([w.year, w.month, w.day, w.hour, w.minute, w.second, w.zone, w.dateOnly]);
}

export class CalendarConnector implements MemoryConnector {
  readonly kind = "calendar" as const;
  readonly enabled?: boolean;
  private readonly sources: readonly string[];
  private readonly exclusionPolicy?: ExclusionPolicy;

  constructor(options: CalendarConnectorOptions) {
    this.sources = options.sources;
    this.exclusionPolicy = options.exclusionPolicy;
    this.enabled = options.enabled;
  }

  async ingest(context: ConnectorContext = {}): Promise<ConnectorIngestResult> {
    if (this.enabled === false) {
      return {
        ingested: 0,
        skipped: 0,
        errors: ["calendar connector is disabled."],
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
      if (!raw || !/^\s*BEGIN:VCALENDAR/i.test(raw.slice(0, 4096))) {
        skipped += 1;
        errors.push(`Invalid iCalendar payload in "${basename(source)}".`);
        continue;
      }

      const events = parseCalendar(raw);
      const identities = new SourceIdentities();
      for (const ev of events) {
        const startIso = wallTimeToIso(ev.start);
        // An event in its file: its UID and the occurrence it replaces, if any (a moved or
        // retitled event keeps its UID); without a UID, when it starts and what it is called.
        const identity = identities.next(
          ...(ev.uid
            ? ["uid", ev.uid, ev.replaces ? wallTimeKey(ev.replaces) : ""]
            : ["start", wallTimeKey(ev.start), ev.title]),
        );
        const composed = [
          `Calendar event: ${ev.title}`,
          ev.location ? `Location: ${ev.location}` : "",
          `Start: ${startIso}`,
        ]
          .filter(Boolean)
          .join(" — ");
        const screened = sanitizeAndScreenConnectorText(composed);
        if (!screened.ok) {
          skipped += 1;
          errors.push(screened.reason);
          continue;
        }
        const cleanTitle = withoutSecrets(withoutUnseen(ev.title)).replace(/\s+/g, " ").trim();
        const cleanLocation = ev.location
          ? withoutSecrets(withoutUnseen(ev.location)).replace(/\s+/g, " ").trim()
          : "";
        const cleanUid = withoutSecrets(withoutUnseen(ev.uid)).replace(/\s+/g, " ").trim();
        const tags = ["calendar", basename(check.realPath).toLowerCase()];
        if (
          policy?.isMemoryExcluded({
            sourceUri: check.realPath,
            sourceExcerpt: cleanTitle || ev.title || undefined,
            tags,
            text: composed,
            points: [
              ev.title,
              ev.location ?? "",
              ev.uid,
              cleanTitle,
              cleanLocation,
              cleanUid,
              screened.text,
            ].filter(Boolean),
          })
        ) {
          skipped += 1;
          errors.push(`Skipped excluded calendar event in "${basename(source)}".`);
          continue;
        }
        records.push({
          id: makeConnectorRecordId("calendar", check.realPath, ...identity),
          sourceKind: "calendar",
          sourceUri: check.realPath,
          title: cleanTitle || basename(check.realPath),
          text: screened.text,
          timestamp: startIso,
          provenanceClass: "imported",
          trust: "untrusted",
          tainted: true,
          classification: "local-only",
          tags,
          metadata: {
            uid: cleanUid,
            location: cleanLocation,
            allDay: ev.start.dateOnly,
          },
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
