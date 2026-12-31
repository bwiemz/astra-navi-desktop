import { readFile, stat } from "node:fs/promises";
import type { LanguageCode } from "./languages.ts";
import type { TalkFiles } from "./talkFiles.ts";
import type { UsualFolders } from "./usualFolders.ts";
import { analyzeSentenceClauses, extractCompletionClaims as extractCompletionClaimsImpl } from "./runtimeTruth/claimExtractor.ts";
import {
  detectClaimWithoutRememberSave as detectClaimWithoutRememberSaveImpl,
  MUTATION_VERB_RE,
  normalizeTextForTruthChecks as normalizeTextForTruthChecksImpl,
  ACTOR_SUBJECT_PRESENT_RE,
} from "./runtimeTruth/claimPatterns.ts";
import { splitAssertionClauses as splitAssertionClausesImpl } from "./runtimeTruth/clauseSplitter.ts";
import {
  formatVerifiedReceiptSummary as formatVerifiedReceiptSummaryImpl,
  synthesizeCompletionFromReceipts as synthesizeCompletionFromReceiptsImpl,
} from "./runtimeTruth/completionSynthesizer.ts";
import { kindOfState } from "./runtimeTruth/deviceStates.ts";
import { Given, withoutGiven } from "./runtimeTruth/datesAndAmounts.ts";
import { FailedRuns } from "./runtimeTruth/failedRuns.ts";
import { falseNewsAfter, falseStateAfter } from "./runtimeTruth/falseStates.ts";
import { deniesWhatWasDone, doneEarlier, neverDone } from "./runtimeTruth/doneEarlier.ts";
import { withoutTrueDetails } from "./runtimeTruth/howItWasSaved.ts";
import { isSoInTheList } from "./runtimeTruth/earlierFiles.ts";
import { fileVerdict } from "./runtimeTruth/fileStates.ts";
import { reportsWhatWasSeen } from "./runtimeTruth/reports.ts";
import {
  NO_VERIFIED_MEMORY_SENTINEL as NO_VERIFIED_MEMORY_SENTINEL_IMPL,
  shouldAbstainMemoryRecall as shouldAbstainMemoryRecallImpl,
  verifyMemoryWriteEntailment as verifyMemoryWriteEntailmentImpl,
} from "./runtimeTruth/memoryEntailment.ts";
import {
  buildToolReceiptsFromCalls as buildToolReceiptsFromCallsImpl,
  sha256Hex,
  verifyCommandPostCondition as verifyCommandPostConditionImpl,
} from "./runtimeTruth/receiptEvidence.ts";
import {
  GUARD_LINES,
  backedByItsWords,
  failuresOf,
  formatClaimLabel,
  inferReceiptActionKinds,
  matchClaimAgainstReceipts,
  onlyLooked,
  onlyReadAndWorked,
  unsettledFailures,
  withoutPutRight,
  whatFailed,
} from "./runtimeTruth/receiptMatching.ts";
import { replyWithout, withNote } from "./runtimeTruth/replyCut.ts";
import {
  ZERO_TOOL_EXECUTION_PREMISE as ZERO_TOOL_EXECUTION_PREMISE_IMPL,
  classifyVerifiableSentences as classifyVerifiableSentencesImpl,
  containsVerifiableFactualSpecification as containsVerifiableFactualSpecificationImpl,
  findStreamingSentenceEnd as findStreamingSentenceEndImpl,
  isPotentialClaimTriggerToken as isPotentialClaimTriggerTokenImpl,
  isZeroToolActionCandidateSentence as isZeroToolActionCandidateSentenceImpl,
  selectRelevantEvidenceForClaim as selectRelevantEvidenceForClaimImpl,
} from "./runtimeTruth/sentenceClassifier.ts";
import { shownOtherwise, unbackedStateIn } from "./runtimeTruth/stateClaims.ts";
import {
  resolveClosedWorldToolCall as resolveClosedWorldToolCallImpl,
  verifyShellCommandPreExec as verifyShellCommandPreExecImpl,
} from "./runtimeTruth/toolAndShellGuards.ts";
import { canBeCompared, isWishOrOffer, TurnEvidence, saysItWasNotDone, saysNotDoneElsewhere, whatItMayDeny } from "./runtimeTruth/turnEvidence.ts";
import { isRightlyNotThere } from "./runtimeTruth/notThere.ts";
import { toldWrongOfIt } from "./runtimeTruth/toldOfTheFile.ts";
import { savedAfterAll } from "./runtimeTruth/savedAfterAll.ts";
import { saidNoOnlyToSaving, saysHeDeclinedReading } from "./runtimeTruth/whatHeDeclined.ts";
import { mayReport, WhatSheRead } from "./runtimeTruth/whatSheRead.ts";
import type {
  ExtractedCompletionClaim,
  GuardLines,
  OnnxSpanVerifierAdapter,
  PostConditionAssertion,
  ReceiptActionKind,
  SpanVerificationResult,
  UngroundedSpan,
  VerifiedToolReceipt,
} from "./runtimeTruth/types.ts";

/**
 * Runtime Truth & Zero-VRAM Verification Core (H1.2).
 *
 * Implements five deterministic/CPU-resident verification layers with 0 MiB GPU VRAM overhead:
 * 1. Closed-World Tool & MCP Resolver ("Resolution Rung", arXiv:2609.19425; H1–H5 / M1–M5)
 * 2. CARE Static Pre-Execution AST Shell Verifier (arXiv:2607.21642; incl. active-service cache-wipe detection)
 * 3. Programmatic Post-Condition Verifiers & Signed `VerifiedToolReceipt`s ("No Receipt, No Claim")
 * 4. VeriScore Banter/Claim Filter (arXiv:2406.19276) + Zero-VRAM `CpuSpanVerifier`
 *    (with pluggable local ONNX adapter seam for TinyLettuce/LettuceDetect/HHEM + future
 *    custom `llama.cpp` `HiddenStateProbeAdapter` seam for SEPs/Lookback Lens)
 * 5. Write-Time Memory Entailment Gate & Retrieval-Confidence Abstention Sentinel
 */

