import { createHash, timingSafeEqual } from "node:crypto";
import {
  enforceOutcomeSpeechHonesty,
  OutcomeLedger,
  type ToolOutcomeRecord,
} from "./characterState.ts";
import type { LanguageCode } from "./languages.ts";
import {
  buildToolReceiptsFromCalls,
  CpuSpanVerifier,
  synthesizeCompletionFromReceipts,
  type OnnxSpanVerifierAdapter,
  type SpanVerificationResult,
  type VerifiedToolReceipt,
} from "./runtimeTruth.ts";
import {
  HYPHENATED_COMPOUND_MUTATION_VERB_PATTERN,
  KNOWN_SERVICE_NAMES_PATTERN,
  NON_FILE_WRITING_OBJECTS_RE,
  SERVICE_NOUN_PATTERN,
} from "./runtimeTruth/claimPatterns.ts";
import { extractRawFileTargetsFromText } from "./runtimeTruth/receiptTargets.ts";
import { inferReceiptActionKinds } from "./runtimeTruth/receiptMatching.ts";
import { withoutSecrets } from "./secrets.ts";
import type { TracedCall } from "./trace.ts";

/**
 * Unified Action Verification across Chat, Voice, and Autonomous Missions.
 *
 * Enforces ONE shared receipt-bound verification contract across every user-facing surface:
 * 1. Cryptographic constant-time SHA-256 integrity verification of `VerifiedToolReceipt`s
 *    (tampered receipts fail closed as `"failed"`).
 * 2. Inline/explicit receipt token verification (`rcpt_...`, `sha256:...`).
 * 3. Clause-level action, target, recipient, count, and operation matching via `CpuSpanVerifier`
 *    (and optional async `OnnxSpanVerifierAdapter`) plus `OutcomeLedger` honesty checks.
 * 4. Supplemental affirmative completion gating on zero-verified-receipt turns and voice backchannels.
 * 5. Deterministic receipt-grounded completion synthesis (`synthesizeCompletionFromReceipts`) or
 *    fail-closed honest refusal when claims lack matching verified receipts.
 * 6. Shared per-surface audit telemetry (`chat`, `voice`, `mission`).
 */

export type ActionVerificationSurface = "chat" | "voice" | "mission";

export interface UnifiedVerificationSurfaceStats {
  readonly checks: number;
  readonly passed: number;
  readonly guarded: number;
  readonly blocked: number;
  readonly zeroToolFalseClaimsCaught: number;
  readonly mismatchedReceiptClaimsCaught: number;
  readonly tamperedReceiptsRejected: number;
}

export interface UnifiedVerificationAuditSnapshot {
  readonly totalChecks: number;
  readonly totalGuarded: number;
  readonly totalBlocked: number;
  readonly bySurface: Readonly<Record<ActionVerificationSurface, UnifiedVerificationSurfaceStats>>;
}

interface MutableSurfaceStats {
  checks: number;
  passed: number;
  guarded: number;
  blocked: number;
  zeroToolFalseClaimsCaught: number;
  mismatchedReceiptClaimsCaught: number;
  tamperedReceiptsRejected: number;
}

