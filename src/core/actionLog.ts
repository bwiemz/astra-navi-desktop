import { createHash } from "node:crypto";
import { appendFile, mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { removeSaveLeftovers, writeFileDurably } from "./durableFile.ts";
import {
  createEncryptedPreMigrationBackup,
  readFileNoFollow,
  type EncryptedStore,
} from "./encryptedStore.ts";
import { saveReplayBundle, type ReplaySnapshot } from "./replay.ts";
import {
  ACTIONS_KEYED_MARKER,
  finishKeyedUpgrade,
  KEYED_DIGEST_PREFIX,
  keyedDigest,
  metaFlag,
  metaText,
  openMeta,
  openText,
  plainDigestsMayBeKeyed,
  SEALED_CONTEXT,
  sealMeta,
} from "./sealedColumns.ts";
import { noteBroughtIn, notePlainCopyLeft, plainCopyIsHers } from "./sealedSince.ts";
import type { HerStore } from "./store.ts";

/** How an action ended; see `ActionEntry.outcome`. */
export type ActionOutcome = "done" | "skipped" | "failed" | "declined" | "refused" | "cancelled";

/** One thing she did, tried to do, or was stopped from doing. */
export interface ActionEntry {
  at: string;
  tool: string;
  /** What exactly: the command, the file, the search. Credentials are blanked out. */
  detail: string;
  /**
   * done: it ran and worked. failed: it ran and did not work. declined: the user said no.
   * refused: it was not allowed to run (her hands were off the controls, a rule refused it,
   * or nobody was there to ask). cancelled: it was stopped while it ran or before it could
   * start (a cancel, a pause, a time limit); whatever it was doing was given up.
   */
  outcome: ActionOutcome;
  /** The user was shown this and asked first. */
  asked: boolean;
  /** Her in conversation, her research process working alone, a mission, the user, or the system. */
  by: "her" | "research" | "mission" | "user" | "system";
  /** Monotonic hash-chain sequence number (1-indexed). */
  seq?: number;
  /** The preceding entry's `entryHash` (or `GENESIS_HASH` for seq 1). */
  prevHash?: string;
  /**
   * Digest over this entry's canonical fields + prevHash: an HMAC-SHA256 under the store's
   * sealed content key (`hm1:` + hex) when her records are sealed, a plain SHA-256 hex
   * digest otherwise (and in entries written before that).
   */
  entryHash?: string;
  /** Optional detached approval/device attestation signature attached at ask-approval time. */
  approvalSig?: string;
  /** Optional pre-change SnapshotUndoManager snapshot ID linked to this action (F6.3). */
  snapshotId?: string;
  /** True when the action was simulated under global dry-run mode (F6.5). */
  dryRun?: boolean;
}

export interface ActionQuery {
  tool?: string;
  toolPrefix?: string;
  outcome?: ActionEntry["outcome"];
  by?: ActionEntry["by"];
  /** Matches a host or machine name substring in `detail` (case-insensitive). */
  host?: string;
  since?: string;
  until?: string;
  limit?: number;
}

export interface ActionChainVerification {
  ok: boolean;
  checked: number;
  firstBrokenIndex: number | null;
  reason: string | null;
}

export interface ActionChainProof {
  headSeq: number;
  headHash: string;
  count: number;
  verified: boolean;
}

/**
 * A stored action. When it was done, whether she asked first and on whose behalf are in
 * `meta`; the snapshot taken before it, if any, is in its `action_snapshots` row's `meta`.
 */
interface ActionRow {
  id?: number;
  tool: string;
  detail: string;
  outcome: string;
  seq: number | null;
  prev_hash: string | null;
  entry_hash: string | null;
  approval_sig: string | null;
  meta: string;
  snap_meta?: string | null;
}

const SELECT_ACTIONS =
  "SELECT actions.id, actions.tool, actions.detail, actions.outcome, actions.seq, actions.prev_hash, actions.entry_hash, actions.approval_sig, actions.meta, s.meta AS snap_meta FROM actions LEFT JOIN action_snapshots s ON s.seq = actions.seq";

export const GENESIS_HASH = "0".repeat(64);
const MAX_DETAIL_CHARS = 400;
const SLACK = 200;
/** Noted in her.db's `brought_over` once the chain is keyed: from then on, nothing is keyed again. */
const ACTIONS_KEYED = ACTIONS_KEYED_MARKER;
const UNKEYED_ACTION_SQL = `SELECT 1 AS hit FROM actions WHERE entry_hash IS NOT NULL AND entry_hash NOT LIKE '${KEYED_DIGEST_PREFIX}%' LIMIT 1`;

function validOutcome(value: unknown): ActionEntry["outcome"] {
  return value === "skipped" ||
    value === "failed" ||
    value === "declined" ||
    value === "refused" ||
    value === "cancelled"
    ? value
    : "done";
}

function validBy(value: unknown): ActionEntry["by"] {
  return value === "research" || value === "mission" || value === "user" || value === "system"
    ? value
    : "her";
}

function rowToEntry(row: ActionRow, enc: EncryptedStore | null = null): ActionEntry {
  const id = row.id;
  // Strict with encryption on: a plaintext or foreign value is refused, not trusted.
  const detail =
    enc && typeof id === "number"
      ? enc.openSealedField(row.detail, `action:${id}:detail`)
      : row.detail;
  const opened = enc && typeof id === "number" ? enc : null;
  const meta = openMeta(opened, "actions", [id ?? 0], row.meta);
  const snap =
    row.snap_meta && typeof row.seq === "number"
      ? openMeta(opened, "action_snapshots", [row.seq], row.snap_meta)
      : {};
  const snapshotId = metaText(snap, "snapshotId");
  return {
    at: metaText(meta, "at") ?? "",
    tool: openText(opened, row.tool, SEALED_CONTEXT.actionTool(id ?? 0)),
    detail,
    outcome: validOutcome(openText(opened, row.outcome, SEALED_CONTEXT.actionOutcome(id ?? 0))),
    asked: metaFlag(meta, "asked"),
    by: validBy(meta["by"]),
    ...(typeof row.seq === "number" && Number.isFinite(row.seq) ? { seq: row.seq } : {}),
    ...(typeof row.prev_hash === "string" ? { prevHash: row.prev_hash } : {}),
    ...(typeof row.entry_hash === "string" ? { entryHash: row.entry_hash } : {}),
    ...(typeof row.approval_sig === "string" ? { approvalSig: row.approval_sig } : {}),
    ...(snapshotId ? { snapshotId } : {}),
    ...(metaFlag(snap, "dryRun") ? { dryRun: true } : {}),
  };
}

/**
 * Writes one action's row. With a store its words and its `meta` are sealed for the row id,
 * which is only known once the row is there: it is written empty and filled at once.
 * Call inside `store.together`.
 */
function insertActionRow(
  store: HerStore,
  enc: EncryptedStore | null,
  entry: Pick<
    ActionEntry,
    "at" | "tool" | "detail" | "outcome" | "asked" | "by" | "seq" | "prevHash" | "entryHash"
  > & { approvalSig?: string | undefined },
): number {
  const meta = { at: entry.at, asked: entry.asked ? 1 : 0, by: entry.by };
  const id = store.run(
    "INSERT INTO actions (tool, detail, outcome, seq, prev_hash, entry_hash, approval_sig, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    enc ? "" : entry.tool,
    enc ? "" : entry.detail,
    enc ? "" : entry.outcome,
    entry.seq ?? null,
    entry.prevHash ?? null,
    entry.entryHash ?? null,
    entry.approvalSig ?? null,
    enc ? "" : sealMeta(null, "actions", [0], meta),
  );
  if (enc) {
    store.run(
      "UPDATE actions SET detail = ?, tool = ?, outcome = ?, meta = ? WHERE id = ?",
      enc.sealField(entry.detail, `action:${id}:detail`),
      enc.sealField(entry.tool, SEALED_CONTEXT.actionTool(id)),
      enc.sealField(entry.outcome, SEALED_CONTEXT.actionOutcome(id)),
      sealMeta(enc, "actions", [id], meta),
      id,
    );
  }
  return id;
}

/** A keyed digest of an entry's canonical payload (see `ActionLog`), or null for plain SHA-256. */
export type ActionDigest = (payload: string) => string;

/** The keyed digest of the action chain under `enc`'s sealed content key. */
export function actionChainDigest(enc: EncryptedStore): ActionDigest {
  return (payload) => keyedDigest(enc, "action-chain", payload);
}

/**
 * Computes the canonical digest of a hash-chained ActionEntry: keyed (`hm1:` + HMAC-SHA256)
 * when `keyed` is given, plain SHA-256 hex otherwise.
 */
export function computeActionEntryHash(
  entry: Pick<
    ActionEntry,
    "at" | "tool" | "detail" | "outcome" | "asked" | "by" | "approvalSig" | "snapshotId" | "dryRun"
  > & {
    seq: number;
    prevHash: string;
  },
  keyed: ActionDigest | null = null,
): string {
  const payload = JSON.stringify({
    seq: entry.seq,
    prevHash: entry.prevHash,
    at: entry.at,
    tool: entry.tool,
    detail: entry.detail,
    outcome: entry.outcome,
    asked: entry.asked,
    by: entry.by,
    approvalSig: entry.approvalSig ?? null,
    ...(entry.snapshotId ? { snapshotId: entry.snapshotId } : {}),
    ...(entry.dryRun === true ? { dryRun: true } : {}),
  });
  return keyed ? keyed(payload) : createHash("sha256").update(payload, "utf8").digest("hex");
}

/**
 * Verifies chronological hash-chain integrity across an ordered oldest-first array of
 * entries. With `keyed` every chained entry must carry a keyed digest (`hm1:`): a plain
 * SHA-256 one can be made up by anyone, so in a keyed record it was not written by her.
 * Without `keyed`, only plain digests can be checked.
 */
export function verifyActionChain(
  entries: readonly ActionEntry[],
  keyed: ActionDigest | null = null,
): ActionChainVerification {
  let prevChained: { seq: number; hash: string } | null = null;
  let checked = 0;

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry) continue;
    const hasHashMeta =
      typeof entry.seq === "number" ||
      typeof entry.prevHash === "string" ||
      typeof entry.entryHash === "string";

    if (!hasHashMeta) {
      if (prevChained !== null) {
        return {
          ok: false,
          checked,
          firstBrokenIndex: i,
          reason: `Unchained entry at index ${i} appeared after hash-chained sequence ${prevChained.seq}.`,
        };
      }
      continue;
    }

    if (
      typeof entry.seq !== "number" ||
      !Number.isInteger(entry.seq) ||
      entry.seq < 1 ||
      typeof entry.prevHash !== "string" ||
      typeof entry.entryHash !== "string"
    ) {
      return {
        ok: false,
        checked,
        firstBrokenIndex: i,
        reason: `Incomplete hash-chain metadata at index ${i}.`,
      };
    }

    if (prevChained === null) {
      if (entry.seq === 1 && entry.prevHash !== GENESIS_HASH) {
        return {
          ok: false,
          checked,
          firstBrokenIndex: i,
          reason: `Genesis entry at index ${i} has non-zero prevHash.`,
        };
      }
    } else {
      if (entry.seq !== prevChained.seq + 1) {
        return {
          ok: false,
          checked,
          firstBrokenIndex: i,
          reason: `Sequence gap/reorder at index ${i}: expected seq ${prevChained.seq + 1}, got ${entry.seq}.`,
        };
      }
      if (entry.prevHash !== prevChained.hash) {
        return {
          ok: false,
          checked,
          firstBrokenIndex: i,
          reason: `Broken prevHash link at index ${i} (seq ${entry.seq}).`,
        };
      }
    }

    const isKeyed = entry.entryHash.startsWith(KEYED_DIGEST_PREFIX);
    if (isKeyed !== (keyed !== null)) {
      return {
        ok: false,
        checked,
        firstBrokenIndex: i,
        reason: isKeyed
          ? `Entry at index ${i} (seq ${entry.seq}) has a keyed digest and no key was given.`
          : `Entry at index ${i} (seq ${entry.seq}) has a plain digest in a keyed record: it was not written by her.`,
      };
    }
    const expected = computeActionEntryHash(
      {
        seq: entry.seq,
        prevHash: entry.prevHash,
        at: entry.at,
        tool: entry.tool,
        detail: entry.detail,
        outcome: entry.outcome,
        asked: entry.asked,
        by: entry.by,
        ...(entry.approvalSig !== undefined ? { approvalSig: entry.approvalSig } : {}),
        ...(entry.snapshotId ? { snapshotId: entry.snapshotId } : {}),
        ...(entry.dryRun === true ? { dryRun: true } : {}),
      },
      keyed,
    );
    if (expected !== entry.entryHash) {
      return {
        ok: false,
        checked,
        firstBrokenIndex: i,
        reason: `Entry hash mismatch at index ${i} (seq ${entry.seq}): record was modified.`,
      };
    }

    prevChained = { seq: entry.seq, hash: entry.entryHash };
    checked += 1;
  }

  return { ok: true, checked, firstBrokenIndex: null, reason: null };
}

