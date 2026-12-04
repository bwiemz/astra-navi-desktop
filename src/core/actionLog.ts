import { createHash } from "node:crypto";
import { appendFile, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { SQLInputValue } from "node:sqlite";
import {
  createEncryptedPreMigrationBackup,
  readFileNoFollow,
  type EncryptedStore,
} from "./encryptedStore.ts";
import { saveReplayBundle, type ReplaySnapshot } from "./replay.ts";
import {
  contentKeyIsNew,
  KEYED_DIGEST_PREFIX,
  keyedDigest,
  openText,
  SEALED_CONTEXT,
} from "./sealedColumns.ts";
import type { HerStore } from "./store.ts";

/** One thing she did, tried to do, or was stopped from doing. */
export interface ActionEntry {
  at: string;
  tool: string;
  /** What exactly: the command, the file, the search. Credentials are blanked out. */
  detail: string;
  /**
   * done: it ran and worked. failed: it ran and did not work. declined: the user said no.
   * refused: her hands were off the controls, so it never ran.
   */
  outcome: "done" | "failed" | "declined" | "refused";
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

interface ActionRow {
  id?: number;
  at: string;
  tool: string;
  detail: string;
  outcome: string;
  asked: number;
  by: string;
  seq: number | null;
  prev_hash: string | null;
  entry_hash: string | null;
  approval_sig: string | null;
  snapshot_id?: string | null;
  dry_run?: number | null;
}

export const GENESIS_HASH = "0".repeat(64);
const MAX_DETAIL_CHARS = 400;
const SLACK = 200;
/** Noted in her.db's `brought_over` once the chain is keyed: from then on, nothing is keyed again. */
const ACTIONS_KEYED = "actions:keyed";
const UNKEYED_ACTION_SQL = `SELECT 1 AS hit FROM actions WHERE entry_hash IS NOT NULL AND entry_hash NOT LIKE '${KEYED_DIGEST_PREFIX}%' LIMIT 1`;

function validOutcome(value: unknown): ActionEntry["outcome"] {
  return value === "failed" || value === "declined" || value === "refused" ? value : "done";
}

function validBy(value: unknown): ActionEntry["by"] {
  return value === "research" || value === "mission" || value === "user" || value === "system"
    ? value
    : "her";
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, "\\$&");
}

function rowToEntry(row: ActionRow, enc: EncryptedStore | null = null): ActionEntry {
  const id = row.id;
  // Strict with encryption on: a plaintext or foreign value is refused, not trusted.
  const detail =
    enc && typeof id === "number"
      ? enc.openSealedField(row.detail, `action:${id}:detail`)
      : row.detail;
  const opened = enc && typeof id === "number" ? enc : null;
  return {
    at: row.at,
    tool: openText(opened, row.tool, SEALED_CONTEXT.actionTool(id ?? 0)),
    detail,
    outcome: validOutcome(openText(opened, row.outcome, SEALED_CONTEXT.actionOutcome(id ?? 0))),
    asked: row.asked === 1,
    by: validBy(row.by),
    ...(typeof row.seq === "number" && Number.isFinite(row.seq) ? { seq: row.seq } : {}),
    ...(typeof row.prev_hash === "string" ? { prevHash: row.prev_hash } : {}),
    ...(typeof row.entry_hash === "string" ? { entryHash: row.entry_hash } : {}),
    ...(typeof row.approval_sig === "string" ? { approvalSig: row.approval_sig } : {}),
    ...(typeof row.snapshot_id === "string" && row.snapshot_id ? { snapshotId: row.snapshot_id } : {}),
    ...(row.dry_run === 1 ? { dryRun: true } : {}),
  };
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
        "CREATE TABLE IF NOT EXISTS action_snapshots (seq INTEGER PRIMARY KEY, snapshot_id TEXT, dry_run INTEGER NOT NULL DEFAULT 0)",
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
        if (!store.wasBroughtOver("actions.jsonl")) {
          const imported = legacyRaw ? this.parseLegacy(legacyRaw).slice(-this.limit) : [];
          store.together(() => {
            for (const entry of imported) {
              const cleanDetail = entry.detail.replace(/\s+/g, " ").trim().slice(0, MAX_DETAIL_CHARS);
              const id = store.run(
                "INSERT INTO actions (at, tool, detail, outcome, asked, by, seq, prev_hash, entry_hash, approval_sig) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                entry.at,
                entry.tool,
                "",
                entry.outcome,
                entry.asked ? 1 : 0,
                entry.by,
                entry.seq ?? null,
                entry.prevHash ?? null,
                entry.entryHash ?? null,
                entry.approvalSig ?? null,
              );
              store.run(
                "UPDATE actions SET detail = ?, tool = ?, outcome = ? WHERE id = ?",
                enc.sealField(cleanDetail, `action:${id}:detail`),
                enc.sealField(entry.tool, SEALED_CONTEXT.actionTool(id)),
                enc.sealField(entry.outcome, SEALED_CONTEXT.actionOutcome(id)),
                id,
              );
            }
            store.noteBroughtOver("actions.jsonl", new Date());
          });
          store.settle();
        }
        if (legacyExists) {
          store.migratePlaintextToSealedIfNeeded();
          store.vacuum({ strict: true });
          await rm(this.file, { force: true });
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
            store.run(
              "INSERT INTO actions (at, tool, detail, outcome, asked, by, seq, prev_hash, entry_hash, approval_sig) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
              entry.at,
              entry.tool,
              cleanDetail,
              entry.outcome,
              entry.asked ? 1 : 0,
              entry.by,
              entry.seq ?? null,
              entry.prevHash ?? null,
              entry.entryHash ?? null,
              entry.approvalSig ?? null,
            );
          }
          store.noteBroughtOver("actions.jsonl", new Date());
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
        const id = store.run(
          "INSERT INTO actions (at, tool, detail, outcome, asked, by, seq, prev_hash, entry_hash, approval_sig) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          kept.at,
          enc ? "" : kept.tool,
          enc ? "" : kept.detail,
          enc ? "" : kept.outcome,
          kept.asked ? 1 : 0,
          kept.by,
          seq,
          prevHash,
          entryHash,
          kept.approvalSig ?? null,
        );
        if (enc) {
          store.run(
            "UPDATE actions SET detail = ?, tool = ?, outcome = ? WHERE id = ?",
            enc.sealField(kept.detail, `action:${id}:detail`),
            enc.sealField(kept.tool, SEALED_CONTEXT.actionTool(id)),
            enc.sealField(kept.outcome, SEALED_CONTEXT.actionOutcome(id)),
            id,
          );
        }
        if (kept.snapshotId !== undefined || kept.dryRun !== undefined) {
          store.run(
            "INSERT OR REPLACE INTO action_snapshots (seq, snapshot_id, dry_run) VALUES (?, ?, ?)",
            seq,
            kept.snapshotId ?? null,
            kept.dryRun ? 1 : 0,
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
          const tmp = `${this.file}.tmp`;
          await writeFile(tmp, `${body}\n`, { encoding: "utf8", mode: 0o600 });
          await rename(tmp, this.file);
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
      const rows = this.store.all<ActionRow>(
        "SELECT actions.id, actions.at, actions.tool, actions.detail, actions.outcome, actions.asked, actions.by, actions.seq, actions.prev_hash, actions.entry_hash, actions.approval_sig, s.snapshot_id, s.dry_run FROM actions LEFT JOIN action_snapshots s ON s.seq = actions.seq ORDER BY actions.id ASC",
      );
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
   * Only ever run before `ACTIONS_KEYED` is noted, which it notes whatever it finds.
   */
  private keyLegacyChain(store: HerStore, enc: EncryptedStore): void {
    const noteKeyed = (): void => {
      store.noteBroughtOver(ACTIONS_KEYED, new Date());
      store.settle();
    };
    if (!store.one(UNKEYED_ACTION_SQL)) {
      noteKeyed();
      return;
    }
    if (!contentKeyIsNew(enc)) {
      // Keyed digests were made before this start, so this is no older version's record: with
      // the marker gone as well, someone put these entries there. They are never re-signed.
      console.warn(
        "[actions] entries without a keyed hash were found though this install already keyed its records; they were not written by her, and the record's chain does not check out.",
      );
      noteKeyed();
      return;
    }
    this.ensureSnapshotTable();
    const rows = store.all<ActionRow & { id: number }>(
      "SELECT actions.id, actions.at, actions.tool, actions.detail, actions.outcome, actions.asked, actions.by, actions.seq, actions.prev_hash, actions.entry_hash, actions.approval_sig, s.snapshot_id, s.dry_run FROM actions LEFT JOIN action_snapshots s ON s.seq = actions.seq ORDER BY actions.id ASC",
    );
    const entries = rows.map((row) => rowToEntry(row, enc));
    const keyed = actionChainDigest(enc);
    // The chain as an older version wrote it: plain SHA-256 throughout.
    const verdict = verifyActionChain(entries);
    if (!verdict.ok) {
      console.warn(
        `[actions] the record's hash chain does not check out (${verdict.reason ?? "unknown"}); it is left as it is.`,
      );
      noteKeyed();
      return;
    }
    let prev: string | null = null;
    store.together(() => {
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
      store.noteBroughtOver(ACTIONS_KEYED, new Date());
    });
    store.vacuum();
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
        "SELECT actions.id, actions.at, actions.tool, actions.detail, actions.outcome, actions.asked, actions.by, actions.seq, actions.prev_hash, actions.entry_hash, actions.approval_sig, s.snapshot_id, s.dry_run FROM actions LEFT JOIN action_snapshots s ON s.seq = actions.seq ORDER BY actions.id DESC LIMIT ?",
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
      const hostFilter = filter.host !== undefined && filter.host !== "" ? filter.host : null;
      // Sealed columns (detail, tool, outcome) can only be compared once opened.
      const filterInJs =
        Boolean(enc) &&
        (hostFilter !== null ||
          filter.tool !== undefined ||
          filter.toolPrefix !== undefined ||
          filter.outcome !== undefined);
      const clauses: string[] = [];
      const values: SQLInputValue[] = [];
      if (filter.tool !== undefined && !enc) {
        clauses.push("actions.tool = ?");
        values.push(filter.tool);
      }
      if (filter.toolPrefix !== undefined && !enc) {
        clauses.push("actions.tool LIKE ? ESCAPE '\\'");
        values.push(`${escapeLike(filter.toolPrefix)}%`);
      }
      if (filter.outcome !== undefined && !enc) {
        clauses.push("actions.outcome = ?");
        values.push(filter.outcome);
      }
      if (filter.by !== undefined) {
        clauses.push("actions.by = ?");
        values.push(filter.by);
      }
      if (hostFilter !== null && !enc) {
        clauses.push("LOWER(actions.detail) LIKE ? ESCAPE '\\'");
        values.push(`%${escapeLike(hostFilter.toLowerCase())}%`);
      }
      if (filter.since !== undefined) {
        clauses.push("actions.at >= ?");
        values.push(filter.since);
      }
      if (filter.until !== undefined) {
        clauses.push("actions.at <= ?");
        values.push(filter.until);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      if (!filterInJs) {
        values.push(limit);
      }
      const sql = `SELECT actions.id, actions.at, actions.tool, actions.detail, actions.outcome, actions.asked, actions.by, actions.seq, actions.prev_hash, actions.entry_hash, actions.approval_sig, s.snapshot_id, s.dry_run FROM actions LEFT JOIN action_snapshots s ON s.seq = actions.seq ${where} ORDER BY actions.id DESC${filterInJs ? "" : " LIMIT ?"}`;
      const entries = this.store.all<ActionRow>(sql, ...values).map((row) => rowToEntry(row, enc));
      if (filterInJs) {
        const hostLower = hostFilter?.toLowerCase() ?? null;
        return entries
          .filter(
            (entry) =>
              (filter.tool === undefined || entry.tool === filter.tool) &&
              (filter.toolPrefix === undefined || entry.tool.startsWith(filter.toolPrefix)) &&
              (filter.outcome === undefined || entry.outcome === filter.outcome) &&
              (hostLower === null || entry.detail.toLowerCase().includes(hostLower)),
          )
          .slice(0, limit);
      }
      return entries;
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
  failed: "failed",
  declined: "you said no",
  refused: "blocked: hands off",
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
