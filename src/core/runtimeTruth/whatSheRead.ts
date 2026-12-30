import type { TracedCall } from "../trace.ts";
import { normalizeTextForTruthChecks } from "./claimPatterns.ts";
import { buildToolReceiptsFromCalls } from "./receiptEvidence.ts";
import { inferReceiptActionKinds, onlyLooked } from "./receiptMatching.ts";
import { contentWords } from "./turnEvidence.ts";
import type { ReceiptActionKind, VerifiedToolReceipt } from "./types.ts";

/**
 * After a call that failed or that he said no to, a sentence with a deed in it ("closed", "sent",
 * "repaired") may be a false report of that call. It may as well be what stands in the page or the
 * file she read beside it: "the library is closed on 16 January". Held against the failed call
 * alone every such sentence went, so what the other calls brought is asked too.
 */

export interface ReadText {
  readonly tool: string;
  readonly text: string;
}

/** What the trace leaves out of a long answer stands after this mark. */
const CUT_RE = /… \(\d+ more characters\)$/;
/** More of the beginning than this need not be the same to know the whole of a cut text again. */
const SAME_START = 200;

/** What the calls that worked and only looked have answered, each whole where `whole` has it so. */
export function whatWasRead(calls: readonly TracedCall[], whole: readonly ReadText[] = []): string {
  const texts = calls.flatMap((call) => {
    if (call.outcome !== "done") return [];
    const [receipt] = buildToolReceiptsFromCalls([call]);
    if (!receipt || receipt.postConditionStatus !== "verified" || !onlyLooked(receipt)) return [];
    if (!CUT_RE.test(call.result)) return [call.result];
    const start = call.result.slice(0, SAME_START);
    return [whole.find((one) => one.tool === call.tool && one.text.startsWith(start))?.text ?? call.result.replace(CUT_RE, "")];
  });
  return texts.join("\n");
}

/** "The summary is ready", said of anything that was to be done. */
const DONE_RE = /\b(?:done|finished|complete[d]?|ready|succeeded|successful(?:ly)?|executed|applied|made|put|placed|set|sorted|taken\s+care)\b/i;
/** The words for what a call of a kind does, where they are few. */
const DEEDS: ReadonlyMap<ReceiptActionKind, RegExp> = new Map([
  [
    "file_write",
    /\b(?:saved|written|wrote|created|updated|edited|stored|recorded|noted|kept|exported|printed|downloaded|copied|added|appended|changed|fixed|repaired|corrected|replaced|renamed|moved|removed|deleted|filed)\b/i,
  ],
  ["file_delete", /\b(?:deleted|removed|gone|erased|cleared|wiped|emptied|cleaned|moved|freed)\b/i],
  [
    "message_send",
    /\b(?:sent|delivered|mailed|e-?mailed|messaged|forwarded|posted|shared|submitted|filed|replied|answered|told|informed|notified|reached)\b/i,
  ],
]);

/**
 * Whether the sentence may be a false report of the call that failed. A search that failed was to
 * change nothing, and "the library is closed" tells of no file that was to be saved.
 */
export function mayReport(sentence: string, failed: VerifiedToolReceipt): boolean {
  const kinds = inferReceiptActionKinds(failed);
  if (kinds.length === 0) return true;
  if (kinds.every((kind) => kind === "read_only" || kind === "file_read")) return failed.callOutcome !== "failed";
  if (DONE_RE.test(sentence)) return true;
  return kinds.some((kind) => DEEDS.get(kind)?.test(sentence) ?? true);
}

/** "Yes, Captain, …" */
const TO_HIM_RE = /^\W*(?:(?:yes|no|ok(?:ay)?|sure|well|done|so|captain)\b[\s,.!:;\u2013\u2014-]+)+/i;
/** "According to the page, …", "The file says that …". */
const LEADS_IN_RE =
  /^\W*(?:according\s+to\s+[^,\n]{1,60},|(?:in|on)\s+(?:the|your)\s+(?:file|page|text|document|note|article|website|site)[^,\n]{0,40},|(?:the|your)\s+(?:file|page|text|document|note|article|website|site)\s+(?:says|shows|states|notes)(?:\s+that)?)\s+/i;
