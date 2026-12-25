import type { CorrectionResult, Memory } from "../memory.ts";
import {
  inferProvenanceClass,
  isActiveMemory,
  isHeldForReview,
} from "../memory.ts";
import {
  aboutSomeoneElse,
  compareOpenings,
  fold,
  TIME_WORDS,
  withRolesOf,
} from "../memory/noteParties.ts";
import {
  contentWords,
  provenanceMark,
  sharedWordShare,
  SIMILAR_MEANING,
  SIMILAR_SHARE,
} from "../memoryProvenance.ts";
import { mayDisagree } from "../polarity.ts";
import { cutWhole, oneLine } from "../turnBudget.ts";
import { PLACEHOLDER_REPLACES, SINGLE_FACT_KINDS } from "./constants.ts";
import type { ToolHost } from "./types.ts";

export function formatMemory(memory: Memory): string {
  const tags = memory.tags.length > 0 ? ` #${memory.tags.join(" #")}` : "";
  const points = memory.points.length > 0 ? `: ${memory.points.join("; ")}` : "";
  const mark = provenanceMark(inferProvenanceClass(memory));
  return `[${memory.id}] (${memory.kind}, ${mark}, ${memory.updatedAt.slice(0, 10)}) ${memory.text}${points}${tags}`;
}

/** What she is told after `remember` named a note to correct. */
export function describeCorrection(
  result: CorrectionResult,
  address: string,
  lookup: (id: string) => Memory | undefined,
  hideKept = false,
): string {
  switch (result.outcome) {
    case "replaced":
      return `Corrected: ${formatMemory(result.memory)} (the old note is kept for 30 days in case this was wrong)`;
    case "held": {
      const kept = hideKept ? undefined : lookup(result.keptId);
      return `Kept what ${address} told you; your reading is on the review list.${kept ? ` ${formatMemory(kept)}` : ""}`;
    }
    case "refused": {
      const why = {
        // A note the id names is here but not current: an id that names none is saved anew (G36).
        unknown: "that note was set aside or is waiting for review",
        unrelated: "that note is about something else; check the id",
        same: "that note already says this",
        owner_rule: `that is one of ${address}'s rules; only ${address} can change it`,
        untrusted: "that note came from outside text",
      }[result.reason];
      // Worded as `FAILED_RESULT` reads a failure, so a refused correction is no tool that worked.
      return `Nothing was changed: ${why}.`;
    }
  }
}

export function replacesId(raw: string | undefined): string | undefined {
  const id = raw?.trim();
  return id && !PLACEHOLDER_REPLACES.has(id.toLowerCase()) ? id : undefined;
}

/**
 * The stored note or rule `replaces` names, or undefined when it names none. Her notes are shown to her
 * as "text [4e80a3d5]", and the small brain copies the brackets: "[4e80a3d5]" is that note when
 * exactly that note is here, and nothing else is stripped or guessed.
 */
export function storedNoteId(host: ToolHost, id: string): string | undefined {
  // One of his rules is known too: `correct` refuses it, and it is never saved beside.
  const stored = (candidate: string): boolean =>
    host.memory.get(candidate) !== undefined ||
    host.memory.ownerRules().some((rule) => rule.id === candidate);
  if (stored(id)) return id;
  const bare = /^\[\s*([^[\]\s]+)\s*\]$/.exec(id)?.[1];
  return bare !== undefined && stored(bare) ? bare : undefined;
}

