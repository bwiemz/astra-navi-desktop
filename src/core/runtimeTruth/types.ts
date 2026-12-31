import type { LanguageCode } from "../languages.ts";
import type { TalkFiles } from "../talkFiles.ts";
import type { TracedCall } from "../trace.ts";
import type { MovedFile } from "./movedFiles.ts";
import type { OwnFiles } from "./ownFiles.ts";

// ─── 1. Closed-World Tool & MCP Resolver Types ──────────────────────────────────

export type ToolHallucinationCode =
  | "H1" // Undeclared / non-existent tool
  | "H2" // Missing required argument
  | "H3" // Undeclared extra argument (additionalProperties: false)
  | "H4" // Argument primitive/structural type mismatch
  | "H5" // Argument outside declared enum
  | "M1" // Malformed MCP namespace (e.g. double colon `mcp:server:tool`)
  | "M2" // Missing required MCP argument
  | "M3" // Undeclared extra MCP argument
  | "M4" // MCP argument type mismatch
  | "M5"; // MCP argument enum violation

export interface ClosedWorldToolSchema {
  params?: {
    type?: string;
    properties?: Record<
      string,
      {
        type?: string | readonly string[];
        enum?: readonly unknown[];
      }
    >;
    required?: readonly string[];
    additionalProperties?: boolean;
  };
}

export type ClosedWorldResolution =
  | { ok: true }
  | { ok: false; code: ToolHallucinationCode; reason: string };

// ─── 2. CARE Shell Verifier Types ───────────────────────────────────────────────

export interface CareShellVerificationResult {
  verdict: "allow" | "escalate" | "block";
  riskFlags: string[];
  affectedServiceHints: string[];
  latencyMs: number;
}

// ─── 3. Post-Condition & Signed ToolReceipt Types ───────────────────────────────

export interface PostConditionAssertion {
  check: string;
  passed: boolean;
  detail: string;
}

export type ReceiptActionKind =
  | "file_write"
  | "file_delete"
  | "file_read"
  | "command"
  | "test_run"
  | "build_run"
  | "deploy"
  | "publish_release"
  | "git_commit"
  | "git_push"
  | "package_install"
  | "package_uninstall"
  | "service_start"
  | "service_stop"
  | "service_restart"
  | "service_reload"
  | "reminder_create"
  | "reminder_cancel"
  | "calendar_write"
  | "dnd_toggle"
  | "git_branch_switch"
  | "media_control"
  | "audio_volume"
  | "system_setting"
  | "form_submit"
  | "backup_sync"
  | "access_change"
  | "cache_clear"
  | "note_save"
  | "note_delete"
  | "message_send"
  | "read_only"
  /** The effect is known and none of the kinds above names it (a window moved, an app opened, a draft). */
  | "other"
  /** The call may have changed something the check cannot read off it (a click, a script, a plugin). */
  | "unknown";

export interface ReceiptCounts {
  testsRun?: number;
  testsPassed?: number;
  testsFailed?: number;
  testFilesPassed?: number;
  filesDeleted?: number;
  filesCreated?: number;
  filesWritten?: number;
  filesRead?: number;
}

/** The words of a call that changed something, all of them small. See `callWords.ts`. */
export interface CallWords {
  /** What it does: from its name, a subcommand, a script's name, a button. */
  readonly does: readonly string[];
  /** What it does it to, by the same: "reminder", "container". */
  readonly of: readonly string[];
  /** What it was called with and answered. */
  readonly names: readonly string[];
  /** Where it went: the service, the recipients. */
  readonly at: readonly string[];
}

