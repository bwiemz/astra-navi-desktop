import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import { withoutSecrets } from "../secrets.ts";
import { withoutUnseen } from "../unseen.ts";
import { extractPdfLiteralStrings, VaultRagIndex } from "../vaultRag.ts";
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

export interface FilesConnectorOptions {
  sources?: readonly string[];
  approvedRoots?: readonly string[];
  exclusionPolicy?: ExclusionPolicy;
  enabled?: boolean;
}

export class FilesConnector implements MemoryConnector {
  readonly kind = "files" as const;
  readonly enabled?: boolean;
  private readonly sources: readonly string[];
  private readonly approvedRoots: readonly string[];
  private readonly exclusionPolicy?: ExclusionPolicy;

  constructor(options: FilesConnectorOptions) {
    this.sources = options.sources ?? [];
    this.approvedRoots = options.approvedRoots ?? [];
    this.exclusionPolicy = options.exclusionPolicy;
    this.enabled = options.enabled;
  }

  async ingest(context: ConnectorContext = {}): Promise<ConnectorIngestResult> {
    if (this.enabled === false) {
      return {
        ingested: 0,
        skipped: 0,
        errors: ["files connector is disabled."],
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
      let rawText: string | null;
      if (extname(check.realPath).toLowerCase() === ".pdf") {
        rawText = extractPdfLiteralStrings(readFileSync(check.realPath));
      } else {
        rawText = readBoundedSourceText(check.realPath);
      }
      if (!rawText) {
        skipped += 1;
        errors.push(`Unreadable or binary file "${source}".`);
        continue;
      }
      const boundedRaw = rawText.slice(0, 4000);
      const screened = sanitizeAndScreenConnectorText(boundedRaw);
      if (!screened.ok) {
        skipped += 1;
        errors.push(screened.reason);
        continue;
      }
      const title = withoutSecrets(withoutUnseen(basename(check.realPath))).trim();
      const tags = ["files", basename(check.realPath).toLowerCase()];
      if (
        policy?.isExcluded({ path: check.realPath }) ||
        policy?.isMemoryExcluded({
          sourceUri: check.realPath,
          sourceExcerpt: title,
          tags,
          text: boundedRaw,
          points: [screened.text],
        })
      ) {
        skipped += 1;
        errors.push(`Skipped excluded file content in "${basename(source)}".`);
        continue;
      }
      const ts = new Date().toISOString();
      records.push({
        id: makeConnectorRecordId("files", check.realPath, ts, screened.text),
        sourceKind: "files",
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

    if (this.approvedRoots.length > 0) {
      const rag = new VaultRagIndex({
        approvedRoots: this.approvedRoots,
        exclusionPolicy: policy,
      });
      await rag.reindex();
    }

    return {
      ingested: records.length,
      skipped,
      errors,
      records,
    };
  }
}