/**
 * The flight recorder: every tool call, in order, kept in the SQLite store when handed
 * one (or in a plain file otherwise), readable only by the user. Entries carry a sequential
 * SHA-256 hash chain so retrospective tampering, deletions, or reordering can be detected.
 */
export class ActionLog {
  private readonly file: string;
  private readonly limit: number;
  private readonly store: HerStore | null;
  private entries: ActionEntry[] = [];
  private chainSeq = 0;
  private chainHeadHash = GENESIS_HASH;
  private readonly snapshots: ReplaySnapshot[] = [];
  private writeChain: Promise<void> = Promise.resolve();

  private snapshotTableReady = false;

  constructor(file: string, limit = 3000, store?: HerStore) {
    this.file = file;
    this.limit = limit;
    this.store = store ?? null;
    this.ensureSnapshotTable();
  }

  private ensureSnapshotTable(): boolean {
    if (!this.store || !this.store.isOpen) return false;
    if (this.snapshotTableReady) return true;
    if (!this.store.hasTable("action_snapshots")) {
      this.store.run(
        "CREATE TABLE IF NOT EXISTS action_snapshots (seq INTEGER PRIMARY KEY, meta TEXT NOT NULL DEFAULT '')",
      );
      this.store.settle();
    }
    this.snapshotTableReady = true;
    return true;
  }

