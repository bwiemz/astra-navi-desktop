import type { EncryptedStore } from "./encryptedStore.ts";
import { lookupKey, SEALED_CONTEXT, sealMeta, sealText } from "./sealedColumns.ts";
import type { HerStore } from "./store.ts";

/**
 * How a row of `episodes` is written. Three places write one (the episodic graph, a note
 * that changes, an idle dreaming pass), and the row has to be written the same way by each:
 * its words sealed for the row id, everything else it says in its sealed `meta`, and the
 * turn it came from as a keyed digest, so that "every episode of this turn" can still be
 * asked of the database without the turn's id being readable in it.
 */

export interface EpisodeRowFields {
  at: string;
  kind: string;
  contextBucket: string;
  activeApp: string;
  mode: string;
  summary: string;
  actionKey: string | null;
  sourceTurnId: string | null;
  provenanceClass: string;
  validFrom: string;
  ingestedAt: string;
  /**
   * For a copy of a paired device's episode: that device's sync node id and its key for the
   * episode. Only that device may later change or delete the copy through sync.
   */
  syncOrigin?: { nodeId: string; key: string };
}

/** What `episodes.source_turn_id` holds for a turn id (see `LOOKUP_COLUMNS`). */
export function episodeTurnKey(enc: EncryptedStore | null, sourceTurnId: string): string {
  return lookupKey(enc, "episode-turn", sourceTurnId);
}

/**
 * Writes one episode and returns its row id. The row is written empty and filled at once:
 * what is sealed is sealed for the row id, which is only known once the row is there.
 * Call inside `store.together`.
 */
export function insertEpisodeRow(
  store: HerStore,
  enc: EncryptedStore | null,
  fields: EpisodeRowFields,
): number {
  const id = store.run(
    "INSERT INTO episodes (context_bucket, active_app, summary, source_turn_id) VALUES ('', '', '', ?)",
    fields.sourceTurnId === null ? null : episodeTurnKey(enc, fields.sourceTurnId),
  );
  store.run(
    "UPDATE episodes SET summary = ?, active_app = ?, context_bucket = ?, action_key = ?, meta = ? WHERE id = ?",
    sealText(enc, fields.summary, `ep:${id}:summary`),
    sealText(enc, fields.activeApp, SEALED_CONTEXT.episodeApp(id)),
    sealText(enc, fields.contextBucket, SEALED_CONTEXT.episodeBucket(id)),
    fields.actionKey === null
      ? null
      : sealText(enc, fields.actionKey, SEALED_CONTEXT.episodeActionKey(id)),
    sealMeta(enc, "episodes", [id], {
      at: fields.at,
      kind: fields.kind,
      mode: fields.mode,
      sourceTurnId: fields.sourceTurnId,
      provenanceClass: fields.provenanceClass,
      validFrom: fields.validFrom,
      validUntil: null,
      ingestedAt: fields.ingestedAt,
      invalidatedByEpisodeId: null,
      ...(fields.syncOrigin
        ? { syncOriginNodeId: fields.syncOrigin.nodeId, syncKey: fields.syncOrigin.key }
        : {}),
    }),
    id,
  );
  return id;
}