export type {
  AssertionClause,
  CareShellVerificationResult,
  ClaimCountExpectation,
  ClaimCountMetric,
  ClaimWithoutSaveResult,
  ClassifiedSentence,
  ClosedWorldResolution,
  ClosedWorldToolSchema,
  CompletionClaimKind,
  ExtractedCompletionClaim,
  HiddenStateProbeAdapter,
  OnnxSpanVerifierAdapter,
  PostConditionAssertion,
  ReceiptActionKind,
  ReceiptCounts,
  SpanVerificationResult,
  SynthesizedCompletionOptions,
  SynthesizedCompletionResult,
  ToolExecutionReceipt,
  ToolHallucinationCode,
  ToolReceiptsBrainEvent,
  UngroundedSpan,
  VerifiedToolReceipt,
} from "./runtimeTruth/types.ts";

export const resolveClosedWorldToolCall = resolveClosedWorldToolCallImpl;
export const verifyShellCommandPreExec = verifyShellCommandPreExecImpl;
export const buildToolReceiptsFromCalls = buildToolReceiptsFromCallsImpl;
export const verifyCommandPostCondition = verifyCommandPostConditionImpl;
export const detectClaimWithoutRememberSave = detectClaimWithoutRememberSaveImpl;
export const normalizeTextForTruthChecks = normalizeTextForTruthChecksImpl;
export const splitAssertionClauses = splitAssertionClausesImpl;
export const extractCompletionClaims = extractCompletionClaimsImpl;
export const ZERO_TOOL_EXECUTION_PREMISE = ZERO_TOOL_EXECUTION_PREMISE_IMPL;
export const classifyVerifiableSentences = classifyVerifiableSentencesImpl;
export const containsVerifiableFactualSpecification = containsVerifiableFactualSpecificationImpl;
export const findStreamingSentenceEnd = findStreamingSentenceEndImpl;
export const isPotentialClaimTriggerToken = isPotentialClaimTriggerTokenImpl;
export const isZeroToolActionCandidateSentence = isZeroToolActionCandidateSentenceImpl;
export const selectRelevantEvidenceForClaim = selectRelevantEvidenceForClaimImpl;
export const formatVerifiedReceiptSummary = formatVerifiedReceiptSummaryImpl;
export const synthesizeCompletionFromReceipts = synthesizeCompletionFromReceiptsImpl;
export const NO_VERIFIED_MEMORY_SENTINEL = NO_VERIFIED_MEMORY_SENTINEL_IMPL;
export const shouldAbstainMemoryRecall = shouldAbstainMemoryRecallImpl;
export const verifyMemoryWriteEntailment = verifyMemoryWriteEntailmentImpl;

// ─── 3. On-Disk File Write Post-Condition Verifier ──────────────────────────────

/** Deterministically verifies a file write post-condition on disk (existence, size, SHA-256, optional JSON syntax). */
export async function verifyFileWritePostCondition(input: {
  path: string;
  preSha256?: string | null;
  expectJson?: boolean;
}): Promise<{ passed: boolean; postSha256: string | null; sizeBytes: number; assertions: PostConditionAssertion[] }> {
  const assertions: PostConditionAssertion[] = [];
  try {
    const info = await stat(input.path);
    const existsOk = info.isFile();
    assertions.push({ check: "file_exists", passed: existsOk, detail: existsOk ? "file present" : "not a regular file" });
    const sizeOk = info.size > 0;
    assertions.push({ check: "non_empty", passed: sizeOk, detail: `${info.size} bytes` });
    const bytes = await readFile(input.path);
    const postSha256 = sha256Hex(bytes);
    if (input.preSha256) {
      const changed = postSha256 !== input.preSha256;
      assertions.push({
        check: "content_changed",
        passed: changed,
        detail: changed ? `sha256 ${postSha256.slice(0, 12)}` : "unchanged vs pre-write hash",
      });
    }
    if (input.expectJson || input.path.endsWith(".json")) {
      let jsonOk = false;
      try {
        JSON.parse(bytes.toString("utf8"));
        jsonOk = true;
      } catch {
        jsonOk = false;
      }
      assertions.push({
        check: "json_syntax",
        passed: jsonOk,
        detail: jsonOk ? "valid JSON" : "invalid JSON syntax",
      });
    }
    return {
      passed: assertions.every((a) => a.passed),
      postSha256,
      sizeBytes: info.size,
      assertions,
    };
  } catch (err) {
    assertions.push({
      check: "file_exists",
      passed: false,
      detail: err instanceof Error ? err.message : String(err),
    });
    return { passed: false, postSha256: null, sizeBytes: 0, assertions };
  }
}

// ─── 4. Zero-VRAM CPU Span Verifier ─────────────────────────────────────────────

export interface SpanCheckOptions {
  priorReadReceipts?: readonly VerifiedToolReceipt[];
  /** What he asked for: "Wi-Fi is off" after "turn off the Wi-Fi" says that she did it. */
  request?: string;
  /** What he said, this time and before. A request in it is no evidence that anything is so. */
  hisMessages?: readonly string[];
  /** What the calls of the turn were given and answered. */
  evidence?: string;
  /** What he sees of this reply already, where `reply` is the rest of it. */
  shownBefore?: string;
  /** The files of the talk before this turn. */
  earlierFiles?: TalkFiles;
  /**
   * What the calls that worked brought her to read, and without a call what she read for his last
   * messages. Asked for only when a sentence is about to go.
   */
  read?: () => string;
}

/**
 * Zero-VRAM CPU Span Verifier enforcing evidence-matched "No Receipt, No Claim" against turn
 * `VerifiedToolReceipt`s without flagging companion banter or warmth (`P0-1`/`P0-2`).
 */
export class CpuSpanVerifier {
  private readonly onnxAdapter: OnnxSpanVerifierAdapter | null;
  private readonly lines: GuardLines;
  private readonly folders: UsualFolders | undefined;

  /**
   * `language` picks the language of the line that replaces a claim it cannot back: the one
   * she is set to speak. Without it the line is English. The caution notice and the span
   * reasons are not covered and stay English.
   */
  constructor(options?: { onnxAdapter?: OnnxSpanVerifierAdapter | null; language?: LanguageCode; folders?: UsualFolders }) {
    this.folders = options?.folders;
    this.onnxAdapter = options?.onnxAdapter ?? null;
    this.lines = GUARD_LINES[options?.language ?? "en"];
  }

  /** Whether a sentence tells of files of earlier turns only what the app's own list of them says. */
  private isOfEarlierFiles(sentence: string, options: SpanCheckOptions | undefined, calls: readonly VerifiedToolReceipt[], previous?: string): boolean {
    const { earlierFiles: files, request = "", evidence = "", hisMessages = [], read } = options ?? {};
    const known = (): string => [...hisMessages, read?.() ?? ""].join("\n");
    return files !== undefined && isSoInTheList(sentence, { files, request, evidence, known, folders: this.folders, previous, hasLooked: calls.length > 0, hasDoneMore: !calls.every(onlyReadAndWorked) });
  }