  private syncChainHead(entries: readonly ActionEntry[]): void {
    let lastSeq = 0;
    let lastHash = GENESIS_HASH;
    for (const e of entries) {
      if (typeof e.seq === "number" && typeof e.entryHash === "string") {
        lastSeq = e.seq;
        lastHash = e.entryHash;
      } else {
        lastSeq += 1;
      }
    }
    this.chainSeq = lastSeq;
    this.chainHeadHash = lastHash;
  }

  private parseLegacy(raw: string): ActionEntry[] {
    const entries: ActionEntry[] = [];
    for (const line of raw.split("\n")) {
      if (!line) continue;
      try {
        const entry = JSON.parse(line) as Partial<ActionEntry>;
        if (typeof entry.at === "string" && typeof entry.tool === "string") {
          entries.push({
            at: entry.at,
            tool: entry.tool,
            detail: typeof entry.detail === "string" ? entry.detail : "",
            outcome: validOutcome(entry.outcome),
            asked: entry.asked === true,
            by: validBy(entry.by),
            ...(typeof entry.seq === "number" && Number.isFinite(entry.seq) ? { seq: entry.seq } : {}),
            ...(typeof entry.prevHash === "string" ? { prevHash: entry.prevHash } : {}),
            ...(typeof entry.entryHash === "string" ? { entryHash: entry.entryHash } : {}),
            ...(typeof entry.approvalSig === "string" ? { approvalSig: entry.approvalSig } : {}),
            ...(typeof entry.snapshotId === "string" && entry.snapshotId
              ? { snapshotId: entry.snapshotId }
              : {}),
            ...(entry.dryRun === true ? { dryRun: true } : {}),
          });
        }
      } catch {
        // a damaged line is skipped, the rest of the record stands
      }
    }
    return entries;
  }

