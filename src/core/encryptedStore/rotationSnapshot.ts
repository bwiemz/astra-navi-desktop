import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  isRecord,
  isSelfCheckedSealedFile,
  KEPT_ASIDE_NAME,
  KEY_SLOTS_FILE,
  parseStringArrayJson,
  readFileNoFollow,
  readSetAsideNote,
  RECOVERY_ENVELOPE_FILE,
  setAsideWhy,
  turnFieldContext,
  weekdayToken,
  type SetAsideSealedFile,
} from "../cryptoPrimitives.ts";
import type { EncryptedStore } from "../encryptedStore.ts";
import type { Memory } from "../memory.ts";
import { searchableText, tokenize } from "../memoryText.ts";
import {
  applyExtraColumns,
  metaText,
  readMetaDuringMigration,
  SEALED_CONTEXT,
  snapshotExtraColumns,
  tryReadMetaDuringMigration,
} from "../sealedColumns.ts";
import type { HerStore } from "../store.ts";
import { factMetaIsActive } from "../storeMigration.ts";
import type {
  RotationDamagedFile,
  RotationPendingFile,
  StoreRotationSnapshot,
} from "./types.ts";

/** Scans `dataDir`, decrypts every sealed `.enc` envelope in memory, and collects damaged self-checked files. */
export async function collectRotationPendingEntries(
  dataDir: string,
  unseal: (envelopeInput: string, expectedContext?: string) => Buffer,
): Promise<{
  pending: RotationPendingFile[];
  damaged: RotationDamagedFile[];
  setAside: SetAsideSealedFile[];
  memoriesById: Map<string, Memory>;
  origRecoveryEnvelope: Buffer | null;
}> {
  const entries = await readdir(dataDir, { withFileTypes: true });
  const pending: RotationPendingFile[] = [];
  const damaged: RotationDamagedFile[] = [];
  const setAside: SetAsideSealedFile[] = [];
  const memoriesById = new Map<string, Memory>();
  let origRecoveryEnvelope: Buffer | null = null;

  for (const entry of entries) {
    if (entry.name.endsWith(".tmp")) continue;
    // Kept aside because it did not open: it is not hers to re-seal, and must not stop this.
    if (KEPT_ASIDE_NAME.test(entry.name)) continue;
    // Key slots wrap the key itself and are rewritten below, not re-sealed.
    if (entry.name === KEY_SLOTS_FILE) continue;
    const targetPath = join(dataDir, entry.name);
    const st = await lstat(targetPath);
    if (entry.name === RECOVERY_ENVELOPE_FILE) {
      if (st.isSymbolicLink()) {
        throw new Error(`Refused symlink target "${entry.name}".`);
      }
      if (!st.isFile()) {
        throw new Error(`Refused non-regular file "${entry.name}".`);
      }
      origRecoveryEnvelope = await readFileNoFollow(targetPath);
      continue;
    }
    if (st.isDirectory()) {
      if (entry.name.endsWith(".enc")) {
        throw new Error(`Refused non-regular file "${entry.name}".`);
      }
      continue;
    }
    if (st.isSymbolicLink()) {
      if (entry.name.endsWith(".enc")) {
        throw new Error(`Refused symlink target "${entry.name}".`);
      }
      continue;
    }
    if (st.isSocket() && !entry.name.endsWith(".enc")) {
      continue;
    }
    if (!st.isFile()) {
      throw new Error(`Refused non-regular file "${entry.name}".`);
    }

    let origBytes: Buffer;
    let raw: string;
    try {
      origBytes = await readFileNoFollow(targetPath);
      raw = origBytes.toString("utf8");
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code === "ELOOP" ||
        (error instanceof Error && error.message.startsWith("Refused "))
      ) {
        throw error;
      }
      continue;
    }
    const selfChecked = isSelfCheckedSealedFile(entry.name);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      if (selfChecked) {
        damaged.push({ name: entry.name, targetPath, origBytes });
        continue;
      }
      if (entry.name.endsWith(".enc")) {
        throw new Error(`Invalid encrypted envelope in "${entry.name}".`);
      }
      continue;
    }
    if (
      !isRecord(parsed) ||
      parsed["version"] !== 1 ||
      parsed["alg"] !== "aes-256-gcm" ||
      typeof parsed["ciphertext"] !== "string"
    ) {
      if (selfChecked) {
        // Set aside by an earlier key change and not reset since: the note stays as it is.
        const note = readSetAsideNote(parsed);
        if (note) {
          setAside.push({
            name: entry.name,
            keptAs: note.keptAs,
            why: setAsideWhy(entry.name, note.keptAs),
          });
        } else damaged.push({ name: entry.name, targetPath, origBytes });
        continue;
      }
      if (entry.name.endsWith(".enc")) {
        throw new Error(`Invalid encrypted envelope in "${entry.name}".`);
      }
      continue;
    }
    let plaintext: Buffer;
    try {
      plaintext = unseal(raw, entry.name);
    } catch (error) {
      // Any other file that does not open stops the change, before anything is touched.
      if (!selfChecked) throw error;
      damaged.push({ name: entry.name, targetPath, origBytes });
      continue;
    }
    pending.push({ name: entry.name, targetPath, plaintext, origBytes });
    if (entry.name === "memory.enc") {
      try {
        const memFile = JSON.parse(plaintext.toString("utf8")) as { memories?: unknown };
        if (Array.isArray(memFile.memories)) {
          for (const m of memFile.memories) {
            if (isRecord(m) && typeof m["id"] === "string") {
              memoriesById.set(m["id"], m as unknown as Memory);
            }
          }
        }
      } catch {
        // Non-fatal: fallback uses columns from memory_facts.
      }
    }
  }

  return { pending, damaged, setAside, memoriesById, origRecoveryEnvelope };
}