export interface VerifiedToolReceipt {
  receiptId: string;
  tool: string;
  argsHashSha256: string;
  callOutcome: TracedCall["outcome"];
  postConditionStatus: "verified" | "failed" | "unverified" | "dry_run";
  assertions: PostConditionAssertion[];
  stateDiffSummary: string;
  recordedAtIso: string;
  receiptHashSha256: string;
  /** Structured action capabilities proven by this receipt (`P0-1`/`P0-2`). */
  actionKinds?: ReceiptActionKind[];
  /** Normalized targets (file paths/basenames, services, commands, recipients) touched by this call. */
  targets?: string[];
  /** Normalized full file paths touched by this call (`P0-1`). */
  filePaths?: string[];
  /** Set where a command did nothing but move, rename or copy files: `filePaths` holds the new places too. */
  moves?: readonly MovedFile[];
  /** The files the call itself was for, where that is known: `filePaths` also has those its answer names. */
  ownFiles?: OwnFiles;
  /** Normalized service names acted upon by this call (`P0-1`). */
  serviceTargets?: string[];
  /** Normalized recipients (emails, display names, handles, channels) verified on send calls (`P0-1`). */
  recipients?: string[];
  /** Structured quantities/counts extracted from verified tool arguments/stdout (`P0-1`). */
  counts?: ReceiptCounts;
  /**
   * The kinds that the words of a command, or of a call whose effect is `unknown`, name
   * ("sync-notes.sh", a button "Send"). They prove nothing: they only say what it may have been about.
   */
  namedKinds?: ReceiptActionKind[];
  /** The words of a call that worked and changed something. A sentence about it has to fit them. */
  words?: CallWords;
  /** The states this call was to bring about, as `statesMeantBy` writes them ("wi-fi off", "sound 40"). */
  meantStates?: string[];
  /**
   * Set where a call only looked and got its answer: whether it found anything, what the answer
   * says has happened to the things in it ("cancelled", "merged"), and the words of those lines.
   * `states` is what it showed of the things in `deviceStates.ts`.
   */
  looked?: { found: boolean; told: string[]; about: string[]; states?: string[] };
  /** True when the call failed because there was nothing (left) to act on: "No player is open". */
  nothingThere?: boolean;
  /** True when the tool ran in zero-side-effect dry-run simulation mode (`P0-2`). */
  dryRun?: boolean;
}

/** Alias for `VerifiedToolReceipt` used by receipt-grounded completion synthesis. */
export type ToolExecutionReceipt = VerifiedToolReceipt;

/** Structured BrainEvent payload emitted decoupled from free-form LLM prose (`H1.2`). */
export type ToolReceiptsBrainEvent = {
  type: "tool-receipts";
  receipts: VerifiedToolReceipt[];
  /** What ran before this second go at the same request: what she says is held to these too. */
  earlier?: VerifiedToolReceipt[];
};

export type ServiceActionKind = "service_start" | "service_stop" | "service_restart" | "service_reload";

// ─── 4. VeriScore Claim Filter & CPU Span Verifier Types ────────────────────────

/** Inside a block between ```: a line of a program, or a command, words or what something printed. */
export type CodePlace = "program" | "printed";

export interface ClassifiedSentence {
  sentence: string;
  start: number;
  end: number;
  verifiable: boolean;
  kind: "action_claim" | "factual_claim" | "banter_or_question";
  /** Set for a line in a block of code. A line of a program says nothing she claims. */
  place?: CodePlace;
}

export interface ClaimWithoutSaveResult {
  readonly flagged: boolean;
  readonly rememberCallsExecuted: number;
  readonly matchedClaim: string | null;
  readonly reason: string;
}

export type CompletionClaimKind = Exclude<ReceiptActionKind, "read_only" | "other" | "unknown">;

export type ClaimCountMetric = keyof ReceiptCounts;

export interface ClaimCountExpectation {
  metric: ClaimCountMetric;
  value: number;
}

export interface ExtractedCompletionClaim {
  kind: CompletionClaimKind;
  targets: string[];
  directories?: string[];
  recipients?: string[];
  expectedCounts?: ClaimCountExpectation[];
  /** Minimum distinct verified receipt/entity cardinality required by plural/cardinal quantifiers (`both`, `all three`, `multiple`, etc.). */
  minReceiptCount?: number;
  /** The states it says were brought about ("wi-fi off"); each needs a call that was made for it. */
  states?: string[];
  /** Alternative receipt action kinds that also satisfy this claim (e.g. `"back up and running"` accepts restart/start/reload). */
  acceptableKinds?: ReceiptActionKind[];
  allowNoteSaveFallback?: boolean;
  /**
   * True when the claim asserts execution (possibly with reported failures, e.g.
   * `"I ran all the tests and 4 failed."` or `"Ran pytest — 2 tests failed"`) rather
   * than claiming a zero-failure pass. Still requires a matching actually-executed
   * non-dry-run receipt (and exact count match when failure/pass counts are cited).
   */
  allowFailedExecution?: boolean;
  /** True when a call that failed as a whole counts too: nothing beside the claim tells of success. */
  allowFailedCall?: boolean;
}

export interface AssertionClause {
  text: string;
  start: number;
  end: number;
  /** True when the clause itself is an interrogative question (never exempting declarative sibling clauses). */
  isQuestion: boolean;
}

export interface PositiveClauseAnalysis {
  clauses: AssertionClause[];
  positiveClauses: {
    clause: AssertionClause;
    claims: ExtractedCompletionClaim[];
    matchesGenericAction: boolean;
  }[];
}

export interface UngroundedSpan {
  sentence: string;
  start: number;
  end: number;
  reason: string;
  /** Classification of the rejected span (`action_claim` vs `factual_claim`). */
  kind?: "action_claim" | "factual_claim";
}

