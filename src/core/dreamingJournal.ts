import { randomBytes } from "node:crypto";
import {
  normalizeEntity,
  normalizeField,
  type MemoryStore,
} from "./memory.ts";
import type { OpenLoopTracker } from "./openLoops.ts";
import type { Recall } from "./recall.ts";
import {
  lookupKey,
  metaFlag,
  metaNumber,
  metaText,
  openRequiredMeta,
  sealMeta,
  type RowMeta,
} from "./sealedColumns.ts";
import type { HerStore } from "./store.ts";

/**
 * Dreaming 2.0 Journal & Tombstone Store (`SA-4`).
 *
 * Persists every Dreaming 2.0 action (structured triple backfill, promotion,
 * ACT-R decay archival, merge, supersession, open-loop closure) inside `her.db`
 * (`dreaming_journal` + `dreaming_tombstones` sealed `meta` rows — zero plaintext,
 * zero extra `.enc` files so `PROFILE_STATE_FILES` stays fixed at 36).
 *
 * Supports:
 * - **1-click Forget:** Hard-removes promoted memory/triple, scrubs its text from
 *   the journal row, and writes a permanent tombstone so future dreaming passes
 *   NEVER re-promote the forgotten fact.
 * - **1-click Restore:** Restores an ACT-R decayed / set-aside memory (or closed
 *   open loop) cleanly and marks it protected from immediate re-archival.
 */

export const DREAMING_JOURNAL_KINDS = [
  "triple_backfill",
  "promotion",
  "archive_decay",
  "merge",
  "supersede",
  "loop_closed",
] as const;
export type DreamingJournalKind = (typeof DREAMING_JOURNAL_KINDS)[number];

export const DREAMING_JOURNAL_STATUSES = ["active", "forgotten", "restored"] as const;
export type DreamingJournalStatus = (typeof DREAMING_JOURNAL_STATUSES)[number];

export interface DreamingJournalEntry {
  id: string;
  at: string;
  kind: DreamingJournalKind;
  status: DreamingJournalStatus;
  summary: string;
  memoryId: string | null;
  causeMemoryId: string | null;
  loopId: string | null;
  episodeId: number | null;
  sourceTurnAt: string | null;
  subject: string | null;
  field: string | null;
  value: string | null;
  confidence: number | null;
  activation: number | null;
  fingerprint: string | null;
  forgettable: boolean;
  restorable: boolean;
  resolvedAt: string | null;
}

export interface RecordDreamingJournalInput {
  at?: string;
  kind: DreamingJournalKind;
  summary: string;
  memoryId?: string | null;
  causeMemoryId?: string | null;
  loopId?: string | null;
  episodeId?: number | null;
  sourceTurnAt?: string | null;
  subject?: string | null;
  field?: string | null;
  value?: string | null;
  confidence?: number | null;
  activation?: number | null;
  fingerprint?: string | null;
  forgettable?: boolean;
  restorable?: boolean;
}

export interface DreamingJournalForgetResult {
  ok: boolean;
  entry?: DreamingJournalEntry;
  removedMemoryId?: string | null;
  tombstoned: boolean;
  error?: string;
}

export interface DreamingJournalRestoreResult {
  ok: boolean;
  entry?: DreamingJournalEntry;
  restoredMemoryId?: string | null;
  restoredLoopId?: string | null;
  error?: string;
}

interface JournalRow {
  id: string;
  meta: string;
}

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

function parseKind(raw: string | null): DreamingJournalKind {
  if (raw && (DREAMING_JOURNAL_KINDS as readonly string[]).includes(raw)) {
    return raw as DreamingJournalKind;
  }
  return "promotion";
}

function parseStatus(raw: string | null): DreamingJournalStatus {
  if (raw && (DREAMING_JOURNAL_STATUSES as readonly string[]).includes(raw)) {
    return raw as DreamingJournalStatus;
  }
  return "active";
}