/** Captures all decrypted rows from `store` prior to key rotation. */
export function captureStoreRotationSnapshot(
  store: HerStore,
  ops: EncryptedStore,
): StoreRotationSnapshot {
  const unsealIfSealed = (value: string, context: string): string =>
    ops.isSealedField(value) ? ops.unsealField(value, context) : value;

  const turns = store.hasTable("turns")
    ? store
        .all<{ id: number; said: string; reply: string }>("SELECT id, said, reply FROM turns")
        .map((row) => ({
          id: row.id,
          said: ops.openTurnField(row.said, row.id, "said"),
          reply: ops.openTurnField(row.reply, row.id, "reply"),
        }))
    : [];

  const facts = store.hasTable("memory_facts")
    ? store
        .all<{
          id: string;
          subject: string;
          field: string;
          value: string;
          text: string;
          quarantine_reason: string | null;
          meta: string;
        }>("SELECT id, subject, field, value, text, quarantine_reason, meta FROM memory_facts")
        .map((row) => ({
          id: row.id,
          subject: row.subject ? unsealIfSealed(row.subject, `fact:${row.id}:subject`) : "",
          field: row.field ? unsealIfSealed(row.field, `fact:${row.id}:field`) : "",
          value: row.value ? unsealIfSealed(row.value, `fact:${row.id}:value`) : "",
          text: unsealIfSealed(row.text, `fact:${row.id}:text`),
          quarantineReason:
            row.quarantine_reason !== null
              ? row.quarantine_reason
                ? unsealIfSealed(row.quarantine_reason, `fact:${row.id}:quarantine_reason`)
                : ""
              : null,
          active: factMetaIsActive(
            tryReadMetaDuringMigration(ops, "memory_facts", [row.id], row.meta),
          ),
        }))
    : [];

  const edges = store.hasTable("memory_edges")
    ? store
        .all<{
          id: string;
          source_entity: string;
          relation: string;
          target_entity: string;
          namespace: string;
        }>("SELECT id, source_entity, relation, target_entity, namespace FROM memory_edges")
        .map((row) => ({
          id: row.id,
          sourceEntity: unsealIfSealed(row.source_entity, `edge:${row.id}:source`),
          relation: unsealIfSealed(row.relation, `edge:${row.id}:relation`),
          targetEntity: unsealIfSealed(row.target_entity, `edge:${row.id}:target`),
          namespace: row.namespace ? unsealIfSealed(row.namespace, `edge:${row.id}:namespace`) : "",
        }))
    : [];

  const ownerRules = store.hasTable("owner_rules")
    ? store
        .all<{ id: string; text: string }>("SELECT id, text FROM owner_rules")
        .map((row) => ({
          id: row.id,
          text: unsealIfSealed(row.text, `owner_rule:${row.id}:text`),
        }))
    : [];

  const episodes = store.hasTable("episodes")
    ? store
        .all<{ id: number; meta: string; active_app: string; summary: string }>(
          "SELECT id, meta, active_app, summary FROM episodes",
        )
        .map((row) => ({
          id: row.id,
          at: metaText(readMetaDuringMigration(ops, "episodes", [row.id], row.meta), "at") ?? "",
          activeApp: unsealIfSealed(row.active_app, SEALED_CONTEXT.episodeApp(row.id)),
          summary: unsealIfSealed(row.summary, `ep:${row.id}:summary`),
        }))
    : [];

  const episodeContexts = store.hasTable("episode_contexts")
    ? store
        .all<{
          episode_id: number;
          window_title: string;
          file_uri: string;
          calendar_event: string;
          participants_json: string;
          transcript_excerpt: string;
          url: string;
        }>(
          "SELECT episode_id, window_title, file_uri, calendar_event, participants_json, transcript_excerpt, url FROM episode_contexts",
        )
        .map((row) => ({
          episodeId: row.episode_id,
          windowTitle: row.window_title
            ? unsealIfSealed(row.window_title, `ep:${row.episode_id}:window_title`)
            : "",
          fileUri: row.file_uri ? unsealIfSealed(row.file_uri, `ep:${row.episode_id}:file_uri`) : "",
          calendarEvent: row.calendar_event
            ? unsealIfSealed(row.calendar_event, `ep:${row.episode_id}:calendar_event`)
            : "",
          participantsJson: row.participants_json
            ? unsealIfSealed(row.participants_json, `ep:${row.episode_id}:participants`)
            : "[]",
          transcriptExcerpt: row.transcript_excerpt
            ? unsealIfSealed(row.transcript_excerpt, `ep:${row.episode_id}:transcript`)
            : "",
          url: row.url ? unsealIfSealed(row.url, `ep:${row.episode_id}:url`) : "",
        }))
    : [];

  const connectorItems = store.hasTable("connector_items")
    ? store
        .all<{
          id: string;
          source_uri: string;
          title: string;
          text: string;
          tags_json: string;
          metadata_json: string;
        }>(
          "SELECT id, source_uri, title, text, tags_json, metadata_json FROM connector_items",
        )
        .map((row) => ({
          id: row.id,
          sourceUri: unsealIfSealed(row.source_uri, `conn:${row.id}:source_uri`),
          title: row.title ? unsealIfSealed(row.title, `conn:${row.id}:title`) : "",
          text: unsealIfSealed(row.text, `conn:${row.id}:text`),
          tagsJson: unsealIfSealed(row.tags_json, `conn:${row.id}:tags`),
          metadataJson: unsealIfSealed(row.metadata_json, `conn:${row.id}:metadata`),
        }))
    : [];

  const screenTimeline = store.hasTable("screen_timeline")
    ? store
        .all<{ id: number; app: string; title: string; url: string; path: string }>(
          "SELECT id, app, title, url, path FROM screen_timeline",
        )
        .map((row) => ({
          id: row.id,
          app: unsealIfSealed(row.app, `st:${row.id}:app`),
          title: row.title ? unsealIfSealed(row.title, `st:${row.id}:title`) : "",
          url: row.url ? unsealIfSealed(row.url, `st:${row.id}:url`) : "",
          path: row.path ? unsealIfSealed(row.path, `st:${row.id}:path`) : "",
        }))
    : [];

  const actions = store.hasTable("actions")
    ? store
        .all<{ id: number; detail: string }>("SELECT id, detail FROM actions")
        .map((row) => ({
          id: row.id,
          detail: unsealIfSealed(row.detail, `action:${row.id}:detail`),
        }))
    : [];

  return {
    store,
    turns,
    facts,
    edges,
    ownerRules,
    episodes,
    episodeContexts,
    connectorItems,
    screenTimeline,
    actions,
    extra: snapshotExtraColumns(store, ops),
  };
}