export interface SpanVerificationResult {
  verified: boolean;
  ungroundedSpans: UngroundedSpan[];
  verifiedClaimCount: number;
  banterSentenceCount: number;
  guardedReply?: string;
  /** The sentence of `guardedReply` that says what is not so, in her words. */
  honestNote?: string;
  /** Why the check stepped in, with names of tools and models and with scores: for the log and the tests. */
  cautionNotice?: string;
  /** Structured unverified/mismatched completion claims extracted during verification (`Part C`). */
  unmatchedClaims?: ExtractedCompletionClaim[];
  /** Human-readable labels for unverified/mismatched completion claims (`Part C`). */
  unmatchedClaimLabels?: string[];
  /** Honest verified/banter sentences preserved before any guarded/synthesized replacement (`Part C`). */
  preservedPrefix?: string;
  /** Number of async ONNX/NLI verifier calls actually executed during `verifyAsync`. */
  verifierCalls?: number;
  /** False when the ONNX verifier was absent, unavailable, or skipped (fell back to deterministic checks). */
  onnxAvailable?: boolean;
  /** Human-readable reason when ONNX verification was unavailable or skipped. */
  onnxSkippedReason?: string;
  latencyMs: number;
}

/** Pluggable zero-VRAM local ONNX NLI / span classifier seam (`nli-deberta-v3-xsmall-ONNX`, TinyLettuce, LettuceDetect, HHEM). */
export interface OnnxSpanVerifierAdapter {
  readonly id: string;
  /** Optional fast-path disk probe so `verifyAsync` can fail honest immediately when model weights are absent. */
  isModelOnDisk?: () => boolean;
  scoreEntailment(
    claim: string,
    evidence: string,
  ): Promise<{
    entailed: boolean;
    score: number;
    available?: boolean;
    skipped?: boolean;
    status?: "verified" | "unavailable";
    skippedReason?: string;
    contradiction?: number;
    neutral?: number;
    label?: "entailment" | "neutral" | "contradiction" | "unavailable";
    latencyMs?: number;
  }>;
}

/** Future custom `llama.cpp` internal hidden-state / attention probe seam (SEPs / Lookback Lens). */
export interface HiddenStateProbeAdapter {
  readonly id: string;
  scoreUncertainty(input: {
    tokenLogprobs?: readonly { token: string; logprob: number }[];
    hiddenStateSummary?: readonly number[];
  }): { uncertainty: number; shouldAbstain: boolean };
}

/** The lines put in place of a completion claim no receipt backs, in each language she speaks. */
export interface GuardLines {
  /** Every receipt failed its check. */
  failed: (failures: string) => string;
  /** He said no to all that did not run. */
  declined: string;
  /** A rule of his or of hers stopped all that did not run. */
  refused: string;
  /** The same two after a line on what was done, so that it is not what the "no" seems to be about. */
  declinedRest: string;
  refusedRest: string;
  /** Every receipt was a dry-run simulation. */
  dryRunOnly: string;
  /** Tools ran, but none of them backs what she said. */
  unmatched: (claimed: string, executed: string) => string;
  /** No tool ran at all. */
  noReceipt: string;
  /** A factual/hardware specification contradicted or lacked grounding in turn evidence. */
  unverifiedFact: string;
  /** Every look-up of the turn failed, or found nothing, and what she says is from memory or nothing much. */
  notLookedUp: (foundNothing: boolean, isFromMemory: boolean) => string;
}

// ─── 4b. Structural Receipt-to-Completion Synthesizer Types ─────────────────────

export interface SynthesizedCompletionOptions {
  language?: LanguageCode;
  /** Structured unverified/mismatched completion claims from a rejected candidate reply. */
  unverifiedClaims?: readonly ExtractedCompletionClaim[];
  /** Optional fallback labels if structured `unverifiedClaims` are not available. */
  unverifiedLabels?: readonly string[];
  /** Optional honest non-claim sentences preserved before the synthesized completion. */
  preservedPrefix?: string;
  /** What he sees of the reply already, before `preservedPrefix`. */
  shownBefore?: string;
  /** The files of the talk so far: of one saved earlier it is not said that it was not written. */
  earlierFiles?: TalkFiles;
}

export interface SynthesizedCompletionResult {
  /** User-facing receipt-grounded statement derived strictly from verified tool receipts. */
  text: string;
  /** Individual verified action clauses synthesized strictly from verified receipts. */
  verifiedActions: string[];
  /** Individual honest denial clauses describing unverified or failed claims. */
  unverifiedStatements: string[];
  /** Count of verified, completed, non-dry-run receipts synthesized. */
  verifiedReceiptCount: number;
  /** Count of failed receipts observed. */
  failedReceiptCount: number;
  /** Count of dry-run receipts observed. */
  dryRunReceiptCount: number;
}
