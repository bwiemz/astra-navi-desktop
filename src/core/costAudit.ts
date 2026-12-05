import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AstraDaemon, DaemonSubsystemContext } from "../daemon/runtime.ts";
import { GENESIS_HASH } from "./actionLog.ts";
import type { Brain } from "./brain.ts";
import { CapabilityGrantStore, type IssueCapabilityGrantInput } from "./capabilityGrants.ts";
import { CausalDryRunner } from "./dryRun.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { herPrivateDirs } from "./paths.ts";
import { buildActionPreview, toolVerdict, type PolicyContext } from "./permissions.ts";
import { findCloudModelSpec } from "./providers/catalog.ts";
import type { ProviderKind, ProviderLocality } from "./providers/types.ts";
import { QuarantinedReader } from "./quarantinedReader.ts";
import {
  COST_AUDIT_KEYED_MARKER,
  finishKeyedUpgrade,
  isKeyedDigest,
  KEYED_DIGEST_PREFIX,
  keyedDigest,
  metaFlag,
  metaNumber,
  metaText,
  openMeta,
  openText,
  plainDigestsMayBeKeyed,
  SEALED_CONTEXT,
  sealMeta,
  sealText,
  type RowMeta,
} from "./sealedColumns.ts";
import { SnapshotUndoManager } from "./snapshotUndo.ts";
import type { HerStore } from "./store.ts";
import { redactSupportText, scrubCredentialTokens } from "./supportBundle.ts";

/**
 * `model_call_blocked`: a call to an off-machine model that was not made (consent was
 * missing, or policy kept the content local), so nothing was sent.
 * `model_call_aborted`: a call whose prompt was sent but which was stopped or failed before
 * it finished, so no `model_call` entry with its usage follows.
 */
export type CostAuditKind =
  | "model_call"
  | "model_call_blocked"
  | "model_call_aborted"
  | "content_seen"
  | "tool_disclosure"
  | "dry_run";

export const DISCLOSED_DATA_KINDS = [
  "prompt",
  "memory",
  "history",
  "files",
  "screen",
  "tool_output",
  "web",
  "notifications",
  "clipboard",
  "audio",
  "mcp",
  "ocr",
  "command",
  "remote",
  "phone",
  "connector",
  "local-only",
] as const;

export type DisclosedDataKind = (typeof DISCLOSED_DATA_KINDS)[number];

export function disclosedKindsForTool(toolName: string): DisclosedDataKind[] {
  const lower = toolName.trim().toLowerCase();
  if (!lower) return ["tool_output"];
  if (lower.startsWith("mcp:")) return ["mcp"];
  if (lower === "search_connectors" || lower.includes("connector")) {
    return ["local-only", "connector"];
  }
  if (
    lower === "read_file" ||
    lower === "write_file" ||
    lower === "edit_file" ||
    lower === "list_files" ||
    lower === "find_files" ||
    lower === "search_files" ||
    lower === "delete_file" ||
    lower === "move_file" ||
    lower === "copy_file" ||
    lower === "glob" ||
    lower === "grep" ||
    lower.includes("file") ||
    lower.includes("workspace") ||
    lower === "read_document"
  ) {
    return lower.includes("ocr") ? ["files", "ocr"] : ["files"];
  }
  if (lower === "web_search" || lower === "read_web_page" || lower.includes("web") || lower.includes("url")) {
    return ["web"];
  }
  if (lower === "run_command" || lower === "shell" || lower === "exec" || lower.includes("command")) {
    return ["command"];
  }
  if (lower.includes("clipboard")) return ["clipboard"];
  if (lower.includes("notice") || lower.includes("notification")) return ["notifications"];
  if (lower.includes("ocr")) return ["screen", "ocr"];
  if (
    lower.includes("screen") ||
    lower.includes("window") ||
    lower.includes("click") ||
    lower.includes("type") ||
    lower.includes("key") ||
    lower.includes("mouse") ||
    lower.includes("scroll") ||
    lower.includes("desktop") ||
    lower === "see" ||
    lower === "open_app"
  ) {
    return ["screen"];
  }
  if (lower === "remember" || lower === "forget" || lower === "recall" || lower.includes("memory")) {
    return ["memory"];
  }
  if (lower.includes("phone") || lower.includes("sms")) return ["phone"];
  if (lower.includes("fleet") || lower.includes("remote") || lower.includes("ssh") || lower.includes("machine")) {
    return ["remote"];
  }
  if (lower.includes("audio") || lower.includes("voice") || lower.includes("speak") || lower.includes("listen")) {
    return ["audio"];
  }
  return ["tool_output"];
}

export interface CostAuditInput {
  at?: string;
  taskId: string;
  kind: CostAuditKind;
  provider?: ProviderKind;
  modelId?: string;
  locality?: ProviderLocality;
  sourceKind?: string;
  seenContentHash?: string;
  seenSummary?: string;
  disclosedDataKinds?: readonly string[];
  disclosedTargets?: readonly string[];
  inputTokens?: number;
  outputTokens?: number;
  promptTokens?: number | null;
  estimatedTokens?: boolean;
  explicitCostUsd?: number;
  dryRun?: boolean;
  snapshotId?: string;
  grantId?: string;
}

export interface CostAuditEntry {
  seq: number;
  at: string;
  taskId: string;
  kind: CostAuditKind;
  provider?: ProviderKind;
  modelId?: string;
  locality?: ProviderLocality;
  sourceKind?: string;
  seenContentHash?: string;
  seenSummary?: string;
  disclosedDataKinds: string[];
  disclosedTargets: string[];
  inputTokens: number;
  outputTokens: number;
  promptTokens?: number | null;
  estimatedTokens?: boolean;
  costUsd: number;
  dryRun: boolean;
  snapshotId?: string;
  grantId?: string;
  prevHash: string;
  entryHash: string;
}

export interface CostAuditQuery {
  taskId?: string;
  kind?: CostAuditKind;
  provider?: ProviderKind;
  modelId?: string;
  dryRun?: boolean;
  since?: string;
  until?: string;
  limit?: number;
}