/** Rows sealed again before a private copy lets the rest of the app have a turn. */
const ROWS_A_PART = 50;

/** Re-seals all rows and FTS5 blindToken indexes from `snap` inside one SQLite transaction. */
export function applyStoreRotationSnapshotToStore(
  snap: StoreRotationSnapshot,
  memoriesById: Map<string, Memory>,
  ops: EncryptedStore,
): void {
  snap.store.together(() => {
    const parts = sealRowsAgain(snap, memoriesById, ops);
    while (parts.next().done !== true);
  });
}

/**
 * The same, with a pause after every few rows, so the window does not stand still while a large
 * backup is made. Only for a database nobody else has open here: whatever wrote to it during a
 * pause would be part of this transaction.
 */
export async function applyStoreRotationSnapshotInParts(
  snap: StoreRotationSnapshot,
  memoriesById: Map<string, Memory>,
  ops: EncryptedStore,
): Promise<void> {
  await snap.store.togetherInParts(sealRowsAgain(snap, memoriesById, ops));
}

/** The work of both, in parts: it yields between them, always with whole rows written. */
function* sealRowsAgain(
  snap: StoreRotationSnapshot,
  memoriesById: Map<string, Memory>,
  ops: EncryptedStore,
): Generator<void, void, void> {
  const { store } = snap;
  let rows = 0;
  const partIsFull = (): boolean => {
    rows += 1;
    return rows % ROWS_A_PART === 0;
  };
  const hasTurnWords = store.hasTable("turn_words");
  const hasMemoryWords = store.hasTable("memory_words");
  const hasMemoryTrigrams = store.hasTable("memory_trigrams");
  const hasEpisodeWords = store.hasTable("episode_words");
  const hasConnectorWords = store.hasTable("connector_words");

  const contextByEpId = new Map(snap.episodeContexts.map((c) => [c.episodeId, c]));
  // The same words come again and again: each is digested once.
  const blinded = new Map<string, string>();
  const blind = (word: string): string => {
    const known = blinded.get(word) ?? ops.blindToken(word);
    blinded.set(word, known);
    return known;
  };

  if (snap.extra) applyExtraColumns(store, ops, snap.extra);
  yield;
  for (const turn of snap.turns) {
    if (partIsFull()) yield;
    store.run(
      "UPDATE turns SET said = ?, reply = ? WHERE id = ?",
      ops.sealField(turn.said, turnFieldContext(turn.id, "said")),
      ops.sealField(turn.reply, turnFieldContext(turn.id, "reply")),
      turn.id,
    );
    if (hasTurnWords) {
      store.run("DELETE FROM turn_words WHERE rowid = ?", turn.id);
      const fts = tokenize(`${turn.said} ${turn.reply}`)
        .map(blind)
        .filter(Boolean)
        .join(" ");
      if (fts) {
        store.run("INSERT INTO turn_words (rowid, words) VALUES (?, ?)", turn.id, fts);
      }
    }
  }

  const factIds = snap.facts.map((fact) => fact.id);
  if (hasMemoryWords) store.deleteRowsOf("memory_words", "id", factIds);
  if (hasMemoryTrigrams) store.deleteRowsOf("memory_trigrams", "id", factIds);
  for (const fact of snap.facts) {
    if (partIsFull()) yield;
    store.run(
      "UPDATE memory_facts SET subject = ?, field = ?, value = ?, text = ?, quarantine_reason = ? WHERE id = ?",
      fact.subject ? ops.sealField(fact.subject, `fact:${fact.id}:subject`) : "",
      fact.field ? ops.sealField(fact.field, `fact:${fact.id}:field`) : "",
      fact.value ? ops.sealField(fact.value, `fact:${fact.id}:value`) : "",
      ops.sealField(fact.text, `fact:${fact.id}:text`),
      fact.quarantineReason
        ? ops.sealField(fact.quarantineReason, `fact:${fact.id}:quarantine_reason`)
        : fact.quarantineReason,
      fact.id,
    );
    if (hasMemoryWords && fact.active) {
      const memObj = memoriesById.get(fact.id);
      const rawText = memObj
        ? searchableText(memObj)
        : [fact.text, fact.subject, fact.field, fact.value].filter(Boolean).join(" ");
      const fts = tokenize(rawText)
        .map(blind)
        .filter(Boolean)
        .join(" ");
      if (fts) {
        store.run("INSERT INTO memory_words (id, words) VALUES (?, ?)", fact.id, fts);
      }
    }
  }

  for (const edge of snap.edges) {
    if (partIsFull()) yield;
    store.run(
      "UPDATE memory_edges SET source_entity = ?, relation = ?, target_entity = ?, namespace = ? WHERE id = ?",
      ops.sealField(edge.sourceEntity, `edge:${edge.id}:source`),
      ops.sealField(edge.relation, `edge:${edge.id}:relation`),
      ops.sealField(edge.targetEntity, `edge:${edge.id}:target`),
      edge.namespace ? ops.sealField(edge.namespace, `edge:${edge.id}:namespace`) : "",
      edge.id,
    );
  }

  for (const rule of snap.ownerRules) {
    if (partIsFull()) yield;
    store.run(
      "UPDATE owner_rules SET text = ? WHERE id = ?",
      ops.sealField(rule.text, `owner_rule:${rule.id}:text`),
      rule.id,
    );
  }

  for (const ctx of snap.episodeContexts) {
    if (partIsFull()) yield;
    store.run(
      `UPDATE episode_contexts
       SET window_title = ?, file_uri = ?, calendar_event = ?, participants_json = ?,
           transcript_excerpt = ?, url = ?
       WHERE episode_id = ?`,
      ctx.windowTitle ? ops.sealField(ctx.windowTitle, `ep:${ctx.episodeId}:window_title`) : "",
      ctx.fileUri ? ops.sealField(ctx.fileUri, `ep:${ctx.episodeId}:file_uri`) : "",
      ctx.calendarEvent
        ? ops.sealField(ctx.calendarEvent, `ep:${ctx.episodeId}:calendar_event`)
        : "",
      ops.sealField(ctx.participantsJson, `ep:${ctx.episodeId}:participants`),
      ctx.transcriptExcerpt
        ? ops.sealField(ctx.transcriptExcerpt, `ep:${ctx.episodeId}:transcript`)
        : "",
      ctx.url ? ops.sealField(ctx.url, `ep:${ctx.episodeId}:url`) : "",
      ctx.episodeId,
    );
  }

  if (hasEpisodeWords) {
    store.deleteRowsOf(
      "episode_words",
      "episode_id",
      snap.episodes.map((ep) => ep.id),
    );
  }
  for (const ep of snap.episodes) {
    if (partIsFull()) yield;
    store.run(
      "UPDATE episodes SET summary = ? WHERE id = ?",
      ops.sealField(ep.summary, `ep:${ep.id}:summary`),
      ep.id,
    );
    if (hasEpisodeWords) {
      const ctx = contextByEpId.get(ep.id);
      const participants = ctx ? parseStringArrayJson(ctx.participantsJson) : [];
      const rawText = [
        ep.summary,
        ep.activeApp,
        weekdayToken(ep.at),
        ctx?.windowTitle ?? "",
        ctx?.fileUri ?? "",
        ctx?.calendarEvent ?? "",
        ...participants,
        ctx?.transcriptExcerpt ?? "",
        ctx?.url ?? "",
      ]
        .filter(Boolean)
        .join(" ");
      const words = tokenize(rawText)
        .map(blind)
        .filter(Boolean)
        .join(" ");
      if (words) {
        store.run("INSERT INTO episode_words (episode_id, words) VALUES (?, ?)", ep.id, words);
      }
    }
  }

  if (hasConnectorWords) {
    store.deleteRowsOf(
      "connector_words",
      "id",
      snap.connectorItems.map((item) => item.id),
    );
  }
  for (const item of snap.connectorItems) {
    if (partIsFull()) yield;
    store.run(
      `UPDATE connector_items
       SET source_uri = ?, title = ?, text = ?, tags_json = ?, metadata_json = ?
       WHERE id = ?`,
      ops.sealField(item.sourceUri, `conn:${item.id}:source_uri`),
      item.title ? ops.sealField(item.title, `conn:${item.id}:title`) : "",
      ops.sealField(item.text, `conn:${item.id}:text`),
      ops.sealField(item.tagsJson, `conn:${item.id}:tags`),
      ops.sealField(item.metadataJson, `conn:${item.id}:metadata`),
      item.id,
    );
    if (hasConnectorWords) {
      const rawForIndex = `${item.title} ${item.text} ${item.sourceUri}`;
      const words = tokenize(rawForIndex)
        .map(blind)
        .filter(Boolean)
        .join(" ");
      if (words) {
        store.run("INSERT INTO connector_words (id, words) VALUES (?, ?)", item.id, words);
      }
    }
  }

  for (const st of snap.screenTimeline) {
    if (partIsFull()) yield;
    store.run(
      "UPDATE screen_timeline SET app = ?, title = ?, url = ?, path = ? WHERE id = ?",
      ops.sealField(st.app, `st:${st.id}:app`),
      st.title ? ops.sealField(st.title, `st:${st.id}:title`) : "",
      st.url ? ops.sealField(st.url, `st:${st.id}:url`) : "",
      st.path ? ops.sealField(st.path, `st:${st.id}:path`) : "",
      st.id,
    );
  }

  for (const act of snap.actions) {
    if (partIsFull()) yield;
    store.run(
      "UPDATE actions SET detail = ? WHERE id = ?",
      ops.sealField(act.detail, `action:${act.id}:detail`),
      act.id,
    );
  }
}
