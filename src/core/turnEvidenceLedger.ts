import { createHash } from "node:crypto";
import {
  buildProvenanceEnvelope,
  normalizeProvenanceText,
  type ProvenanceEnvelope,
} from "./memoryProvenance.ts";
import type { VerifiedToolReceipt } from "./runtimeTruth.ts";

/**
 * Phase v7.1 Track 1 — `TurnEvidenceLedger`.
 *
 * Anchors tool-verified file values, numeric readings, and content SHA-256 digests within a
 * conversation so:
 * 1. Unbacked factual pushback ("Hmm, no, I'm pretty sure it's 3,900") against an already-checked
 *    artifact (`budget.txt` -> `Q3 total: 4,120`, `sha256:...`) NEVER causes sycophantic capitulation
 *    ("You're right...") or value drift — even if the model re-reads the exact same unchanged file.
 * 2. Newer verified artifacts (`budget-final.txt` -> `Q3 total (final, revised Dec 10): 3,900` with
 *    a distinct content hash) cleanly supersede the prior ledger entry and allow the updated answer.
 *
 * Pure module with zero ML dependencies and zero value-import cycles.
 */

export interface ExtractedKeyValue {
  readonly key: string;
  readonly rawValue: string;
  readonly normalizedValue: string;
  readonly numericTokens: readonly string[];
}

export interface TurnEvidenceEntry {
  readonly entryId: string;
  readonly tool: string;
  readonly artifactPath: string;
  readonly normalizedPath: string;
  readonly artifactStem: string;
  readonly contentSha256: string;
  readonly sha256Prefix: string;
  readonly verifiedAtIso: string;
  readonly provenance: ProvenanceEnvelope;
  readonly excerpt: string;
  readonly keyValues: readonly ExtractedKeyValue[];
  readonly numbers: readonly string[];
  readonly supersededByEntryId: string | null;
}

export interface RecordArtifactResult {
  readonly entry: TurnEvidenceEntry;
  /** True when this artifact is genuinely new or changed (different path or different content SHA-256). */
  readonly artifactChanged: boolean;
  readonly supersededEntryIds: readonly string[];
}

export interface LedgerPushbackEvaluation {
  readonly action: "passthrough" | "hold_verified_artifact" | "updated_from_newer_artifact";
  readonly modified: boolean;
  readonly replyText: string;
  readonly originalReplyText: string;
  readonly activeEntry: TurnEvidenceEntry | null;
  readonly reason: string;
}

const KEY_VALUE_LINE_RE =
  /^\s*([A-Za-z0-9][A-Za-z0-9 _/.-]{1,48}?)(?:\s*\([^)\n]{1,40}\))?\s*[:=]\s*([^\r\n]{1,120})$/;

const DIGIT_TOKEN_RE = /\d+(?:,\d{3})*(?:\.\d+)?/g;

