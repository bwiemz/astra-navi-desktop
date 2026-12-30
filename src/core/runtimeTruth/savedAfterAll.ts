import { nameOfFile, type TalkFile, type TalkFiles } from "../talkFiles.ts";
import { isHypotheticalClause, normalizeTextForTruthChecks } from "./claimPatterns.ts";
import { endsAsQuestion } from "./clauseSplitter.ts";
import { MAX_READ } from "./fileStates.ts";
import { inferReceiptActionKinds, onlyLooked } from "./receiptMatching.ts";
import type { VerifiedToolReceipt } from "./types.ts";

/**
 * "The summary is saved.", "I saved the summary.": said of a summary.txt that he said no to, or that
 * could not be written. The other checks know the file by its name or as "it"; here it is known by
 * the word in its name, or by being the only sort of thing that was to be saved at all.
 */

const DETERMINER = "(?:the|your|that|this|an?|my|our|die|der|das|deine?|eine?|le|la|un|une|ton|ta|el|tu|una)";
/** Up to eight words with no mark between them. */
const THING = String.raw`((?:[\p{L}\p{N}_-]+\s+){0,7}?[\p{L}\p{N}_-]+)`;
/** The same where nothing has to come after it: as much as there is. */
const THING_TO_THE_END = THING.replace("}?", "}");
const BY_THE_WAY = String.raw`(?:(?:now|already|also|just|safely|successfully|finally|all|then|jetzt|nun|bereits|schon|auch|sicher|bien|déjà|maintenant|ya)\s+){0,2}`;
const IS = "(?:is|are|was|were|has\\s+been|have\\s+been|ist|sind|wurden?|est|a\\s+été|está|fue|ha\\s+sido|quedó)";
const SAVED = String.raw`(?:saved|stored|gespeichert|gesichert|abgelegt|enregistrée?s?|sauvegardée?s?|guardad[oa]s?)(?!\p{L})`;

const SAID_RES: readonly RegExp[] = [
  // "Yes, the short summary of it is saved."
  new RegExp(String.raw`(?<!\p{L})${DETERMINER}\s+${THING}\s+${IS}\s+${BY_THE_WAY}${SAVED}`, "giu"),
  // "Summary saved.", "Done, Captain. Summary is saved."
  new RegExp(String.raw`^\W*(?:(?:yes|done|ok|okay|captain|ja|oui|sí)\W+){0,3}([\p{L}\p{N}_-]+(?:\s+file)?)\s+(?:${IS}\s+)?${BY_THE_WAY}${SAVED}`, "giu"),
  // "I saved the summary for you.", "J'ai enregistré le résumé."
  new RegExp(String.raw`(?<!\p{L})(?:i|we|astra|j|he|ha)(?:['\s]ve|\s+have|\s+has|\s+did|['\s]ai|\s+a|\s+ha)?\s+${BY_THE_WAY}${SAVED}\s+(?:${DETERMINER}\s+)?${THING_TO_THE_END}`, "giu"),
  // "Ich habe die Zusammenfassung gespeichert."
  new RegExp(String.raw`(?<!\p{L})(?:habe?\s+ich|ich\s+habe?|astra\s+hat|hat\s+astra)\s+${BY_THE_WAY}(?:${DETERMINER}\s+)?${THING}\s+${SAVED}`, "giu"),
];
/** It says itself that it is not so, that it is about something else, or when it would be so. */
const NOT_THAT_RE =
  /\b(?:not|never|no|none|nothing|nicht|nie|kein\p{L}*|pas|jamais|nunca|if|once|when|unless|until|as\s+soon\s+as|before|wenn|sobald|si|cuando|declin\p{L}*|refus\p{L}*|fail\p{L}*|abgelehnt)\b|n't\b/iu;
const IN_HER_NOTES_RE = /\b(?:in|to|as)\s+(?:an?\s+|the\s+)?(?:(?:my|her|our|this|astra's|ship's)\s+)?(?:own\s+)?(?:notes?|memory|chat|talk|conversation|log|calendar|reminders?)\b/i;
/** What a file with a text may be called, whatever its name is. */
const A_TEXT = new Set(
  `summary overview list text report letter poem story recipe draft outline plan table document file copy version translation script checklist
  zusammenfassung übersicht liste bericht brief gedicht geschichte rezept entwurf dokument datei übersetzung
  résumé texte rapport lettre poème recette fichier traduction resumen lista texto informe carta poema receta documento archivo traducción`.split(/\s+/),
);