  async load(): Promise<void> {
    if (this.store) {
      const store = this.store;
      if (!store.isOpen) return;
      const enc = store.getEncryptedStore();
      if (enc) {
        store.migratePlaintextToSealedIfNeeded();
        let legacyRaw: string | null = null;
        let legacyExists = false;
        let plainBytes: Buffer | null = null;
        try {
          plainBytes = await readFileNoFollow(this.file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        // Only the plain record an older version left when her data was first sealed is hers
        // (`sealedSince.ts`). Any other (an older version's after a downgrade, or one put
        // there) is never read: it is left where it is, named, and nothing of it comes in.
        if (plainBytes !== null && !plainCopyIsHers(enc, this.file, plainBytes)) {
          notePlainCopyLeft(enc, this.file);
        } else if (plainBytes !== null) {
          try {
            const { sourceBytes } = await createEncryptedPreMigrationBackup(
              "actions",
              this.file,
              enc,
            );
            legacyRaw = sourceBytes.toString("utf8");
            legacyExists = true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
              throw error;
            }
          }
        }
        if (!store.wasBroughtOver("actions.jsonl")) {
          const imported = legacyRaw ? this.parseLegacy(legacyRaw).slice(-this.limit) : [];
          store.together(() => {
            // Looked at again holding the write lock: another program of hers starting at the
            // same moment may have brought it over meanwhile, and it is brought over once.
            if (store.wasBroughtOver("actions.jsonl")) return;
            for (const entry of imported) {
              const cleanDetail = entry.detail.replace(/\s+/g, " ").trim().slice(0, MAX_DETAIL_CHARS);
              insertActionRow(store, enc, { ...entry, detail: cleanDetail });
            }
            store.noteBroughtOver("actions.jsonl");
          });
          store.settle();
        }
        if (legacyExists) {
          store.migratePlaintextToSealedIfNeeded();
          store.vacuum({ strict: true });
          noteBroughtIn(enc, this.file);
          await rm(this.file, { force: true });
          await removeSaveLeftovers(this.file);
        }
        // Keyed once, and noted: a plain-hashed entry found after that was not written by
        // her, so it is never keyed (re-signed); the keyed chain reports it instead.
        if (!store.wasBroughtOver(ACTIONS_KEYED)) {
          this.keyLegacyChain(store, enc);
        } else if (store.one(UNKEYED_ACTION_SQL)) {
          console.warn(
            "[actions] entries without a keyed hash were found in a record that was already keyed; they were not written by her, and its chain does not check out.",
          );
        }
        finishKeyedUpgrade(store, enc);
      } else if (!store.wasBroughtOver("actions.jsonl")) {
        let raw: string | null = null;
        try {
          raw = (await readFileNoFollow(this.file)).toString("utf8");
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (
            code === "ELOOP" ||
            (error instanceof Error && error.message.startsWith("Refused "))
          ) {
            throw error;
          }
          if (code !== "ENOENT") {
            console.warn("[actions] could not read the record of what she did:", error);
            return;
          }
        }
        const imported = raw ? this.parseLegacy(raw).slice(-this.limit) : [];
        store.together(() => {
          for (const entry of imported) {
            const cleanDetail = entry.detail.replace(/\s+/g, " ").trim().slice(0, MAX_DETAIL_CHARS);
            insertActionRow(store, null, { ...entry, detail: cleanDetail });
          }
          store.noteBroughtOver("actions.jsonl");
        });
      }
      const tail = store.all<{ seq: number | null; entry_hash: string | null }>(
        "SELECT seq, entry_hash FROM actions ORDER BY id DESC LIMIT 1",
      )[0];
      if (tail && typeof tail.seq === "number" && typeof tail.entry_hash === "string") {
        this.chainSeq = tail.seq;
        this.chainHeadHash = tail.entry_hash;
      } else {
        const countRow = store.all<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM actions")[0];
        this.chainSeq = countRow?.cnt ?? 0;
        this.chainHeadHash = GENESIS_HASH;
      }
      return;
    }

    try {
      const raw = (await readFileNoFollow(this.file)).toString("utf8");
      this.entries = this.parseLegacy(raw).slice(-this.limit);
      this.syncChainHead(this.entries);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        code === "ELOOP" ||
        (error instanceof Error && error.message.startsWith("Refused "))
      ) {
        throw error;
      }
      if (code !== "ENOENT") {
        console.warn("[actions] could not read the record of what she did:", error);
      }
    }
  }