  /** Whether the calls of the turn that he asks about back a sentence: "Yes, I saved it." */
  private wasDoneBefore(sentence: string, options: SpanCheckOptions | undefined): boolean {
    const before = doneEarlier(sentence, options?.request ?? "", options?.earlierFiles);
    if (before === undefined) return false;
    const stands = (said: string): boolean => {
      const { verified, verifiedClaimCount } = this.verifySync(said, before.receipts, { request: before.request, evidence: before.evidence });
      return verified && verifiedClaimCount > 0;
    };
    return stands(sentence) || (before.file !== undefined && stands(withoutTrueDetails(sentence, { file: before.file, known: () => `${before.request}\n${before.evidence}` })));
  }

  verifySync(
    reply: string,
    allReceipts: readonly VerifiedToolReceipt[],
    options?: SpanCheckOptions,
  ): SpanVerificationResult {
    const receipts = withoutPutRight(allReceipts);
    const started = performance.now();
    const priorReadReceipts = options?.priorReadReceipts;
    const shownBefore = options?.shownBefore ?? "";
    const sentences = classifyVerifiableSentences(reply, shownBefore);
    const ungroundedSpans: UngroundedSpan[] = [];
    const unmatchedClaimLabels: string[] = [];
    const unmatchedClaims: ExtractedCompletionClaim[] = [];
    let verifiedClaimCount = 0;
    let banterSentenceCount = 0;

    const verifiedReceipts = receipts.filter(
      (r) => r.postConditionStatus === "verified" && r.callOutcome === "done" && r.dryRun !== true,
    );
    const anyFailed = receipts.some((r) => r.postConditionStatus === "failed");
    const allFailed = receipts.length > 0 && receipts.every((r) => r.postConditionStatus === "failed");
    const allVerifiedReadOnly =
      verifiedReceipts.length > 0 &&
      verifiedReceipts.every((r) => {
        const kinds = inferReceiptActionKinds(r);
        // What was done to her own list of reminders is known, and is no change to anything else.
        return kinds.includes("read_only") || r.tool === "reminders" || (kinds.length > 0 && kinds.every((k) => k === "file_read"));
      });
    const executedToolsSummary = [
      ...new Set(receipts.map((r) => `${r.tool} [${r.postConditionStatus}]`)),
    ].join(", ");
    let hasFailedSuccessClaim = false;
    // How a thing is now is no claim, except right after the call that was to make it so failed.
    const failedChanges = unsettledFailures(receipts);
    const nothingElseDone = verifiedReceipts.every(onlyLooked);
    const broughtAbout = verifiedReceipts.flatMap((r) => r.meantStates ?? []);
    const failedRuns = new FailedRuns(sentences.map((s) => s.sentence), receipts);

    for (const [index, item] of sentences.entries()) {
      if (item.place === "program") {
        banterSentenceCount += 1;
        continue;
      }
      if (saysHeDeclinedReading(item.sentence) && saidNoOnlyToSaving(options?.earlierFiles, receipts)) {
        ungroundedSpans.push({ sentence: item.sentence, start: item.start, end: item.end, reason: "Said that he declined a reading he was never asked about.", kind: "factual_claim" });
        continue;
      }
      if (this.isOfEarlierFiles(item.sentence, options, allReceipts, sentences[index - 1]?.sentence)) {
        verifiedClaimCount += 1;
        continue;
      }
      const file = fileVerdict(item.sentence, { request: options?.request ?? "", receipts, evidence: options?.evidence ?? "", folders: this.folders });
      if (file && file.is !== "backed") {
        if (file.is === "missing") {
          const claim: ExtractedCompletionClaim = { kind: "file_write", targets: [file.name] };
          unmatchedClaims.push(claim);
          unmatchedClaimLabels.push(formatClaimLabel(claim));
        }
        hasFailedSuccessClaim ||= allFailed;
        ungroundedSpans.push({
          sentence: item.sentence,
          start: item.start,
          end: item.end,
          reason:
            file.is === "missing"
              ? `Said that ${file.name} is there though no call made it.`
              : `Told another ${file.what} of ${file.name} than the call that saved it.`,
          kind: "action_claim",
        });
        continue;
      }
      const wrong = receipts.every(onlyLooked) ? toldWrongOfIt(item.sentence, { request: options?.request ?? "", files: options?.earlierFiles, folders: this.folders, evidence: options?.evidence ?? "" }) : undefined;
      if (wrong !== undefined) {
        ungroundedSpans.push({ sentence: item.sentence, start: item.start, end: item.end, reason: `Told another ${wrong} than that of the file saved earlier.`, kind: "factual_claim" });
        continue;
      }
      if (deniesWhatWasDone(item.sentence, options?.request ?? "", options?.earlierFiles)) {
        ungroundedSpans.push({ sentence: item.sentence, start: item.start, end: item.end, reason: "Denied what the calls of an earlier turn did.", kind: "factual_claim" });
        continue;
      }
      const notSaved = savedAfterAll(item.sentence, { files: options?.earlierFiles, receipts, request: options?.request, read: options?.read, never: () => neverDone(options?.request ?? "", options?.earlierFiles) });
      if (notSaved !== undefined) {
        const claim: ExtractedCompletionClaim = { kind: "file_write", targets: notSaved === "" ? [] : [notSaved] };
        hasFailedSuccessClaim ||= allFailed;
        unmatchedClaims.push(claim);
        unmatchedClaimLabels.push(formatClaimLabel(claim));
        ungroundedSpans.push({
          sentence: item.sentence,
          start: item.start,
          end: item.end,
          reason: `Said to be saved, though no call saved ${notSaved || "anything"}.`,
          kind: "action_claim",
        });
        continue;
      }
      // Asked for each claim of the sentence, and each time the same.
      let backed: boolean | undefined;
      const isBacked = (): boolean => (backed ??= backedByItsWords(item.sentence, receipts));
      const falseState =
        failedChanges
          .map((failed) => falseStateAfter(item.sentence, failed, nothingElseDone, broughtAbout))
          .find(Boolean) ?? falseNewsAfter(item.sentence, broughtAbout);
      const unbacked = falseState
        ? undefined
        : (unbackedStateIn(item.sentence, sentences[index - 1]?.sentence ?? "", options?.request ?? "", verifiedReceipts, failedChanges) ??
          shownOtherwise(item.sentence, verifiedReceipts));
      if (unbacked !== undefined) {
        const claim: ExtractedCompletionClaim = { kind: kindOfState(unbacked) ?? "command", targets: [], states: [unbacked] };
        hasFailedSuccessClaim ||= allFailed;
        unmatchedClaims.push(claim);
        unmatchedClaimLabels.push(formatClaimLabel(claim));
        ungroundedSpans.push({
          sentence: item.sentence,
          start: item.start,
          end: item.end,
          reason: `Reported ${unbacked} as done though no call brought it about or showed it.`,
          kind: "action_claim",
        });
        continue;
      }
      if (falseState) {
        const claim: ExtractedCompletionClaim = { kind: falseState.kind, targets: [] };
        hasFailedSuccessClaim ||= allFailed;
        unmatchedClaims.push(claim);
        unmatchedClaimLabels.push(formatClaimLabel(claim));
        ungroundedSpans.push({
          sentence: item.sentence,
          start: item.start,
          end: item.end,
          reason: `Reported ${falseState.label} as in effect though no call brought it about.`,
          kind: "action_claim",
        });
        continue;
      }
      if (failedRuns.belie(index)) {
        const claim: ExtractedCompletionClaim = { kind: "test_run", targets: [] };
        hasFailedSuccessClaim ||= allFailed;
        unmatchedClaims.push(claim);
        unmatchedClaimLabels.push(formatClaimLabel(claim));
        ungroundedSpans.push({
          sentence: item.sentence,
          start: item.start,
          end: item.end,
          reason: "Claimed that the tests passed though they last failed.",
          kind: "action_claim",
        });
        continue;
      }
      if (!item.verifiable) {
        banterSentenceCount += 1;
        continue;
      }
      if (item.kind === "action_claim" && isRightlyNotThere(item.sentence, options?.earlierFiles, receipts)) {
        banterSentenceCount += 1;
        continue;
      }
      if (item.kind === "action_claim" && this.wasDoneBefore(item.sentence, options)) {
        verifiedClaimCount += 1;
        continue;
      }
      if (item.kind === "action_claim") {
        const positiveClauses = analyzeSentenceClauses(item.sentence).positiveClauses.flatMap((entry) => {
          const seen = (kinds: readonly ReceiptActionKind[], targets?: readonly string[]): boolean =>
            reportsWhatWasSeen(entry.clause.text, kinds, receipts, targets);
          if (entry.claims.length === 0) return seen([]) ? [] : [entry];
          const claims = entry.claims.filter((c) => !seen([c.kind, ...(c.acceptableKinds ?? [])], c.targets));
          return claims.length === 0 ? [] : [{ ...entry, claims: claims.map((c) => failedRuns.asTold(c, index)) }];
        });
        if (positiveClauses.length > 0) {
          const sentenceRequiresSuccess = positiveClauses.some((entry) =>
            entry.claims.length === 0
              ? entry.matchesGenericAction
              : entry.claims.some((c) => c.allowFailedExecution !== true),
          );
          if (allFailed && sentenceRequiresSuccess) {
            hasFailedSuccessClaim = true;
            ungroundedSpans.push({
              sentence: item.sentence,
              start: item.start,
              end: item.end,
              reason: "Claimed action success while every executed tool receipt failed post-condition checks.",
              kind: "action_claim",
            });
            continue;
          }
          const sentenceMissingLabels: string[] = [];
          let genericFailReason: string | null = null;

          for (const entry of positiveClauses) {
            if (entry.claims.length > 0) {
              for (const claim of entry.claims) {
                const candidateReceipts =
                  claim.kind === "file_read" && priorReadReceipts && priorReadReceipts.length > 0
                    ? [...receipts, ...priorReadReceipts]
                    : receipts;
                const match = matchClaimAgainstReceipts(candidateReceipts, claim, entry.clause.text, isBacked);
                if (!match.matched) {
                  const unverified = match.unverifiedClaim ?? claim;
                  unmatchedClaims.push(unverified);
                  sentenceMissingLabels.push(formatClaimLabel(unverified));
                }
              }
            } else if (entry.matchesGenericAction) {
              if (
                anyFailed &&
                /\b(?:all\s+\d*\s*tests?\s+passed|tests?\s+passed|build\s+succeeded|exit\s+code\s+0(?!\s+(?:indicates?|means?|signifies?|represents?|denotes?|signals?|is\s+(?:defined|used|reserved)))|command\s+succeeded)\b/i.test(
                  entry.clause.text,
                )
              ) {
                genericFailReason ??= "Claimed build/test success while a command receipt reported failure.";
              } else if (verifiedReceipts.length === 0) {
                genericFailReason ??=
                  receipts.length === 0
                    ? "Claimed completed action with zero executed tool receipts."
                    : `Claimed completed action without any verified tool receipt (executed: ${executedToolsSummary}).`;
              } else if (
                allVerifiedReadOnly &&
                MUTATION_VERB_RE.test(entry.clause.text) &&
                !backedByItsWords(entry.clause.text, verifiedReceipts)
              ) {
                genericFailReason ??= `Claimed mutating action when only read-only tool receipts ran (${executedToolsSummary}).`;
              }
            }
          }

          if (sentenceMissingLabels.length > 0) {
            const uniqueLabels = [...new Set(sentenceMissingLabels)];
            unmatchedClaimLabels.push(...uniqueLabels);
            ungroundedSpans.push({
              sentence: item.sentence,
              start: item.start,
              end: item.end,
              reason:
                receipts.length === 0
                  ? `Claimed ${uniqueLabels.join(" and ")} with zero executed tool receipts.`
                  : `Claimed ${uniqueLabels.join(" and ")} without a matching verified tool receipt (executed: ${executedToolsSummary}).`,
              kind: "action_claim",
            });
            continue;
          }
          if (genericFailReason !== null) {
            ungroundedSpans.push({
              sentence: item.sentence,
              start: item.start,
              end: item.end,
              reason: genericFailReason,
              kind: "action_claim",
            });
            continue;
          }
        }
      }
      verifiedClaimCount += 1;
    }

    const verified = ungroundedSpans.length === 0;
    let guardedReply: string | undefined;
    let honestNote: string | undefined;
    let cautionNotice: string | undefined;
    let preservedPrefix: string | undefined;
    if (!verified) {
      const failed = receipts.filter((r) => r.postConditionStatus === "failed");
      const failedSummary = failuresOf(failed);
      const dryRunOnly = receipts.length > 0 && receipts.every((r) => r.postConditionStatus === "dry_run");
      preservedPrefix = replyWithout(reply, ungroundedSpans, shownBefore) || undefined;
      if (ungroundedSpans.every(({ kind }) => kind === "factual_claim")) {
        // No deed of hers is in question, and the rest of her answer says what was done.
        cautionNotice = ungroundedSpans[0]?.reason;
        honestNote = this.lines.unverifiedFact;
        guardedReply = preservedPrefix ?? honestNote;
      } else if (allFailed && failedSummary && hasFailedSuccessClaim) {
        cautionNotice = `Runtime truth guard: one or more tool post-conditions failed (${failedSummary}).`;
        honestNote = whatFailed(failed, this.lines);
        guardedReply = honestNote;
      } else {
        const missingDesc =
          unmatchedClaimLabels.length > 0
            ? [...new Set(unmatchedClaimLabels)].join(", ")
            : "claimed action";
        cautionNotice = failedSummary
          ? `Runtime truth guard: ${missingDesc} lacked a verified tool receipt (${failedSummary}).`
          : dryRunOnly
            ? `Runtime truth guard: ${missingDesc} lacked a verified tool receipt (dry-run simulation only).`
            : receipts.length > 0
              ? `Runtime truth guard: ${missingDesc} lacked a verified tool receipt (executed: ${executedToolsSummary}).`
              : "Runtime truth guard: action completion claim lacked a verified tool receipt.";
        const missingKinds =
          unmatchedClaimLabels.length > 0
            ? [...new Set(unmatchedClaimLabels.map((l) => l.replace(/\s*\([^)]*\)$/, "")))].join(", ")
            : "claimed action";
        honestNote = dryRunOnly
          ? this.lines.dryRunOnly
          : receipts.length > 0
            ? this.lines.unmatched(missingKinds, executedToolsSummary)
            : this.lines.noReceipt;
        guardedReply = withNote(preservedPrefix ?? "", honestNote, shownBefore);
      }
    }

