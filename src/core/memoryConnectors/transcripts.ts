import { basename, extname } from "node:path";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import { withoutSecrets } from "../secrets.ts";
import { withoutUnseen } from "../unseen.ts";
import {
  makeConnectorRecordId,
  readBoundedSourceText,
  sanitizeAndScreenConnectorText,
  validateLocalSourcePath,
  type ConnectorContext,
  type ConnectorIngestResult,
  type MemoryConnector,
  type MemoryConnectorRecord,
} from "./types.ts";

export interface TranscriptConnectorOptions {
  sources: readonly string[];
  exclusionPolicy?: ExclusionPolicy;
  enabled?: boolean;
}

const VTT_CUE_RE = /\d{2}:\d{2}:\d{2}\.\d{3}\s+-->\s+\d{2}:\d{2}:\d{2}\.\d{3}/;
const SRT_CUE_RE = /\d{2}:\d{2}:\d{2},\d{3}\s+-->\s+\d{2}:\d{2}:\d{2},\d{3}/;

function parseVttCues(raw: string): string[] | null {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  if (!/^WEBVTT\b/i.test((lines[0] ?? "").trim())) {
    return null;
  }
  const spoken: string[] = [];
  let inCue = false;
  for (let i = 1; i < lines.length; i += 1) {
    const line = (lines[i] ?? "").trim();
    if (!line) {
      inCue = false;
      continue;
    }
    if (VTT_CUE_RE.test(line)) {
      inCue = true;
      continue;
    }
    if (inCue) {
      // Only strip standard WebVTT inline cue formatting/voice tags so prompt-override/ChatML
      // directives (`<|im_start|>`, `<system>`, `<tool_call>`) remain visible to screening.
      const cleanedCue = line
        .replace(/<\/?(?:v|c|b|i|u|ruby|rt|lang)(?:\.[^>\s]*)?(?:\s[^>]*)?>/gi, "")
        .replace(/<\d{2}:\d{2}(?::\d{2})?\.\d{3}>/g, "")
        .trim();
      spoken.push(cleanedCue);
    }
  }
  return spoken.filter(Boolean);
}

function parseSrtCues(raw: string): string[] | null {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const spoken: string[] = [];
  let hasCue = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^\d+$/.test(line)) continue;
    if (SRT_CUE_RE.test(line)) {
      hasCue = true;
      continue;
    }
    if (hasCue) spoken.push(line);
  }
  return hasCue ? spoken.filter(Boolean) : null;
}

export class TranscriptConnector implements MemoryConnector {
  readonly kind = "transcript" as const;
  readonly enabled?: boolean;
  private readonly sources: readonly string[];
  private readonly exclusionPolicy?: ExclusionPolicy;

  constructor(options: TranscriptConnectorOptions) {
    this.sources = options.sources;
    this.exclusionPolicy = options.exclusionPolicy;
    this.enabled = options.enabled;
  }

  async ingest(context: ConnectorContext = {}): Promise<ConnectorIngestResult> {
    if (this.enabled === false) {
      return {
        ingested: 0,
        skipped: 0,
        errors: ["transcript connector is disabled."],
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
        errors.push(`Unreadable transcript "${basename(source)}".`);
        continue;
      }

      const ext = extname(check.realPath).toLowerCase();
      let segments: string[] | null;
      if (ext === ".vtt") {
        segments = parseVttCues(raw);
      } else if (ext === ".srt") {
        segments = parseSrtCues(raw);
      } else {
        segments = raw
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
      }

      if (!segments || segments.length === 0) {
        skipped += 1;
        errors.push(`Malformed or empty transcript "${basename(source)}".`);
        continue;
      }

      const rawJoined = segments.join(" ");
      const screened = sanitizeAndScreenConnectorText(rawJoined);
      if (!screened.ok) {
        skipped += 1;
        errors.push(screened.reason);
        continue;
      }
      const title = withoutSecrets(withoutUnseen(basename(check.realPath))).trim();
      const tags = ["transcript", basename(check.realPath).toLowerCase()];
      if (
        policy?.isExcluded({ path: check.realPath }) ||
        policy?.isMemoryExcluded({
          sourceUri: check.realPath,
          sourceExcerpt: title,
          tags,
          text: rawJoined,
          points: [screened.text],
        })
      ) {
        skipped += 1;
        errors.push(`Skipped excluded transcript content in "${basename(source)}".`);
        continue;
      }
      const ts = new Date().toISOString();
      records.push({
        id: makeConnectorRecordId("transcript", check.realPath, ts, screened.text),
        sourceKind: "transcript",
        sourceUri: check.realPath,
        title,
        text: screened.text,
        timestamp: ts,
        provenanceClass: "imported",
        trust: "untrusted",
        tainted: true,
        classification: "local-only",
        tags,
      });
    }

    return {
      ingested: records.length,
      skipped,
      errors,
      records,
    };
  }
}
