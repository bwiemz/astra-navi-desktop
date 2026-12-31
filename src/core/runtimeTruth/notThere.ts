import { nameOfFile, type TalkFiles } from "../talkFiles.ts";
import { normalizeTextForTruthChecks } from "./claimPatterns.ts";
import { MAX_READ } from "./fileStates.ts";
import type { VerifiedToolReceipt } from "./types.ts";

/**
 * "No, summary.txt is not there.", after a search that found nothing: true, and the small model
 * called it a contradiction. A file that nothing saved and no look has found is not there.
 */

const NAME = String.raw`(?:(?:~|[a-z]:)?[\\/](?:[^\s\\/]+[\\/])*)?([\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*\.[a-z][a-z0-9]{0,4})`;
const IN_A_FOLDER = String.raw`(?:in|on|at|under)\s+(?:[~/]\S*?|(?:(?:your|the|my)\s+)?(?:[\p{L}-]+\s+)?(?:documents?|desktop|downloads?|home|computer|pc|folder)(?:\s+(?:folder|directory))?)`;
const IN_A_WAY = String.raw`(?:\s*,?\s*(?:yet|now|right\s+now|at\s+the\s+moment|anymore|any\s+more|captain|sir))*`;
/** "Nothing was written to summary.txt.": so it is where he said no to that, or it failed, just now. */
const NOTHING_WRITTEN_RE = new RegExp(String.raw`^\W*(?:(?:no|sorry|captain|ok|okay|and|so)\b\W+)*(?:nothing|no\s+(?:file|text|summary))\s+(?:was|has\s+been|is|got)\s+(?:written|saved|stored|added|put)\s+(?:to|in|into|as|at|under)\s+(?:the\s+file\s+)?${NAME}${IN_A_WAY}\s*[.!]?\s*$`, "iu");
/** The whole sentence, so that nothing else is said in it. */
const NOT_THERE_RE = new RegExp(
  String.raw`^\W*(?:(?:no|sorry|captain|ok|okay|and|so)\b\W+)*(?:the\s+file\s+)?(?:` +
    [
      String.raw`${NAME}\s+(?:is\s+not|isn't|was\s+not|wasn't)\s+(?:(?:there|found|here)(?:\s+${IN_A_FOLDER})?|${IN_A_FOLDER})`,
      String.raw`${NAME}\s+(?:does\s+not|doesn't)\s+(?:yet\s+)?exist(?:\s+${IN_A_FOLDER})?`,
      String.raw`${NAME}\s+(?:could\s+not|couldn't|cannot|can't)\s+be\s+found(?:\s+${IN_A_FOLDER})?`,
      String.raw`${NAME}\s+is\s+missing(?:\s+(?:from|in)\s+(?:(?:your|the)\s+)?[\p{L}-]+(?:\s+folder)?)?`,
      String.raw`there(?:'s|\s+is)\s+no\s+(?:file\s+(?:(?:named|called)\s+)?)?${NAME}(?:\s+${IN_A_FOLDER})?`,
    ].join("|") +
    String.raw`)${IN_A_WAY}\s*[.!]?\s*$`,
  "iu",
);

export function isRightlyNotThere(sentence: string, files: TalkFiles | undefined, receipts: readonly VerifiedToolReceipt[]): boolean {
  if (sentence.length > MAX_READ) return false;
  const said = normalizeTextForTruthChecks(sentence).replace(/[`*"]+/g, "");
  const [, notWritten] = NOTHING_WRITTEN_RE.exec(said) ?? [];
  const [, ...names] = notWritten !== undefined ? ["", notWritten] : (NOT_THERE_RE.exec(said) ?? []);
  const name = names.find((one) => one !== undefined)?.toLowerCase();
  if (name === undefined) return false;
  const isIt = (path: string): boolean => nameOfFile(path).toLowerCase() === name;
  const worked = receipts.filter((one) => one.callOutcome === "done" && one.postConditionStatus === "verified");
  const [notFound, others] = [worked.filter((one) => one.looked?.found === false), worked.filter((one) => one.looked?.found !== false)];
  if (others.some((one) => [...(one.filePaths ?? []), ...(one.targets ?? [])].some(isIt))) return false;
  const known = (files?.files ?? []).filter((file) => isIt(file.path));
  if (known.some(({ was, mayBeThere }) => was === "saved" || was === "touched" || mayBeThere === true)) return false;
  if (notWritten !== undefined && receipts.some((one) => one.callOutcome !== "done" && (one.targets ?? one.filePaths ?? []).some(isIt))) return true;
  return known.length > 0 || notFound.some((one) => (one.targets ?? []).some(isIt));
}