export interface CostAuditChainVerification {
  ok: boolean;
  checked: number;
  firstBrokenIndex: number | null;
  reason: string | null;
}

export interface CostAuditSummary {
  count: number;
  totalCostUsd: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  byProvider: Record<string, { calls: number; costUsd: number; inputTokens: number; outputTokens: number }>;
  byModel: Record<string, { calls: number; costUsd: number; inputTokens: number; outputTokens: number }>;
  dryRunCount: number;
  /** Off-machine calls that were not made; they are not counted as calls above. */
  blockedCount: number;
  /** Off-machine calls sent but stopped or failed before they finished. */
  abortedCount: number;
  verified: boolean;
}

export interface CostAuditLogOptions {
  /**
   * A plain JSON-lines copy of the log. Not written when `encryptedStore` is given: her.db
   * then holds the only copy, sealed, and a file an older version left is moved into it.
   */
  file?: string;
  store?: HerStore;
  /**
   * Seals what she saw and whom it went to (`seen_summary`, `disclosed_targets`) in her.db,
   * keys the digest of what she saw, and keys the hash chain: none of it can be read, or a
   * guess at it confirmed, without the key.
   */
  encryptedStore?: EncryptedStore;
  limit?: number;
  now?: () => Date;
}

/** The digest of a chained entry: keyed (`hm1:`) with a store, plain SHA-256 without. */
export type CostAuditDigest = (payload: string) => string;

export function costAuditChainDigest(enc: EncryptedStore): CostAuditDigest {
  return (payload) => keyedDigest(enc, "cost-audit-chain", payload);
}

/** What is kept of a digest of seen content: keyed with a store, so it confirms no guess. */
function keySeenDigest(enc: EncryptedStore | null, digest: string): string {
  return enc && !isKeyedDigest(digest) ? keyedDigest(enc, "cost-seen-content", digest) : digest;
}

const DEFAULT_LIMIT = 5000;
const SLACK = 200;
/** Noted in her.db's `brought_over` once the log is keyed: from then on, nothing is keyed again. */
const COST_AUDIT_KEYED = COST_AUDIT_KEYED_MARKER;
const UNKEYED_ROW_SQL = `SELECT 1 AS hit FROM cost_audit WHERE entry_hash NOT LIKE '${KEYED_DIGEST_PREFIX}%' LIMIT 1`;

function scrubAuditText(text: string, maxChars = 400): string {
  const step1 = scrubCredentialTokens(text);
  const step2 = redactSupportText(step1).text;
  return step2.replace(/\s+/g, " ").trim().slice(0, maxChars);
}

export function computeCostUsd(
  provider?: ProviderKind,
  modelId?: string,
  inputTokens = 0,
  outputTokens = 0,
  explicitUsd?: number,
): number {
  if (typeof explicitUsd === "number" && Number.isFinite(explicitUsd) && explicitUsd >= 0) {
    return Number(explicitUsd.toFixed(8));
  }
  if (!provider || provider === "local-llama" || provider === "mlx") {
    return 0;
  }
  const spec = findCloudModelSpec(provider, modelId ?? "");
  if (!spec) return 0;
  const inCost = ((Math.max(0, inputTokens) / 1000) * (spec.costPer1kInputUsd ?? 0));
  const outCost = ((Math.max(0, outputTokens) / 1000) * (spec.costPer1kOutputUsd ?? 0));
  return Number((inCost + outCost).toFixed(8));
}

export function computeCostAuditHash(
  entry: Omit<CostAuditEntry, "entryHash">,
  keyed: CostAuditDigest | null = null,
): string {
  const payload = JSON.stringify({
    seq: entry.seq,
    prevHash: entry.prevHash,
    at: entry.at,
    taskId: entry.taskId,
    kind: entry.kind,
    provider: entry.provider ?? null,
    modelId: entry.modelId ?? null,
    locality: entry.locality ?? null,
    sourceKind: entry.sourceKind ?? null,
    seenContentHash: entry.seenContentHash ?? null,
    seenSummary: entry.seenSummary ?? null,
    disclosedDataKinds: entry.disclosedDataKinds,
    disclosedTargets: entry.disclosedTargets,
    inputTokens: entry.inputTokens,
    outputTokens: entry.outputTokens,
    promptTokens: entry.promptTokens ?? null,
    estimatedTokens: entry.estimatedTokens ?? false,
    costUsd: entry.costUsd,
    dryRun: entry.dryRun,
    snapshotId: entry.snapshotId ?? null,
    grantId: entry.grantId ?? null,
  });
  return keyed ? keyed(payload) : createHash("sha256").update(payload, "utf8").digest("hex");
}

/** Checks the chain oldest first. Keyed entries (`hm1:`) need `keyed`; without it they fail. */
export function verifyCostAuditChain(
  entries: readonly CostAuditEntry[],
  keyed: CostAuditDigest | null = null,
): CostAuditChainVerification {
  let prev: { seq: number; hash: string } | null = null;
  let checked = 0;

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry) continue;
    if (typeof entry.seq !== "number" || !Number.isInteger(entry.seq) || entry.seq < 1) {
      return {
        ok: false,
        checked,
        firstBrokenIndex: i,
        reason: `Invalid seq at index ${i}.`,
      };
    }
    if (prev === null) {
      if (entry.seq === 1 && entry.prevHash !== GENESIS_HASH) {
        return {
          ok: false,
          checked,
          firstBrokenIndex: i,
          reason: `Genesis entry at index ${i} has non-zero prevHash.`,
        };
      }
    } else {
      if (entry.seq !== prev.seq + 1) {
        return {
          ok: false,
          checked,
          firstBrokenIndex: i,
          reason: `Sequence gap/reorder at index ${i}: expected ${prev.seq + 1}, got ${entry.seq}.`,
        };
      }
      if (entry.prevHash !== prev.hash) {
        return {
          ok: false,
          checked,
          firstBrokenIndex: i,
          reason: `Broken prevHash link at index ${i} (seq ${entry.seq}).`,
        };
      }
    }

    const { entryHash, ...unsigned } = entry;
    const expected = computeCostAuditHash(unsigned, keyed);
    if (expected !== entryHash) {
      return {
        ok: false,
        checked,
        firstBrokenIndex: i,
        reason: `Entry hash mismatch at index ${i} (seq ${entry.seq}): record was modified.`,
      };
    }

    prev = { seq: entry.seq, hash: entryHash };
    checked += 1;
  }

  return { ok: true, checked, firstBrokenIndex: null, reason: null };
}

