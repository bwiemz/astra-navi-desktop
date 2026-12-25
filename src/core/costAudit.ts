import { createHash } from "node:crypto";
import { constants as fsConstants, type Stats } from "node:fs";
import { appendFile, lstat, mkdir, readdir, readFile, rm, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { AstraDaemon, DaemonSubsystemContext } from "../daemon/runtime.ts";
import { undoWords } from "../shared/undoWords.ts";
import { GENESIS_HASH } from "./actionLog.ts";
import type { Brain } from "./brain.ts";
import { CapabilityGrantStore, type IssueCapabilityGrantInput } from "./capabilityGrants.ts";
import { CausalDryRunner } from "./dryRun.ts";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { openNoFollow } from "./noFollowOpen.ts";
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
import type { LeftBehind } from "./transientDirs.ts";

/**
 * `model_call_attempt`: a call to an off-machine model, written after consent and before its
 * request leaves (where, which model, what kinds of data); the entry with its outcome follows
 * and names it ("attempt #seq"). Not a call of its own in `summarize`.
 * `model_call_blocked`: a call to an off-machine model that was not made (consent was
 * missing, or policy kept the content local), so nothing was sent.
 * `model_call_aborted`: a call whose prompt was sent but which was stopped or failed before
 * it finished (an HTTP error, a network error), so no `model_call` entry with its usage
 * follows.
 */
export type CostAuditKind =
  | "model_call"
  | "model_call_attempt"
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
  /** Off-machine calls recorded before their request left; each has an outcome entry too. */
  attemptCount: number;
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

/**
 * The plain copy of the log an older version kept beside her.db is brought in by a step of its
 * own, apart from keying her.db's entries: it is tried at the first start of the upgrade and,
 * while what stops it may clear by itself, at later starts, at this many starts in all. A
 * fault that clears (a permission put right, a disk back, files closed) is usually gone by the
 * next start; three more allow for a restart or two in between, and no more: until it is over,
 * whatever someone puts in that file's place is brought in and keyed as hers.
 */
const PLAIN_COPY_TRIES = 4;
/** More than any log this program wrote holds (5,200 entries at most): not one of its logs. */
const PLAIN_COPY_MAX_BYTES = 64 * 1024 * 1024;
/**
 * Noted in `brought_over` while the plain copy may still come in: how many starts have tried
 * it, and a keyed digest of that number, so that nobody without her key can note it and so
 * open the step again. Once none is there, the step is over and the copy is never read again.
 */
const PLAIN_COPY_PENDING = "cost-audit:file-pending:";
const PLAIN_COPY_PENDING_PURPOSE = "cost-audit-plain-copy-pending";
/**
 * Noted in `brought_over` when the step ended with the copy left where it is, with the code it
 * is named by (see `plainCopyLeftAs`): it is named at each start while it is there.
 */
const PLAIN_COPY_LEFT = "cost-audit:file-left:";
/**
 * Read errors that do not clear by themselves: what is there is not a file this program wrote
 * (a folder, a link, a device), or one too large to be. Every other error may clear (EACCES and
 * EPERM when the permissions are put right; EIO, ESTALE and ETIMEDOUT when a disk or share
 * comes back; EMFILE and ENFILE when other files are closed; EBUSY, EAGAIN, EINTR, ENOMEM and
 * ENOSPC when the system is less busy or short), and so does one not known here:
 * `PLAIN_COPY_TRIES` ends those.
 */
const LASTING_READ_ERRORS: ReadonlySet<string> = new Set([
  "EISDIR",
  "ENOTDIR",
  "ELOOP",
  "ENAMETOOLONG",
  "EINVAL",
  "ENXIO",
  "ENODEV",
  "EFBIG",
  "EOVERFLOW",
  "link",
  "not-recognised",
]);

/** A file system error's code; never its message, which holds the path. */
function errorCodeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^E[A-Z0-9]{1,15}$/.test(code) ? code : "unknown";
}

/** How a plain copy left where it is is named: `link`, `not-recognised`, or its error code. */
function plainCopyLeftAs(path: string, code: string): LeftBehind {
  if (code === "link" || code === "ELOOP") return { path, why: "link" };
  if (code === "not-recognised") return { path, why: "not-recognised" };
  return { path, why: "unreadable", code };
}