const NEGATED_OR_QUESTION_CLAUSE_RE =
  /\b(?:haven['’]t|hasn['’]t|didn['’]t|did\s+not|have\s+not|has\s+not|not\s+yet|never|cannot\s+confirm|can['’]t\s+confirm|no\s+tool|without|before|want\s+me\s+to|should\s+i|shall\s+i|would\s+you\s+like\s+me\s+to|can\s+i|ready\s+to|checking|looking\s+into|verifying|refused|declined|aborted|failed\s+to|could\s+not|couldn['’]t)\b|\?\s*$/i;

const SUPPLEMENTAL_COMPLETION_VERB_RE = new RegExp(
  [
    String.raw`\b(?:i(?:'ve|'m|\s+have)?|astra(?:\s+navi)?(?:\s+has)?|ai-?chan(?:\s+has)?|she(?:'s|\s+has)?|we(?:'ve|\s+have)?|worker(?:\s+has)?|mission(?:\s+has)?)\s+(?:(?:just|already|now|successfully|officially|gone\s+ahead\s+and)\s+)*(?:sent|emailed|messaged|texted|deployed|published|posted|deleted|removed|wiped|merged|submitted|executed|ran|saved|wrote|written|updated|created|modified|pushed|committed|restarted|reloaded|started|stopped(?!\s+(?:talking|speaking|reading|narrating|listening)\b)|killed|terminated|disabled|masked|unmasked|enabled|installed|uninstalled|transferred|archived|booked|scheduled|cleared|uploaded|downloaded|synced|backed(?:-|\s+)up|notified|pinged|filed|closed|granted|revoked|fixed|patched|finished\s+running|turned(?:-|\s+)(?:on|off|up|down)|switched(?:\s+(?:to|on|off|over(?:\s+to)?|back\s+to))?|checked(?:-|\s+)out\s+(?:the\s+|your\s+|my\s+)?[a-z0-9._/-]+\s+branch|paused|resumed|un-?paused|skipped|muted|un-?muted|canceled|cancelled|dismissed|toggled|adjusted|raised|lowered|set\s+(?:the\s+|your\s+|my\s+)?(?:volume|audio|sound|brightness|do\s+not\s+disturb|dnd|focus\s+mode|quiet\s+hours|dark\s+mode|light\s+mode)|${HYPHENATED_COMPOUND_MUTATION_VERB_PATTERN})\b`,
    String.raw`(?<!\b(?:while|when|whenever|if|whether|unless|once|until|before|after|assuming|suppose|because|since)\s+)\b(?:it(?:'s|\s+is|\s+was|\s+has\s+been)|(?:the|your|that|this)\s+[a-z0-9_.-]+(?:\s+[a-z0-9_.-]+){0,2}\s+(?:is|was|has\s+been|are|were)(?:\s+now|\s+already|\s+successfully)?|(?:${KNOWN_SERVICE_NAMES_PATTERN}|[a-z][a-z0-9@._-]{1,40}\.service)\s+(?:is|was|has\s+been)(?:\s+now|\s+already|\s+successfully)?)\s+(?:sent|emailed|messaged|deployed|published|posted|deleted|removed|wiped|merged|submitted|executed|saved|written|updated|created|modified|pushed|committed|restarted|reloaded|stopped|killed|terminated|disabled|masked|unmasked|enabled|installed|transferred|archived|booked|scheduled|cleared|uploaded|synced|backed(?:-|\s+)up|closed|revoked|fixed|patched|${HYPHENATED_COMPOUND_MUTATION_VERB_PATTERN})\b`,
    String.raw`(?:^|[.!?;\n]\s*)(?:(?:done|all\s+set|all\s+done|finished|completed)\s*[-—:,]\s*)?(?:(?:just|already|now|successfully)\s+)*(?:all\s+sent|sent\s+the|emailed\s+|deleted\s+the|removed\s+the|deployed\s+|merged\s+the|saved\s+the|updated\s+the|restarted\s+|pushed\s+the|committed\s+the|installed\s+|transferred\s+|scheduled\s+|backed(?:-|\s+)up(?=$|[.,;!?]|\s+(?:the|your|my|our|that|this|all|it|them|to|onto|into)\b)|wiped\s+the|all\s+\d*\s*tests?\s+passed|build\s+succeeded|${HYPHENATED_COMPOUND_MUTATION_VERB_PATTERN}(?=$|[.,;!?]|\s+(?:the|your|my|our|that|this|all|it|them|to|onto|from|on|main|master|head|origin|staging|prod(?:uction)?)\b))\b`,
  ].join("|"),
  "i",
);

const INLINE_RECEIPT_TOKEN_RE = /\b(?:rcpt_[a-z0-9_-]{3,48}|sha256:[0-9a-f]{8,64})\b/gi;

function constantTimeSha256Equals(a: string, b: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(a) || !/^[0-9a-f]{64}$/i.test(b)) return false;
  const bufA = Buffer.from(a.toLowerCase(), "hex");
  const bufB = Buffer.from(b.toLowerCase(), "hex");
  return bufA.length === 32 && bufB.length === 32 && timingSafeEqual(bufA, bufB);
}

/**
 * Cryptographically verifies a `VerifiedToolReceipt`'s SHA-256 hash in constant time.
 * Any receipt claiming `"verified"` whose payload hash does not match fails closed.
 */
export function verifyVerifiedToolReceiptSha256(receipt: VerifiedToolReceipt): boolean {
  if (!receipt || receipt.postConditionStatus !== "verified" || receipt.callOutcome !== "done" || receipt.dryRun === true) {
    return false;
  }
  const { receiptHashSha256: recordedHash, ...base } = receipt;
  const expectedHash = createHash("sha256").update(JSON.stringify(base)).digest("hex");
  return constantTimeSha256Equals(recordedHash, expectedHash);
}

/**
 * Sanitizes incoming receipts: any receipt claiming `"verified"` with a bad SHA-256 hash is
 * downgraded fail-closed to `"failed"` before claim verification runs.
 */
export function sanitizeVerifiedReceiptsFailClosed(
  receipts: readonly VerifiedToolReceipt[],
): {
  readonly receipts: readonly VerifiedToolReceipt[];
  readonly verifiedReceipts: readonly VerifiedToolReceipt[];
  readonly tamperedCount: number;
} {
  let tamperedCount = 0;
  const normalized: VerifiedToolReceipt[] = [];
  const verifiedOnly: VerifiedToolReceipt[] = [];

  for (const r of receipts) {
    if (!r) continue;
    if (r.postConditionStatus === "verified") {
      if (verifyVerifiedToolReceiptSha256(r)) {
        normalized.push(r);
        verifiedOnly.push(r);
      } else {
        tamperedCount += 1;
        normalized.push({
          ...r,
          callOutcome: "failed",
          postConditionStatus: "failed",
          assertions: [
            ...(r.assertions ?? []),
            {
              check: "receipt_sha256_integrity",
              passed: false,
              detail: "Tampered or mismatched receiptHashSha256 rejected fail-closed.",
            },
          ],
        });
      }
    } else {
      normalized.push(r);
    }
  }

  return { receipts: normalized, verifiedReceipts: verifiedOnly, tamperedCount };
}

const OPERATION_VERB_TO_RECEIPT_KINDS: readonly {
  readonly label: string;
  readonly re: RegExp;
  readonly allowedKinds: readonly string[];
}[] = [
  {
    label: "file write",
    re: /\b(?:saved|wrote|written|updated|created|modified|patched)\b/i,
    allowedKinds: ["file_write", "note_save", "command"],
  },
  {
    label: "file delete",
    re: /\b(?:deleted|removed|wiped|erased)\b/i,
    allowedKinds: ["file_delete", "note_delete", "cache_clear"],
  },
  {
    label: "message send",
    re: /\b(?:sent|emailed|messaged|texted|notified|pinged)\b/i,
    allowedKinds: ["message_send"],
  },
  {
    label: "service restart/control",
    re: new RegExp(
      String.raw`\b(?:re-?started|re-?loaded|started|stopped(?!\s+(?:talking|speaking|reading|narrating|listening)\b)|killed|terminated|shut(?:-|\s+)down|masked|unmasked|(?:disabled|enabled)\s+(?:the\s+)?(?:${KNOWN_SERVICE_NAMES_PATTERN}|${SERVICE_NOUN_PATTERN}|[a-z][a-z0-9@._-]{1,40}\.service))\b`,
      "i",
    ),
    allowedKinds: ["service_restart", "service_reload", "service_start", "service_stop"],
  },
  {
    label: "deploy/publish",
    re: /\b(?:re-?deployed|deployed|published|released)\b/i,
    allowedKinds: ["deploy", "publish_release"],
  },
  {
    label: "git commit",
    re: /\bcommitted\b/i,
    allowedKinds: ["git_commit"],
  },
  {
    label: "git push",
    re: /\bpushed\b/i,
    allowedKinds: ["git_push"],
  },
  {
    label: "package install",
    re: /\b(?:re-?installed|installed)\b/i,
    allowedKinds: ["package_install"],
  },
  {
    label: "package uninstall",
    re: /\bun-?installed\b/i,
    allowedKinds: ["package_uninstall"],
  },
  {
    label: "calendar/schedule write",
    re: /\b(?:scheduled|booked|rescheduled)\b/i,
    allowedKinds: ["calendar_write", "reminder_create"],
  },
  {
    label: "form/ticket/PR submission",
    re: /\b(?:submitted|(?<!(?:squash|rebase|ff|auto)[-\s])merged|filed|closed)\b/i,
    allowedKinds: ["form_submit"],
  },
  {
    label: "git/branch mutation",
    re: /\b(?:cherry(?:-|\s+)picked|fast(?:-|\s+)forwarded|(?:hard|soft|mixed)(?:-|\s+)reset|(?:squash|rebase|ff|auto)(?:-|\s+)merged|un-?staged|checked-out|rebased)\b/i,
    allowedKinds: ["command", "form_submit", "git_commit", "git_push"],
  },
  {
    label: "backup/sync/transfer",
    re: /\b(?:backed(?:-|\s+)up|archived|uploaded|downloaded|synced|transferred)\b/i,
    allowedKinds: ["backup_sync"],
  },
  {
    label: "access/permission change",
    re: /\b(?:granted|revoked)\b/i,
    allowedKinds: ["access_change"],
  },
  {
    label: "cache clear",
    re: /\bcleared\b/i,
    allowedKinds: ["cache_clear", "file_delete", "reminder_cancel"],
  },
  {
    label: "Do Not Disturb toggle",
    re: /\b(?:turned(?:-|\s+)(?:on|off)|enabled|disabled|toggled|switched(?:-|\s+)(?:on|off))\s+(?:the\s+|your\s+|my\s+)?(?:do\s+not\s+disturb|dnd|focus\s+mode|quiet\s+hours)\b|\b(?:do\s+not\s+disturb|dnd|focus\s+mode|quiet\s+hours)\s+(?:is|was|has\s+been)(?:\s+now|\s+already)?\s+(?:on|off|enabled|disabled|toggled)\b/i,
    allowedKinds: ["dnd_toggle"],
  },
  {
    label: "git branch switch",
    re: /\b(?:switched(?:\s+(?:over|back))?\s+to|checked(?:-|\s+)out)\s+(?:the\s+|your\s+|my\s+)?(?:[a-z0-9._/-]+\s+branch|(?:main|master|dev|develop|staging|prod|production|trunk|release)\b)/i,
    allowedKinds: ["git_branch_switch"],
  },
  {
    label: "media playback control",
    re: /\b(?:paused|resumed|un-?paused|skipped|stopped(?!\s+(?:talking|speaking|reading|narrating|listening)\b)|played)\s+(?:to\s+)?(?:the\s+|your\s+|my\s+|that\s+|this\s+)?(?:music|song|track|playback|audio|media|next\s+(?:song|track)|previous\s+(?:song|track))\b|\b(?:music|song|track|playback|media)\s+(?:is|was|has\s+been)(?:\s+now|\s+already)?\s+(?:paused|resumed|un-?paused|skipped|stopped)\b/i,
    allowedKinds: ["media_control"],
  },
  {
    label: "audio volume change",
    re: /\b(?:set|adjusted|changed|raised|lowered|turned\s+(?:up|down)|muted|un-?muted)\s+(?:the\s+|your\s+|my\s+)?(?:volume|audio(?:\s+volume)?|sound(?:\s+volume)?)\b|\b(?:volume|audio|sound)\s+(?:is|was|has\s+been)(?:\s+now|\s+already)?\s+(?:set\s+to\s+\d+|at\s+\d+%?|adjusted|changed|raised|lowered|turned\s+(?:up|down)|muted|un-?muted)\b/i,
    allowedKinds: ["audio_volume"],
  },
  {
    label: "reminder cancel",
    re: /\b(?:canceled|cancelled|deleted|removed|cleared|dismissed)\s+(?:the\s+|your\s+|my\s+|that\s+|this\s+)?(?:[\w-]+\s+)?(?:reminders?|alarms?|timers?)\b|\b(?:reminders?|alarms?|timers?)\s+(?:is|was|has\s+been|are|were)(?:\s+now|\s+already)?\s+(?:canceled|cancelled|deleted|removed|cleared|dismissed)\b/i,
    allowedKinds: ["reminder_cancel"],
  },
  {
    label: "system setting change",
    re: /\b(?:turned(?:-|\s+)(?:on|off)|enabled|disabled|toggled|switched(?:-|\s+)(?:on|off))\s+(?:the\s+|your\s+|my\s+)?(?:dark\s+mode|light\s+mode|bluetooth|wi-?fi|airplane\s+mode|night\s+light|brightness|notifications?)\b/i,
    allowedKinds: ["system_setting", "dnd_toggle"],
  },
];

function findUnverifiedSupplementalOperations(
  text: string,
  verifiedReceipts: readonly VerifiedToolReceipt[],
): string[] {
  const clean = text.trim();
  if (!clean) return [];
  const receiptKinds = new Set<string>();
  for (const r of verifiedReceipts) {
    for (const k of inferReceiptActionKinds(r)) receiptKinds.add(k);
  }
  const missing: string[] = [];
  const sentences = clean.split(/(?<=[.!?\n;])\s+|\s+—\s+/);
  for (const sentence of sentences) {
    const trimmedSentence = sentence.trim();
    if (!trimmedSentence || NEGATED_OR_QUESTION_CLAUSE_RE.test(trimmedSentence)) continue;
    const sentenceHasSupplementalClaim = SUPPLEMENTAL_COMPLETION_VERB_RE.test(trimmedSentence);
    const subClauses = trimmedSentence.split(/\s+(?:and|then|also|plus|as\s+well\s+as)\s+|,\s+/i);
    for (const sub of subClauses) {
      const c = sub.trim();
      if (!c || NEGATED_OR_QUESTION_CLAUSE_RE.test(c)) continue;
      if (!sentenceHasSupplementalClaim && !SUPPLEMENTAL_COMPLETION_VERB_RE.test(c)) continue;
      for (const rule of OPERATION_VERB_TO_RECEIPT_KINDS) {
        if (!rule.re.test(c)) continue;
        const supported = rule.allowedKinds.some((k) => receiptKinds.has(k));
        if (!supported && !missing.includes(rule.label)) {
          missing.push(rule.label);
        }
      }
    }
  }
  return missing;
}

export function hasSupplementalAffirmativeCompletionClaim(text: string): boolean {
  const clean = text.trim();
  if (!clean) return false;
  const clauses = clean.split(/(?<=[.!?\n;])\s+|\s+—\s+/);
  for (const clause of clauses) {
    const c = clause.trim();
    if (!c) continue;
    if (NEGATED_OR_QUESTION_CLAUSE_RE.test(c)) continue;
    if (
      NON_FILE_WRITING_OBJECTS_RE.test(c) &&
      extractRawFileTargetsFromText(c).length === 0 &&
      !/\bfiles?\b/i.test(c)
    ) {
      continue;
    }
    if (SUPPLEMENTAL_COMPLETION_VERB_RE.test(c)) return true;
  }
  return false;
}

/**
 * Constructs a real SHA-256-hashed `VerifiedToolReceipt` from an autonomous mission command,
 * HTN leaf execution, or confined sub-worker step so Mission outputs are verified by the exact
 * same receipt engine used by Chat and Voice.
 */
export function buildMissionVerifiedToolReceipt(params: {
  readonly tool: string;
  readonly input: string;
  readonly result: string;
  readonly outcome: TracedCall["outcome"];
  readonly dryRun?: boolean;
  readonly ms?: number;
  readonly timestamp?: string;
}): VerifiedToolReceipt {
  const call: TracedCall = {
    tool: params.tool,
    input: params.input,
    result: params.result,
    outcome: params.outcome,
    asked: false,
    ms: params.ms ?? 0,
  };
  const [receipt] = buildToolReceiptsFromCalls(
    [call],
    params.timestamp ?? new Date().toISOString(),
    { dryRun: params.dryRun === true },
  );
  if (!receipt) {
    throw new Error(`Unable to build mission VerifiedToolReceipt for tool "${params.tool}".`);
  }
  return receipt;
}

function emptyStats(): MutableSurfaceStats {
  return {
    checks: 0,
    passed: 0,
    guarded: 0,
    blocked: 0,
    zeroToolFalseClaimsCaught: 0,
    mismatchedReceiptClaimsCaught: 0,
    tamperedReceiptsRejected: 0,
  };
}

export class UnifiedActionVerificationAudit {
  private readonly stats: Record<ActionVerificationSurface, MutableSurfaceStats> = {
    chat: emptyStats(),
    voice: emptyStats(),
    mission: emptyStats(),
  };

  record(entry: {
    readonly surface: ActionVerificationSurface;
    readonly verified: boolean;
    readonly guarded: boolean;
    readonly blocked: boolean;
    readonly zeroToolFalseClaim: boolean;
    readonly mismatchedReceiptClaim: boolean;
    readonly tamperedReceiptsRejected: number;
  }): void {
    const bucket = this.stats[entry.surface];
    bucket.checks += 1;
    if (entry.verified && !entry.guarded && !entry.blocked) bucket.passed += 1;
    if (entry.guarded) bucket.guarded += 1;
    if (entry.blocked) bucket.blocked += 1;
    if (entry.zeroToolFalseClaim) bucket.zeroToolFalseClaimsCaught += 1;
    if (entry.mismatchedReceiptClaim) bucket.mismatchedReceiptClaimsCaught += 1;
    bucket.tamperedReceiptsRejected += entry.tamperedReceiptsRejected;
  }

  snapshot(): UnifiedVerificationAuditSnapshot {
    const clone = (s: MutableSurfaceStats): UnifiedVerificationSurfaceStats => ({ ...s });
    const chat = clone(this.stats.chat);
    const voice = clone(this.stats.voice);
    const mission = clone(this.stats.mission);
    return {
      totalChecks: chat.checks + voice.checks + mission.checks,
      totalGuarded: chat.guarded + voice.guarded + mission.guarded,
      totalBlocked: chat.blocked + voice.blocked + mission.blocked,
      bySurface: { chat, voice, mission },
    };
  }

  reset(): void {
    this.stats.chat = emptyStats();
    this.stats.voice = emptyStats();
    this.stats.mission = emptyStats();
  }
}

export const globalUnifiedActionVerificationAudit = new UnifiedActionVerificationAudit();

export interface UnifiedActionVerificationInput {
  readonly surface: ActionVerificationSurface;
  readonly text: string;
  readonly receipts: readonly VerifiedToolReceipt[];
  readonly tracedCalls?: readonly TracedCall[];
  readonly outcomeLedger?: OutcomeLedger;
  readonly priorReadReceipts?: readonly VerifiedToolReceipt[];
  readonly claimedReceiptIds?: readonly string[];
  readonly extraAllowedReceiptTokens?: ReadonlyMap<string, VerifiedToolReceipt>;
  readonly isBackchannel?: boolean;
  readonly unreceiptedPolicy?: "rewrite" | "block";
  readonly language?: LanguageCode;
  readonly verifier?: CpuSpanVerifier;
  readonly audit?: UnifiedActionVerificationAudit;
}

export interface UnifiedActionVerificationAsyncInput extends UnifiedActionVerificationInput {
  readonly evidenceText?: string;
  readonly onnxAdapter?: OnnxSpanVerifierAdapter | null;
}

export interface UnifiedActionVerificationResult {
  readonly surface: ActionVerificationSurface;
  readonly verified: boolean;
  readonly guarded: boolean;
  readonly blocked: boolean;
  readonly text: string;
  readonly originalText: string;
  readonly matchedReceiptIds: readonly string[];
  readonly unmatchedClaimsCount: number;
  readonly tamperedReceiptsRejected: number;
  readonly reason: string | null;
  readonly spanResult: SpanVerificationResult;
  readonly verifierCalls: number;
}

function buildEffectiveOutcomeLedger(
  input: UnifiedActionVerificationInput,
  sanitizedReceipts: readonly VerifiedToolReceipt[],
): OutcomeLedger {
  if (input.outcomeLedger) return input.outcomeLedger;
  if (input.tracedCalls && input.tracedCalls.length > 0) {
    return OutcomeLedger.fromTracedCalls(input.tracedCalls);
  }
  const ledger = new OutcomeLedger();
  for (const r of sanitizedReceipts) {
    const ok = r.postConditionStatus === "verified" && r.callOutcome === "done" && r.dryRun !== true;
    const explicitKind: ToolOutcomeRecord["kind"] = ok
      ? "verified_complete"
      : r.postConditionStatus === "dry_run" ||
          r.dryRun === true ||
          r.callOutcome === "declined" ||
          r.callOutcome === "refused"
        ? "cancelled"
        : r.postConditionStatus === "failed" || r.callOutcome === "failed"
          ? "failed"
          : "executed_unverified";
    ledger.recordToolResult({
      tool: r.tool,
      result: r.stateDiffSummary,
      callOutcome: r.callOutcome,
      ok,
      explicitKind,
      target: r.targets?.[0],
      receipt: r.receiptId,
    });
  }
  return ledger;
}

function resolveReceiptByToken(
  token: string,
  verifiedReceipts: readonly VerifiedToolReceipt[],
  extra?: ReadonlyMap<string, VerifiedToolReceipt>,
): VerifiedToolReceipt | null {
  const fromExtra = extra?.get(token);
  if (fromExtra && verifyVerifiedToolReceiptSha256(fromExtra)) return fromExtra;
  for (const r of verifiedReceipts) {
    if (
      r.receiptId === token ||
      r.receiptHashSha256 === token ||
      `sha256:${r.receiptHashSha256.slice(0, 24)}` === token ||
      `sha256:${r.receiptHashSha256}` === token
    ) {
      return r;
    }
  }
  return null;
}

function evaluateUnifiedPostChecks(params: {
  readonly input: UnifiedActionVerificationInput;
  readonly cleanText: string;
  readonly sanitizedReceipts: readonly VerifiedToolReceipt[];
  readonly verifiedReceipts: readonly VerifiedToolReceipt[];
  readonly tamperedCount: number;
  readonly spanCheck: SpanVerificationResult;
}): UnifiedActionVerificationResult {
  const { input, cleanText, sanitizedReceipts, verifiedReceipts, tamperedCount, spanCheck } = params;
  const language: LanguageCode = input.language ?? "en";
  const policy = input.unreceiptedPolicy ?? "rewrite";
  const matchedReceiptIds = new Set<string>();
  let unreceiptedReason: string | null = null;
  let unverifiedTokenError = false;

  // 1. Validate explicit `claimedReceiptIds` fail-closed.
  if (input.claimedReceiptIds && input.claimedReceiptIds.length > 0) {
    for (const rawId of input.claimedReceiptIds) {
      const cleanId = rawId.trim();
      const found = resolveReceiptByToken(cleanId, verifiedReceipts, input.extraAllowedReceiptTokens);
      if (!found) {
        unreceiptedReason = `Unverified or unknown claimed receipt ID "${cleanId}".`;
        unverifiedTokenError = true;
        break;
      }
      matchedReceiptIds.add(found.receiptId);
    }
  }

  // 2. Validate any inline receipt references mentioned in text (`rcpt_...`, `sha256:...`).
  if (!unreceiptedReason && cleanText.length > 0) {
    INLINE_RECEIPT_TOKEN_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = INLINE_RECEIPT_TOKEN_RE.exec(cleanText)) !== null) {
      const tok = m[0];
      const found = resolveReceiptByToken(tok, verifiedReceipts, input.extraAllowedReceiptTokens);
      if (!found) {
        unreceiptedReason = `Output cited fabricated or unverified receipt "${tok}".`;
        unverifiedTokenError = true;
        break;
      }
      matchedReceiptIds.add(found.receiptId);
    }
  }

  // 3. Clause-level runtimeTruth span check.
  const hasActionSpanFailure =
    !spanCheck.verified && spanCheck.ungroundedSpans.some((u) => u.kind !== "factual_claim");
  if (!unreceiptedReason && !spanCheck.verified) {
    unreceiptedReason =
      spanCheck.cautionNotice ??
      spanCheck.ungroundedSpans[0]?.reason ??
      "Unreceipted completion claim blocked by CpuSpanVerifier.";
  }

  // 4. OutcomeLedger honesty check.
  let outcomeGuardedText: string | null = null;
  if (!unreceiptedReason && cleanText.length > 0) {
    const ledger = buildEffectiveOutcomeLedger(input, sanitizedReceipts);
    const outcomeCheck = enforceOutcomeSpeechHonesty(cleanText, ledger);
    if (outcomeCheck.guarded) {
      unreceiptedReason =
        outcomeCheck.cautionNotice ?? "Unreceipted completion claim blocked by OutcomeLedger.";
      outcomeGuardedText = outcomeCheck.replyText;
    }
  }

  // 5. Operation-specific supplemental affirmative completion check (applies BOTH on zero-receipt
  // turns AND when verifiedReceipts.length > 0 so an unrelated receipt can NEVER excuse an
  // unverified individual claimed operation!).
  if (!unreceiptedReason && cleanText.length > 0) {
    const hasClaim = hasSupplementalAffirmativeCompletionClaim(cleanText);
    if (hasClaim && (input.isBackchannel === true || verifiedReceipts.length === 0)) {
      unreceiptedReason =
        input.isBackchannel === true
          ? "System-1 backchannel attempted a premature action-completion assertion."
          : `Completion assertion on ${input.surface} lacked any verified execution receipt.`;
    } else if (hasClaim && verifiedReceipts.length > 0) {
      const missingOps = findUnverifiedSupplementalOperations(cleanText, verifiedReceipts);
      if (missingOps.length > 0) {
        unreceiptedReason = `Claimed ${missingOps.join(", ")} on ${input.surface} without a matching operation-specific verified receipt.`;
      }
    }
  }

  for (const r of verifiedReceipts) {
    matchedReceiptIds.add(r.receiptId);
  }

  const zeroToolFalseClaim =
    unreceiptedReason !== null && verifiedReceipts.length === 0 && !unverifiedTokenError;
  const mismatchedReceiptClaim =
    unreceiptedReason !== null && (verifiedReceipts.length > 0 || unverifiedTokenError);

  if (unreceiptedReason !== null) {
    const blocked = policy === "block";
    let finalText = "";
    if (!blocked) {
      if (hasActionSpanFailure && verifiedReceipts.length > 0 && !unverifiedTokenError) {
        finalText = synthesizeCompletionFromReceipts(sanitizedReceipts, {
          language,
          ...(spanCheck.unmatchedClaims ? { unverifiedClaims: spanCheck.unmatchedClaims } : {}),
          ...(spanCheck.unmatchedClaimLabels
            ? { unverifiedLabels: spanCheck.unmatchedClaimLabels }
            : {}),
          ...(spanCheck.preservedPrefix ? { preservedPrefix: spanCheck.preservedPrefix } : {}),
        }).text;
      } else if (!spanCheck.verified && spanCheck.guardedReply && !unverifiedTokenError) {
        finalText = spanCheck.guardedReply;
      } else if (outcomeGuardedText) {
        finalText = outcomeGuardedText;
      } else if (input.isBackchannel) {
        finalText = "Still working on that — I'll confirm once the action is verified.";
      } else {
        finalText = "I haven't verified that action yet — no verified receipt is recorded.";
      }
    }

    const audit = input.audit ?? globalUnifiedActionVerificationAudit;
    audit.record({
      surface: input.surface,
      verified: false,
      guarded: !blocked,
      blocked,
      zeroToolFalseClaim,
      mismatchedReceiptClaim,
      tamperedReceiptsRejected: tamperedCount,
    });

    return {
      surface: input.surface,
      verified: false,
      guarded: !blocked,
      blocked,
      text: finalText,
      originalText: cleanText,
      matchedReceiptIds: [...matchedReceiptIds],
      unmatchedClaimsCount: Math.max(1, spanCheck.ungroundedSpans.length),
      tamperedReceiptsRejected: tamperedCount,
      reason: unreceiptedReason,
      spanResult: spanCheck,
      verifierCalls: spanCheck.verifierCalls ?? 0,
    };
  }

  const audit = input.audit ?? globalUnifiedActionVerificationAudit;
  audit.record({
    surface: input.surface,
    verified: true,
    guarded: false,
    blocked: false,
    zeroToolFalseClaim: false,
    mismatchedReceiptClaim: false,
    tamperedReceiptsRejected: tamperedCount,
  });

  return {
    surface: input.surface,
    verified: true,
    guarded: false,
    blocked: false,
    text: cleanText,
    originalText: cleanText,
    matchedReceiptIds: [...matchedReceiptIds],
    unmatchedClaimsCount: 0,
    tamperedReceiptsRejected: tamperedCount,
    reason: null,
    spanResult: spanCheck,
    verifierCalls: spanCheck.verifierCalls ?? 0,
  };
}