/**
 * A stored entry. What was seen and where it went are sealed columns; when it happened, for
 * which task, with which model and what it cost are together in the sealed `meta`. Only the
 * sequence number and the keyed chain digests are readable.
 */
interface CostAuditRow {
  seq: number;
  seen_content_hash: string | null;
  seen_summary: string | null;
  disclosed_targets: string;
  prev_hash: string;
  entry_hash: string;
  meta: string;
}

const COST_AUDIT_COLUMNS =
  "seq, seen_content_hash, seen_summary, disclosed_targets, prev_hash, entry_hash, meta";

/** The table as this version makes it (see step 6 of the store's layout). */
const COST_AUDIT_TABLE_SQL =
  "CREATE TABLE IF NOT EXISTS cost_audit (seq INTEGER PRIMARY KEY, seen_content_hash TEXT, seen_summary TEXT, disclosed_targets TEXT NOT NULL, prev_hash TEXT NOT NULL, entry_hash TEXT NOT NULL, meta TEXT NOT NULL DEFAULT '')";

/** A row's `meta`; one that does not open is empty, which the chain check then reports. */
function openCostMeta(row: CostAuditRow, enc: EncryptedStore | null): RowMeta {
  try {
    return openMeta(enc, "cost_audit", [row.seq], row.meta);
  } catch {
    return {};
  }
}

/** Whether an entry with this `meta` is one the filter asks for. */
function metaMatchesQuery(meta: RowMeta, filter: CostAuditQuery): boolean {
  if (filter.taskId !== undefined && metaText(meta, "taskId") !== filter.taskId) return false;
  if (filter.kind !== undefined && metaText(meta, "kind") !== filter.kind) return false;
  if (filter.provider !== undefined && metaText(meta, "provider") !== filter.provider) {
    return false;
  }
  if (filter.modelId !== undefined && metaText(meta, "modelId") !== filter.modelId) return false;
  if (filter.dryRun !== undefined && metaFlag(meta, "dryRun") !== filter.dryRun) return false;
  const at = metaText(meta, "at") ?? "";
  if (filter.since !== undefined && at < filter.since) return false;
  if (filter.until !== undefined && at > filter.until) return false;
  return true;
}

/**
 * What an entry shows for a sealed column that does not open (a plain or foreign value put in
 * her.db) instead of what was there: the entry's hash then no longer checks out and
 * `verifyChain()` says where, rather than the whole log failing to be read.
 */
const UNOPENED_COLUMN = "[did not open]";

function rowToAuditEntry(
  row: CostAuditRow,
  enc: EncryptedStore | null,
  meta: RowMeta = openCostMeta(row, enc),
): CostAuditEntry {
  const parseArr = (raw: string): string[] => {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  };
  const text = (name: string): string | null => metaText(meta, name) || null;
  const kinds = meta["disclosedDataKinds"];
  const open = (value: string, context: string): string => {
    try {
      return openText(enc, value, context);
    } catch {
      return UNOPENED_COLUMN;
    }
  };
  const provider = text("provider");
  const modelId = text("modelId");
  const locality = text("locality");
  const sourceKind = text("sourceKind");
  const promptTokens = metaNumber(meta, "promptTokens");
  const snapshotId = text("snapshotId");
  const grantId = text("grantId");
  return {
    seq: row.seq,
    at: metaText(meta, "at") ?? "",
    taskId: metaText(meta, "taskId") ?? "",
    kind: (metaText(meta, "kind") ?? "") as CostAuditKind,
    ...(provider ? { provider: provider as ProviderKind } : {}),
    ...(modelId ? { modelId } : {}),
    ...(locality ? { locality: locality as ProviderLocality } : {}),
    ...(sourceKind ? { sourceKind } : {}),
    ...(row.seen_content_hash ? { seenContentHash: row.seen_content_hash } : {}),
    ...(row.seen_summary
      ? { seenSummary: open(row.seen_summary, SEALED_CONTEXT.costSeen(row.seq)) }
      : {}),
    disclosedDataKinds: Array.isArray(kinds)
      ? kinds.filter((x): x is string => typeof x === "string")
      : [],
    disclosedTargets: ((): string[] => {
      const targets = open(row.disclosed_targets, SEALED_CONTEXT.costTargets(row.seq));
      return targets === UNOPENED_COLUMN ? [UNOPENED_COLUMN] : parseArr(targets);
    })(),
    inputTokens: metaNumber(meta, "inputTokens") ?? 0,
    outputTokens: metaNumber(meta, "outputTokens") ?? 0,
    ...(promptTokens !== null ? { promptTokens } : {}),
    ...(metaFlag(meta, "estimatedTokens") ? { estimatedTokens: true } : {}),
    costUsd: metaNumber(meta, "costUsd") ?? 0,
    dryRun: metaFlag(meta, "dryRun"),
    ...(snapshotId ? { snapshotId } : {}),
    ...(grantId ? { grantId } : {}),
    prevHash: row.prev_hash,
    entryHash: row.entry_hash,
  };
}

/**
 * Tamper-evident SHA-256 hash-chained audit log tracking seen content, model/provider
 * targets, disclosed data kinds/targets, token usage, USD cost, and dry-run markers (F6.5).
 */
export class CostAuditLog {
  private readonly file: string | null;
  private store: HerStore | null;
  private enc: EncryptedStore | null;
  /** Set by the first `record()`: from then on the log keeps the store it has. */
  private recorded = false;
  private readonly limit: number;
  private readonly now: () => Date;
  private entries: CostAuditEntry[] = [];
  private chainSeq = 0;
  private chainHeadHash = GENESIS_HASH;
  private tableReady = false;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly metaCache = new Map<
    number,
    { entryHash: string; sealed: string; meta: RowMeta }
  >();