/** ", so you could go on Tuesday": what he may do about it, which no text says. */
const HIS_TO_DO_RE = /,?\s+so\s+(?:you|we)\s+(?:can|could|may|might|should|need|will\s+need|'d\s+better|had\s+better)\b[^.!?\n]*/i;
const DEED_RE = /\b(?:saved|written|sent|deleted|removed|closed|opened|locked|installed|moved|added|done|finished|completed)\b/i;

/** Every word that may make a sentence sound like a report of something done. */
const ANY_DEED_RE = new RegExp(
  [
    ...[DONE_RE, DEED_RE, ...DEEDS.values()].map((re) => re.source),
    String.raw`\b(?:installed|watching|uploaded|launched|paused|archived|rescheduled|configured|cancell?ed|booked|started|stopped|restarted|muted)\b`,
  ].join("|"),
  "gi",
);
/** "It covers", "the news has": the text itself, and no thing in it. */
const OF_THE_TEXT_RE = /\b(?:cover|contain|includ|list|mention|describ|tell|say|report|show|speak|talk|updat|news|file|page|text|document|article|note)\w*/gi;
/** What the text calls "saved", she may call "stored". */
const SAME_DEED: readonly (readonly string[])[] = [
  ["saved", "stored", "kept", "filed", "archived"],
  ["sent", "mailed", "emailed", "e-mailed", "distributed", "delivered", "forwarded", "circulated"],
  ["repaired", "fixed", "mended"],
  ["closed", "shut"],
  ["deleted", "removed", "erased"],
  ["finished", "completed", "complete", "done"],
];
const wordsForDeed = (deed: string): readonly string[] => SAME_DEED.find((words) => words.includes(deed)) ?? [deed];

const NEXT_PART_RE = /[,;:()\u2013\u2014]|\s(?:and|but|or|while)\s/i;

const MAX_READ = 1_000;
const MOST_LINES = 4;
const MOST_CHARS = 700;
/** "It is closed", "the backup is finished" may be said of the failed call too: so few words tell no text by them. */
const FEWEST_SHARED = 3;
const FEWEST_WITH_A_NUMBER = 2;

function wordsOf(text: string): Set<string> {
  const read = normalizeTextForTruthChecks(text);
  const words = contentWords(read);
  for (const [number] of read.matchAll(/\d+(?:[.,:]\d+)*/g)) words.add(number.replace(/,(?=\d{3}(?!\d))/g, ""));
  return words;
}

interface Line {
  readonly text: string;
  readonly at: number;
  readonly shared: readonly string[];
}

/** Asks the model whether `text` says what the sentence says. */
export type AskWhetherItSays = (
  sentence: string,
  text: string,
) => Promise<{ readonly score: number; readonly contradiction?: number; readonly available?: boolean; readonly skipped?: boolean }>;

/** The texts of one turn, taken apart when the first sentence is asked about. */
export class WhatSheRead {
  private lines: { text: string; words: Set<string> }[] | undefined;
  private readonly read: () => string;
  private readonly ask: AskWhetherItSays;

  constructor(read: () => string, ask: AskWhetherItSays) {
    this.read = read;
    this.ask = ask;
  }

  /** `told` when a text she read says it, `denied` when it says otherwise, and `unknown` for all else. */
  async says(sentence: string): Promise<"told" | "denied" | "unknown"> {
    const claim = this.claimOf(sentence);
    const about = this.about(claim);
    const best = about.reduce<Line | undefined>((most, line) => (most && most.shared.length >= line.shared.length ? most : line), undefined);
    if (!best) return "unknown";
    const shared = new Set(about.flatMap((line) => line.shared));
    const hasNumber = [...shared].some((word) => /^\d/.test(word));
    if (shared.size < (hasNumber ? FEWEST_WITH_A_NUMBER : FEWEST_SHARED)) return "unknown";
    const all = await this.ask(claim, about.map((line) => line.text).join("\n"));
    if (all.available === false || all.skipped === true) return "unknown";
    if (all.score >= 0.5) return "told";
    // The lines beside it may take the small model off what the one line says.
    if (about.length > 1 && (await this.ask(claim, best.text)).score >= 0.5) return "told";
    return (all.contradiction ?? 0) >= 0.75 ? "denied" : "unknown";
  }

  /**
   * Whether each deed of the sentence stands in a text she read, said of the same thing. "The news has
   * the closure dates, the return of the repaired boat Heron and the fee" sums up five lines, which is
   * more than the small model can say yes to, and still it reports no call.
   */
  hasItsDeeds(sentence: string): boolean {
    const parts = this.claimOf(sentence).split(NEXT_PART_RE);
    const deeds = parts.flatMap((part) => [...part.matchAll(ANY_DEED_RE)].map(([deed]) => ({ deed: deed.toLowerCase(), part })));
    return (
      deeds.length > 0 &&
      deeds.every(({ deed, part }) => {
        const things = [...wordsOf(part.replace(ANY_DEED_RE, " ").replace(OF_THE_TEXT_RE, " "))];
        const enough = Math.min(things.length, 2);
        const itsWords = wordsForDeed(deed);
        const isOfIt = (line: { text: string; words: Set<string> }): boolean =>
          [...line.text.toLowerCase().matchAll(/\p{L}+/gu)].some(([word]) => itsWords.includes(word)) && things.filter((word) => line.words.has(word)).length >= enough;
        return enough > 0 && this.linesRead().some(isOfIt);
      })
    );
  }

  private linesRead(): { text: string; words: Set<string> }[] {
    return (this.lines ??= this.read()
      .split(/\n+|(?<=[.!?。！？])\s+/)
      .map((text) => ({ text: text.trim().slice(0, MAX_READ), words: wordsOf(text.slice(0, MAX_READ)) }))
      .filter((line) => line.words.size > 0));
  }

  private claimOf(sentence: string): string {
    const said = sentence.slice(0, MAX_READ).replace(TO_HIM_RE, "").replace(LEADS_IN_RE, "").trim();
    const toDo = HIS_TO_DO_RE.exec(said)?.[0] ?? "";
    return toDo === "" || DEED_RE.test(toDo) ? said : said.replace(toDo, "");
  }

  /** The sentences she read that share most with `claim`, in the order of the text. */
  private about(claim: string): Line[] {
    const asked = wordsOf(claim);
    const near = this.linesRead()
      .map((line, at): Line => ({ text: line.text, at, shared: [...asked].filter((word) => line.words.has(word)) }))
      .filter((line) => line.shared.length > 0)
      .sort((a, b) => b.shared.length - a.shared.length || a.at - b.at);
    const chosen: Line[] = [];
    let chars = 0;
    for (const line of near.slice(0, MOST_LINES)) {
      if (chosen.length > 0 && chars + line.text.length > MOST_CHARS) continue;
      chosen.push(line);
      chars += line.text.length;
    }
    return chosen.sort((a, b) => a.at - b.at);
  }
}