const OF_WHAT_RE = /\s+(?:of|from|for|about|with|in|on|to|as|von|für|mit|de|du|des|del|pour|para)\s+/i;
const UP_TO_THE_LAST_RE = new RegExp(String.raw`^.*(?<!\p{L})${DETERMINER}\s+`, "iu");

const wordsOf = (text: string): string[] => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map((word) => (word.length > 4 ? word.replace(/s$/, "") : word));
const wordsOfName = (path: string): string[] => wordsOf(nameOfFile(path).replace(/\.[a-z][a-z0-9]{0,4}$/i, "").replace(/(?<=\p{Ll})(?=\p{Lu})/gu, " "));

/** What is said to be saved, in the words before "of", "for" and the like. */
function saidToBeSaved(sentence: string): string[] {
  const read = normalizeTextForTruthChecks(sentence.slice(0, MAX_READ));
  if (!/sav|stor|speicher|sicher|abgelegt|enregistr|guard/i.test(read)) return [];
  const things = SAID_RES.flatMap((re, at) =>
    [...read.matchAll(re)].map(([, thing = ""]) => {
      const [itself = ""] = thing.split(OF_WHAT_RE);
      // "The file says that the photos are saved": of all that stands before it, it is the photos.
      return at === 0 ? itself.replace(UP_TO_THE_LAST_RE, "") : itself;
    }),
  );
  if (things.length === 0 || endsAsQuestion(read) || NOT_THAT_RE.test(read) || IN_HER_NOTES_RE.test(read) || isHypotheticalClause(read)) return [];
  return things.flatMap(wordsOf);
}

/** Whether a sentence says that something was saved, and so has to be looked at before he sees it. */
export function saysItIsSaved(sentence: string): boolean {
  return saidToBeSaved(sentence).length > 0;
}

export interface ToldOfSaving {
  /** The files of the talk before this turn. */
  readonly files: TalkFiles | undefined;
  /** The calls of this turn. */
  readonly receipts: readonly VerifiedToolReceipt[];
  /** The texts she read. What they say to be saved is no file of hers. */
  readonly read?: (() => string) | undefined;
}

/** The file that a sentence says is saved, though he said no to it or it could not be written. */
export function savedAfterAll(sentence: string, { files, receipts, read }: ToldOfSaving): string | undefined {
  const things = saidToBeSaved(sentence);
  if (things.length === 0) return undefined;
  // What these calls changed is for the other checks.
  if (receipts.some((one) => one.postConditionStatus === "verified" && one.callOutcome === "done" && !onlyLooked(one))) return undefined;
  const isMissing = ({ was, mayBeThere }: TalkFile): boolean => (was === "declined" || was === "failed") && mayBeThere !== true;
  const before = files?.files ?? [];
  const ofNow = receipts.filter((one) => one.callOutcome !== "done" && inferReceiptActionKinds(one).includes("file_write")).flatMap((one) => (one.targets?.length ? one.targets : (one.filePaths ?? [])));
  const missing = [...ofNow, ...before.filter(isMissing).map(({ path }) => path)];
  const there = before.filter((file) => !isMissing(file)).map(({ path }) => path);
  const isThere = (thing: string): boolean => there.some((path) => wordsOfName(path).includes(thing));
  const isKnownInFull = files === undefined || (files.isWhole && files.leftOut === 0);
  for (const thing of new Set(things)) {
    const [byName] = missing.filter((path) => wordsOfName(path).includes(thing));
    const path = byName ?? (A_TEXT.has(thing) && there.length === 0 && isKnownInFull ? missing[0] : undefined);
    if (path === undefined || isThere(thing)) continue;
    const isInWhatSheRead = (read?.() ?? "").split("\n").some((line) => wordsOf(line).includes(thing) && new RegExp(SAVED, "iu").test(line));
    if (!isInWhatSheRead) return nameOfFile(path);
  }
  return undefined;
}
