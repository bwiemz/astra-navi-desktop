import type { EncryptedStore } from "../encryptedStore.ts";
import { lookupKey, metaText, openRequiredMeta, sealMeta, type RowMeta } from "../sealedColumns.ts";
import type { HerStore } from "../store.ts";
import { normalizeEntity, normalizeField } from "./policy.ts";

function normalizeFingerprintValue(raw: string): string {
  return (raw.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");
}

/** Deterministic canonical fingerprint for a structured `(subject, field, value)` triple. */
export function buildTripleFingerprint(subject: string, field: string, value: string): string {
  return `triple:${normalizeEntity(subject)}::${normalizeField(field)}::${normalizeFingerprintValue(value)}`;
}

/** Deterministic canonical fingerprint for a free-text promoted memory. */
export function buildMemoryTextFingerprint(text: string): string {
  return `text:${normalizeFingerprintValue(text)}`;
}

const OWNER_SUBJECT_ALIASES = new Set(["owner", "user", "me", "self", "i", "myself"]);

function extractCanonicalOwnerTripleFingerprints(text: string): string[] {
  const out: string[] = [];
  const trimmed = text.trim();
  if (!trimmed) return out;
  const favMatch =
    /\b(?:user'?s|owner'?s|my)\s+(?:favorite|favourite|preferred)\s+([a-z][a-z0-9 _-]{1,24}?)\s+is\s+([^.!?;,\n]{2,80})/i.exec(
      trimmed,
    );
  if (favMatch?.[1] && favMatch[2]) {
    const slot = normalizeField(favMatch[1]);
    if (slot) out.push(buildTripleFingerprint("owner", `favorite_${slot}`, favMatch[2]));
  }
  const myFieldMatch =
    /\b(?:user'?s|owner'?s|my)\s+(?:primary\s+|main\s+|current\s+)?([a-z][a-z ]{1,24}?)\s+is\s+([^.!?;,\n]{2,80})/i.exec(
      trimmed,
    );
  if (myFieldMatch?.[1] && myFieldMatch[2]) {
    const slot = normalizeField(myFieldMatch[1]);
    if (slot) out.push(buildTripleFingerprint("owner", slot, myFieldMatch[2]));
  }
  const liveMatch =
    /\b(?:user|owner|i)\s+(?:live[sd]?\s+in|am\s+based\s+in|is\s+based\s+in|moved\s+to)\s+([A-Za-z][A-Za-z0-9 .'-]{1,60})/i.exec(
      trimmed,
    );
  if (liveMatch?.[1]) {
    out.push(buildTripleFingerprint("owner", "city", liveMatch[1]));
  }
  const employerMatch =
    /\b(?:user|owner|i)\s+work[sd]?\s+at\s+([A-Za-z0-9][A-Za-z0-9 .&'-]{1,60})/i.exec(trimmed);
  if (employerMatch?.[1]) {
    out.push(buildTripleFingerprint("owner", "employer", employerMatch[1]));
  }
  const roleMatch =
    /\b(?:user|owner|i)\s+work[sd]?\s+as\s+(?:an?\s+)?([A-Za-z][A-Za-z0-9 .&/-]{1,60})/i.exec(
      trimmed,
    );
  if (roleMatch?.[1]) {
    out.push(buildTripleFingerprint("owner", "role", roleMatch[1]));
  }
  const allergyMatch =
    /\b(?:user|owner|i)(?:'m|\s+(?:am|is))\s+allergic\s+to\s+([^.!?;,\n]{2,60})/i.exec(trimmed);
  if (allergyMatch?.[1]) {
    out.push(buildTripleFingerprint("owner", "allergy", allergyMatch[1]));
  }
  const preferMatch = /\b(?:user|owner|i)\s+prefer[sd]?\s+([^.!?;,\n]{3,80})/i.exec(trimmed);
  if (preferMatch?.[1]) {
    out.push(buildTripleFingerprint("owner", "preference", preferMatch[1]));
  }
  return out;
}

/**
 * Writes permanent sealed tombstones to `dreaming_tombstones` inside `her.db`
 * so future dreaming passes never re-promote forgotten memories or triples.
 */
export function recordDreamingTombstonesInDb(
  db: HerStore | null | undefined,
  memories: ReadonlyArray<{
    id: string;
    text: string;
    subject?: string;
    field?: string;
    value?: string;
  }>,
  reason = "owner-forgot",
  at = new Date().toISOString(),
): number {
  if (!db || !db.isOpen || memories.length === 0) return 0;
  if (!db.hasTable("dreaming_tombstones")) {
    db.ensureDreamingJournalTables?.();
    if (!db.hasTable("dreaming_tombstones")) return 0;
  }
  const enc = db.getEncryptedStore();
  let written = 0;
  db.together(() => {
    for (const mem of memories) {
      const fps = new Set<string>();
      if (mem.text.trim()) {
        fps.add(buildMemoryTextFingerprint(mem.text));
        for (const extracted of extractCanonicalOwnerTripleFingerprints(mem.text)) {
          fps.add(extracted);
        }
      }
      if (mem.subject && mem.field && mem.value) {
        fps.add(buildTripleFingerprint(mem.subject, mem.field, mem.value));
        if (OWNER_SUBJECT_ALIASES.has(normalizeEntity(mem.subject))) {
          fps.add(buildTripleFingerprint("owner", mem.field, mem.value));
        }
      }
      for (const fp of fps) {
        const key = lookupKey(enc, "dreaming-tombstone", fp);
        db.run(
          "INSERT OR REPLACE INTO dreaming_tombstones (fingerprint, meta) VALUES (?, ?)",
          key,
          sealMeta(enc, "dreaming_tombstones", [key], {
            at,
            memoryId: mem.id,
            reason,
          }),
        );
        written += 1;
      }
    }
  });
  return written;
}

/** A row of `dreaming_journal`, sealed. */
export interface JournalRow {
  readonly id: string;
  readonly meta: string;
}

/** The entries of her journal that tell what is in one of these notes, opened. */
export function journalRowsOf(
  rows: readonly JournalRow[],
  enc: EncryptedStore | null,
  isOf: (noteId: string) => unknown,
): { id: string; opened: RowMeta }[] {
  return rows.flatMap(({ id, meta }) => {
    let opened: RowMeta;
    try {
      opened = openRequiredMeta(enc, "dreaming_journal", [id], meta);
    } catch {
      return []; // Damaged, or sealed with an older key: nobody reads it.
    }
    const noteId = metaText(opened, "memoryId");
    return noteId !== null && isOf(noteId) ? [{ id, opened }] : [];
  });
}

/** What an entry of her journal says once its note is forgotten: when and what kind, not what. */
export const FORGOTTEN_ENTRY = {
  status: "forgotten",
  subject: null,
  field: null,
  value: null,
  fingerprint: null,
  forgettable: false,
  restorable: false,
} as const;

/** Takes the words of forgotten notes out of her journal of what she learned while dreaming. */
export function forgetInJournal(
  db: HerStore,
  isForgotten: (noteId: string) => boolean,
  now: Date = new Date(),
): void {
  if (!db.hasTable("dreaming_journal")) return;
  const enc = db.getEncryptedStore();
  const rows = db.all<JournalRow>("SELECT id, meta FROM dreaming_journal");
  for (const { id, opened } of journalRowsOf(rows, enc, isForgotten)) {
    if (metaText(opened, "status") === "forgotten") continue;
    const meta = {
      ...opened,
      ...FORGOTTEN_ENTRY,
      summary: "Note forgotten",
      resolvedAt: metaText(opened, "resolvedAt") ?? now.toISOString(),
    };
    db.run(
      "UPDATE dreaming_journal SET meta = ? WHERE id = ?",
      sealMeta(enc, "dreaming_journal", [id], meta),
      id,
    );
  }
}
