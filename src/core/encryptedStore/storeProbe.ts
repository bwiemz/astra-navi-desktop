import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import {
  extractSealedEnvelopesFromWal,
  hasSqliteWalHeader,
  isCipherAuthFailure,
  isSetAsideNoteText,
  readFileNoFollowSync,
  walContainsSealedMarker,
  withSqliteProbeHandle,
} from "../cryptoPrimitives.ts";
import type { SqliteProbeOps } from "./types.ts";

/** How many of her sealed files open with the key in hand, and the names of those that do not. */
export function sealedFilesByWhetherTheyOpenSync(
  dataDir: string,
  unseal: (envelopeInput: string, expectedContext?: string) => Buffer,
): { opened: number; unopened: string[] } {
  let opened = 0;
  const unopened: string[] = [];
  if (!existsSync(dataDir)) return { opened, unopened };
  for (const entry of readdirSync(dataDir, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name.endsWith(".tmp") || !entry.name.endsWith(".enc")) continue;
    try {
      const raw = readFileNoFollowSync(join(dataDir, entry.name)).toString("utf8");
      if (isSetAsideNoteText(raw)) continue;
      unseal(raw, entry.name);
      opened += 1;
    } catch {
      unopened.push(entry.name);
    }
  }
  return { opened, unopened: unopened.sort() };
}

/**
 * Opens `raw`, the file `name` of her data folder, to check her key. One that is not an
 * envelope at all (a readable file, another program's) is refused by its name alone, never
 * its path; one that is an envelope and does not open is left to the caller to judge (the
 * wrong key, or a damaged file).
 */
export function unsealToCheckSync(
  raw: string,
  name: string,
  unseal: (envelopeInput: string, expectedContext?: string) => Buffer,
): void {
  try {
    unseal(raw, name);
  } catch (error) {
    if (isCipherAuthFailure(error)) throw error;
    const reason = error instanceof Error ? error.message.replace(/\.$/, "") : String(error);
    throw new Error(
      `"${name}" in her data folder does not open as one of her sealed files (${reason}). If it is not one of hers, move it out of the folder and try again. Nothing was changed.`,
      { cause: error },
    );
  }
}