type PlainCopyRead =
  { found: "nothing" } | { found: "text"; text: string } | { found: "error"; code: string };

/**
 * What a start did with the plain copy: removed it (brought in, not needed, or not there),
 * noted that a later start tries it again, or left it where it is for good.
 */
type PlainCopyStep = "removed" | "retry" | "left";

/** What keying her.db's own older entries did, and what is to be said of it. */
interface LegacyRowsKeyed {
  rekeyed: boolean;
  warning: string | null;
}

/**
 * Reads an older version's plain copy of the log: not through a link, without waiting on a
 * pipe put in its place, and no more of it than such a log can hold.
 */
async function readPlainCopy(file: string): Promise<PlainCopyRead> {
  let handle: FileHandle;
  try {
    // O_NONBLOCK is 0 where the system has no such flag; a link is refused (ELOOP) everywhere.
    handle = await openNoFollow(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  } catch (error) {
    const code = errorCodeOf(error);
    return code === "ENOENT" ? { found: "nothing" } : { found: "error", code };
  }
  try {
    const info = await handle.stat();
    if (info.isDirectory()) return { found: "error", code: "EISDIR" };
    if (!info.isFile()) return { found: "error", code: "not-recognised" };
    if (info.size > PLAIN_COPY_MAX_BYTES) return { found: "error", code: "EFBIG" };
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.alloc(64 * 1024);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > PLAIN_COPY_MAX_BYTES) return { found: "error", code: "EFBIG" };
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return { found: "text", text: Buffer.concat(chunks).toString("utf8") };
  } catch (error) {
    return { found: "error", code: errorCodeOf(error) };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** The entries of a plain copy, oldest first and one per sequence number. */
function plainCopyEntries(text: string): CostAuditEntry[] {
  const bySeq = new Map<number, CostAuditEntry>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // A damaged line was never readable; verifyChain() shows the gap it leaves.
      continue;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
    const entry = parsed as CostAuditEntry;
    // A number her.db can keep as a row's sequence number, so that the copy cannot stop a start.
    if (!Number.isSafeInteger(entry.seq) || entry.seq < 1) continue;
    // What is sealed or keyed as text is text, so that something else there cannot stop a start.
    const text = (value: unknown): string | undefined =>
      typeof value === "string" && value ? value : undefined;
    bySeq.set(entry.seq, {
      ...entry,
      seenContentHash: text(entry.seenContentHash),
      seenSummary: text(entry.seenSummary),
      disclosedDataKinds: Array.isArray(entry.disclosedDataKinds) ? entry.disclosedDataKinds : [],
      disclosedTargets: Array.isArray(entry.disclosedTargets) ? entry.disclosedTargets : [],
      prevHash: typeof entry.prevHash === "string" ? entry.prevHash : "",
      entryHash: typeof entry.entryHash === "string" ? entry.entryHash : "",
    });
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

function pendingMarker(enc: EncryptedStore, tries: number): string {
  const digest = keyedDigest(enc, PLAIN_COPY_PENDING_PURPOSE, String(tries));
  return `${PLAIN_COPY_PENDING}${tries}:${digest}`;
}

/**
 * How many starts have tried the plain copy while it may still come in (0: it may not), and
 * whether a note of that was found that her key did not make.
 */
function plainCopyTries(store: HerStore, enc: EncryptedStore): { tries: number; forged: boolean } {
  const notes = store.all<{ what: string }>(
    "SELECT what FROM brought_over WHERE what LIKE ?",
    `${PLAIN_COPY_PENDING}%`,
  );
  let tries = 0;
  let forged = false;
  for (const { what } of notes) {
    const n = Number(what.slice(PLAIN_COPY_PENDING.length).split(":")[0]);
    if (Number.isInteger(n) && n >= 1 && n < PLAIN_COPY_TRIES && what === pendingMarker(enc, n)) {
      tries = Math.max(tries, n);
    } else {
      forged = true;
    }
  }
  return { tries, forged };
}

/** Ends the step: no note that the copy may still come in is left. Run in a transaction. */
function endPlainCopyStep(store: HerStore): void {
  store.run("DELETE FROM brought_over WHERE what LIKE ?", `${PLAIN_COPY_PENDING}%`);
  // A trigger someone put in her.db could have kept it: then nothing of this transaction holds.
  if (store.one("SELECT 1 AS hit FROM brought_over WHERE what LIKE ?", `${PLAIN_COPY_PENDING}%`)) {
    throw new Error(
      "The note that the older plain cost log may still come in could not be removed.",
    );
  }
}

/** The code the plain copy was left with, when the step ended with it left where it is. */
function plainCopyLeftCode(store: HerStore): string | null {
  const note = store.one<{ what: string }>(
    "SELECT what FROM brought_over WHERE what LIKE ? LIMIT 1",
    `${PLAIN_COPY_LEFT}%`,
  );
  return note ? note.what.slice(PLAIN_COPY_LEFT.length) : null;
}

/**
 * Chains `entries` (oldest first, as her.db reads them back) again with the keyed digest, the
 * first linked to `prevHash`, keying the digest of what each saw. Run in a transaction.
 */
function keyChainInPlace(
  store: HerStore,
  enc: EncryptedStore,
  entries: readonly CostAuditEntry[],
  prevHash: string,
): void {
  const keyed = costAuditChainDigest(enc);
  let prev = prevHash;
  for (const entry of entries) {
    const seenContentHash = entry.seenContentHash
      ? keySeenDigest(enc, entry.seenContentHash)
      : undefined;
    // computeCostAuditHash reads its fields by name; the old entryHash is not one of them.
    const entryHash = computeCostAuditHash(
      { ...entry, prevHash: prev, ...(seenContentHash ? { seenContentHash } : {}) },
      keyed,
    );
    store.run(
      "UPDATE cost_audit SET seen_content_hash = ?, prev_hash = ?, entry_hash = ? WHERE seq = ?",
      seenContentHash ?? null,
      prev,
      entryHash,
      entry.seq,
    );
    prev = entryHash;
  }
}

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
/**
 * What a plain tidy of the log cut short by a crash may have left beside `file`, each a whole
 * readable copy: `<file>.tmp` from an older version, and `<file>.<16 hex>.tmp` from her durable
 * writer (`writeFileDurably`). Only names of exactly those shapes; nothing else in the folder.
 */
async function plainTemporariesOf(file: string): Promise<string[]> {
  const stem = `${basename(file)}.`;
  let names: string[] = [];
  try {
    names = await readdir(dirname(file));
  } catch {
    // No folder to look in: only the older fixed name is tried, as before.
  }
  const beside = names
    .filter((name) => name.startsWith(stem) && /^[0-9a-f]{16}\.tmp$/.test(name.slice(stem.length)))
    .map((name) => join(dirname(file), name));
  return [`${file}.tmp`, ...beside];
}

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
  /** What the last `load()` left where it was of an older version's plain copy (`leftBehind`). */
  private leftBehindNow: LeftBehind[] = [];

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

  /**
   * What the last `load()` found of the plain copy of the log an older version left, and left
   * where it is (a folder or a link in its place, a copy that could not be read): each with its
   * path relative to the folder the copy is in (the data folder, for the daemon's), and why.
   */
  leftBehind(): readonly LeftBehind[] {
    return this.leftBehindNow;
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
   * What an older version left: entries in her.db chained with plain SHA-256, and a plain copy
   * of the log beside it. Her.db's entries are keyed at the first start of the upgrade, and
   * that is noted in her.db (`COST_AUDIT_KEYED`) at that same start, whatever becomes of the
   * plain copy: after that a plain-hashed entry was not written by her and is never keyed (the
   * keyed chain reports it). The same holds without the marker once the upgrade to keyed
   * digests is over (see `plainDigestsMayBeKeyed`): deleting the marker does not make what was
   * planted an older version's. Until then every program of hers that gets here keys the log,
   * and the first to do it holding her.db's write lock is the only one that does (the others
   * find it done). Bringing in the plain copy is a step of its own, which may take later
   * starts (`upgradeOnce`, `plainCopyStep`).
   */
  private async keyOnce(store: HerStore, enc: EncryptedStore): Promise<void> {
    this.leftBehindNow = [];
    if (!store.wasBroughtOver(COST_AUDIT_KEYED) && plainDigestsMayBeKeyed(enc)) {
      await this.upgradeOnce(store, enc);
    } else {
      if (store.one(UNKEYED_ROW_SQL)) {
        console.warn(
          "[cost-audit] entries without a keyed hash were found in a log that was already keyed; they were not written by her, and its chain does not check out.",
        );
      }
      try {
        await this.plainCopyStep(store, enc);
      } catch (error) {
        // A step of its own: a failure there leaves her log as it is, and her start goes on.
        // Said by its code or kind alone, since a file system error's message holds the path.
        const code = errorCodeOf(error);
        const why = code !== "unknown" ? code : error instanceof Error ? error.name : code;
        console.warn(
          `[cost-audit] the plain copy of the log an older version left could not be dealt with (${why}); the next start tries again.`,
        );
      }
    }
    finishKeyedUpgrade(store, enc);
    if (this.leftBehindNow.length > 0) {
      const named = this.leftBehindNow.map(
        ({ path, why, code }) => `${path} (${why}${code ? `: ${code}` : ""})`,
      );
      console.warn(
        `[cost-audit] left where it is in the data folder, unread: ${named.join(", ")}.`,
      );
    }
  }

  /**
   * The first start of the upgrade. Her.db's entries are keyed and that is noted, in one
   * transaction, whatever becomes of the plain copy. When her.db holds no entries, the plain
   * copy is the one copy of them: brought in first, in the same transaction, when it can be
   * read; when it cannot, left where it is (an error that does not clear by itself) or tried
   * again at a later start (`plainCopyStep`). When her.db holds entries, the copy repeats
   * them (both were written together), and it is removed unread.
   */
  private async upgradeOnce(store: HerStore, enc: EncryptedStore): Promise<void> {
    const file = this.file;
    const holdsEntries = (): boolean =>
      store.one("SELECT 1 AS hit FROM cost_audit LIMIT 1") !== undefined;
    const read: PlainCopyRead =
      file && !holdsEntries() ? await readPlainCopy(file) : { found: "nothing" };
    const entries = read.found === "text" ? plainCopyEntries(read.text).slice(-this.limit) : [];
    // Decided holding her.db's write lock: another program of hers starting at the same moment
    // may have done all of it meanwhile, and then this one does nothing.
    const done = store.together((): { step: PlainCopyStep; keyed: LegacyRowsKeyed } | null => {
      if (store.wasBroughtOver(COST_AUDIT_KEYED)) return null;
      let step: PlainCopyStep = "removed";
      if (!holdsEntries()) {
        if (read.found === "error") step = this.notePlainCopyUnread(store, enc, read.code, 1);
        for (const entry of entries) this.insertRow(store, entry);
      }
      const keyed = this.keyLegacyRows(store, enc);
      store.noteBroughtOver(COST_AUDIT_KEYED);
      // A trigger someone put in her.db could have kept the marker out, and so the window in
      // which plain-hashed entries are keyed open: then nothing of this transaction holds.
      if (!store.wasBroughtOver(COST_AUDIT_KEYED)) {
        throw new Error("That the cost log is keyed could not be noted in her.db.");
      }
      return { step, keyed };
    });
    if (done === null) return;
    if (done.keyed.warning !== null) console.warn(done.keyed.warning);
    if (file) {
      if (read.found === "error" && done.step !== "removed") {
        this.sayPlainCopyUnread(file, read.code, 1, done.step);
      }
      const left = await plainTemporariesOf(file);
      await this.removePlainCopy(done.step === "removed" ? [file, ...left] : left);
    }
    if (done.keyed.rekeyed) store.vacuum();
    else store.settle();
  }

  /**
   * After the first start of the upgrade. When a start that could not read the plain copy
   * noted that it may still come in, this start tries it (`PLAIN_COPY_TRIES` starts at most in
   * all): its entries come after those recorded meanwhile, keyed on from them, and nothing
   * already keyed is signed again. Otherwise a plain copy found there is removed unread or,
   * when the step ended with it left where it is, named again.
   */
  private async plainCopyStep(store: HerStore, enc: EncryptedStore): Promise<void> {
    const file = this.file;
    const { tries, forged } = plainCopyTries(store, enc);
    if (forged) {
      console.warn(
        "[cost-audit] a note that the older plain copy of the log may still come in was found that her key did not make; it is ignored.",
      );
      if (tries === 0) store.together(() => endPlainCopyStep(store));
    }
    // A log kept without the plain copy's path leaves the step to one that has it.
    if (!file) return;
    if (tries === 0) {
      const left = plainCopyLeftCode(store);
      if (left === null) await this.removePlainCopy([file, ...(await plainTemporariesOf(file))]);
      else await this.nameLeftPlainCopy(store, file, left);
      return;
    }
    const read = await readPlainCopy(file);
    const entries = read.found === "text" ? plainCopyEntries(read.text) : [];
    const plainChainHolds = verifyCostAuditChain(entries).ok;
    const done = store.together((): { step: PlainCopyStep; brought: number } | null => {
      // Another program of hers starting at the same moment may have taken this try.
      if (plainCopyTries(store, enc).tries !== tries) return null;
      endPlainCopyStep(store);
      if (read.found === "nothing") return { step: "removed", brought: 0 };
      if (read.found === "error") {
        return { step: this.notePlainCopyUnread(store, enc, read.code, tries + 1), brought: 0 };
      }
      if (!plainChainHolds) {
        store.noteBroughtOver(`${PLAIN_COPY_LEFT}not-recognised`);
        return { step: "left", brought: 0 };
      }
      return { step: "removed", brought: this.appendKeyed(store, enc, entries) };
    });
    if (done === null) return;
    if (read.found === "error") {
      this.sayPlainCopyUnread(file, read.code, tries + 1, done.step);
    } else if (done.step === "left") {
      console.warn(
        "[cost-audit] the plain copy of the log an older version left is not a log that checks out; it is left where it is, and never read again.",
      );
      this.leftBehindNow.push(plainCopyLeftAs(basename(file), "not-recognised"));
    }
    const left = await plainTemporariesOf(file);
    await this.removePlainCopy(done.step === "removed" ? [file, ...left] : left);
    if (done.brought > 0) {
      console.info(
        `[cost-audit] brought in ${done.brought} entries from the plain copy of the log an older version left, after the newer ones.`,
      );
      store.vacuum();
    }
  }

  /**
   * What becomes of a plain copy that the `tries`-th start to try it could not read (`code`):
   * tried again at a later start while what stops it may clear and starts are left, or else
   * left where it is for good. Noted in her.db; run in a transaction.
   */
  private notePlainCopyUnread(
    store: HerStore,
    enc: EncryptedStore,
    code: string,
    tries: number,
  ): PlainCopyStep {
    if (!LASTING_READ_ERRORS.has(code) && tries < PLAIN_COPY_TRIES) {
      store.noteBroughtOver(pendingMarker(enc, tries));
      return "retry";
    }
    store.noteBroughtOver(`${PLAIN_COPY_LEFT}${code}`);
    return "left";
  }

  /** Says, once her.db holds it, what `notePlainCopyUnread` decided. */
  private sayPlainCopyUnread(file: string, code: string, tries: number, step: PlainCopyStep): void {
    if (step === "retry") {
      console.warn(
        `[cost-audit] the plain copy of the log an older version left could not be read (${code}); it is kept as it is and tried again at the next start (at ${PLAIN_COPY_TRIES - tries} more at most). The entries her.db holds are keyed.`,
      );
      return;
    }
    console.warn(
      `[cost-audit] the plain copy of the log an older version left could not be read (${code}); it is left where it is, and never read again.`,
    );
    this.leftBehindNow.push(plainCopyLeftAs(basename(file), code));
  }

  /** Names again, while it is there, a plain copy the step ended with left where it is. */
  private async nameLeftPlainCopy(store: HerStore, file: string, noted: string): Promise<void> {
    // The code is read back from her.db, which anyone with the folder can write: only one of
    // the codes this program notes is said.
    const code = /^(E[A-Z0-9]{1,15}|link|not-recognised|unknown)$/.test(noted) ? noted : "unknown";
    try {
      const info = await lstat(file);
      this.leftBehindNow.push(
        plainCopyLeftAs(basename(file), info.isSymbolicLink() ? "link" : code),
      );
    } catch (error) {
      if (errorCodeOf(error) === "ENOENT") {
        // Gone: nothing is left to name, and a plain copy found there later is removed unread.
        store.together(() => {
          store.run("DELETE FROM brought_over WHERE what LIKE ?", `${PLAIN_COPY_LEFT}%`);
        });
      } else {
        this.leftBehindNow.push(plainCopyLeftAs(basename(file), code));
      }
    }
    await this.removePlainCopy(await plainTemporariesOf(file));
  }

  /**
   * Removes, unread, what an older version left at `paths` when it is a plain file: its
   * entries are in her.db, or were never wanted there. Anything else in its place (a folder,
   * a link) is left where it is and named.
   */
  private async removePlainCopy(paths: readonly string[]): Promise<void> {
    for (const path of paths) {
      let info: Stats;
      try {
        info = await lstat(path);
      } catch (error) {
        const code = errorCodeOf(error);
        if (code !== "ENOENT") {
          console.warn(
            `[cost-audit] an older plain copy of the log could not be looked at (${code}); the next start tries again.`,
          );
        }
        continue;
      }
      if (!info.isFile()) {
        const code = info.isSymbolicLink()
          ? "link"
          : info.isDirectory()
            ? "EISDIR"
            : "not-recognised";
        this.leftBehindNow.push(plainCopyLeftAs(basename(path), code));
        continue;
      }
      try {
        await rm(path, { force: true });
      } catch (error) {
        console.warn(
          `[cost-audit] an older plain copy of the log could not be removed (${errorCodeOf(error)}); the next start tries again.`,
        );
      }
    }
  }

  /**
   * Appends an older version's entries (oldest first, their plain chain checked) after the
   * last entry her.db holds, keyed on from it: each keeps its own time and all it says, and
   * takes the next sequence number. Nothing her.db held is touched. No more come in than the
   * log keeps beside what it holds, the oldest left out first. Run in a transaction; returns
   * how many came in.
   */
  private appendKeyed(
    store: HerStore,
    enc: EncryptedStore,
    entries: readonly CostAuditEntry[],
  ): number {
    const tail = store.one<{ seq: number; entry_hash: string }>(
      "SELECT seq, entry_hash FROM cost_audit ORDER BY seq DESC LIMIT 1",
    );
    const held = store.one<{ n: number }>("SELECT COUNT(*) AS n FROM cost_audit")?.n ?? 0;
    const room = Math.max(0, this.limit - held);
    const kept = room === 0 ? [] : entries.slice(-room);
    if (kept.length === 0) return 0;
    const from = (tail?.seq ?? 0) + 1;
    kept.forEach((entry, i) => {
      this.insertRow(store, { ...entry, seq: from + i, prevHash: "", entryHash: "" });
    });
    // Keyed as her.db reads them back, so that the chain checks out on what it holds.
    const appended = store
      .all<CostAuditRow>(
        `SELECT ${COST_AUDIT_COLUMNS} FROM cost_audit WHERE seq >= ? ORDER BY seq ASC`,
        from,
      )
      .map((row) => rowToAuditEntry(row, enc));
    keyChainInPlace(store, enc, appended, tail?.entry_hash ?? GENESIS_HASH);
    return kept.length;
  }

  /**
   * An older version kept the digest of what she saw, and chained the entries, with plain
   * SHA-256, which lets anyone holding her.db confirm a guess at either. When that chain
   * still checks out, the digests are keyed and the entries chained again with the keyed
   * digest; a chain that does not check out is left as found, as evidence. Only ever run at the
   * first start of the upgrade, in the transaction that notes `COST_AUDIT_KEYED` (`upgradeOnce`).
   */
  private keyLegacyRows(store: HerStore, enc: EncryptedStore): LegacyRowsKeyed {
    if (!store.one(UNKEYED_ROW_SQL)) return { rekeyed: false, warning: null };
    const entries = store
      .all<CostAuditRow>(`SELECT ${COST_AUDIT_COLUMNS} FROM cost_audit ORDER BY seq ASC`)
      .map((row) => rowToAuditEntry(row, enc));
    const verdict = verifyCostAuditChain(entries);
    const [first] = entries;
    if (!verdict.ok || !first) {
      return {
        rekeyed: false,
        warning: `[cost-audit] the log's hash chain does not check out (${verdict.reason ?? "unknown"}); it is left as it is.`,
      };
    }
    // The first entry kept may follow one that was let go: its link is keyed too.
    const prevHash =
      first.prevHash === GENESIS_HASH || isKeyedDigest(first.prevHash)
        ? first.prevHash
        : costAuditChainDigest(enc)(`trimmed-predecessor\u0000${first.prevHash}`);
    keyChainInPlace(store, enc, entries, prevHash);
    return { rekeyed: true, warning: null };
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
    // The chain moves on only once the entry is kept: an entry that could not be written (and
    // whose call is then not made) leaves no gap the next one would point across.
    this.chainSeq = seq;
    this.chainHeadHash = entryHash;

    this.entries.push(entry);
    if (this.entries.length > this.limit + SLACK) {
      this.entries = this.entries.slice(-this.limit);
      if (this.plainFile) {
        const file = this.plainFile;
        const body = this.entries.map((e) => JSON.stringify(e)).join("\n");
        this.writeChain = this.writeChain
          .then(async () => {
            await mkdir(dirname(file), { recursive: true });
            await writeFileDurably(file, `${body}\n`);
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
    let attemptCount = 0;

    for (const e of allMatched) {
      // An attempt is counted by the entry with its outcome, not again here.
      if (e.kind === "model_call_attempt") {
        attemptCount += 1;
        continue;
      }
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
      attemptCount,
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
      daemon.noteLegacyLeftBehind(costAudit?.leftBehind() ?? []);
      // Plain undo copies an older version left behind are sealed now, not at the next snapshot,
      // and any other plain folder there is named as left where it is (never sealed or undone).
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
      daemon.noteLegacyLeftBehind(snapshotUndo?.leftBehind() ?? []);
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
        const liveBrain = attachedBrain ?? daemon.getBrain();
        const brainGrantCtx = liveBrain?.getGrantIssuanceContext();
        const liveHandsOff =
          daemon.getConfigStore().value.handsOff === true ||
          brainGrantCtx?.handsOff === true ||
          rec["handsOff"] === true;
        const liveVaultLocked = daemon.isLocked() || rec["vaultLocked"] === true;
        const liveAway = brainGrantCtx?.away === true || rec["away"] === true;
        const liveReadOutsideText =
          brainGrantCtx?.readOutsideText === true || rec["readOutsideText"] === true;
        const liveAudioTaint = brainGrantCtx?.audioTaint === true || rec["audioTaint"] === true;
        const liveContextPulseTaint =
          brainGrantCtx?.contextPulseTaint === true || rec["contextPulseTaint"] === true;
        const liveVisualTaint = brainGrantCtx?.visualTaint === true || rec["visualTaint"] === true;
        const liveMcpTaint = brainGrantCtx?.mcpTaint === true || rec["mcpTaint"] === true;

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
          ...(rec["trustTier"] === "scoped" || rec["trustTier"] === "legacy"
            ? { trustTier: rec["trustTier"] }
            : {}),
          ...(rec["callerOrigin"] === "pc-local" ||
          rec["callerOrigin"] === "mobile" ||
          rec["callerOrigin"] === "remote" ||
          rec["callerOrigin"] === "peer"
            ? { callerOrigin: rec["callerOrigin"] }
            : {}),
          ...(liveAway ? { away: true } : {}),
          ...(rec["remote"] === true ? { remote: true } : {}),
          ...(liveHandsOff ? { handsOff: true } : {}),
          ...(liveVaultLocked ? { vaultLocked: true } : {}),
          ...(liveReadOutsideText ? { readOutsideText: true } : {}),
          ...(liveAudioTaint ? { audioTaint: true } : {}),
          ...(liveContextPulseTaint ? { contextPulseTaint: true } : {}),
          ...(liveVisualTaint ? { visualTaint: true } : {}),
          ...(liveMcpTaint ? { mcpTaint: true } : {}),
          home: daemon.getEnvironment()?.home ?? homedir(),
          ...(workspaceDir ? { workspace: workspaceDir } : {}),
        };
        const grant = grantStore.issue(input);
        return { ok: true, grant };
      },
      "safety.revokeAll": (params, ctx) => {
        const principal = ctx.principal?.trim();
        if (!principal) {
          throw new Error("safety.revokeAll requires an authenticated client principal.");
        }
        const rec = (typeof params === "object" && params !== null ? params : {}) as Record<
          string,
          unknown
        >;
        const reason =
          typeof rec["reason"] === "string" && rec["reason"].trim()
            ? rec["reason"].trim().slice(0, 120)
            : "rpc";
        const result = grantStore.revokeAll(reason);
        attachedBrain?.revokeAllGrants(reason);
        return { ok: true, ...result };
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
        const result = await snapshotUndo.undo(snapshotId, { by: "user", asked: false });
        return { ...result, message: undoWords([result]) };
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