  add(entry: ActionEntry): void {
    const cleanDetail = entry.detail.replace(/\s+/g, " ").trim().slice(0, MAX_DETAIL_CHARS);
    const seq = this.chainSeq + 1;
    const prevHash = this.chainHeadHash;
    const sealer = this.store?.isOpen ? this.store.getEncryptedStore() : null;
    const entryHash = computeActionEntryHash(
      {
      seq,
      prevHash,
      at: entry.at,
      tool: entry.tool,
      detail: cleanDetail,
      outcome: entry.outcome,
      asked: entry.asked,
      by: entry.by,
      ...(entry.approvalSig !== undefined ? { approvalSig: entry.approvalSig } : {}),
        ...(entry.snapshotId ? { snapshotId: entry.snapshotId } : {}),
        ...(entry.dryRun === true ? { dryRun: true } : {}),
      },
      sealer ? actionChainDigest(sealer) : null,
    );
    this.chainSeq = seq;
    this.chainHeadHash = entryHash;

    const { dryRun: rawDryRun, snapshotId: rawSnapshotId, ...restEntry } = entry;
    const kept: ActionEntry = {
      ...restEntry,
      ...(rawSnapshotId ? { snapshotId: rawSnapshotId } : {}),
      ...(rawDryRun === true ? { dryRun: true } : {}),
      detail: cleanDetail,
      seq,
      prevHash,
      entryHash,
    };

    if (this.store) {
      const store = this.store;
      if (!store.isOpen) return;
      this.ensureSnapshotTable();
      const enc = store.getEncryptedStore();
      let trimmed = false;
      store.together(() => {
        insertActionRow(store, enc, kept);
        if (kept.snapshotId !== undefined || kept.dryRun !== undefined) {
          store.run(
            "INSERT OR REPLACE INTO action_snapshots (seq, meta) VALUES (?, ?)",
            seq,
            sealMeta(enc, "action_snapshots", [seq], {
              snapshotId: kept.snapshotId ?? null,
              dryRun: kept.dryRun ? 1 : 0,
            }),
          );
        }
        const total = Number(store.one<{ n: number }>("SELECT COUNT(*) AS n FROM actions")?.n ?? 0);
        if (total > this.limit) {
          store.run(
            "DELETE FROM actions WHERE id NOT IN (SELECT id FROM actions ORDER BY id DESC LIMIT ?)",
            this.limit,
          );
          store.run(
            "DELETE FROM action_snapshots WHERE seq NOT IN (SELECT seq FROM actions WHERE seq IS NOT NULL)",
          );
          trimmed = true;
        }
      });
      if (trimmed) {
        store.settle();
      }
      return;
    }

    this.entries.push(kept);
    if (this.entries.length > this.limit + SLACK) {
      this.entries = this.entries.slice(-this.limit);
      const body = this.entries.map((line) => JSON.stringify(line)).join("\n");
      this.writeChain = this.writeChain
        .then(async () => {
          await writeFileDurably(this.file, `${body}\n`);
        })
        .catch((error: unknown) => console.warn("[actions] could not tidy the record:", error));
      return;
    }
    this.writeChain = this.writeChain
      .then(async () => {
        await mkdir(dirname(this.file), { recursive: true });
        await appendFile(this.file, `${JSON.stringify(kept)}\n`, { encoding: "utf8", mode: 0o600 });
      })
      .catch((error: unknown) => console.warn("[actions] could not save to the record:", error));
  }

