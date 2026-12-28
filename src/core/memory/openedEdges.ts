import { createHash } from "node:crypto";
import type { EncryptedStore } from "../encryptedStore.ts";
import type { HerStore } from "../store.ts";
import { rowToEdge, type BiTemporalEdge, type SqlEdgeRow } from "./schemas.ts";

interface OpenedEdge {
  /** Digest of what is stored in the row: the stored text itself is four times the edge. */
  stored: string;
  edge: Readonly<BiTemporalEdge>;
}

interface OpenedEdges {
  enc: EncryptedStore | null;
  stamp: string;
  byId: Map<string, OpenedEdge>;
}

/** Weak: the opened text goes with the store it was read from. */
const kept = new WeakMap<HerStore, OpenedEdges>();

function digestOf(row: SqlEdgeRow): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        row.meta,
        row.source_entity,
        row.relation,
        row.target_entity,
        row.fact_id,
        row.namespace,
      ]),
    )
    .digest("base64");
}

/**
 * The edges in her.db, opened, by id. A question asks for them several times and opening one takes
 * five decryptions, so what was opened is kept: as long as nothing in her.db has changed it is
 * given as it is, and after a change every row is read again and only one stored differently than
 * before is opened again. A row that is gone is gone from here too, at the next call or at once
 * with `forgetOpenedEdges`. The edges are frozen: whoever changes one copies it first.
 */
export function openedEdgesById(
  db: HerStore,
  enc: EncryptedStore | null,
): ReadonlyMap<string, OpenedEdge> {
  const stamp = db.changeStamp();
  const known = kept.get(db);
  const before = known?.enc === enc ? known : undefined;
  if (before && stamp !== null && before.stamp === stamp) return before.byId;
  kept.delete(db);
  const byId = new Map<string, OpenedEdge>();
  for (const row of db.all<SqlEdgeRow>(
    `SELECT id, source_entity, relation, target_entity, fact_id, namespace, meta
     FROM memory_edges`,
  )) {
    const stored = digestOf(row);
    const opened = before?.byId.get(row.id);
    byId.set(
      row.id,
      opened?.stored === stored ? opened : { stored, edge: Object.freeze(rowToEdge(row, enc)) },
    );
  }
  if (stamp !== null) kept.set(db, { enc, stamp, byId });
  return byId;
}

/** Called where edges are erased, so that none of them stays in memory until the next question. */
export function forgetOpenedEdges(db: HerStore): void {
  kept.delete(db);
}