  constructor(options: CostAuditLogOptions = {}) {
    this.file = options.file ?? null;
    this.store = options.store ?? null;
    // On a sealed her.db the log is keyed with that store's key even when none is passed:
    // without it, it would write plain rows a keyed log reports as not hers, and a plain copy.
    this.enc = options.encryptedStore ?? options.store?.getEncryptedStore() ?? null;
    this.limit = options.limit ?? DEFAULT_LIMIT;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Gives a log made without a store (handed to `registerSafetySubsystem` by its caller) the
   * daemon's store and key; the daemon loads it again afterwards. Kept as it was, it would
   * write what she saw to a plain file beside her sealed records, and chain it where the
   * daemon's audit cannot vouch for it. Refused when that cannot be put right: the log has
   * already recorded without her store (its chain starts from a head her.db does not hold),
   * or it brings a store of its own without the key that seals hers.
   */
  useDaemonStore(store: HerStore | null, enc: EncryptedStore | null): void {
    if (store === null) return;
    const key = enc ?? store.getEncryptedStore();
    if (this.store !== null) {
      if (this.enc === null && key !== null) {
        throw new Error(
          "A cost audit without her key cannot be handed to a daemon that seals her records.",
        );
      }
      return;
    }
    if (this.recorded) {
      throw new Error(
        "A cost audit that recorded without her store cannot be given it afterwards.",
      );
    }
    this.store = store;
    this.enc = key;
    // What it loaded without the store is read again from her.db.
    this.entries = [];
    this.chainSeq = 0;
    this.chainHeadHash = GENESIS_HASH;
  }

  /** The plain JSON-lines copy: only kept when nothing seals the log. */
  private get plainFile(): string | null {
    return this.enc ? null : this.file;
  }

  /**
   * A row's opened `meta`, kept by sequence number so a second question about the log does
   * not open every row again. A row is told by its chain digest, which covers all it says:
   * a row rewritten on disk is opened afresh. `verifyChain` never uses this.
   */
  private cachedMeta(row: CostAuditRow): RowMeta {
    const kept = this.metaCache.get(row.seq);
    if (kept && kept.entryHash === row.entry_hash && kept.sealed === row.meta) return kept.meta;
    const meta = openCostMeta(row, this.enc);
    this.metaCache.set(row.seq, { entryHash: row.entry_hash, sealed: row.meta, meta });
    if (this.metaCache.size > this.limit + SLACK) {
      for (const seq of this.metaCache.keys()) {
        if (this.metaCache.size <= this.limit) break;
        this.metaCache.delete(seq);
      }
    }
    return meta;
  }

  private chainDigest(): CostAuditDigest | null {
    return this.enc ? costAuditChainDigest(this.enc) : null;
  }

  private insertRow(store: HerStore, entry: CostAuditEntry): void {
    const enc = this.enc;
    store.run(
      `INSERT INTO cost_audit (${COST_AUDIT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      entry.seq,
      entry.seenContentHash ?? null,
      entry.seenSummary
        ? sealText(enc, entry.seenSummary, SEALED_CONTEXT.costSeen(entry.seq))
        : null,
      sealText(enc, JSON.stringify(entry.disclosedTargets), SEALED_CONTEXT.costTargets(entry.seq)),
      entry.prevHash,
      entry.entryHash,
      sealMeta(enc, "cost_audit", [entry.seq], {
        at: entry.at,
        taskId: entry.taskId,
        kind: entry.kind,
        provider: entry.provider ?? null,
        modelId: entry.modelId ?? null,
        locality: entry.locality ?? null,
        sourceKind: entry.sourceKind ?? null,
        disclosedDataKinds: entry.disclosedDataKinds,
        inputTokens: entry.inputTokens,
        outputTokens: entry.outputTokens,
        promptTokens: entry.promptTokens ?? null,
        estimatedTokens: entry.estimatedTokens ? 1 : 0,
        costUsd: entry.costUsd,
        dryRun: entry.dryRun ? 1 : 0,
        snapshotId: entry.snapshotId ?? null,
        grantId: entry.grantId ?? null,
      }),
    );
  }

  /**
   * What an older version left (a plain copy of the log, entries chained with plain SHA-256)
   * is brought over and keyed once, and that is noted in her.db. After that a plain-hashed
   * entry was not written by her: it is never keyed (the keyed chain reports it), and a
   * plain copy of the log that turns up again is deleted unread. The same holds without the
   * marker once the upgrade to keyed digests is over (see `plainDigestsMayBeKeyed`): deleting
   * the marker does not make what was planted an older version's. Until then every program of
   * hers that gets here brings the log over and keys it, and the first to do it holding
   * her.db's write lock is the only one that does (the others find it done).
   */
  private async keyOnce(store: HerStore, enc: EncryptedStore): Promise<void> {
    if (store.wasBroughtOver(COST_AUDIT_KEYED) || !plainDigestsMayBeKeyed(enc)) {
      if (this.file) {
        await rm(this.file, { force: true });
        await rm(`${this.file}.tmp`, { force: true });
      }
      if (store.one(UNKEYED_ROW_SQL)) {
        console.warn(
          "[cost-audit] entries without a keyed hash were found in a log that was already keyed; they were not written by her, and its chain does not check out.",
        );
      }
      finishKeyedUpgrade(store, enc);
      return;
    }
    // Noted done only once the plain copy is settled (brought in, not needed, or not there):
    // one that could not be read is kept, and the next start tries it again.
    const settled = await this.bringOverPlainFile(store);
    this.keyLegacyChain(store, enc, settled);
    finishKeyedUpgrade(store, enc);
  }

  /**
   * An older version kept a plain copy of the log in `file` beside her.db. What it holds is
   * in her.db too (both were written together); when her.db has no entries at all, they
   * are moved in from the file. Either way the file is deleted. Returns false when it is
   * there and cannot be read: it is then kept as it is, for the next start to try again.
   */
  private async bringOverPlainFile(store: HerStore): Promise<boolean> {
    const file = this.file;
    if (!file) return true;
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        // Its code, not its message: a file system error's message holds the path.
        const code = (error as { code?: unknown }).code;
        const why = typeof code === "string" && /^E[A-Z0-9_]{1,40}$/.test(code) ? code : "unknown";
        console.warn(
          `[cost-audit] the plain copy of the log an older version left could not be read (${why}); it is kept as it is, and the next start tries again.`,
        );
        return false;
      }
      await rm(`${file}.tmp`, { force: true });
      return true;
    }
    const bySeq = new Map<number, CostAuditEntry>();
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as CostAuditEntry;
        if (Number.isInteger(entry.seq) && entry.seq > 0) bySeq.set(entry.seq, entry);
      } catch {
        // A damaged line was never readable; verifyChain() shows the gap it leaves.
      }
    }
    const entries = [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-this.limit);
    // Decided holding her.db's write lock: another program of hers starting at the same moment
    // may have brought it over (or finished keying the log) meanwhile, and it comes in once.
    store.together(() => {
      if (store.wasBroughtOver(COST_AUDIT_KEYED)) return;
      if (store.one("SELECT 1 AS hit FROM cost_audit LIMIT 1")) return;
      for (const entry of entries) {
        this.insertRow(store, {
          ...entry,
          disclosedDataKinds: Array.isArray(entry.disclosedDataKinds)
            ? entry.disclosedDataKinds
            : [],
          disclosedTargets: Array.isArray(entry.disclosedTargets) ? entry.disclosedTargets : [],
        });
      }
    });
    await rm(file, { force: true });
    await rm(`${file}.tmp`, { force: true });
    return true;
  }

  /**
   * An older version kept the digest of what she saw, and chained the entries, with plain
   * SHA-256, which lets anyone holding her.db confirm a guess at either. When that chain
   * still checks out, the digests are keyed and the entries chained again with the keyed
   * digest; a chain that does not check out is left as found, as evidence. Only ever run
   * before `COST_AUDIT_KEYED` is noted (see `keyOnce`), which it notes whatever it finds once
   * the plain copy is settled.
   * Decided and done in one transaction, holding her.db's write lock: another program of hers
   * starting at the same moment then finds it done, and nothing is keyed twice. `noteDone` is
   * false while the plain copy could not be read: the entries in her.db are still keyed (so
   * new ones chain onto keyed ones), and the next start, finding none left to key, notes it.
   */
  private keyLegacyChain(store: HerStore, enc: EncryptedStore, noteDone: boolean): void {
    let warning: string | null = null;
    const rekeyed = store.together((): boolean => {
      if (store.wasBroughtOver(COST_AUDIT_KEYED)) return false;
      const noteKeyed = (): void => {
        if (noteDone) store.noteBroughtOver(COST_AUDIT_KEYED);
      };
      if (!store.one(UNKEYED_ROW_SQL)) {
        noteKeyed();
        return false;
      }
      const entries = store
        .all<CostAuditRow>(`SELECT ${COST_AUDIT_COLUMNS} FROM cost_audit ORDER BY seq ASC`)
        .map((row) => rowToAuditEntry(row, enc));
      const verdict = verifyCostAuditChain(entries);
      if (!verdict.ok) {
        warning = `[cost-audit] the log's hash chain does not check out (${verdict.reason ?? "unknown"}); it is left as it is.`;
        noteKeyed();
        return false;
      }
      const keyed = costAuditChainDigest(enc);
      let prev: string | null = null;
      for (const entry of entries) {
        // The first entry kept may follow one that was let go: its link is keyed too.
        const prevHash: string =
          prev ??
          (entry.prevHash === GENESIS_HASH || isKeyedDigest(entry.prevHash)
            ? entry.prevHash
            : keyed(`trimmed-predecessor\u0000${entry.prevHash}`));
        const seenContentHash = entry.seenContentHash
          ? keySeenDigest(enc, entry.seenContentHash)
          : undefined;
        // computeCostAuditHash reads its fields by name; the old entryHash is not one of them.
        const entryHash = computeCostAuditHash(
          { ...entry, prevHash, ...(seenContentHash ? { seenContentHash } : {}) },
          keyed,
        );
        store.run(
          "UPDATE cost_audit SET seen_content_hash = ?, prev_hash = ?, entry_hash = ? WHERE seq = ?",
          seenContentHash ?? null,
          prevHash,
          entryHash,
          entry.seq,
        );
        prev = entryHash;
      }
      noteKeyed();
      return true;
    });
    if (warning !== null) console.warn(warning);
    if (rekeyed) store.vacuum();
    else store.settle();
  }

  private ensureTable(): boolean {
    if (!this.store || !this.store.isOpen) return false;
    if (this.tableReady) return true;
    this.store.run(COST_AUDIT_TABLE_SQL);
    this.tableReady = true;
    return true;
  }

  async load(): Promise<void> {
    if (this.store && this.store.isOpen) {
      this.ensureTable();
      if (this.enc) await this.keyOnce(this.store, this.enc);
      const tail = this.store.one<{ seq: number; entry_hash: string }>(
        "SELECT seq, entry_hash FROM cost_audit ORDER BY seq DESC LIMIT 1",
      );
      if (tail) {
        this.chainSeq = tail.seq;
        this.chainHeadHash = tail.entry_hash;
      }
      return;
    }

    if (!this.plainFile) return;
    const raw = await readFile(this.plainFile, "utf8").catch(() => null);
    if (!raw) return;
    const loaded: CostAuditEntry[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        loaded.push(JSON.parse(line) as CostAuditEntry);
      } catch {
        // Skip damaged line; verifyChain() catches chain discontinuities.
      }
    }
    this.entries = loaded.slice(-this.limit);
    const tail = this.entries[this.entries.length - 1];
    if (tail) {
      this.chainSeq = tail.seq;
      this.chainHeadHash = tail.entryHash;
    }
  }

  record(input: CostAuditInput): CostAuditEntry {
    this.recorded = true;
    const seq = this.chainSeq + 1;
    const prevHash = this.chainHeadHash;
    const inputTokens = Math.max(0, Math.round(input.inputTokens ?? 0));
    const outputTokens = Math.max(0, Math.round(input.outputTokens ?? 0));
    const costUsd = computeCostUsd(
      input.provider,
      input.modelId,
      inputTokens,
      outputTokens,
      input.explicitCostUsd,
    );

    const unsigned: Omit<CostAuditEntry, "entryHash"> = {
      seq,
      at: input.at ?? this.now().toISOString(),
      taskId: scrubAuditText(input.taskId || "default", 120),
      kind: input.kind,
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.modelId ? { modelId: scrubAuditText(input.modelId, 120) } : {}),
      ...(input.locality ? { locality: input.locality } : {}),
      ...(input.sourceKind ? { sourceKind: scrubAuditText(input.sourceKind, 80) } : {}),
      ...(input.seenContentHash
        ? { seenContentHash: keySeenDigest(this.enc, input.seenContentHash.slice(0, 128)) }
        : {}),
      ...(input.seenSummary ? { seenSummary: scrubAuditText(input.seenSummary, 400) } : {}),
      disclosedDataKinds: [
        ...new Set((input.disclosedDataKinds ?? []).map((k) => scrubAuditText(k, 80)).filter(Boolean)),
      ],
      disclosedTargets: [
        ...new Set((input.disclosedTargets ?? []).map((t) => scrubAuditText(t, 160)).filter(Boolean)),
      ],
      inputTokens,
      outputTokens,
      ...(input.promptTokens !== undefined ? { promptTokens: input.promptTokens } : {}),
      ...(input.estimatedTokens ? { estimatedTokens: true } : {}),
      costUsd,
      dryRun: input.dryRun === true,
      ...(input.snapshotId ? { snapshotId: input.snapshotId } : {}),
      ...(input.grantId ? { grantId: input.grantId } : {}),
      prevHash,
    };

    const entryHash = computeCostAuditHash(unsigned, this.chainDigest());
    const entry: CostAuditEntry = { ...unsigned, entryHash };
    this.chainSeq = seq;
    this.chainHeadHash = entryHash;

    const store = this.store;
    if (store && store.isOpen) {
      this.ensureTable();
      store.together(() => {
        this.insertRow(store, entry);
        store.run(
          "DELETE FROM cost_audit WHERE seq NOT IN (SELECT seq FROM cost_audit ORDER BY seq DESC LIMIT ?)",
          this.limit,
        );
      });
    }

    this.entries.push(entry);
    if (this.entries.length > this.limit + SLACK) {
      this.entries = this.entries.slice(-this.limit);
      if (this.plainFile) {
        const file = this.plainFile;
        const body = this.entries.map((e) => JSON.stringify(e)).join("\n");
        this.writeChain = this.writeChain
          .then(async () => {
            await mkdir(dirname(file), { recursive: true });
            const tmp = `${file}.tmp`;
            await writeFile(tmp, `${body}\n`, { encoding: "utf8", mode: 0o600 });
            await rename(tmp, file);
          })
          .catch(() => undefined);
      }
      return entry;
    }

    if (this.plainFile) {
      const file = this.plainFile;
      this.writeChain = this.writeChain
        .then(async () => {
          await mkdir(dirname(file), { recursive: true });
          await appendFile(file, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
        })
        .catch(() => undefined);
    }

    return entry;
  }

  private chronologicalEntries(): CostAuditEntry[] {
    if (this.store && this.store.isOpen) {
      this.ensureTable();
      return this.store
        .all<CostAuditRow>(`SELECT ${COST_AUDIT_COLUMNS} FROM cost_audit ORDER BY seq ASC`)
        .map((row) => rowToAuditEntry(row, this.enc));
    }
    return [...this.entries];
  }

  verifyChain(): CostAuditChainVerification {
    return verifyCostAuditChain(this.chronologicalEntries(), this.chainDigest());
  }

  query(filter: CostAuditQuery = {}): CostAuditEntry[] {
    const limit =
      typeof filter.limit === "number" && Number.isFinite(filter.limit)
        ? Math.max(0, Math.floor(filter.limit))
        : 200;
    if (limit === 0) return [];

    if (this.store && this.store.isOpen) {
      this.ensureTable();
      // What an entry was for is sealed in its `meta`: the rows come newest first and are
      // told apart once that is opened. The rest of a row is only opened when it is asked for.
      const filtered = Object.entries(filter).some(
        ([name, value]) => name !== "limit" && value !== undefined,
      );
      const rows = filtered
        ? this.store.all<CostAuditRow>(
            `SELECT ${COST_AUDIT_COLUMNS} FROM cost_audit ORDER BY seq DESC`,
          )
        : this.store.all<CostAuditRow>(
            `SELECT ${COST_AUDIT_COLUMNS} FROM cost_audit ORDER BY seq DESC LIMIT ?`,
            limit,
          );
      const found: CostAuditEntry[] = [];
      for (const row of rows) {
        const meta = this.cachedMeta(row);
        if (!metaMatchesQuery(meta, filter)) continue;
        found.push(rowToAuditEntry(row, this.enc, meta));
        if (found.length >= limit) break;
      }
      return found;
    }

    const matched: CostAuditEntry[] = [];
    for (let i = this.entries.length - 1; i >= 0; i -= 1) {
      const e = this.entries[i];
      if (!e) continue;
      if (filter.taskId !== undefined && e.taskId !== filter.taskId) continue;
      if (filter.kind !== undefined && e.kind !== filter.kind) continue;
      if (filter.provider !== undefined && e.provider !== filter.provider) continue;
      if (filter.modelId !== undefined && e.modelId !== filter.modelId) continue;
      if (filter.dryRun !== undefined && e.dryRun !== filter.dryRun) continue;
      if (filter.since !== undefined && e.at < filter.since) continue;
      if (filter.until !== undefined && e.at > filter.until) continue;
      matched.push(e);
      if (matched.length >= limit) break;
    }
    return matched;
  }

  summarize(filter: CostAuditQuery = {}): CostAuditSummary {
    const allMatched = this.query({ ...filter, limit: this.limit });
    const byProvider: CostAuditSummary["byProvider"] = {};
    const byModel: CostAuditSummary["byModel"] = {};
    let totalCostUsd = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let dryRunCount = 0;
    let blockedCount = 0;
    let abortedCount = 0;

    for (const e of allMatched) {
      totalCostUsd += e.costUsd;
      totalInputTokens += e.inputTokens;
      totalOutputTokens += e.outputTokens;
      if (e.dryRun) dryRunCount += 1;
      if (e.kind === "model_call_aborted") abortedCount += 1;
      if (e.kind === "model_call_blocked") {
        blockedCount += 1;
        continue;
      }
      if (e.provider) {
        const p = (byProvider[e.provider] ??= {
          calls: 0,
          costUsd: 0,
          inputTokens: 0,
          outputTokens: 0,
        });
        p.calls += 1;
        p.costUsd = Number((p.costUsd + e.costUsd).toFixed(8));
        p.inputTokens += e.inputTokens;
        p.outputTokens += e.outputTokens;
      }
      if (e.modelId) {
        const key = e.provider ? `${e.provider}:${e.modelId}` : e.modelId;
        const m = (byModel[key] ??= {
          calls: 0,
          costUsd: 0,
          inputTokens: 0,
          outputTokens: 0,
        });
        m.calls += 1;
        m.costUsd = Number((m.costUsd + e.costUsd).toFixed(8));
        m.inputTokens += e.inputTokens;
        m.outputTokens += e.outputTokens;
      }
    }

    return {
      count: allMatched.length,
      totalCostUsd: Number(totalCostUsd.toFixed(8)),
      totalInputTokens,
      totalOutputTokens,
      byProvider,
      byModel,
      dryRunCount,
      blockedCount,
      abortedCount,
      verified: this.verifyChain().ok,
    };
  }

  flush(): Promise<void> {
    return this.writeChain;
  }
}