/** A `replaces` value she made up, as it is put back to her: one line, never long. */
export function shownId(id: string): string {
  return cutWhole(oneLine(id).replace(/"/g, "'"), 41, "…");
}

/** How much two notes must share before a denial in one can be about the other. */
const SAME_STATEMENT_SHARE = 0.6;
const RELATED_WORD_SHARE = 0.45;

/** The names in a text, but for the word that opens it. */
function namesInside(text: string): string[] {
  return [...text.matchAll(/(?<=[\p{L}\p{N},] )\p{Lu}[\p{L}\p{N}-]*/gu)].map((match) => match[0]);
}

/**
 * True when each text has a name or a day the other lacks: "plays tennis on Monday" beside
 * "does not play tennis on Friday". Such a denial is about another occasion, and both can hold.
 */
function onAnotherOccasion(oldText: string, newText: string): boolean {
  const particulars = (text: string): string[] => [
    ...namesInside(text).flatMap((name) => [...contentWords(name)]),
    ...(text.match(/\p{L}+/gu) ?? []).map(fold).filter((word) => TIME_WORDS.has(word)),
  ];
  const lacks = (text: string, words: readonly string[]): boolean => {
    const has = new Set([...contentWords(text), ...(text.match(/\p{L}+/gu) ?? []).map(fold)]);
    return words.some((word) => !has.has(word));
  };
  return lacks(oldText, particulars(newText)) && lacks(newText, particulars(oldText));
}

/**
 * How an older note stands to one saved without naming the note it corrects. Taking its place
 * makes her forget it, so words in common are not enough: "Captain's friend Jo moved to Berlin"
 * is about someone else than "Captain lives in Berlin", a denial speaks only against a note that
 * says the same thing, and a name in both ("Captain moved to Paris", "Captain's bank is in
 * Paris") is not a shared matter.
 */
export function standingOf(
  oldText: string,
  newText: string,
  addressTerms: readonly string[],
): { someoneElse: boolean; related: boolean; denied: boolean; sameMatter: boolean } {
  const openings = compareOpenings(oldText, newText, addressTerms);
  if (openings === "someone else") {
    return { someoneElse: true, related: false, denied: false, sameMatter: false };
  }
  const inOldWords = withRolesOf(oldText, newText);
  const share = sharedWordShare(oldText, inOldWords, addressTerms);
  const related = share >= RELATED_WORD_SHARE;
  const names = new Set(
    namesInside(`${oldText}\n${newText}`).flatMap((name) => [...contentWords(name)]),
  );
  const newWords = contentWords(inOldWords, addressTerms);
  const denies = mayDisagree(newText, oldText);
  const elsewhere = denies && onAnotherOccasion(oldText, newText);
  return {
    someoneElse: false,
    related,
    denied: share >= SAME_STATEMENT_SHARE && denies && !elsewhere,
    sameMatter:
      related &&
      !elsewhere &&
      (openings === "renamed" ||
        [...contentWords(oldText, addressTerms)].some(
          (word) => newWords.has(word) && !names.has(word),
        )),
  };
}

export function nearNote(
  host: ToolHost,
  input: { kind: Memory["kind"]; text: string },
  closest: { memory: Memory; score: number } | null,
  addressTerms: readonly string[],
): Memory | null {
  // Asking whether Jo's news corrects a note about him invites the wrong answer.
  const aboutAnother = (m: Memory): boolean => aboutSomeoneElse(m.text, input.text, addressTerms);
  const usableSameKind = (m: Memory): boolean =>
    m.kind === input.kind && isActiveMemory(m) && !isHeldForReview(m) && !aboutAnother(m);
  if (closest && closest.score >= SIMILAR_MEANING) {
    const found = host.memory.get(closest.memory.id);
    if (found && usableSameKind(found)) return found;
  }
  let best: Memory | null = null;
  let bestShare = SIMILAR_SHARE;
  for (const m of host.memory.all()) {
    if (!usableSameKind(m)) continue;
    const share = sharedWordShare(m.text, input.text, addressTerms);
    if (share >= bestShare) {
      best = m;
      bestShare = share;
    }
  }
  if (best) return best;
  if (!SINGLE_FACT_KINDS.has(input.kind)) return null;
  for (const m of host.memory.all()) {
    if (m.kind === input.kind || !SINGLE_FACT_KINDS.has(m.kind)) continue;
    if (!isActiveMemory(m) || isHeldForReview(m) || aboutAnother(m)) continue;
    const share = sharedWordShare(m.text, input.text, addressTerms);
    if (share >= bestShare) {
      best = m;
      bestShare = share;
    }
  }
  return best;
}