  private chronologicalEntries(): ActionEntry[] {
    if (this.store) {
      if (!this.store.isOpen) return [];
      this.ensureSnapshotTable();
      const enc = this.store.getEncryptedStore();
      const rows = this.store.all<ActionRow>(`${SELECT_ACTIONS} ORDER BY actions.id ASC`);
      return rows.map((row) => rowToEntry(row, enc));
    }
    return [...this.entries];
  }

  /** Verifies hash-chain integrity across all currently retained entries. */
  verifyChain(): ActionChainVerification {
    return verifyActionChain(this.chronologicalEntries(), this.chainDigest());
  }

  /** The keyed digest of the chain while her records are sealed, else null (plain SHA-256). */
  private chainDigest(): ActionDigest | null {
    const enc = this.store?.isOpen ? this.store.getEncryptedStore() : null;
    return enc ? actionChainDigest(enc) : null;
  }

  /**
   * An older version chained entries with plain SHA-256, which lets anyone holding the file
   * confirm a guess at an entry. When that chain still checks out, it is chained again
   * with the keyed digest; a chain that does not check out is left as found, as evidence.
   * Only ever done before `ACTIONS_KEYED` is noted, which it notes whatever it finds.
   *
   * Decided and done in one transaction, holding her.db's write lock: two of her programs
   * starting together on an older folder both get here, and the second then finds it done.
   * Whether the plain chain is an older version's is told by `plainDigestsMayBeKeyed`, which
   * holds for every program of hers until the upgrade is done, not only for the one that
   * happened to make the content key.
   */
  private keyLegacyChain(store: HerStore, enc: EncryptedStore): void {
    this.ensureSnapshotTable();
    let warning: string | null = null;
    const rekeyed = store.together((): boolean => {
      if (store.wasBroughtOver(ACTIONS_KEYED)) return false;
      if (!store.one(UNKEYED_ACTION_SQL)) {
        store.noteBroughtOver(ACTIONS_KEYED);
        return false;
      }
      if (!plainDigestsMayBeKeyed(enc)) {
        // Keyed digests were made before this upgrade, so this is no older version's record:
        // with the marker gone as well, someone put these entries there. Never re-signed.
        warning =
          "[actions] entries without a keyed hash were found though this install already keyed its records; they were not written by her, and the record's chain does not check out.";
        store.noteBroughtOver(ACTIONS_KEYED);
        return false;
      }
      const rows = store.all<ActionRow & { id: number }>(
        `${SELECT_ACTIONS} ORDER BY actions.id ASC`,
      );
      const entries = rows.map((row) => rowToEntry(row, enc));
      // The chain as an older version wrote it: plain SHA-256 throughout.
      const verdict = verifyActionChain(entries);
      if (!verdict.ok) {
        warning = `[actions] the record's hash chain does not check out (${verdict.reason ?? "unknown"}); it is left as it is.`;
        store.noteBroughtOver(ACTIONS_KEYED);
        return false;
      }
      const keyed = actionChainDigest(enc);
      let prev: string | null = null;
      entries.forEach((entry, index) => {
        const id = rows[index]?.id;
        if (
          id === undefined ||
          typeof entry.seq !== "number" ||
          typeof entry.prevHash !== "string" ||
          typeof entry.entryHash !== "string"
        ) {
          return;
        }
        // The first entry kept may follow one that was let go: its link is keyed too.
        const prevHash: string =
          prev ??
          (entry.prevHash === GENESIS_HASH || entry.prevHash.startsWith(KEYED_DIGEST_PREFIX)
            ? entry.prevHash
            : keyed(`trimmed-predecessor\u0000${entry.prevHash}`));
        const entryHash = computeActionEntryHash({ ...entry, seq: entry.seq, prevHash }, keyed);
        store.run(
          "UPDATE actions SET prev_hash = ?, entry_hash = ? WHERE id = ?",
          prevHash,
          entryHash,
          id,
        );
        prev = entryHash;
      });
      store.noteBroughtOver(ACTIONS_KEYED);
      return true;
    });
    if (warning !== null) console.warn(warning);
    if (rekeyed) store.vacuum();
    else store.settle();
  }