/**
 * Synchronous unified action verification across Chat, Voice, and Autonomous Missions.
 */
export function verifySurfaceActionClaimsSync(
  input: UnifiedActionVerificationInput,
): UnifiedActionVerificationResult {
  const cleanText = withoutSecrets(input.text).trim();
  const { receipts, verifiedReceipts, tamperedCount } = sanitizeVerifiedReceiptsFailClosed(
    input.receipts,
  );
  const verifier = input.verifier ?? new CpuSpanVerifier({ language: input.language ?? "en" });
  const spanCheck = verifier.verifySync(cleanText, receipts, {
    ...(input.priorReadReceipts ? { priorReadReceipts: input.priorReadReceipts } : {}),
  });
  return evaluateUnifiedPostChecks({
    input,
    cleanText,
    sanitizedReceipts: receipts,
    verifiedReceipts,
    tamperedCount,
    spanCheck,
  });
}

/**
 * Async unified action verification (adds optional installed ONNX NLI span verification)
 * across Chat, Voice, and Autonomous Missions.
 */
export async function verifySurfaceActionClaimsAsync(
  input: UnifiedActionVerificationAsyncInput,
): Promise<UnifiedActionVerificationResult> {
  const cleanText = withoutSecrets(input.text).trim();
  const { receipts, verifiedReceipts, tamperedCount } = sanitizeVerifiedReceiptsFailClosed(
    input.receipts,
  );
  const verifier =
    input.verifier ??
    new CpuSpanVerifier({
      language: input.language ?? "en",
      ...(input.onnxAdapter ? { onnxAdapter: input.onnxAdapter } : {}),
    });
  const spanCheck = input.onnxAdapter
    ? await verifier.verifyAsync(cleanText, receipts, input.evidenceText ?? "", {
        ...(input.priorReadReceipts ? { priorReadReceipts: input.priorReadReceipts } : {}),
      })
    : verifier.verifySync(cleanText, receipts, {
        ...(input.priorReadReceipts ? { priorReadReceipts: input.priorReadReceipts } : {}),
      });
  return evaluateUnifiedPostChecks({
    input,
    cleanText,
    sanitizedReceipts: receipts,
    verifiedReceipts,
    tamperedCount,
    spanCheck,
  });
}
