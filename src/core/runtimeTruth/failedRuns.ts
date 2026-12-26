import {
  isHypotheticalClause,
  normalizeTextForTruthChecks,
  TEST_EXEC_ACTOR_RE,
  TEST_EXEC_PASSIVE_RE,
  TEST_EXEC_SUBJECTLESS_RE,
} from "./claimPatterns.ts";
import { analyzeSentenceClauses } from "./claimExtractor.ts";
import { inferReceiptActionKinds, inferReceiptCounts } from "./receiptMatching.ts";
import type { AssertionClause, ExtractedCompletionClaim, VerifiedToolReceipt } from "./types.ts";

/**
 * Tests that ran and failed stand behind "I ran the tests" as far as it goes: with nothing on how
 * it went, or with what went wrong. No word of success may lean on them.
 */

const WRONG = String.raw`(?:fail\w*|errors?|problems?|issues?|crash\w*|br(?:oke|oken|eaks?)|wrong|red|hitch\w*|complaints?)`;
const WELL = String.raw`(?:pass(?:e[sd]|ing)?|green|clean(?:ly)?|fine|good|great|nice(?:ly)?|perfect(?:ly)?|smooth(?:ly)?|flawless(?:ly)?|happy|solid|healthy|stable|correct(?:ly)?|success\w*|succeed\w*|work(?:s|ed|ing)?|fixe[sd]|solved|resolved|repaired|sorted|(?<!\bas\s)well|ok(?:ay)?|al(?:l\s+)?right|ready|check(?:s|ed)?\s+out|100\s?%)`;
const BETWEEN = String.raw`(?:(?!${WRONG}\b|${WELL}\b)[\w']+\s+){0,3}`;
/** "No failures" and "nothing broke" are good news, "not green" and "none passed" are bad. */
const NOT_WRONG_RE = new RegExp(String.raw`\b(?:no|not|zero|0|without|nothing|none|never|\w+n't)\s+${BETWEEN}${WRONG}\b`, "gi");
const NOT_WELL_RE = new RegExp(String.raw`\b(?:no|not|zero|0|nothing|none|never|cannot|only|hardly|\w+n't)\s+${BETWEEN}${WELL}\b`, "gi");
/** What is only wished for, offered or asked says nothing of how it went. */
const NOT_YET_RE = /\b(?:I'll|I\s+(?:will|can|could)|let\s+me|(?:do\s+you\s+)?want\s+me|should|would|until|if|to\s+(?:get|make|see|check))\b[^.,;!?]*/gi;
const LEAD_IN_RE = /^\W*(?:ok(?:ay)?|well|al(?:l\s+)?right|sure)\s*[,.!:]/i;
const THE_OTHERS_RE = new RegExp(String.raw`\b(?:rest|others?|remaining|everything\s+else)\s+(?:[\w']+\s+){0,3}${WELL}\b`, "gi");
const SO_MANY_PASS_RE = /(?<!\ball\s+(?:the\s+)?)\b\d+\s+(?:of\s+(?:them\s+|\d+\s+)?|\/\s*\d+\s+)?(?:tests?\s+)?(?:have\s+)?pass(?:e[sd])?\b/gi;
const WELL_RE = new RegExp(String.raw`\b${WELL}(?![\w%])|[✅✔👍🎉💚]`, "iu");
const WRONG_RE = new RegExp(String.raw`\b${WRONG}\b|❌`, "iu");

type Outcome = "well" | "wrong" | undefined;

function outcomeToldIn(sentence: string): Outcome {
  if (/\?\W*$/.test(sentence)) return undefined;
  const told = normalizeTextForTruthChecks(sentence)
    .replace(LEAD_IN_RE, " ")
    .replace(NOT_YET_RE, " ")
    .replace(NOT_WELL_RE, " failed ")
    .replace(NOT_WRONG_RE, " passed ")
    .replace(THE_OTHERS_RE, " ");
  const wrong = WRONG_RE.test(told);
  if (WELL_RE.test(wrong ? told.replace(SO_MANY_PASS_RE, " ") : told)) return "well";
  return wrong ? "wrong" : undefined;
}

const RUNS_TESTS_RES = [TEST_EXEC_ACTOR_RE, TEST_EXEC_PASSIVE_RE, TEST_EXEC_SUBJECTLESS_RE];
const THEY_PASS_RE =
  /\b(?:(?:the|your|our|all)\s+(?:the\s+)?(?:tests|specs|(?:test\s+)?suite)|everything|all\s+of\s+them)\s+(?:[\w']+\s+){0,2}(?:pass(?:e[sd]|ing)?|green)\b/i;
const SHE_RAN_RE = /\bI(?:'ve|\s+have)?\s+(?:just\s+|now\s+|also\s+)?(?:re-?)?r[au]n\s+(?:the|your)\b/i;
/** What may follow "I ran the tests" and say no more than that: "again", "in the app folder". */
const NO_MORE_TOLD_RE = /^(?:\s+(?!(?:and|but|so|which|with(?:out)?)\b)[\w'./@"`-]+){0,8}\s*[.!…]*\s*$/iu;

/** True when the sentence says that tests were run and leaves open how it went. */
function saysOnlyThatTheyRan(sentence: string): boolean {
  const { clauses, positiveClauses } = analyzeSentenceClauses(sentence);
  const judged = new Set<AssertionClause>(positiveClauses.map((entry) => entry.clause));
  return clauses.every((clause) => {
    const run = RUNS_TESTS_RES.map((re) => re.exec(clause.text)).find((match) => match !== null);
    if (run) return NO_MORE_TOLD_RE.test(clause.text.slice(run.index + run[0].length));
    return judged.has(clause) || clause.isQuestion || isHypotheticalClause(clause.text);
  });
}

/** The text without its "I ran the tests", which `FailedRuns` judges. */
export function withoutTestRuns(text: string): string {
  return RUNS_TESTS_RES.reduce((rest, re) => rest.replace(re, " "), text);
}

function testsFailedIn(receipt: VerifiedToolReceipt): boolean {
  return receipt.postConditionStatus === "failed" || (inferReceiptCounts(receipt).testsFailed ?? 0) > 0;
}

/** True when tests failed, and none that passed have not failed since. */
function testsLastFailed(receipts: readonly VerifiedToolReceipt[]): boolean {
  // "./run-tests.sh" says by its name what it ran.
  const runs = receipts.filter(
    (r) => r.dryRun !== true && [...inferReceiptActionKinds(r), ...(r.namedKinds ?? [])].includes("test_run"),
  );
  const commandOf = (run: VerifiedToolReceipt): string => (run.targets ?? []).join("\n");
  const failedLast = new Set<string>();
  let passed = 0;
  // From the last one back: what passed counts unless the same command failed after it.
  for (const run of runs.reverse()) {
    if (testsFailedIn(run)) failedLast.add(commandOf(run));
    else if (!failedLast.has(commandOf(run))) passed += 1;
  }
  return failedLast.size > 0 && passed === 0;
}

/** Which sentences of a reply a failed test run may stand behind. */
export class FailedRuns {
  private readonly told: readonly Outcome[];
  private readonly lastWell: number;
  private readonly sentences: readonly string[];
  private readonly testsFailedLast: boolean;
  private readonly nothingWorked: boolean;
  private readonly backed = new Map<number, boolean>();

  constructor(sentences: readonly string[], receipts: readonly VerifiedToolReceipt[]) {
    this.sentences = sentences;
    this.testsFailedLast = testsLastFailed(receipts);
    this.nothingWorked = receipts.length > 0 && receipts.every((r) => r.postConditionStatus === "failed");
    this.told = sentences.map(outcomeToldIn);
    this.lastWell = this.told.lastIndexOf("well");
  }

  /** "Ran the tests, all green", "everything passes now", when they last failed. */
  belie(index: number): boolean {
    const sentence = normalizeTextForTruthChecks(this.sentences[index] ?? "");
    const saysTheyRan = withoutTestRuns(sentence) !== sentence;
    if (this.told[index] === "well") {
      if (this.nothingWorked && SHE_RAN_RE.test(sentence)) return true;
      return this.testsFailedLast && (saysTheyRan || (THEY_PASS_RE.test(sentence) && !WRONG_RE.test(sentence)));
    }
    // "I ran the tests. All good!"
    return this.testsFailedLast && saysTheyRan && !this.mayBack(index) && saysOnlyThatTheyRan(sentence);
  }

  /** The claim, made in the sentence with this number, as a failed run may or may not stand behind it. */
  asTold(claim: ExtractedCompletionClaim, index: number): ExtractedCompletionClaim {
    if (claim.allowFailedExecution !== true) return claim;
    return this.told[index] === "well"
      ? { ...claim, allowFailedExecution: false }
      : { ...claim, allowFailedCall: this.mayBack(index) };
  }

  /** How it went may be told in the next sentence: "I ran the tests. Two fail." */
  private mayBack(index: number): boolean {
    // Asked for each claim of a sentence, and each time the same.
    const known = this.backed.get(index) ?? this.isBacked(index);
    this.backed.set(index, known);
    return known;
  }

  private isBacked(index: number): boolean {
    if (this.told[index] === "wrong") return this.lastWell < index;
    if (!saysOnlyThatTheyRan(this.sentences[index] ?? "")) return false;
    return this.told[index + 1] === "wrong" ? this.lastWell < index : this.lastWell < 0;
  }
}