  /** Exports the current cryptographic hash-chain head and verification proof. */
  exportChainProof(): ActionChainProof {
    const entries = this.chronologicalEntries();
    const verification = verifyActionChain(entries, this.chainDigest());
    const last = entries[entries.length - 1];
    return {
      headSeq: last?.seq ?? this.chainSeq,
      headHash: last?.entryHash ?? this.chainHeadHash,
      count: entries.length,
      verified: verification.ok,
    };
  }

  /** The latest entries, newest first. */
  recent(count = 200): ActionEntry[] {
    const safeCount =
      typeof count === "number" && Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 200;
    if (safeCount <= 0) return [];
    if (this.store) {
      if (!this.store.isOpen) return [];
      this.ensureSnapshotTable();
      const enc = this.store.getEncryptedStore();
      const rows = this.store.all<ActionRow>(
        `${SELECT_ACTIONS} ORDER BY actions.id DESC LIMIT ?`,
        safeCount,
      );
      return rows.map((row) => rowToEntry(row, enc));
    }
    return this.entries.slice(-safeCount).reverse();
  }

  /** Structured lookup over recorded actions, newest first. */
  query(filter: ActionQuery = {}): ActionEntry[] {
    const limit =
      typeof filter.limit === "number" && Number.isFinite(filter.limit)
        ? Math.max(0, Math.floor(filter.limit))
        : 200;
    if (limit === 0) return [];
    if (this.store) {
      if (!this.store.isOpen) return [];
      this.ensureSnapshotTable();
      const enc = this.store.getEncryptedStore();
      const opened = enc ?? null;
      const hostLower =
        filter.host !== undefined && filter.host !== "" ? filter.host.toLowerCase() : null;
      const needsMeta =
        filter.by !== undefined || filter.since !== undefined || filter.until !== undefined;
      // Nothing a row says can be compared in SQL: rows come newest first and each is opened
      // only as far as the filter needs, then in full once it matches.
      // A page at a time, so the whole log is not read to find the newest few.
      const page = Math.max(200, limit);
      const matched: ActionEntry[] = [];
      let before = Number.MAX_SAFE_INTEGER;
      for (;;) {
        const rows = this.store.all<ActionRow & { id: number }>(
          `${SELECT_ACTIONS} WHERE actions.id < ? ORDER BY actions.id DESC LIMIT ?`,
          before,
          page,
        );
        for (const row of rows) {
          if (needsMeta) {
            const meta = openMeta(opened, "actions", [row.id], row.meta);
            const at = metaText(meta, "at") ?? "";
            if (filter.by !== undefined && validBy(meta["by"]) !== filter.by) continue;
            if (filter.since !== undefined && at < filter.since) continue;
            if (filter.until !== undefined && at > filter.until) continue;
          }
          if (filter.tool !== undefined || filter.toolPrefix !== undefined) {
            const tool = openText(opened, row.tool, SEALED_CONTEXT.actionTool(row.id));
            if (filter.tool !== undefined && tool !== filter.tool) continue;
            if (filter.toolPrefix !== undefined && !tool.startsWith(filter.toolPrefix)) continue;
          }
          if (filter.outcome !== undefined) {
            const outcome = validOutcome(
              openText(opened, row.outcome, SEALED_CONTEXT.actionOutcome(row.id)),
            );
            if (outcome !== filter.outcome) continue;
          }
          const entry = rowToEntry(row, enc);
          if (hostLower !== null && !entry.detail.toLowerCase().includes(hostLower)) continue;
          matched.push(entry);
          if (matched.length >= limit) return matched;
        }
        const last = rows[rows.length - 1];
        if (rows.length < page || !last) return matched;
        before = last.id;
      }
    }

    const hostLower = filter.host?.toLowerCase();
    const matched: ActionEntry[] = [];
    for (let i = this.entries.length - 1; i >= 0; i -= 1) {
      const entry = this.entries[i];
      if (!entry) continue;
      if (filter.tool !== undefined && entry.tool !== filter.tool) continue;
      if (filter.toolPrefix !== undefined && !entry.tool.startsWith(filter.toolPrefix)) continue;
      if (filter.outcome !== undefined && entry.outcome !== filter.outcome) continue;
      if (filter.by !== undefined && entry.by !== filter.by) continue;
      if (hostLower && !entry.detail.toLowerCase().includes(hostLower)) continue;
      if (filter.since !== undefined && entry.at < filter.since) continue;
      if (filter.until !== undefined && entry.at > filter.until) continue;
      matched.push(entry);
      if (matched.length >= limit) break;
    }
    return matched;
  }