function metaToEntry(id: string, meta: RowMeta): DreamingJournalEntry {
  return {
    id,
    at: metaText(meta, "at") ?? "",
    kind: parseKind(metaText(meta, "kind")),
    status: parseStatus(metaText(meta, "status")),
    summary: metaText(meta, "summary") ?? "",
    memoryId: metaText(meta, "memoryId"),
    causeMemoryId: metaText(meta, "causeMemoryId"),
    loopId: metaText(meta, "loopId"),
    episodeId: metaNumber(meta, "episodeId"),
    sourceTurnAt: metaText(meta, "sourceTurnAt"),
    subject: metaText(meta, "subject"),
    field: metaText(meta, "field"),
    value: metaText(meta, "value"),
    confidence: metaNumber(meta, "confidence"),
    activation: metaNumber(meta, "activation"),
    fingerprint: metaText(meta, "fingerprint"),
    forgettable: metaFlag(meta, "forgettable"),
    restorable: metaFlag(meta, "restorable"),
    resolvedAt: metaText(meta, "resolvedAt"),
  };
}

function entryToMeta(entry: DreamingJournalEntry): Record<string, unknown> {
  return {
    at: entry.at,
    kind: entry.kind,
    status: entry.status,
    summary: entry.summary,
    memoryId: entry.memoryId,
    causeMemoryId: entry.causeMemoryId,
    loopId: entry.loopId,
    episodeId: entry.episodeId,
    sourceTurnAt: entry.sourceTurnAt,
    subject: entry.subject,
    field: entry.field,
    value: entry.value,
    confidence: entry.confidence,
    activation: entry.activation,
    fingerprint: entry.fingerprint,
    forgettable: entry.forgettable,
    restorable: entry.restorable,
    resolvedAt: entry.resolvedAt,
  };
}

export class DreamingJournal {
  private readonly store: HerStore | null;
  private readonly now: () => Date;
  private readonly memoryEntries = new Map<string, DreamingJournalEntry>();
  private readonly memoryTombstones = new Set<string>();

  constructor(store?: HerStore | null, options: { now?: () => Date } = {}) {
    this.store = store ?? null;
    this.now = options.now ?? (() => new Date());
  }

  private readyStore(): HerStore | null {
    if (!this.store || !this.store.isOpen) return null;
    this.store.ensureDreamingJournalTables();
    return this.store;
  }

  private tombstoneKey(db: HerStore, rawFingerprint: string): string {
    return lookupKey(db.getEncryptedStore(), "dreaming-tombstone", rawFingerprint);
  }

  private writeEntry(entry: DreamingJournalEntry): void {
    const db = this.readyStore();
    if (!db) {
      this.memoryEntries.set(entry.id, { ...entry });
      return;
    }
    const enc = db.getEncryptedStore();
    db.together(() => {
      db.run(
        "INSERT OR REPLACE INTO dreaming_journal (id, meta) VALUES (?, ?)",
        entry.id,
        sealMeta(enc, "dreaming_journal", [entry.id], entryToMeta(entry)),
      );
    });
  }

  record(input: RecordDreamingJournalInput): DreamingJournalEntry {
    const id = `dj-${randomBytes(8).toString("hex")}`;
    const kind = input.kind;
    const defaultForgettable = kind === "triple_backfill" || kind === "promotion";
    const defaultRestorable =
      kind === "archive_decay" ||
      kind === "merge" ||
      kind === "supersede" ||
      kind === "loop_closed";
    const entry: DreamingJournalEntry = {
      id,
      at: input.at ?? this.now().toISOString(),
      kind,
      status: "active",
      summary: input.summary.trim().slice(0, 280),
      memoryId: input.memoryId ?? null,
      causeMemoryId: input.causeMemoryId ?? null,
      loopId: input.loopId ?? null,
      episodeId: input.episodeId ?? null,
      sourceTurnAt: input.sourceTurnAt ?? null,
      subject: input.subject ?? null,
      field: input.field ?? null,
      value: input.value ?? null,
      confidence:
        typeof input.confidence === "number" && Number.isFinite(input.confidence)
          ? Number(input.confidence.toFixed(4))
          : null,
      activation:
        typeof input.activation === "number" && Number.isFinite(input.activation)
          ? Number(input.activation.toFixed(4))
          : null,
      fingerprint: input.fingerprint ?? null,
      forgettable: input.forgettable ?? defaultForgettable,
      restorable: input.restorable ?? defaultRestorable,
      resolvedAt: null,
    };
    this.writeEntry(entry);
    return { ...entry };
  }