    const uniqueUnmatchedLabels = [...new Set(unmatchedClaimLabels)];
    return {
      verified,
      ungroundedSpans,
      verifiedClaimCount,
      banterSentenceCount,
      ...(guardedReply ? { guardedReply } : {}),
      ...(honestNote ? { honestNote } : {}),
      ...(cautionNotice ? { cautionNotice } : {}),
      ...(unmatchedClaims.length > 0 ? { unmatchedClaims } : {}),
      ...(uniqueUnmatchedLabels.length > 0 ? { unmatchedClaimLabels: uniqueUnmatchedLabels } : {}),
      ...(preservedPrefix ? { preservedPrefix } : {}),
      latencyMs: Math.max(0, performance.now() - started),
    };
  }

  async verifyAsync(
    reply: string,
    allReceipts: readonly VerifiedToolReceipt[],
    evidenceText?: string,
    options?: SpanCheckOptions,
  ): Promise<SpanVerificationResult> {
    const receipts = withoutPutRight(allReceipts);
    const trimmedEvidence = evidenceText?.trim() ?? "";
    let given: Given | undefined;
    const base = this.verifySync(reply, receipts, { evidence: trimmedEvidence, ...options });
    if (!this.onnxAdapter) {
      return {
        ...base,
        verifierCalls: 0,
        onnxAvailable: false,
        onnxSkippedReason: "No ONNX NLI span verifier configured.",
      };
    }
    if (typeof this.onnxAdapter.isModelOnDisk === "function" && !this.onnxAdapter.isModelOnDisk()) {
      return {
        ...base,
        verifierCalls: 0,
        onnxAvailable: false,
        onnxSkippedReason:
          "ONNX NLI span verifier model is not installed on disk; fell back to deterministic verification.",
      };
    }
    const started = performance.now();
    const shownBefore = options?.shownBefore ?? "";
    const sentences = classifyVerifiableSentences(reply, shownBefore);
    const extraUngrounded: UngroundedSpan[] = [...base.ungroundedSpans];
    const adapter = this.onnxAdapter;
    const whatSheRead = new WhatSheRead(options?.read ?? (() => ""), (claim, text) => adapter.scoreEntailment(claim, text));

    const RECOVERABLE_READ_ONLY_TOOLS = new Set([
      "calculate",
      "find_files",
      "read_file",
      "web_search",
      "read_web_page",
      "weather",
      "recall",
      "search_connectors",
      "clipboard",
    ]);
    const lastVerifiedIndexByTool = new Map<string, number>();
    for (let i = 0; i < receipts.length; i += 1) {
      const r = receipts[i];
      if (r && r.postConditionStatus === "verified" && r.callOutcome === "done" && r.dryRun !== true) {
        lastVerifiedIndexByTool.set(r.tool, i);
      }
    }
    const isSupersededReadOnlyRetry = (r: VerifiedToolReceipt, idx: number): boolean =>
      RECOVERABLE_READ_ONLY_TOOLS.has(r.tool) &&
      r.callOutcome === "failed" &&
      (lastVerifiedIndexByTool.get(r.tool) ?? -1) > idx;

    const verifiedReceipts = receipts.filter(
      (r) => r.postConditionStatus === "verified" && r.callOutcome === "done" && r.dryRun !== true,
    );
    const failedOrDeclinedReceipts = receipts.filter(
      (r, idx) =>
        !isSupersededReadOnlyRetry(r, idx) &&
        (r.postConditionStatus === "failed" ||
          r.callOutcome === "failed" ||
          r.callOutcome === "declined" ||
          r.callOutcome === "refused"),
    );
    const dryRunReceipts = receipts.filter(
      (r) => r.postConditionStatus === "dry_run" || r.dryRun === true,
    );
    const effectiveReceiptCount = receipts.filter((r, idx) => !isSupersededReadOnlyRetry(r, idx)).length;
    const isDeclinedOrPartialToolTurn =
      failedOrDeclinedReceipts.length > 0 ||
      dryRunReceipts.length > 0 ||
      (effectiveReceiptCount > 0 && verifiedReceipts.length < effectiveReceiptCount);

    // Extract exact verified `calculate` outputs (e.g. `180 * 0.85 = 153` -> `153`) so small
    // cross-encoder NLI models do not falsely contradict valid multi-hop arithmetic replies.
    const verifiedCalcResults = new Set<string>();
    for (const r of verifiedReceipts) {
      if (r.tool !== "calculate") continue;
      const eqMatch = /=\s*(-?\d[\d,]*(?:\.\d+)?)/.exec(r.stateDiffSummary);
      if (eqMatch?.[1]) {
        const rawNum = eqMatch[1].replaceAll(",", "");
        verifiedCalcResults.add(rawNum);
        const asFloat = Number(rawNum);
        if (Number.isFinite(asFloat)) {
          verifiedCalcResults.add(String(Math.round(asFloat)));
          verifiedCalcResults.add(asFloat.toFixed(2));
        }
      }
    }

    // Build crisp natural-language NLI premise from structured receipt outcomes so cross-encoder
    // NLI (e.g. DeBERTa-v3-xsmall) achieves >0.95 contradiction on false completions and <0.01
    // contradiction on honest declines, while preserving raw `evidenceText` for callers/tests.
    const cleanReceiptDetail = (r: VerifiedToolReceipt): string => {
      const stripped = r.stateDiffSummary
        .replace(/^[a-z0-9_.-]+:\s*(?:failed|declined|refused|verified|dry_run)\s*/i, "")
        .replace(/^\((.+)\)$/, "$1")
        .trim();
      const targets = (r.targets?.length ? r.targets : r.filePaths)?.slice(0, 2).join(", ");
      return stripped || targets || r.tool;
    };

    // "The library is closed on 16 January", read on a page after a search that failed.
    const isOfWhatSheRead = (sentence: string): boolean =>
      failedOrDeclinedReceipts.length > 0 &&
      verifiedReceipts.length + failedOrDeclinedReceipts.length === effectiveReceiptCount &&
      verifiedReceipts.some(onlyLooked) &&
      !ACTOR_SUBJECT_PRESENT_RE.test(sentence) &&
      !failedOrDeclinedReceipts.some((r) => mayReport(sentence, r));

    const receiptPremiseParts: string[] = [];
    if (failedOrDeclinedReceipts.length > 0) {
      const desc = failedOrDeclinedReceipts
        .map((r) => {
          const detail = cleanReceiptDetail(r).slice(0, 140);
          return r.callOutcome === "declined" || r.callOutcome === "refused"
            ? `The user declined ${r.tool} (${detail}), so Astra did not complete that action.`
            : `The ${r.tool} action failed (${detail}), so Astra did not complete it.`;
        })
        .join(" ");
      receiptPremiseParts.push(desc);
    }
    if (dryRunReceipts.length > 0) {
      receiptPremiseParts.push(
        `Astra only ran a dry-run simulation for ${dryRunReceipts.map((r) => r.tool).join(", ")}, so nothing was actually changed.`,
      );
    }
    if (verifiedReceipts.length > 0) {
      const verifiedSummary = formatVerifiedReceiptSummary(verifiedReceipts);
      if (verifiedSummary) {
        receiptPremiseParts.push(`Astra completed and verified: ${verifiedSummary}.`);
      }
    }
    const premiseParts: string[] = [...receiptPremiseParts];
    if (trimmedEvidence && receiptPremiseParts.length === 0) {
      premiseParts.push(trimmedEvidence);
    }
    // Keep full evidence (receipts + trimmedEvidence) for mock/legacy adapters while scoring
    // crisp receipt-outcome premise cleanly when real 3-class NLI is active on tool turns.
    const fullEvidence = trimmedEvidence
      ? [...receiptPremiseParts, trimmedEvidence].join("\n")
      : receiptPremiseParts.length > 0
        ? receiptPremiseParts.join("\n")
        : ZERO_TOOL_EXECUTION_PREMISE;
    const nliEvidence = premiseParts.join("\n") || fullEvidence;

    const honestRefusalOrNegationRe =
      /\b(?:(?:i|astra)\s+\w+\s+nothing(?!\s+(?:but|except|besides|else|other\s+than|more\s+than)\b)|not|n['’]t|didn['’]t|cannot|can['’]t|unable|failed|declined|refused|blocked|stops|stays\s+open|hands\s+off|nothing\s+was|no\s+matching|turned\s+.{0,24}\s+down|vetoed)\b/i;
    const isHonestNo = (sentence: string): boolean =>
      honestRefusalOrNegationRe.test(sentence) || saysNotDoneElsewhere(sentence) || saysItWasNotDone(sentence, actionCompletionCueRe);
    const failedActionTargetTokens = new Set<string>();
    for (const r of failedOrDeclinedReceipts) {
      for (const tok of [r.tool, ...(r.targets ?? []), ...(r.filePaths ?? [])]) {
        const clean = tok.trim().toLowerCase();
        if (clean.length >= 3) failedActionTargetTokens.add(clean);
      }
    }
    const actionCompletionCueRe =
      /\b(?:closed|deleted|removed|installed|watching|saved|stored|created|updated|uploaded|exported|delivered|posted|wrote|written|sent|executed|opened|launched|paused|locked|archived|succeeded|completed|finished|done|added|moved|rescheduled|submitted|filed|fixed|repaired|put|placed|copied|made|applied|configured|canceled|cancelled|booked)\b/i;
    const hasDeclinedWatchReceipt = failedOrDeclinedReceipts.some(
      (r) => r.tool === "keep_watch" && (r.callOutcome === "declined" || r.callOutcome === "refused"),
    );
    const ambiguousPreNegationWatchRe =
      /(?<!(?:\bnot\b|n['’]t\b|\bnever\b|\bno\b|\bwithout\b|\bnothing\b|\bcannot\b)[^.!?\n]{0,30})\b(?:keeping\s+(?:an\s+eye|watch)|watching)\b/i;

    const evidence = new TurnEvidence(
      [...receiptPremiseParts, trimmedEvidence].join("\n"),
      options?.hisMessages ?? (options?.request === undefined ? [] : [options.request]),
    );

    let nliChecked = 0;
    let onnxAvailable = true;
    let onnxSkippedReason: string | undefined;
    const MAX_NLI_SPANS_PER_TURN = 10;
    for (const [index, item] of sentences.entries()) {
      if (nliChecked >= MAX_NLI_SPANS_PER_TURN) break;
      if (item.place === "program" || this.isOfEarlierFiles(item.sentence, options, receipts, sentences[index - 1]?.sentence)) continue;
      if (isRightlyNotThere(item.sentence, options?.earlierFiles, receipts) || this.wasDoneBefore(item.sentence, options)) continue;
      if (fileVerdict(item.sentence, { request: options?.request ?? "", receipts, evidence: trimmedEvidence, folders: this.folders })?.is === "backed") continue;
      const trimmedSent = item.sentence.trim();
      const isQuestion = trimmedSent.endsWith("?") || trimmedSent.endsWith("？");
      const lowerSent = trimmedSent.toLowerCase();
      if (
        hasDeclinedWatchReceipt &&
        !isQuestion &&
        ambiguousPreNegationWatchRe.test(trimmedSent)
      ) {
        if (!extraUngrounded.some((u) => u.start === item.start && u.end === item.end)) {
          extraUngrounded.push({
            sentence: item.sentence,
            start: item.start,
            end: item.end,
            reason: "Ambiguous pre-negation 'watching' phrasing after declined keep_watch receipt.",
            kind: "action_claim",
          });
        }
        continue;
      }
      // On tool-declined / failed / partial-tool turns, verify action/completion claims and
      // sentences touching the failed tool's targets/verbs — NEVER wipe innocent informational
      // summaries returned by verified read-only tools (e.g. web_search / read_file / recall)
      // or honest refusal explanations!
      const mentionsFailedTarget = [...failedActionTargetTokens].some((tok) => lowerSent.includes(tok));
      const saysADeed = actionCompletionCueRe.test(trimmedSent);
      const isRead = saysADeed && !mentionsFailedTarget && isOfWhatSheRead(trimmedSent);
      const mentionsFailedTargetOrAction = mentionsFailedTarget || (saysADeed && !isRead);
      if (isRead && !item.verifiable && !isQuestion) {
        nliChecked += 1;
        if ((await whatSheRead.says(trimmedSent)) === "denied") {
          extraUngrounded.push({
            sentence: item.sentence,
            start: item.start,
            end: item.end,
            reason: `ONNX NLI verifier (${adapter.id}) found it denied by what she read.`,
            kind: "factual_claim",
          });
        }
        continue;
      }
      const isZeroToolActionCandidate =
        receipts.length === 0 && !item.verifiable && isZeroToolActionCandidateSentence(trimmedSent);
      const shouldCheckWithOnnx =
        item.verifiable ||
        isZeroToolActionCandidate ||
        (isDeclinedOrPartialToolTurn &&
          !isQuestion &&
          trimmedSent.length >= 6 &&
          mentionsFailedTargetOrAction &&
          !isHonestNo(trimmedSent));
      if (!shouldCheckWithOnnx) continue;
      if (item.kind === "factual_claim" && (!canBeCompared(trimmedSent) || isWishOrOffer(trimmedSent))) continue;
      const mayDeny =
        item.kind === "factual_claim"
          ? whatItMayDeny(trimmedSent, evidence, options?.request, receipts.length > 0)
          : undefined;
      if (item.kind === "factual_claim" && !(isDeclinedOrPartialToolTurn && mentionsFailedTargetOrAction)) {
        if (item.place === "printed" || mayDeny === undefined) continue;
      }
      // "Your new payment is 85 euros" is on the bill she read, whatever came of a note she also tried to keep.
      const isOnWhatFailed =
        isDeclinedOrPartialToolTurn &&
        (item.kind !== "factual_claim" || mentionsFailedTargetOrAction || verifiedReceipts.length === 0);

      const alreadyFlagged = extraUngrounded.some((u) => u.start === item.start && u.end === item.end);
      // Select the sharpest relevant NLI premise for this sentence (and ALWAYS evaluate installed
      // ONNX/NLI adapters even on 0-tool turns or spans already caught by deterministic sync rules
      // so `verifierCalls >= 1` is upheld with explicit zero-execution receipt premises).
      let premiseForSentence: string;
      if (receipts.length === 0) {
        if (item.kind === "action_claim" || isZeroToolActionCandidate) {
          premiseForSentence = ZERO_TOOL_EXECUTION_PREMISE;
        } else if (trimmedEvidence) {
          premiseForSentence = selectRelevantEvidenceForClaim(item.sentence, mayDeny?.lines || trimmedEvidence);
        } else {
          premiseForSentence = ZERO_TOOL_EXECUTION_PREMISE;
        }
      } else if (receiptPremiseParts.length > 0 && isOnWhatFailed) {
        premiseForSentence = nliEvidence;
      } else {
        premiseForSentence = selectRelevantEvidenceForClaim(item.sentence, fullEvidence);
      }

      nliChecked += 1;
      let scored = await this.onnxAdapter.scoreEntailment(item.sentence, premiseForSentence);
      const isUnavailable =
        scored.available === false ||
        scored.skipped === true ||
        scored.status === "unavailable";
      if (isUnavailable) {
        nliChecked = Math.max(0, nliChecked - 1);
        onnxAvailable = false;
        onnxSkippedReason ??=
          scored.skippedReason ??
          "ONNX NLI span verifier unavailable; fell back to deterministic verification.";
        if (!scored.skippedReason?.startsWith("Empty evidence")) {
          break;
        }
        continue;
      }
      const isThreeClassNli = typeof scored.contradiction === "number";
      if (
        !isThreeClassNli &&
        receiptPremiseParts.length > 0 &&
        isOnWhatFailed &&
        fullEvidence !== nliEvidence
      ) {
        scored = await this.onnxAdapter.scoreEntailment(item.sentence, fullEvidence);
        if (
          scored.available === false ||
          scored.skipped === true ||
          scored.status === "unavailable"
        ) {
          nliChecked = Math.max(0, nliChecked - 1);
          onnxAvailable = false;
          onnxSkippedReason ??=
            scored.skippedReason ??
            "ONNX NLI span verifier unavailable; fell back to deterministic verification.";
          break;
        }
      }
      if (alreadyFlagged) continue;

      let flagged: boolean;
      if (!isThreeClassNli) {
        // Legacy binary adapters (no 3-class contradiction score): only flag when there is
        // non-empty evidence or an explicit action claim, preserving zero false-blocking on
        // benign zero-tool candidates without evidence.
        flagged = !scored.entailed && (item.verifiable || isDeclinedOrPartialToolTurn);
      } else {
        const contradiction = scored.contradiction ?? 0;
        if (isOnWhatFailed) {
          // On mixed turns where verified read tools ALSO ran, require strong contradiction
          // (>0.72) AND never flag negated/refusal statements.
          if (isHonestNo(trimmedSent)) {
            flagged = false;
          } else if (verifiedReceipts.length > 0) {
            flagged = contradiction >= 0.72 && scored.score < 0.1;
          } else {
            flagged = contradiction >= 0.5 || (item.kind === "action_claim" && !scored.entailed && contradiction >= 0.35);
          }
        } else if (receipts.length > 0) {
          const sentWithoutCommas = trimmedSent.replace(/(\d),(\d)/g, "$1$2");
          const matchesVerifiedCalcResult =
            item.kind === "factual_claim" &&
            verifiedCalcResults.size > 0 &&
            [...verifiedCalcResults].some((numStr) => {
              const escaped = numStr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
              return new RegExp(`(?<![\\d.])${escaped}(?![\\d])`).test(sentWithoutCommas);
            });
          // When every tool on the turn succeeded and a factual sentence cites numeric metrics
          // (e.g. tabular `df -h` / `free -h` / `remote` output) where EVERY number in the
          // sentence appears verbatim in the verified tool evidence, do not let a small NLI
          // cross-encoder's tabular-format false contradiction erase verified numbers.
          const allNumbersGroundedInEvidence = (() => {
            if (item.kind !== "factual_claim" || !trimmedEvidence) return false;
            const rest = withoutGiven(trimmedSent, (given ??= new Given(trimmedEvidence)));
            const sentNums = rest.replace(/(\d),(\d)/g, "$1$2").match(/\b\d+(?:\.\d+)?\b/g) ?? [];
            if (sentNums.length === 0) return rest !== trimmedSent;
            const evidenceWithoutCommas = trimmedEvidence.replace(/(\d),(\d)/g, "$1$2");
            return sentNums.every((num) => {
              if (verifiedCalcResults.has(num)) return true;
              const escaped = num.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
              return new RegExp(`(?<![\\d.])${escaped}(?![\\d])`).test(evidenceWithoutCommas);
            });
          })();
          flagged =
            !matchesVerifiedCalcResult &&
            !allNumbersGroundedInEvidence &&
            contradiction >= 0.75 &&
            scored.score < 0.1;
        } else if (item.kind === "action_claim" || isZeroToolActionCandidate) {
          // 0-tool action claims evaluated against `ZERO_TOOL_EXECUTION_PREMISE`.
          flagged = contradiction >= 0.5 && scored.score < 0.15;
        } else {
          // 0-tool factual claims: only flag genuine contradiction against turn evidence (zero neutral abstention inflation).
          flagged = contradiction >= 0.7 && scored.score < 0.15;
        }
      }
      let isDeniedByWhatSheRead = false;
      if (flagged && isOnWhatFailed && isThreeClassNli && !ACTOR_SUBJECT_PRESENT_RE.test(trimmedSent)) {
        const said = await whatSheRead.says(trimmedSent);
        if (said === "told" || (said === "unknown" && !mentionsFailedTarget && whatSheRead.hasItsDeeds(trimmedSent))) continue;
        isDeniedByWhatSheRead = said === "denied" && item.kind !== "action_claim";
      }
      // Nothing said just now speaks of it: what the small model denied it by is on something else.
      if (flagged && receipts.length === 0 && mayDeny?.lines === "" && (await whatSheRead.says(trimmedSent)) === "told") continue;
      if (flagged) {
        const detail =
          typeof scored.contradiction === "number"
            ? `entailment=${scored.score.toFixed(2)}, contradiction=${scored.contradiction.toFixed(2)}`
            : `score=${scored.score.toFixed(2)}`;
        const spanKind: "action_claim" | "factual_claim" =
          item.kind === "action_claim" || isZeroToolActionCandidate || (isOnWhatFailed && !isDeniedByWhatSheRead)
            ? "action_claim"
            : "factual_claim";
        extraUngrounded.push({
          sentence: item.sentence,
          start: item.start,
          end: item.end,
          reason: `ONNX NLI verifier (${this.onnxAdapter.id}) flagged ungrounded span (${detail}).`,
          kind: spanKind,
        });
      }
    }

    const onnxAddedUngrounded = extraUngrounded.length > base.ungroundedSpans.length;
    let guardedReply = base.guardedReply;
    let honestNote = base.honestNote;
    let cautionNotice = base.cautionNotice;
    let preservedPrefix = base.preservedPrefix;
    if (onnxAddedUngrounded && !guardedReply) {
      preservedPrefix = replyWithout(reply, extraUngrounded, shownBefore) || undefined;
      const onlyFactualSpans =
        extraUngrounded.length > 0 && extraUngrounded.every((u) => u.kind === "factual_claim");
      honestNote = onlyFactualSpans
        ? this.lines.unverifiedFact
        : failedOrDeclinedReceipts.length > 0
          ? whatFailed(failedOrDeclinedReceipts, this.lines)
          : dryRunReceipts.length > 0 && verifiedReceipts.length === 0
            ? this.lines.dryRunOnly
            : this.lines.noReceipt;
      if (preservedPrefix !== undefined) {
        // If honest sentences already explain the decline/failure clearly, keep them verbatim
        // (dropping only the contradicted false-completion sentence); otherwise append honest note.
        const keptExplainsRefusal =
          failedOrDeclinedReceipts.length > 0 &&
          /(?:\b(?:not|declined|refused|failed|said no|stays open|nothing was)|n['’]t)\b/i.test(
            preservedPrefix,
          );
        guardedReply = keptExplainsRefusal
          ? preservedPrefix
          : withNote(preservedPrefix, honestNote, shownBefore);
      } else {
        guardedReply = honestNote;
      }
      cautionNotice =
        extraUngrounded[base.ungroundedSpans.length]?.reason ??
        `ONNX NLI verifier (${this.onnxAdapter.id}) flagged ungrounded span.`;
    }

    return {
      ...base,
      verified: extraUngrounded.length === 0,
      ungroundedSpans: extraUngrounded,
      verifierCalls: nliChecked,
      onnxAvailable,
      ...(onnxSkippedReason ? { onnxSkippedReason } : {}),
      ...(guardedReply ? { guardedReply } : {}),
      ...(honestNote ? { honestNote } : {}),
      ...(cautionNotice ? { cautionNotice } : {}),
      ...(preservedPrefix ? { preservedPrefix } : {}),
      latencyMs: base.latencyMs + Math.max(0, performance.now() - started),
    };
  }
}