  flush(): Promise<void> {
    return this.writeChain;
  }

  /** Records an in-memory deterministic replay snapshot (capped at 250 recent turns). */
  recordSnapshot(snapshot: ReplaySnapshot): void {
    this.snapshots.push(snapshot);
    if (this.snapshots.length > 250) {
      this.snapshots.splice(0, this.snapshots.length - 250);
    }
  }

  /** Returns recently recorded replay snapshots, oldest first. */
  recentSnapshots(limit = 50): ReplaySnapshot[] {
    if (limit <= 0) return [];
    return this.snapshots.slice(-Math.floor(limit));
  }

  /** Writes a scrubbed, compressed deterministic `.gz` replay bundle (`0600`). */
  exportReplayBundle(filePath: string): Promise<{ saved: number; skippedWithheld: number }> {
    return saveReplayBundle(filePath, this.snapshots);
  }
}

const OUTCOME_WORDS: Record<ActionEntry["outcome"], string> = {
  done: "done",
  skipped: "skipped",
  failed: "failed",
  declined: "you said no",
  // Hands off, a rule, or a question nobody was there to answer: not run, and not by your no.
  refused: "blocked: not allowed, or nobody to ask",
  cancelled: "stopped",
};

/** The record as a page a person can read, newest first, grouped by day. */
export function describeActions(entries: readonly ActionEntry[], file: string): string {
  const lines = [
    "# What AI-chan has done",
    "",
    'Every use of her tools, newest first. "asked" means you were shown it and approved it first. The full record is in the file below.',
    "",
    `File: \`${file}\``,
  ];
  if (entries.length === 0) lines.push("", "Nothing yet.");
  let day = "";
  for (const entry of entries) {
    const when = new Date(entry.at);
    const thisDay = Number.isNaN(when.getTime())
      ? entry.at.slice(0, 10)
      : when.toLocaleDateString("en-CA");
    if (thisDay !== day) {
      day = thisDay;
      lines.push("", `## ${day}`, "");
    }
    const time = Number.isNaN(when.getTime())
      ? ""
      : when.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
    const marks = [
      OUTCOME_WORDS[entry.outcome],
      entry.asked ? "asked" : "",
      entry.by !== "her" ? entry.by : "",
    ]
      .filter(Boolean)
      .join(", ");
    // Backticks in the detail would end the code span early.
    const detail = entry.detail ? ` \`${entry.detail.replaceAll("`", "'")}\`` : "";
    lines.push(`- ${time} **${entry.tool}**${detail} (${marks})`);
  }
  return `${lines.join("\n")}\n`;
}