export interface SafetySubsystemDeps {
  grantStore?: CapabilityGrantStore;
  snapshotUndo?: SnapshotUndoManager;
  costAudit?: CostAuditLog;
  dryRunner?: CausalDryRunner;
  quarantinedReader?: QuarantinedReader;
}

export interface SafetySubsystemHandle {
  grantStore: CapabilityGrantStore;
  snapshotUndo: SnapshotUndoManager | null;
  costAudit: CostAuditLog | null;
  dryRunner: CausalDryRunner;
  quarantinedReader: QuarantinedReader | null;
}

/**
 * Registers M3 Trust & Safety subsystem (`safety.grant`, `safety.revoke`, `safety.undo`,
 * `safety.audit`, `safety.setDryRun`) onto `AstraDaemon` via `daemon.registerSubsystem`
 * and wires services onto `ctx.brain` without touching `src/daemon/runtime.ts`.
 */
export function registerSafetySubsystem(
  daemon: AstraDaemon,
  deps: SafetySubsystemDeps = {},
): SafetySubsystemHandle {
  const grantStore = deps.grantStore ?? new CapabilityGrantStore();
  const dryRunner =
    deps.dryRunner ??
    new CausalDryRunner({
      home: daemon.getEnvironment()?.home,
      privateDirs: daemon.getPrivateDirs(),
    });
  let snapshotUndo: SnapshotUndoManager | null = deps.snapshotUndo ?? null;
  let costAudit: CostAuditLog | null = deps.costAudit ?? null;
  let quarantinedReader: QuarantinedReader | null = deps.quarantinedReader ?? null;
  let attachedBrain: Brain | null = null;
  let workspaceDir: string | undefined;

  const ensureServicesFromCtx = (ctx: DaemonSubsystemContext): void => {
    workspaceDir = ctx.workspaceDir;
    const actionLog = ctx.daemon.getActionLog();
    if (!snapshotUndo) {
      snapshotUndo = new SnapshotUndoManager({
        snapshotRoot: join(ctx.dataDir, "snapshots"),
        actionLog: actionLog ?? undefined,
        home: ctx.daemon.getEnvironment()?.home,
        privateDirs: herPrivateDirs(ctx.dataDir, ctx.workspaceDir),
        // The undo copies are copies of the user's files: sealed like the rest of her data.
        // Without a store this manager refuses every snapshot and undo, with the reason; it
        // never keeps a plain copy (that is only for test rigs, which ask for it by name).
        encryptedStore: ctx.encryptedStore ?? ctx.store.getEncryptedStore(),
      });
    } else if (actionLog) {
      snapshotUndo.attachActionLog(actionLog);
    }
    if (!costAudit) {
      costAudit = new CostAuditLog({
        file: join(ctx.dataDir, "cost-audit.jsonl"),
        store: ctx.store,
        ...(ctx.encryptedStore ? { encryptedStore: ctx.encryptedStore } : {}),
      });
    } else {
      // One handed in without her store is given it, and its key (see `useDaemonStore`).
      costAudit.useDaemonStore(ctx.store, ctx.encryptedStore ?? null);
    }
    if (!quarantinedReader) {
      const daemonEnv = ctx.daemon.getEnvironment();
      quarantinedReader = new QuarantinedReader({
        client: ctx.modelRouter,
        costAudit,
        dataRoutingPolicy: ctx.dataRoutingPolicy,
        exclusionPolicy:
          ctx.modelRouter.getExclusionPolicy() ?? ctx.memory.getExclusionPolicy() ?? undefined,
        ...(daemonEnv?.home ? { home: daemonEnv.home } : {}),
        ...(daemonEnv?.userName ? { userName: daemonEnv.userName } : {}),
      });
    }
    attachedBrain = ctx.brain;
    ctx.brain.attachSafetyServices({
      capabilityGrants: grantStore,
      snapshotUndo,
      costAudit,
      dryRunner,
      quarantinedReader,
    });
  };

  daemon.registerSubsystem("safety", {
    start: async (ctx) => {
      ensureServicesFromCtx(ctx);
      await costAudit?.load();
      // Plain undo copies an older version left behind are sealed now, not at the next snapshot.
      // A failure must not keep her from starting: it is said, and the next start tries again.
      await snapshotUndo?.ready().catch((error: unknown) => {
        // Its code, not its message: a file system error's message holds the path.
        const code = (error as { code?: unknown } | null)?.code;
        const why =
          typeof code === "string" && /^E[A-Z0-9_]{1,40}$/.test(code)
            ? code
            : error instanceof Error
              ? error.name
              : "unknown";
        console.warn(
          `[snapshots] older undo copies could not be sealed (${why}); the next start tries again.`,
        );
      });
    },
    stop: async () => {
      await costAudit?.flush();
    },
    health: () => ({
      ok: true,
      detail: `activeGrants=${grantStore.listActive().length}, dryRun=${attachedBrain?.isDryRunMode() ?? false}`,
    }),
    rpcHandlers: {
      "safety.grant": (params, ctx) => {
        const principal = ctx.principal?.trim();
        if (!principal) {
          throw new Error("safety.grant requires an authenticated client principal.");
        }
        const rec = (typeof params === "object" && params !== null ? params : {}) as Record<
          string,
          unknown
        >;
        if (
          typeof rec["principal"] === "string" &&
          rec["principal"].trim() &&
          rec["principal"].trim() !== principal
        ) {
          throw new Error("safety.grant cannot bind a grant to a different principal.");
        }
        const taskId = typeof rec["taskId"] === "string" ? rec["taskId"] : "";
        const tools = Array.isArray(rec["tools"])
          ? rec["tools"].filter((t): t is string => typeof t === "string")
          : [];
        const input: IssueCapabilityGrantInput = {
          taskId,
          principal,
          tools,
          ...(Array.isArray(rec["pathGlobs"])
            ? {
                pathGlobs: rec["pathGlobs"].filter(
                  (p): p is string => typeof p === "string",
                ),
              }
            : {}),
          ...(Array.isArray(rec["mcpTools"])
            ? {
                mcpTools: rec["mcpTools"].filter((m): m is string => typeof m === "string"),
              }
            : {}),
          ...(typeof rec["ttlMs"] === "number" ? { ttlMs: rec["ttlMs"] } : {}),
          ...(typeof rec["expiresAt"] === "number" ? { expiresAt: rec["expiresAt"] } : {}),
          ...(typeof rec["maxInvocations"] === "number"
            ? { maxInvocations: rec["maxInvocations"] }
            : {}),
          ...(typeof rec["reason"] === "string" ? { reason: rec["reason"] } : {}),
          ...(rec["allowUnderReadOutsideText"] === true
            ? { allowUnderReadOutsideText: true }
            : {}),
          home: daemon.getEnvironment()?.home ?? homedir(),
          ...(workspaceDir ? { workspace: workspaceDir } : {}),
        };
        const grant = grantStore.issue(input);
        return { ok: true, grant };
      },
      "safety.revoke": (params, ctx) => {
        const principal = ctx.principal?.trim();
        if (!principal) {
          throw new Error("safety.revoke requires an authenticated client principal.");
        }
        const rec = (typeof params === "object" && params !== null ? params : {}) as Record<
          string,
          unknown
        >;
        if (typeof rec["grantId"] === "string" && rec["grantId"].trim()) {
          return { ok: true, revoked: grantStore.revokeGrant(rec["grantId"], principal) };
        }
        if (typeof rec["taskId"] === "string" && rec["taskId"].trim()) {
          return { ok: true, revokedCount: grantStore.revokeTask(rec["taskId"], principal) };
        }
        throw new Error("safety.revoke requires grantId or taskId.");
      },
      "safety.undo": async (params) => {
        if (!snapshotUndo) {
          throw new Error("SnapshotUndoManager is not initialized yet.");
        }
        const rec = (typeof params === "object" && params !== null ? params : {}) as Record<
          string,
          unknown
        >;
        const snapshotId = typeof rec["snapshotId"] === "string" ? rec["snapshotId"] : "";
        return snapshotUndo.undo(snapshotId, { by: "user", asked: false });
      },
      "safety.audit": (params) => {
        if (!costAudit) {
          throw new Error("CostAuditLog is not initialized yet.");
        }
        const rec = (typeof params === "object" && params !== null ? params : {}) as CostAuditQuery;
        return {
          ok: true,
          entries: costAudit.query(rec),
          summary: costAudit.summarize(rec),
          chain: costAudit.verifyChain(),
        };
      },
      "safety.setDryRun": (params) => {
        if (!attachedBrain) {
          throw new Error("Safety subsystem is not attached to Brain yet.");
        }
        const rec = (typeof params === "object" && params !== null ? params : {}) as Record<
          string,
          unknown
        >;
        const enabled = rec["enabled"] === true;
        attachedBrain.setDryRunMode(enabled);
        return { ok: true, dryRun: attachedBrain.isDryRunMode() };
      },
      "safety.preview": async (params) => {
        const rec = (typeof params === "object" && params !== null ? params : {}) as Record<
          string,
          unknown
        >;
        const toolName = typeof rec["toolName"] === "string" ? rec["toolName"].trim() : "";
        if (!toolName) {
          throw new Error('safety.preview requires a non-empty "toolName".');
        }
        const input = rec["input"] ?? {};
        const policyCtx: PolicyContext = {
          workspace: workspaceDir ?? daemon.getEnvironment()?.workspace ?? process.cwd(),
          home: daemon.getEnvironment()?.home ?? homedir(),
        };
        try {
          const verdict = await toolVerdict(toolName, input, policyCtx);
          if (verdict.decision === "ask" && verdict.actionPreview) {
            return verdict.actionPreview;
          }
          return buildActionPreview(
            toolName,
            input,
            verdict.decision === "ask" ? verdict : {},
            policyCtx,
          );
        } catch (err) {
          return buildActionPreview(
            toolName,
            input,
            {
              sensitive: true,
              reason: err instanceof Error ? err.message : String(err),
            },
            policyCtx,
          );
        }
      },
    },
  });

  return {
    get grantStore() {
      return grantStore;
    },
    get snapshotUndo() {
      return snapshotUndo;
    },
    get costAudit() {
      return costAudit;
    },
    get dryRunner() {
      return dryRunner;
    },
    get quarantinedReader() {
      return quarantinedReader;
    },
  };
}