  get(entryId: string): DreamingJournalEntry | null {
    const db = this.readyStore();
    if (!db) {
      const found = this.memoryEntries.get(entryId);
      return found ? { ...found } : null;
    }
    const row = db.one<JournalRow>(
      "SELECT id, meta FROM dreaming_journal WHERE id = ?",
      entryId,
    );
    if (!row) return null;
    const meta = openRequiredMeta(db.getEncryptedStore(), "dreaming_journal", [row.id], row.meta);
    return metaToEntry(row.id, meta);
  }

  list(
    options: {
      limit?: number;
      kind?: DreamingJournalKind;
      status?: DreamingJournalStatus;
    } = {},
  ): DreamingJournalEntry[] {
    const safeLimit = Math.max(1, Math.min(500, Math.round(options.limit ?? 100)));
    const db = this.readyStore();
    let entries: DreamingJournalEntry[];
    if (!db) {
      entries = [...this.memoryEntries.values()].map((e) => ({ ...e }));
    } else {
      const enc = db.getEncryptedStore();
      const rows = db.all<JournalRow>("SELECT id, meta FROM dreaming_journal");
      entries = rows.map((row) =>
        metaToEntry(row.id, openRequiredMeta(enc, "dreaming_journal", [row.id], row.meta)),
      );
    }
    return entries
      .filter((e) => {
        if (options.kind && e.kind !== options.kind) return false;
        if (options.status && e.status !== options.status) return false;
        return true;
      })
      .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))
      .slice(0, safeLimit);
  }

  addTombstone(
    rawFingerprint: string,
    meta: { memoryId?: string | null; reason?: string; at?: string } = {},
  ): void {
    const trimmed = rawFingerprint.trim();
    if (!trimmed) return;
    const db = this.readyStore();
    if (!db) {
      this.memoryTombstones.add(trimmed);
      return;
    }
    const enc = db.getEncryptedStore();
    const key = this.tombstoneKey(db, trimmed);
    db.together(() => {
      db.run(
        "INSERT OR REPLACE INTO dreaming_tombstones (fingerprint, meta) VALUES (?, ?)",
        key,
        sealMeta(enc, "dreaming_tombstones", [key], {
          at: meta.at ?? this.now().toISOString(),
          memoryId: meta.memoryId ?? null,
          reason: meta.reason ?? "owner-forgot",
        }),
      );
    });
  }

  isTombstoned(rawFingerprint: string): boolean {
    const trimmed = rawFingerprint.trim();
    if (!trimmed) return false;
    const db = this.readyStore();
    if (!db) {
      return this.memoryTombstones.has(trimmed);
    }
    const key = this.tombstoneKey(db, trimmed);
    return (
      db.one<{ hit: number }>(
        "SELECT 1 AS hit FROM dreaming_tombstones WHERE fingerprint = ?",
        key,
      ) !== undefined
    );
  }

  /**
   * 1-click Forget: hard-removes the promoted memory/triple, writes tombstone(s) so future
   * Dreaming passes NEVER re-promote it, and scrubs any words of the forgotten memory from
   * the journal record so nothing survives on disk.
   */
  async forgetEntry(
    entryId: string,
    deps: { memory: MemoryStore; recall?: Recall },
  ): Promise<DreamingJournalForgetResult> {
    const entry = this.get(entryId);
    if (!entry) {
      return { ok: false, tombstoned: false, error: `Dreaming journal entry "${entryId}" not found.` };
    }
    const nowIso = this.now().toISOString();
    const fingerprints = new Set<string>();
    if (entry.fingerprint) fingerprints.add(entry.fingerprint);
    if (entry.subject && entry.field && entry.value) {
      fingerprints.add(buildTripleFingerprint(entry.subject, entry.field, entry.value));
    }

    let removedMemoryId: string | null = null;
    if (entry.memoryId) {
      const mem = deps.memory.get(entry.memoryId);
      if (mem) {
        if (mem.subject && mem.field && mem.value) {
          fingerprints.add(buildTripleFingerprint(mem.subject, mem.field, mem.value));
        }
        fingerprints.add(buildMemoryTextFingerprint(mem.text));
      }
      const forgotten = await deps.memory.forgetIds([entry.memoryId]);
      if (forgotten > 0) {
        removedMemoryId = entry.memoryId;
        deps.recall?.drop([entry.memoryId]);
      }
    }

    for (const fp of fingerprints) {
      this.addTombstone(fp, {
        memoryId: entry.memoryId,
        reason: "dreaming-journal-forget",
        at: nowIso,
      });
    }

    const updated: DreamingJournalEntry = {
      ...entry,
      status: "forgotten",
      summary: "Forgotten by owner (tombstoned against re-promotion)",
      value: null,
      forgettable: false,
      restorable: false,
      resolvedAt: nowIso,
    };
    this.writeEntry(updated);
    if (this.store && this.store.isOpen) {
      this.store.vacuum();
    }

    return {
      ok: true,
      entry: updated,
      removedMemoryId,
      tombstoned: fingerprints.size > 0,
    };
  }

  /**
   * 1-click Restore: restores an ACT-R decayed / set-aside memory (or closed open loop)
   * cleanly and updates the journal entry status to `"restored"`.
   */
  async restoreEntry(
    entryId: string,
    deps: { memory: MemoryStore; openLoops?: OpenLoopTracker | null; recall?: Recall },
  ): Promise<DreamingJournalRestoreResult> {
    const entry = this.get(entryId);
    if (!entry) {
      return { ok: false, error: `Dreaming journal entry "${entryId}" not found.` };
    }
    if (!entry.restorable || entry.status !== "active") {
      return {
        ok: false,
        error: `Dreaming journal entry "${entryId}" cannot be restored (status: ${entry.status}).`,
      };
    }

    const now = this.now();
    const nowIso = now.toISOString();

    if (entry.kind === "loop_closed" && entry.loopId) {
      if (!deps.openLoops) {
        return { ok: false, error: "OpenLoopTracker is not available to restore this loop." };
      }
      const reopened = await deps.openLoops.reopenLoop(entry.loopId);
      if (!reopened) {
        return { ok: false, error: `Open loop "${entry.loopId}" could not be reopened.` };
      }
      const updated: DreamingJournalEntry = {
        ...entry,
        status: "restored",
        restorable: false,
        resolvedAt: nowIso,
      };
      this.writeEntry(updated);
      return { ok: true, entry: updated, restoredLoopId: reopened.id };
    }

    if (!entry.memoryId) {
      return { ok: false, error: "Journal entry has no associated memory to restore." };
    }

    const res = await deps.memory.restoreSetAside(entry.memoryId, now);
    if (!res.restored) {
      return {
        ok: false,
        error: `Memory "${entry.memoryId}" is no longer set aside or its retention window expired.`,
      };
    }

    const updated: DreamingJournalEntry = {
      ...entry,
      status: "restored",
      restorable: false,
      resolvedAt: nowIso,
    };
    this.writeEntry(updated);
    return { ok: true, entry: updated, restoredMemoryId: entry.memoryId };
  }

  /**
   * Scrubs text/value fields on any journal entry referencing a forgotten memory so that
   * forgetting a note anywhere leaves ZERO copies of its words in `her.db`.
   */
  scrubMemoryReferences(memoryId: string): number {
    const matching = this.list({ limit: 500 }).filter(
      (e) => e.memoryId === memoryId || e.causeMemoryId === memoryId,
    );
    if (matching.length === 0) return 0;
    const nowIso = this.now().toISOString();
    for (const entry of matching) {
      const scrubbed: DreamingJournalEntry = {
        ...entry,
        status: entry.memoryId === memoryId ? "forgotten" : entry.status,
        summary:
          entry.memoryId === memoryId
            ? "Memory forgotten by owner"
            : "Associated memory forgotten by owner",
        value: null,
        forgettable: false,
        restorable: entry.memoryId === memoryId ? false : entry.restorable,
        resolvedAt: entry.resolvedAt ?? nowIso,
      };
      this.writeEntry(scrubbed);
    }
    return matching.length;
  }
}
