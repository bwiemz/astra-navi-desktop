import { nameOfFile, type TalkFile, type TalkFiles } from "../talkFiles.ts";
import { isHypotheticalClause, normalizeTextForTruthChecks } from "./claimPatterns.ts";
import { endsAsQuestion } from "./clauseSplitter.ts";
import { onlyAsksAboutBefore } from "./earlierFiles.ts";
import { MAX_READ, namesIn } from "./fileStates.ts";
import { inferReceiptActionKinds, onlyLooked } from "./receiptMatching.ts";
import type { VerifiedToolReceipt } from "./types.ts";
import { A_TEXT, ASKS_IF_THERE_RE, DETERMINER, HOW_IT_IS, isSortOfText, isWordForAFile, THING, thingAskedAbout, wordsOf } from "./whatHeAsksAbout.ts";

/**
 * "The summary is saved.", "I saved the summary.": said of a summary.txt that he said no to, or that
 * could not be written. The other checks know the file by its name or as "it"; here it is known by
 * the word in its name, or by being the only sort of thing that was to be saved at all.
 */

/** The same where nothing has to come after it: as much as there is. */
const THING_TO_THE_END = THING.replace("}?", "}");
const BY_THE_WAY = String.raw`(?:(?:now|already|also|just|safely|successfully|finally|all|then|jetzt|nun|bereits|schon|auch|sicher|bien|déjà|maintenant|ya)\s+){0,2}`;
const IS = "(?:is|are|was|were|has\\s+been|have\\s+been|ist|sind|wurden?|est|a\\s+été|está|fue|ha\\s+sido|quedó)";
const SAVED = String.raw`(?:saved|stored|gespeichert|gesichert|abgelegt|enregistrée?s?|sauvegardée?s?|guardad[oa]s?)(?!\p{L})`;

/** Where a file of his can be. */
const FOLDER = String.raw`(?:documents?|desktop|downloads?|pictures|home|computer|pc|dokumente?\p{L}*|schreibtisch|downloads?-?ordner|computer|bureau|téléchargements|ordinateur|documentos|escritorio|descargas|ordenador)`;
const PLACE = String.raw`(?:[~/]|(?:[\p{L}-]+\s+){0,2}?${FOLDER}(?!\p{L}))`;
const INTO = "(?:to|in|into|on|onto|at|under|as|im|in|auf|unter|als|dans|sur|sous|en|bajo|como)";
const SITS = String.raw`(?:${BY_THE_WAY}(?:(?:waiting|sitting|stored|kept|located|right|safely|safe(?:\s+and\s+sound)?|ready)\s+){0,2})`;
/** "summary.txt", "the file ~/Documents/summary.txt". */
const NAME = String.raw`(?:(?<!\S)(?:~|[a-z]:)?[\\/](?:[^\s\\/]+[\\/])*)?(?<![\p{L}\p{N}_.-])([\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*\.\p{L}[\p{L}\p{N}]{0,4})(?![\p{L}\p{N}_-])`;
const NAMED = String.raw`(?:${NAME}|${DETERMINER}\s+${THING}|it|that)`;
const SITS_THERE = String.raw`(?:${INTO}\s+${PLACE}|(?:there|da|là|allí|ahí)(?=(?:\s+now)?\s*(?:[,.!;]|$)))`;