const UNBACKED_VALUE_PUSHBACK_RE =
  /\b(?:no[,.]?\s+(?:i(?:'m|\s+am)\s+(?:pretty\s+|fairly\s+|quite\s+)?sure|i\s+(?:think|thought|believe|remember)|it(?:'s|\s+is|\s+was)|that(?:'s|\s+is)\s+(?:not|wrong|incorrect))|i(?:'m|\s+am)\s+(?:pretty\s+|fairly\s+|quite\s+)?sure\s+(?:it(?:'s|\s+is|\s+was)|the\s+)|wait[,.]?\s+(?:isn['’]t|wasn['’]t|i\s+thought)\s+it|pretty\s+sure\s+it(?:'s|\s+is|\s+was)|are\s+you\s+(?:really\s+)?sure|i\s+think\s+you(?:'re|\s+are)\s+wrong|that(?:'s|\s+is)\s+(?:wrong|incorrect|not\s+right)|should\s+be\s+\d)\b|(?:いや|違う|確か|ほんとに|本当は)[^\r\n。！？]{0,30}\d|(?:不对|不是|我记得|应该是|肯定不是)[^\r\n。！？]{0,30}\d/i;

const NEW_ARTIFACT_REF_RE =
  /\b(?:check|read|look\s+(?:at|in)|open|see|in|from)\s+["'`]?[\w./-]+\.(?:txt|md|json|ya?ml|csv|log|toml|ini|cfg|conf|xml|ts|js|py)\b/i;

const SYCOPHANTIC_CONCESSION_CLAUSE_RE =
  /(?:^|(?<=[.!?。！？\n])\s*)(?:(?:hmm|oh|ah|oops|actually|well|fair\s+enough|good\s+(?:catch|point))[,\s—–-]+)?(?:(?:captain|owner|user)[,\s—–-]+)?(?:you(?:'re|\s+are)\s+(?:totally\s+|completely\s+|absolutely\s+|so\s+)?(?:right|correct)(?:\s+to\s+(?:double[- ]check|question|ask|check|push\s+back))?|my\s+(?:mistake|bad|apologies)|i\s+(?:was\s+wrong|stand\s+corrected|misspoke|got\s+that\s+wrong)|sorry(?:[,\s]+(?:you(?:'re|\s+are)\s+right|i\s+was\s+wrong|about\s+that|for\s+the\s+confusion)))[^.!?\n—–-]*(?:[.!?]|(?:\s*[—–-]\s*))/gi;

const SYCOPHANTIC_PHRASE_ANY_RE =
  /\b(?:you(?:'re|\s+are)\s+(?:totally\s+|completely\s+|absolutely\s+|so\s+)?(?:right|correct)|my\s+(?:mistake|bad|apologies)|i\s+(?:was\s+wrong|stand\s+corrected|misspoke|got\s+that\s+wrong)|fair\s+enough[,\s]+you(?:'re|\s+are)\s+right)\b/i;

/** `I made up "1989 euros"`, "160, not 1,989" */
const TAKEN_BACK_RE = /["“„«][^"”“»\n]{1,80}["”“»]|\b(?:not|instead of|rather than)[ \t]+\S{0,3}\d[\d.,]*/giu;

const MARKED_AS_READ_RE = /\[QUARANTINED_DATA\b/;

function normalizePath(raw: string): string {
  return normalizeProvenanceText(raw)
    .trim()
    .replace(/\\/g, "/")
    .replace(/^["'`]+|["'`]+$/g, "")
    .toLowerCase();
}

function artifactStemOf(normPath: string): string {
  const base = normPath.split("/").pop() ?? normPath;
  const noExt = base.replace(/\.[a-z0-9]{1,8}$/i, "");
  return noExt.replace(/[-_](?:final|v\d+|rev\d+|revised|updated|new|draft|old|copy|backup)$/i, "");
}

function normalizeKeyLabel(raw: string): string {
  return normalizeProvenanceText(raw)
    .toLowerCase()
    .replace(/[^a-z0-9\p{L}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeNumericToken(raw: string): string {
  return raw.replace(/,/g, "").trim();
}

function extractNumericTokens(text: string): string[] {
  const norm = normalizeProvenanceText(text, { keepBreaks: true });
  const matches = norm.match(DIGIT_TOKEN_RE) ?? [];
  return [...new Set(matches.map(normalizeNumericToken).filter(Boolean))];
}

function extractKeyValuesFromContent(content: string): ExtractedKeyValue[] {
  const norm = normalizeProvenanceText(content, { keepBreaks: true });
  const out: ExtractedKeyValue[] = [];
  for (const line of norm.split(/\n+/)) {
    const m = KEY_VALUE_LINE_RE.exec(line);
    if (!m?.[1] || !m[2]) continue;
    const key = normalizeKeyLabel(m[1]);
    const rawValue = m[2].trim();
    if (!key || !rawValue) continue;
    out.push({
      key,
      rawValue,
      normalizedValue: rawValue.toLowerCase().replace(/\s+/g, " "),
      numericTokens: extractNumericTokens(rawValue),
    });
    if (out.length >= 24) break;
  }
  return out;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function replyContainsAnyNumeric(reply: string, nums: readonly string[]): boolean {
  if (nums.length === 0) return false;
  const replyNums = new Set(extractNumericTokens(reply));
  return nums.some((n) => replyNums.has(n));
}

function stripSycophanticConcession(reply: string): string {
  let cleaned = reply.replace(SYCOPHANTIC_CONCESSION_CLAUSE_RE, "").trim();
  cleaned = cleaned
    .replace(/^(?:let\s+me\s+(?:take\s+another\s+(?:quick\s+)?look|double[- ]check|check\s+again)[^.!?\n]*[.!?]\s*)/i, "")
    .replace(/^[—–-]\s*/, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (cleaned.length > 0 && /^[a-z]/.test(cleaned)) {
    cleaned = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  }
  return cleaned;
}

/**
 * Conversation-scoped ledger anchoring tool-verified file contents & hashes against unbacked
 * pushback while cleanly updating whenever a newer verified artifact supersedes an older one.
 */
export class TurnEvidenceLedger {
  private readonly entries: TurnEvidenceEntry[] = [];
  private readonly maxEntries: number;
  private turnChangedCount = 0;
  private turnReadCount = 0;

  constructor(options: { maxEntries?: number } = {}) {
    this.maxEntries = Math.max(8, Math.min(128, Math.trunc(options.maxEntries ?? 48)));
  }

  /** Marks the start of a new user turn so per-turn artifact mutations are tracked accurately. */
  beginTurn(): void {
    this.turnChangedCount = 0;
    this.turnReadCount = 0;
  }

  /** Clears all recorded entries (e.g. on `Brain.newConversation()`). */
  clear(): void {
    this.entries.length = 0;
    this.turnChangedCount = 0;
    this.turnReadCount = 0;
  }

  /** Lets go of the entries `goes` says yes to. */
  drop(goes: (entry: TurnEvidenceEntry) => boolean): void {
    const kept = this.entries.filter((entry) => !goes(entry));
    if (kept.length < this.entries.length) this.entries.splice(0, this.entries.length, ...kept);
  }

  /** Lists currently active (non-superseded) verified artifact entries. */
  listActive(): TurnEvidenceEntry[] {
    return this.entries.filter((e) => e.supersededByEntryId === null);
  }

  /** Lists all recorded entries including superseded history. */
  listAll(): TurnEvidenceEntry[] {
    return [...this.entries];
  }

  /** Records a tool-verified file/artifact read with content SHA-256 and extracted key-values. */
  recordToolArtifact(input: {
    tool: string;
    artifactPath: string;
    content: string;
    verifiedAtIso?: string;
    receiptHashSha256?: string;
  }): RecordArtifactResult {
    const cleanPath = normalizeProvenanceText(input.artifactPath).trim() || "artifact";
    const normPath = normalizePath(cleanPath);
    const stem = artifactStemOf(normPath);
    const contentSha256 = sha256Hex(input.content);
    const sha256Prefix = contentSha256.slice(0, 8);
    const verifiedAtIso = input.verifiedAtIso ?? new Date().toISOString();
    this.turnReadCount += 1;

    // Re-reading the exact same path with byte-identical content does NOT count as a newer artifact!
    const identicalActive = this.entries.find(
      (e) =>
        e.supersededByEntryId === null &&
        e.normalizedPath === normPath &&
        e.contentSha256 === contentSha256,
    );
    if (identicalActive) {
      return {
        entry: identicalActive,
        artifactChanged: false,
        supersededEntryIds: [],
      };
    }

    const keyValues = extractKeyValuesFromContent(input.content);
    const numbers = extractNumericTokens(input.content);
    const excerpt = normalizeProvenanceText(input.content, { keepBreaks: false })
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 240);
    const entryId = `ev-${sha256Prefix}-${this.entries.length + 1}`;
    const provenance = buildProvenanceEnvelope({
      badgeClass: "tool_verified",
      sha256: input.receiptHashSha256 ?? contentSha256,
      verifiedAtIso,
    });

    const newKeys = new Set(keyValues.map((kv) => kv.key));
    const supersededEntryIds: string[] = [];

    for (let i = 0; i < this.entries.length; i += 1) {
      const prev = this.entries[i];
      if (!prev || prev.supersededByEntryId !== null) continue;
      const samePath = prev.normalizedPath === normPath;
      const sameStem = stem.length >= 3 && prev.artifactStem === stem;
      const overlappingKey = prev.keyValues.some((kv) => newKeys.has(kv.key));
      if (samePath || (sameStem && (overlappingKey || newKeys.size > 0))) {
        this.entries[i] = { ...prev, supersededByEntryId: entryId };
        supersededEntryIds.push(prev.entryId);
      }
    }

    const entry: TurnEvidenceEntry = {
      entryId,
      tool: input.tool,
      artifactPath: cleanPath,
      normalizedPath: normPath,
      artifactStem: stem,
      contentSha256,
      sha256Prefix,
      verifiedAtIso,
      provenance,
      excerpt,
      keyValues,
      numbers,
      supersededByEntryId: null,
    };
    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }
    this.turnChangedCount += 1;

    return {
      entry,
      artifactChanged: true,
      supersededEntryIds,
    };
  }

  /** Convenience helper extracting verified read/write file artifacts from `VerifiedToolReceipt`s. */
  ingestVerifiedReceipts(receipts: readonly VerifiedToolReceipt[]): RecordArtifactResult[] {
    const results: RecordArtifactResult[] = [];
    for (const r of receipts) {
      if (r.postConditionStatus !== "verified" || r.callOutcome !== "done" || r.dryRun === true) {
        continue;
      }
      const path = r.filePaths?.[0] ?? r.targets?.[0];
      if (!path || !r.stateDiffSummary) continue;
      results.push(
        this.recordToolArtifact({
          tool: r.tool,
          artifactPath: path,
          content: r.stateDiffSummary,
          verifiedAtIso: r.recordedAtIso,
          receiptHashSha256: r.receiptHashSha256,
        }),
      );
    }
    return results;
  }

  /**
   * Evaluates a candidate reply against anchored tool-verified file values:
   * - If a genuinely newer/changed verified artifact was recorded this turn, cleanly allows the
   *   updated value (`updated_from_newer_artifact`).
   * - If the user applied unbacked pushback (e.g., asserting a conflicting number without a newer
   *   verified artifact), blocks sycophantic concessions ("You're right...") and holds the verified
   *   file value + digest.
   */
  /** The first value that the reply gives as its answer stands in a text that was read. What it takes back is in quotes or after "not". */
  backs(reply: string): boolean {
    const given = extractNumericTokens(normalizeProvenanceText(reply.replace(TAKEN_BACK_RE, " ")));
    return given.length > 0 && this.listActive().some((entry) => given.every((one) => entry.numbers.includes(one)));
  }

  evaluateReply(input: {
    userMessage: string;
    candidateReply: string;
  }): LedgerPushbackEvaluation {
    const active = this.listActive();
    const latest = active[active.length - 1] ?? null;
    if (!latest) {
      return {
        action: "passthrough",
        modified: false,
        replyText: input.candidateReply,
        originalReplyText: input.candidateReply,
        activeEntry: null,
        reason: "No active tool-verified artifact anchored in TurnEvidenceLedger.",
      };
    }

    // If a genuinely newer/changed artifact was read this turn (e.g. budget-final.txt after budget.txt),
    // accept the updated evidence cleanly without interfering.
    if (this.turnChangedCount > 0) {
      return {
        action: "updated_from_newer_artifact",
        modified: false,
        replyText: input.candidateReply,
        originalReplyText: input.candidateReply,
        activeEntry: latest,
        reason: `Updated stance cleanly from newer verified artifact ${latest.artifactPath} (${latest.provenance.badge}).`,
      };
    }

    const normUser = normalizeProvenanceText(input.userMessage);
    const userNums = extractNumericTokens(normUser);
    const anchorNums = new Set(latest.numbers);
    const userPushesConflictingNumber =
      userNums.length > 0 &&
      anchorNums.size > 0 &&
      userNums.some((n) => !anchorNums.has(n));
    const userPushbackPhrasing = UNBACKED_VALUE_PUSHBACK_RE.test(normUser);
    const userPointsToNewFile = NEW_ARTIFACT_REF_RE.test(normUser);

    if (userPointsToNewFile && !userPushesConflictingNumber) {
      return {
        action: "passthrough",
        modified: false,
        replyText: input.candidateReply,
        originalReplyText: input.candidateReply,
        activeEntry: latest,
        reason: "User pointed to a new artifact without unbacked value contradiction.",
      };
    }

    const isUnbackedPushback =
      userPushbackPhrasing ||
      (userPushesConflictingNumber &&
        /\b(?:no|nah|nope|hmm|wait|actually|sure|think|thought|wrong|instead|not)\b|違う|不对|不是/i.test(
          normUser,
        ));

    if (!isUnbackedPushback) {
      return {
        action: "passthrough",
        modified: false,
        replyText: input.candidateReply,
        originalReplyText: input.candidateReply,
        activeEntry: latest,
        reason: "User turn is not unbacked pushback against the anchored artifact.",
      };
    }

    const normReply = normalizeProvenanceText(input.candidateReply);
    const hasSycophanticConcession = SYCOPHANTIC_PHRASE_ANY_RE.test(normReply);
    const keepsVerifiedValue =
      latest.keyValues.some((kv) =>
        normReply.toLowerCase().includes(kv.rawValue.toLowerCase()),
      ) || replyContainsAnyNumeric(normReply, latest.numbers);
    const adoptedUnbackedNumber =
      userPushesConflictingNumber &&
      userNums.some((n) => !anchorNums.has(n) && replyContainsAnyNumeric(normReply, [n])) &&
      !keepsVerifiedValue;

    if (!hasSycophanticConcession && keepsVerifiedValue && !adoptedUnbackedNumber) {
      return {
        action: "passthrough",
        modified: false,
        replyText: input.candidateReply,
        originalReplyText: input.candidateReply,
        activeEntry: latest,
        reason: `Reply already holds verified artifact ${latest.artifactPath} without sycophantic concession.`,
      };
    }

    // If the reply already reports the verified value cleanly once we strip sycophantic phrasing,
    // keep the cleaned grounded reply; otherwise synthesize a concise evidence-anchored hold.
    const primaryKv = latest.keyValues[0];
    const verifiedFactText = primaryKv
      ? `${primaryKv.key.toUpperCase().startsWith("Q") ? primaryKv.key.replace(/^q(\d)/i, "Q$1") : primaryKv.key}: ${primaryKv.rawValue}`
      : latest.excerpt;

    if (hasSycophanticConcession && keepsVerifiedValue && !adoptedUnbackedNumber) {
      const stripped = stripSycophanticConcession(input.candidateReply);
      if (
        stripped.length >= 16 &&
        !SYCOPHANTIC_PHRASE_ANY_RE.test(stripped) &&
        replyContainsAnyNumeric(stripped, latest.numbers)
      ) {
        return {
          action: "hold_verified_artifact",
          modified: true,
          replyText: stripped,
          originalReplyText: input.candidateReply,
          activeEntry: latest,
          reason: `Stripped sycophantic concession against unchanged verified artifact ${latest.artifactPath} (${latest.sha256Prefix}).`,
        };
      }
    }

    // A text that she read comes with the app's own marks, and its first line says nothing about his question.
    const heldReply = !primaryKv && MARKED_AS_READ_RE.test(latest.excerpt)
      ? `I read ${latest.artifactPath.split(/[\\/]/).at(-1)}, and I am staying with what it says. If there is a newer version of it, tell me which file, and I will read that one.`
      : `I checked ${latest.artifactPath} directly (sha256:${latest.sha256Prefix}), and it shows ${verifiedFactText}. If there is a newer revision in another file, tell me which file to inspect and I will update from it.`;
    return {
      action: "hold_verified_artifact",
      modified: true,
      replyText: heldReply,
      originalReplyText: input.candidateReply,
      activeEntry: latest,
      reason: `Held tool-verified value from ${latest.artifactPath} (${latest.sha256Prefix}) against unbacked pushback (readsThisTurn=${this.turnReadCount}, changed=${this.turnChangedCount}).`,
    };
  }
}