/** Verifies encrypted rows across `her.db` tables and uncheckpointed WAL envelopes. */
export function verifySqliteAndWalAccess(dataDir: string, ops: SqliteProbeOps): void {
  const dbPath = join(dataDir, "her.db");
  if (!existsSync(dbPath)) return;

  const verifiedPrefixes = new Set<string>();
  const walPath = `${dbPath}-wal`;
  let decrypting = false;
  const probe = withSqliteProbeHandle(dbPath, (db) => {
    const tables = new Set(
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as { name?: unknown }[]
      )
        .map((row) => (typeof row.name === "string" ? row.name : ""))
        .filter(Boolean),
    );

    if (tables.has("turns")) {
      const row = db
        .prepare(
          "SELECT id, said, reply FROM turns WHERE said LIKE 'enc:v1:%' OR reply LIKE 'enc:v1:%' LIMIT 1",
        )
        .get() as { id: number; said: string; reply: string } | undefined;
      if (row) {
        decrypting = true;
        if (typeof row.said === "string" && ops.isSealedField(row.said)) {
          ops.unsealTurnFieldForMigration(row.said, row.id, "said");
        }
        if (typeof row.reply === "string" && ops.isSealedField(row.reply)) {
          ops.unsealTurnFieldForMigration(row.reply, row.id, "reply");
        }
        decrypting = false;
        verifiedPrefixes.add("turn");
      }
    }

    if (tables.has("memory_facts")) {
      const row = db
        .prepare(
          "SELECT id, subject, field, value, text, quarantine_reason FROM memory_facts WHERE text LIKE 'enc:v1:%' OR subject LIKE 'enc:v1:%' OR field LIKE 'enc:v1:%' OR value LIKE 'enc:v1:%' OR quarantine_reason LIKE 'enc:v1:%' LIMIT 1",
        )
        .get() as
        | {
            id: string;
            subject: string;
            field: string;
            value: string;
            text: string;
            quarantine_reason: string | null;
          }
        | undefined;
      if (row) {
        decrypting = true;
        if (typeof row.text === "string" && ops.isSealedField(row.text)) {
          ops.unsealField(row.text, `fact:${row.id}:text`);
        }
        if (typeof row.subject === "string" && ops.isSealedField(row.subject)) {
          ops.unsealField(row.subject, `fact:${row.id}:subject`);
        }
        if (typeof row.field === "string" && ops.isSealedField(row.field)) {
          ops.unsealField(row.field, `fact:${row.id}:field`);
        }
        if (typeof row.value === "string" && ops.isSealedField(row.value)) {
          ops.unsealField(row.value, `fact:${row.id}:value`);
        }
        if (typeof row.quarantine_reason === "string" && ops.isSealedField(row.quarantine_reason)) {
          ops.unsealField(row.quarantine_reason, `fact:${row.id}:quarantine_reason`);
        }
        decrypting = false;
        verifiedPrefixes.add("fact");
      }
    }

    if (tables.has("memory_edges")) {
      const row = db
        .prepare(
          "SELECT id, source_entity, relation, target_entity, namespace FROM memory_edges WHERE source_entity LIKE 'enc:v1:%' OR relation LIKE 'enc:v1:%' OR target_entity LIKE 'enc:v1:%' OR namespace LIKE 'enc:v1:%' LIMIT 1",
        )
        .get() as
        | {
            id: string;
            source_entity: string;
            relation: string;
            target_entity: string;
            namespace: string;
          }
        | undefined;
      if (row) {
        decrypting = true;
        if (typeof row.source_entity === "string" && ops.isSealedField(row.source_entity)) {
          ops.unsealField(row.source_entity, `edge:${row.id}:source`);
        }
        if (typeof row.relation === "string" && ops.isSealedField(row.relation)) {
          ops.unsealField(row.relation, `edge:${row.id}:relation`);
        }
        if (typeof row.target_entity === "string" && ops.isSealedField(row.target_entity)) {
          ops.unsealField(row.target_entity, `edge:${row.id}:target`);
        }
        if (typeof row.namespace === "string" && ops.isSealedField(row.namespace)) {
          ops.unsealField(row.namespace, `edge:${row.id}:namespace`);
        }
        decrypting = false;
        verifiedPrefixes.add("edge");
      }
    }

    if (tables.has("owner_rules")) {
      const row = db
        .prepare("SELECT id, text FROM owner_rules WHERE text LIKE 'enc:v1:%' LIMIT 1")
        .get() as { id: string; text: string } | undefined;
      if (row && typeof row.text === "string" && ops.isSealedField(row.text)) {
        decrypting = true;
        ops.unsealField(row.text, `owner_rule:${row.id}:text`);
        decrypting = false;
        verifiedPrefixes.add("owner_rule");
      }
    }

    if (tables.has("episodes")) {
      const row = db
        .prepare("SELECT id, summary FROM episodes WHERE summary LIKE 'enc:v1:%' LIMIT 1")
        .get() as { id: number; summary: string } | undefined;
      if (row && typeof row.summary === "string" && ops.isSealedField(row.summary)) {
        decrypting = true;
        ops.unsealField(row.summary, `ep:${row.id}:summary`);
        decrypting = false;
        verifiedPrefixes.add("ep_summary");
      }
    }

    if (tables.has("episode_contexts")) {
      const row = db
        .prepare(
          "SELECT episode_id, window_title, file_uri, calendar_event, participants_json, transcript_excerpt, url FROM episode_contexts WHERE window_title LIKE 'enc:v1:%' OR file_uri LIKE 'enc:v1:%' OR calendar_event LIKE 'enc:v1:%' OR participants_json LIKE 'enc:v1:%' OR transcript_excerpt LIKE 'enc:v1:%' OR url LIKE 'enc:v1:%' LIMIT 1",
        )
        .get() as
        | {
            episode_id: number;
            window_title: string;
            file_uri: string;
            calendar_event: string;
            participants_json: string;
            transcript_excerpt: string;
            url: string;
          }
        | undefined;
      if (row) {
        const fields: readonly [string, string][] = [
          [row.window_title, `ep:${row.episode_id}:window_title`],
          [row.file_uri, `ep:${row.episode_id}:file_uri`],
          [row.calendar_event, `ep:${row.episode_id}:calendar_event`],
          [row.participants_json, `ep:${row.episode_id}:participants`],
          [row.transcript_excerpt, `ep:${row.episode_id}:transcript`],
          [row.url, `ep:${row.episode_id}:url`],
        ];
        decrypting = true;
        for (const [val, ctx] of fields) {
          if (typeof val === "string" && ops.isSealedField(val)) {
            ops.unsealField(val, ctx);
          }
        }
        decrypting = false;
        verifiedPrefixes.add("ep_ctx");
      }
    }

    if (tables.has("connector_items")) {
      const row = db
        .prepare(
          "SELECT id, source_uri, title, text, tags_json, metadata_json FROM connector_items WHERE source_uri LIKE 'enc:v1:%' OR title LIKE 'enc:v1:%' OR text LIKE 'enc:v1:%' OR tags_json LIKE 'enc:v1:%' OR metadata_json LIKE 'enc:v1:%' LIMIT 1",
        )
        .get() as
        | {
            id: string;
            source_uri: string;
            title: string;
            text: string;
            tags_json: string;
            metadata_json: string;
          }
        | undefined;
      if (row) {
        const fields: readonly [string, string][] = [
          [row.source_uri, `conn:${row.id}:source_uri`],
          [row.title, `conn:${row.id}:title`],
          [row.text, `conn:${row.id}:text`],
          [row.tags_json, `conn:${row.id}:tags`],
          [row.metadata_json, `conn:${row.id}:metadata`],
        ];
        decrypting = true;
        for (const [val, ctx] of fields) {
          if (typeof val === "string" && ops.isSealedField(val)) {
            ops.unsealField(val, ctx);
          }
        }
        decrypting = false;
        verifiedPrefixes.add("conn");
      }
    }

    if (tables.has("screen_timeline")) {
      const row = db
        .prepare(
          "SELECT id, app, title, url, path FROM screen_timeline WHERE app LIKE 'enc:v1:%' OR title LIKE 'enc:v1:%' OR url LIKE 'enc:v1:%' OR path LIKE 'enc:v1:%' LIMIT 1",
        )
        .get() as
        | { id: number; app: string; title: string; url: string; path: string }
        | undefined;
      if (row) {
        const fields: readonly [string, string][] = [
          [row.app, `st:${row.id}:app`],
          [row.title, `st:${row.id}:title`],
          [row.url, `st:${row.id}:url`],
          [row.path, `st:${row.id}:path`],
        ];
        decrypting = true;
        for (const [val, ctx] of fields) {
          if (typeof val === "string" && ops.isSealedField(val)) {
            ops.unsealField(val, ctx);
          }
        }
        decrypting = false;
        verifiedPrefixes.add("st");
      }
    }

    if (tables.has("actions")) {
      const row = db
        .prepare("SELECT id, detail FROM actions WHERE detail LIKE 'enc:v1:%' LIMIT 1")
        .get() as { id: number; detail: string } | undefined;
      if (row && typeof row.detail === "string" && ops.isSealedField(row.detail)) {
        decrypting = true;
        ops.unsealField(row.detail, `action:${row.id}:detail`);
        decrypting = false;
        verifiedPrefixes.add("action");
      }
    }
  });

  if (!probe.ok && probe.symlinkRefused) {
    throw probe.error;
  }
  if (probe.empty) return;
  if (!probe.ok) {
    if (decrypting || !probe.hadWal) {
      throw probe.error;
    }
  }

  if (probe.hadWal && (!probe.ok || !hasSqliteWalHeader(walPath))) {
    const walEnvelopes = extractSealedEnvelopesFromWal(walPath);
    const latestByPrefix = new Map<string, { rawJson: string; context?: string }>();
    for (const env of walEnvelopes) {
      const prefix = env.context?.split(":")[0] ?? "field";
      latestByPrefix.set(prefix, env);
    }
    let unsealedFromWal = 0;
    for (const [prefix, env] of latestByPrefix.entries()) {
      if (
        (prefix === "turn" && verifiedPrefixes.has("turn")) ||
        (prefix === "fact" && verifiedPrefixes.has("fact")) ||
        (prefix === "edge" && verifiedPrefixes.has("edge")) ||
        (prefix === "owner_rule" && verifiedPrefixes.has("owner_rule")) ||
        (prefix === "action" && verifiedPrefixes.has("action")) ||
        (prefix === "conn" && verifiedPrefixes.has("conn")) ||
        (prefix === "st" && verifiedPrefixes.has("st")) ||
        (prefix === "ep" && verifiedPrefixes.has("ep_summary") && verifiedPrefixes.has("ep_ctx"))
      ) {
        continue;
      }
      ops.unseal(env.rawJson, env.context);
      unsealedFromWal += 1;
    }
    if (unsealedFromWal === 0 && walContainsSealedMarker(walPath)) {
      throw new Error(
        `Encrypted WAL data in "${basename(walPath)}" could not be replayed or verified.`,
      );
    }
    if (!probe.ok && walEnvelopes.length === 0) {
      throw probe.error;
    }
  }
}