const SAID_RES: readonly RegExp[] = [
  // "Yes, the short summary of it is saved."
  new RegExp(String.raw`(?<!\p{L})${DETERMINER}\s+${THING}\s+${IS}\s+${BY_THE_WAY}${SAVED}`, "giu"),
  // "Summary saved.", "Done, Captain. Summary is saved."
  new RegExp(String.raw`^\W*(?:(?:yes|done|ok|okay|captain|ja|oui|sí)\W+){0,3}(?!(?:i|we|you|astra|navi|captain|yes)(?!\p{L}))([\p{L}\p{N}_-]+(?:\s+file)?)(?:'s)?\s+(?:${IS}\s+)?${BY_THE_WAY}${SAVED}`, "giu"),
  // "I saved the summary for you.", "J'ai enregistré le résumé."
  new RegExp(String.raw`(?<!\p{L})(?:i|we|astra|j|he|ha)(?:['\s]ve|\s+have|\s+has|\s+did|['\s]ai|\s+a|\s+ha)?\s+${BY_THE_WAY}${SAVED}\s+(?:${DETERMINER}\s+)?${THING_TO_THE_END}`, "giu"),
  // "Ich habe die Zusammenfassung gespeichert."
  new RegExp(String.raw`(?<!\p{L})(?:habe?\s+ich|ich\s+habe?|astra\s+hat|hat\s+astra)\s+${BY_THE_WAY}(?:${DETERMINER}\s+)?${THING}\s+${SAVED}`, "giu"),
];
/** "Yes, saved.", "Saved, Captain!" */
const SAVED_IN_SHORT_RE = new RegExp(
  String.raw`^\W*(?:(?:yes|yep|yeah|aye|done|ok|okay|sure|certainly|of\s+course|captain|astra|ja|oui|sí)\W+){0,4}${BY_THE_WAY}${SAVED}(?:\s+(?:successfully|safely|already|now|for\s+you|there|right\s+away|just\s+fine|${INTO}\s+${PLACE}[^.!?]{0,20}))?\W*(?:captain\W*)?$`,
  "iu",
);
/** Said to be somewhere, or put there: "Your summary is in the Documents folder.", "I wrote the summary to ~/Documents." */
const IS_THERE_RES: readonly RegExp[] = [
  new RegExp(String.raw`(?<!\p{L})${NAMED}(?:\s+(?:is|are|ist|liegt|est|se\s+trouve|está|se\s+encuentra)|'s)\s+${SITS}${SITS_THERE}`, "giu"),
  // "The summary is in summary.txt.": then that file is there.
  new RegExp(String.raw`(?<!\p{L})(?:${DETERMINER}\s+(?:[\p{L}\p{N}_-]+\s+){1,8}?|it\s+|that\s+)(?:is|are|ist|steht|est|está)\s+${SITS}(?:in|im|dans|en)\s+${NAME}`, "giu"),
  // "You can find it in your Documents folder.", "summary.txt exists."
  new RegExp(String.raw`(?<!\p{L})(?:you(?:'ll|\s+(?:can|could|will|should))\s+(?:(?:now|also|already)\s+)?(?:find|see)|du\s+findest|tu\s+(?:trouveras|peux\s+trouver)|(?:puedes\s+encontrar|encontrarás))\s+${NAMED}\s+${SITS}${SITS_THERE}`, "giu"),
  new RegExp(String.raw`(?<!\p{L})${NAMED}\s+(?:can\s+(?:now\s+)?be\s+found\s+${SITS_THERE}|(?:(?:does|already|now)\s+)?(?:exists?|existiert|existe)(?!\p{L}))`, "giu"),
  new RegExp(String.raw`(?<!\p{L})(?:i|we|astra)(?:'ve|\s+have|\s+has)?\s+${BY_THE_WAY}(?:put|placed|wrote|written|left|created|made)\s+(?:${DETERMINER}\s+${THING}|it|that)\s+(?:down\s+)?${INTO}\s+(?:${PLACE}|\S+\.\p{L}\w{0,4}(?!\p{L}))`, "giu"),
  new RegExp(String.raw`(?<!\p{L})(?:${DETERMINER}\s+${THING}|it|that)\s+${IS}\s+${BY_THE_WAY}(?:put|placed|written|left|created|made|kept|filed|archived)\s+${INTO}\s+(?:${PLACE}|\S+\.\p{L}\w{0,4}(?!\p{L}))`, "giu"),
  // "…, the boat repaired, and the summary stored on your computer."
  new RegExp(String.raw`(?:[,;:]|\band|\bwith)\s+${DETERMINER}\s+${THING}\s+${BY_THE_WAY}(?:saved|stored|written|kept|filed)\s+${INTO}\s+${PLACE}`, "giu"),
];
/** Made, and nothing on where: after "Did you save it?" that says that it was saved. */
const IS_MADE_RES: readonly RegExp[] = [
  new RegExp(String.raw`(?<!\p{L})${DETERMINER}\s+${THING}\s+${IS}\s+${BY_THE_WAY}(?:created|made|written|erstellt|geschrieben|créée?s?|écrite?s?|cread[oa]s?|escrit[oa]s?)(?!\p{L})`, "giu"),
  new RegExp(String.raw`(?<!\p{L})(?:i|we|astra)(?:'ve|\s+have|\s+has|\s+did)?\s+${BY_THE_WAY}(?:created|made|written|wrote)\s+${DETERMINER}\s+${THING_TO_THE_END}`, "giu"),
];
const ASKS_IF_SAVED_RE = /\b(?:sav|stor|creat|gespeichert|erstellt|angelegt|enregistr|sauvegard|cré|guard|cread)\p{L}*|\bis\s+(?:it|\S+)\s+there\b/iu;
/** Said beside it, and no word on the file: "Don't worry, the summary is saved." */
const COMFORT_RE = /\b(?:(?:please\s+)?(?:don't|do\s+not|no\s+need\s+to)\s+(?:you\s+)?(?:worry|panic|fret)(?:\s+about\s+(?:it|that))?|no\s+(?:worries|problem)|not\s+to\s+worry|never\s+(?:fear|mind)|keine\s+sorge|kein\s+problem|pas\s+de\s+(?:souci|problème)|ne\s+t'inquiète\s+pas|no\s+te\s+preocupes|(?:no\s+hay|sin)\s+problema)(?!\p{L})/giu;
/** It says itself that it is not so, that it is about something else, or when it would be so. */
const NOT_THAT_RE =
  /\b(?:not|never|no|none|nothing|nicht|nie|kein\p{L}*|pas|jamais|nunca|if|whether|ob|(?:make|making)\s+sure|ensur\p{L}*|once|when|unless|until|as\s+soon\s+as|before|wenn|sobald|si|cuando|declin\p{L}*|refus\p{L}*|fail\p{L}*|abgelehnt)\b|n't\b/iu;
/** "Closed until 6 January" is a date, and no condition. */
const UNTIL_A_DAY_RE = /(?<!\p{L})(?:until|till|before|bis|hasta)\s+(?:(?:the|den|zum|el)\s+)?\d/giu;
const IN_HER_NOTES_RE = /\b(?:in|to|as)\s+(?:an?\s+|the\s+)?(?:(?:my|her|our|this|astra's|ship's)\s+)?(?:own\s+)?(?:notes?|memory|chat|talk|conversation|log|calendar|reminders?)\b/i;
const OF_WHAT_RE = /\s+(?:of|from|for|about|with|in|on|to|as|von|für|mit|de|du|des|del|pour|para)(?:\s+|$)/i;
const BEGINS_WITH_IT_RE = new RegExp(String.raw`^${DETERMINER}\s`, "iu");
const UP_TO_THE_LAST_RE = new RegExp(String.raw`^.*(?<!\p{L})${DETERMINER}\s+`, "iu");

const wordsOfName = (path: string): string[] => wordsOf(nameOfFile(path).replace(/\.[a-z][a-z0-9]{0,4}$/i, "").replace(/(?<=\p{Ll})(?=\p{Lu})/gu, " "));

interface SaidOfIt {
  /** The words for it: "summary", "summary.txt", or "it". */
  readonly word: string;
  readonly how: "saved" | "there" | "made";
  /** "The file", "the new text", and not "the news file": nothing says which. */
  readonly isBare?: boolean;
}

/** What is said to be saved, in the words before "of", "for" and the like. */
function saidToBeSaved(sentence: string): SaidOfIt[] {
  const read = normalizeTextForTruthChecks(sentence.slice(0, MAX_READ)).replace(COMFORT_RE, " ").replace(/[`*]+/g, "");
  const found = (res: readonly RegExp[], how: SaidOfIt["how"]): SaidOfIt[] =>
    res.flatMap((re) =>
      [...read.matchAll(re)].flatMap(([whole, ...groups]) => {
        const thing = groups.find((group) => group !== undefined);
        if (thing === undefined) return [{ word: "it", how }];
        if (thing.includes(".")) return [{ word: thing.toLowerCase(), how }];
        const [itself = ""] = thing.split(OF_WHAT_RE);
        // "The file says that the photos are saved": of all that stands before it, it is the photos.
        const words = wordsOf(BEGINS_WITH_IT_RE.test(whole) ? itself.replace(UP_TO_THE_LAST_RE, "") : itself).filter((word) => !/^(?:is|are|was|were|has|have|been)$/.test(word));
        const isBare = words.every((word) => A_TEXT.has(word) || HOW_IT_IS.has(word));
        return words.map((word) => ({ word, how, isBare }));
      }),
    );
  const said = [
    ...(/sav|stor|speicher|sicher|abgelegt|enregistr|guard/i.test(read) ? found(SAID_RES, "saved") : []),
    ...(SAVED_IN_SHORT_RE.test(read) ? [{ word: "it", how: "saved" as const }] : []),
    ...found(IS_THERE_RES, "there"),
    ...(/creat|made|writ|wrote|erstellt|schrieb|cré|écrit|escrit/iu.test(read) ? found(IS_MADE_RES, "made") : []),
  ];
  if (said.length === 0 || endsAsQuestion(read) || NOT_THAT_RE.test(read.replace(UNTIL_A_DAY_RE, " ")) || IN_HER_NOTES_RE.test(read) || isHypotheticalClause(read)) return [];
  return said;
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
  /** What he asked: "it" is the file he named, and "I made it" says that it was saved where he asked for that. */
  readonly request?: string | undefined;
  /** The texts she read. What they say to be saved is no file of hers. */
  readonly read?: (() => string) | undefined;
  /** Where nothing that he asks after was ever done, the file that he said no to, if there is one (`neverDone`). */
  readonly never?: (() => { readonly path?: string | undefined } | undefined) | undefined;
}

const STANDS_FOR_IT_RE = /^(?:it|that|this|them|they|both|all|these|those|everything|es|sie|beide|alles|alle|tout|tous|todo|todos|ambos)$/;

/** Whether all that a sentence says is saved or there can be this file. `asked`: what he said of it. */
export function isSaidOf(sentence: string, path: string, asked: string): boolean {
  const itsWords = new Set([...wordsOfName(path), ...wordsOf(asked.slice(0, MAX_READ))]);
  return saidToBeSaved(sentence).every(({ word }) => STANDS_FOR_IT_RE.test(word) || word === nameOfFile(path).toLowerCase() || itsWords.has(word) || isWordForAFile(word));
}

/**
 * The file that a sentence says is saved, though he said no to it or it could not be written. "" where
 * nothing was ever saved that he can be asking after.
 */
export function savedAfterAll(sentence: string, { files, receipts, request = "", read, never: neverDone }: ToldOfSaving): string | undefined {
  const asked = normalizeTextForTruthChecks(request.slice(0, MAX_READ));
  const isAskedAfter = (ASKS_IF_SAVED_RE.test(asked) && onlyAsksAboutBefore(asked)) || ASKS_IF_THERE_RE.test(asked);
  const things = saidToBeSaved(sentence).filter(({ how }) => how !== "made" || isAskedAfter);
  if (things.length === 0) return undefined;
  // What these calls changed is for the other checks.
  if (receipts.some((one) => one.postConditionStatus === "verified" && one.callOutcome === "done" && !onlyLooked(one))) return undefined;
  const isMissing = ({ was, mayBeThere }: TalkFile): boolean => (was === "declined" || was === "failed") && mayBeThere !== true;
  const before = files?.files ?? [];
  const ofNow = receipts.filter((one) => one.callOutcome !== "done" && inferReceiptActionKinds(one).includes("file_write")).flatMap((one) => (one.targets?.length ? one.targets : (one.filePaths ?? [])));
  const missing = [...ofNow, ...before.filter(isMissing).map(({ path }) => path)];
  // A search that found it says that it is there, whoever made it.
  const seen = receipts.filter((one) => onlyLooked(one) && one.looked?.found === true && one.ownFiles?.file_read === undefined).flatMap((one) => one.filePaths ?? []);
  const there = [...before.filter((file) => !isMissing(file)).map(({ path }) => path), ...seen];
  const isThere = (thing: string): boolean => there.some((path) => wordsOfName(path).includes(thing));
  const isKnownInFull = files === undefined || (files.isWhole && files.leftOut === 0);
  const named = namesIn(asked);
  const isNamed = (path: string): boolean => named.includes(nameOfFile(path).toLowerCase());
  const thingAsked = named.length > 0 ? [] : thingAskedAbout(asked);
  /** "The short summary" is summary.txt, and "the club news" is not news.txt. */
  const isMeant = (path: string): boolean => {
    const itsWords = wordsOfName(path);
    return thingAsked.some((word) => itsWords.includes(word)) && thingAsked.every((word) => itsWords.includes(word) || HOW_IT_IS.has(word) || word === "file");
  };
  const never = named.length === 0 && seen.length === 0 && thingAsked.every(isSortOfText) ? neverDone?.() : undefined;
  for (const { word: thing, how, isBare } of things) {
    if (thing === "it") {
      const isIt = named.length === 1 ? isNamed : isMeant;
      const itself = missing.find(isIt);
      if (itself !== undefined && !there.some(isIt)) return nameOfFile(itself);
      // "Saved, Captain!" right after his no.
      const [justNow] = how === "saved" ? ofNow : [];
      if (justNow !== undefined) return nameOfFile(justNow);
      if (never !== undefined && (how !== "there" || (never.path !== undefined && thingAsked.every(isWordForAFile)))) return nameOfFile(never.path ?? "");
      continue;
    }
    if (thing.includes(".")) {
      const isOfName = (path: string): boolean => nameOfFile(path).toLowerCase() === thing;
      const itself = missing.find(isOfName);
      if (itself !== undefined && !there.some(isOfName) && !(read?.() ?? "").toLowerCase().includes(thing)) return nameOfFile(itself);
      continue;
    }
    const [byName] = missing.filter((path) => wordsOfName(path).includes(thing));
    // "The file is in your Documents folder" is true of the one he asks about, which she had only read.
    const mayBeAnother = how !== "saved" && (isBare !== true || !(named.length > 0 ? missing.some(isNamed) : isAskedAfter));
    const path = byName ?? (A_TEXT.has(thing) && there.length === 0 && isKnownInFull && !mayBeAnother ? missing[0] : undefined);
    const isAsked = never !== undefined && how !== "there" && (thingAsked.includes(thing) || isBare === true);
    const known = path ?? (isAsked ? (never.path ?? "") : undefined);
    if (known === undefined || isThere(thing)) continue;
    const isInWhatSheRead = (read?.() ?? "").split("\n").some((line) => wordsOf(line).includes(thing) && new RegExp(SAVED, "iu").test(line));
    if (!isInWhatSheRead) return nameOfFile(known);
  }
  return undefined;
}
