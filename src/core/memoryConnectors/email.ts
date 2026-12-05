import { basename } from "node:path";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import { detectMemoryPoisoning } from "../memory.ts";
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

export interface EmailConnectorOptions {
  sources: readonly string[];
  exclusionPolicy?: ExclusionPolicy;
  enabled?: boolean;
}

interface ParsedEmail {
  from: string;
  to: string;
  subject: string;
  date: string;
  /** The Message-ID header, without its angle brackets; "" when there is none. */
  messageId: string;
  body: string;
}

/**
 * The most of an email's body kept, in characters. A personal email is nearly always shorter;
 * what is longer is mostly a newsletter's markup or an attachment written out as text, which
 * would otherwise be kept whole (up to a source file's 8 MB) as one item.
 */
export const MAX_EMAIL_BODY_CHARS = 8000;

/** A body cut to `MAX_EMAIL_BODY_CHARS`, with a mark saying how much was left out. */
function boundedBody(body: string): { body: string; truncated: boolean } {
  if (body.length <= MAX_EMAIL_BODY_CHARS) return { body, truncated: false };
  const kept = body.slice(0, MAX_EMAIL_BODY_CHARS);
  return {
    body: `${kept} [… the rest of this email, ${body.length - kept.length} more characters, was not kept]`,
    truncated: true,
  };
}

function parseSingleEmailMessage(raw: string): ParsedEmail | null {
  const normalized = raw.replace(/\r\n/g, "\n");
  const splitIdx = normalized.indexOf("\n\n");
  const headerBlock = splitIdx >= 0 ? normalized.slice(0, splitIdx) : normalized;
  const body = splitIdx >= 0 ? normalized.slice(splitIdx + 2) : "";

  // Unfold RFC 2822 header continuation lines
  const unfolded = headerBlock.replace(/\n[ \t]+/g, " ");
  const headers = new Map<string, string>();
  for (const line of unfolded.split("\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    if (!/^[a-z0-9-]+$/.test(name)) continue;
    headers.set(name, line.slice(colon + 1).trim());
  }

  const from = headers.get("from") ?? "";
  const subject = headers.get("subject") ?? "";
  const date = headers.get("date") ?? "";
  const to = headers.get("to") ?? "";
  const messageId = (headers.get("message-id") ?? "")
    .replace(/^\s*<|>\s*$/g, "")
    .trim()
    .slice(0, 300);
  if (!from && !subject) {
    return null;
  }
  const cleanBody = body.replace(/\s+/g, " ").trim();
  if (!subject && !cleanBody) {
    return null;
  }
  return { from, to, subject, date, messageId, body: cleanBody };
}

function splitMboxMessages(raw: string): string[] {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const messages: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (line.startsWith("From ") && current.length > 0) {
      messages.push(current.join("\n"));
      current = [];
      continue;
    }
    if (line.startsWith("From ") && current.length === 0) {
      continue;
    }
    current.push(line);
  }
  if (current.length > 0) messages.push(current.join("\n"));
  return messages;
}

export class EmailConnector implements MemoryConnector {
  readonly kind = "email" as const;
  readonly enabled?: boolean;
  private readonly sources: readonly string[];
  private readonly exclusionPolicy?: ExclusionPolicy;

  constructor(options: EmailConnectorOptions) {
    this.sources = options.sources;
    this.exclusionPolicy = options.exclusionPolicy;
    this.enabled = options.enabled;
  }

  async ingest(context: ConnectorContext = {}): Promise<ConnectorIngestResult> {
    if (this.enabled === false) {
      return {
        ingested: 0,
        skipped: 0,
        errors: ["email connector is disabled."],
        records: [],
      };
    }
    const policy = context.exclusionPolicy ?? this.exclusionPolicy;
    const records: MemoryConnectorRecord[] = [];
    const errors: string[] = [];
    let skipped = 0;
    let truncated = 0;

    for (const source of this.sources) {
      const check = validateLocalSourcePath(source, { ...context, exclusionPolicy: policy });
      if (!check.ok) {
        skipped += 1;
        errors.push(check.reason);
        continue;
      }
      const raw = readBoundedSourceText(check.realPath);
      if (!raw || raw.includes("\uFFFD")) {
        skipped += 1;
        errors.push(`Malformed or binary email file "${basename(source)}".`);
        continue;
      }

      const chunks = source.toLowerCase().endsWith(".mbox") ? splitMboxMessages(raw) : [raw];
      let validInFile = 0;
      let skippedInFile = 0;
      const identities = new SourceIdentities();
      for (const chunk of chunks) {
        const parsed = parseSingleEmailMessage(chunk);
        if (!parsed) continue;
        // What the message is in its file: its Message-ID, or else its headers.
        const identity = identities.next(
          ...(parsed.messageId
            ? ["id", parsed.messageId]
            : ["headers", parsed.from, parsed.to, parsed.date, parsed.subject]),
        );
        const bounded = boundedBody(parsed.body);
        const composed = [
          parsed.subject ? `Email Subject: ${parsed.subject}` : "",
          parsed.from ? `From: ${parsed.from}` : "",
          bounded.body,
        ]
          .filter(Boolean)
          .join(" — ");
        const screened = sanitizeAndScreenConnectorText(composed);
        if (!screened.ok) {
          skipped += 1;
          skippedInFile += 1;
          errors.push(screened.reason);
          continue;
        }
        const cleanFrom = withoutSecrets(withoutUnseen(parsed.from)).replace(/\s+/g, " ").trim();
        const cleanTo = withoutSecrets(withoutUnseen(parsed.to)).replace(/\s+/g, " ").trim();
        const cleanSubject = withoutSecrets(withoutUnseen(parsed.subject))
          .replace(/\s+/g, " ")
          .trim();
        if (cleanTo && detectMemoryPoisoning(cleanTo).poisoned) {
          skipped += 1;
          skippedInFile += 1;
          errors.push("Blocked poisoned email recipient header.");
          continue;
        }
        const tags = ["email", basename(check.realPath).toLowerCase()];
        if (
          policy?.isMemoryExcluded({
            sourceUri: check.realPath,
            sourceExcerpt: parsed.subject || cleanSubject || undefined,
            tags,
            text: composed,
            points: [
              parsed.from,
              parsed.to,
              parsed.subject,
              cleanFrom,
              cleanTo,
              cleanSubject,
              screened.text,
            ].filter(Boolean),
          })
        ) {
          skipped += 1;
          skippedInFile += 1;
          errors.push(`Skipped excluded email content in "${basename(source)}".`);
          continue;
        }
        const parsedDate = parsed.date ? Date.parse(parsed.date) : NaN;
        const ts = Number.isFinite(parsedDate)
          ? new Date(parsedDate).toISOString()
          : new Date().toISOString();
        if (bounded.truncated) truncated += 1;
        records.push({
          id: makeConnectorRecordId("email", check.realPath, ...identity),
          sourceKind: "email",
          sourceUri: check.realPath,
          title: cleanSubject || basename(check.realPath),
          text: screened.text,
          timestamp: ts,
          provenanceClass: "imported",
          trust: "untrusted",
          tainted: true,
          classification: "local-only",
          tags,
          metadata: {
            from: cleanFrom,
            to: cleanTo,
            subject: cleanSubject,
          },
        });
        validInFile += 1;
      }
      if (validInFile === 0 && skippedInFile === 0) {
        skipped += 1;
        errors.push(`No valid email headers/content in "${basename(source)}".`);
      }
    }

    return {
      ingested: records.length,
      skipped,
      errors,
      records,
      ...(truncated > 0 ? { truncated } : {}),
    };
  }
}
