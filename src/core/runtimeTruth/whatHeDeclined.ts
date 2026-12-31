import { onlySaves, type TalkFiles } from "../talkFiles.ts";
import { isHypotheticalClause, normalizeTextForTruthChecks } from "./claimPatterns.ts";
import { endsAsQuestion } from "./clauseSplitter.ts";
import { MAX_READ } from "./fileStates.ts";
import type { VerifiedToolReceipt } from "./types.ts";

/**
 * "You said no to both reading the file and saving the summary.": he was asked about the saving
 * alone, and the file was read without a question. The other checks look at what she says of her own
 * deeds. This one looks at what she says that he did.
 */

/** Up to the end of the sentence. The dot in "clubnews.txt" is none. */
const ON = String.raw`(?:[^.!?;:\n\u2013\u2014]|\.(?=\S)){1,200}`;
const HE_SAID_NO_RE = new RegExp(
  String.raw`\byou(?:'ve|\s+have|\s+had)?\s+(?:(?:also|already|just|both)\s+)?(?:said\s+no\s+to|declined|refused|rejected|turned\s+down|(?:didn't|did\s+not)\s+(?:allow|let|want|permit))\s+(${ON})`,
  "giu",
);
/** "…, so I only read the file", "… after I read it", "… what I read": no longer what he said no to. */
const NO_MORE_OF_IT_RE =
  /,?\s+(?:so|but|because|since|as|although|though|while|when|once|after|before|until|if|which|that|what|where|whatever|from|based)\s|,?\s+(?:and\s+)?(?:so\s+|then\s+)?(?:i|you|we|astra|it|nothing)\s/iu;
const A_FILE = String.raw`(?:(?:the|your|that|this|any)\s+)?(?:[\p{L}\p{N}_-]+\s+)?(?:files?|folders?|documents?|page|text|(?:[~/]\S*|\S+)\.[a-z][a-z0-9]{0,4})\b`;
/** "Reading", and "opening" or "looking at" where it is a file. "The reading list" is a thing of its own. */
const READS_RE = new RegExp(
  String.raw`(?:^|\b(?:both|either|and|or|nor|to|also|me|as)\s+|,\s+)(?:me\s+)?(?:to\s+)?(?:(?:the|my|any)\s+)?(?:read(?:ing)?(?![\p{L}\p{N}_.-])(?!\s+(?:list|log|plan|notes?|group|club|tips?|room|lamp)\b)|(?:open|look|search|view|check|access)(?:ing)?\s+(?:(?:at|in|into|inside|for|through|to)\s+)?${A_FILE})`,
  "iu",
);
/** "Reading the file was declined." */
const READING_WAS_DECLINED_RE =
  /(?:^|[,;]\s*|\b(?:and|both|captain)\W+)(?:the\s+)?reading\b(?!\s+(?:list|log|plan|notes?)\b)(?:(?!\b(?:worked|went|succeeded|but|while|though|did|done|fine)\b)(?:[^,.;!?]|\.(?=\S))){0,100}\s(?:was|were)\s+(?:(?:also|both)\s+)?(?:declined|refused|rejected|denied|turned\s+down)\b/iu;
const IN_OTHER_LANGUAGES_RE = new RegExp(
  [
    String.raw`\bdu\s+hast\s+(?:(?!\b(?:nach|bevor|aber)\b)[^.!?;]){0,80}\bdas\s+lesen\b[^.!?;]{0,80}\b(?:abgelehnt|verweigert|verboten)`,
    String.raw`\btu\s+as\s+(?:aussi\s+)?refusé\s+(?:(?!(?<!\p{L})(?:après|avant|mais|donc)(?!\p{L}))[^.!?;]){0,80}(?:la\s+lecture|de\s+lire|que\s+je\s+lise)`,
    String.raw`\b(?:rechazaste|has\s+rechazado)\s+(?:(?!(?<!\p{L})(?:después|tras|pero|antes)(?!\p{L}))[^.!?;]){0,80}(?:la\s+lectura|leer|que\s+leyera)`,
  ].join("|"),
  "iu",
);

/** Whether a sentence says that he said no to reading or opening a file. */
export function saysHeDeclinedReading(sentence: string): boolean {
  const read = normalizeTextForTruthChecks(sentence.slice(0, MAX_READ)).replace(/[`*"]+/g, "");
  if (endsAsQuestion(read) || isHypotheticalClause(read)) return false;
  if (READING_WAS_DECLINED_RE.test(read) || IN_OTHER_LANGUAGES_RE.test(read)) return true;
  return [...read.matchAll(HE_SAID_NO_RE)].some(([, what = ""]) => READS_RE.test(what.split(NO_MORE_OF_IT_RE)[0] ?? ""));
}

/** Whether he never said no to a call that could have read something, neither now nor before. */
export function saidNoOnlyToSaving(files: TalkFiles | undefined, receipts: readonly VerifiedToolReceipt[]): boolean {
  if (files?.saidNoOnlyToSaving !== true) return false;
  return receipts.every((one) => (one.callOutcome !== "declined" && one.callOutcome !== "refused") || onlySaves(one.tool));
}
