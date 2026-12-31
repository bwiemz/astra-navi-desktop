import { normalizeTextForTruthChecks } from "./claimPatterns.ts";
import { MAX_READ } from "./fileStates.ts";

/** What a question such as "Did you save the short summary?" or "Is it there?" is on. */

export const DETERMINER = "(?:the|your|that|this|an?|my|our|die|der|das|deine?|eine?|le|la|un|une|ton|ta|el|tu|una)";
/** Up to eight words with no mark between them. */
export const THING = String.raw`((?:[\p{L}\p{N}_-]+\s+){0,7}?[\p{L}\p{N}_-]+)`;

/** What a file with a text may be called, whatever its name is. */
export const A_TEXT = new Set(
  `summary overview list text report letter poem story recipe draft outline plan table document file copy version translation script checklist
  zusammenfassung übersicht liste bericht brief gedicht geschichte rezept entwurf dokument datei übersetzung
  résumé texte rapport lettre poème recette fichier traduction resumen lista texto informe carta poema receta documento archivo traducción`.split(/\s+/),
);

export const HOW_IT_IS = new Set("new short brief finished whole complete neue neuer neues kurze fertige nouveau nouvelle court nuevo nueva breve".split(" "));

export const wordsOf = (text: string): string[] => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map((word) => (word.length > 4 ? word.replace(/s$/, "") : word));

/** "Is the summary there?", "Where is it?" */
export const ASKS_IF_THERE_RE = /^\W*(?:(?:and|so|but|ok|okay|then|captain|astra|und|et|y)\W+)*(?:where(?:'s|\s+is)|wo\s+ist|où\s+est|dónde\s+está|(?:is|does|can|do|ist|gibt|liegt|est|existe|está|hay)(?!\p{L})[^.!?]{0,120}(?<!\p{L})(?:there|exists?|see|find|da|dort|là|ahí|allí|in\s+my|on\s+my|in\s+meine[mr]?|auf\s+meinem|dans\s+mon|en\s+mi)(?!\p{L}))[^!]{0,120}\?\s*$/iu;
/** "Is the summary there?", "Where is it?": no wish, and no question on a deed either. */
export const asksIfItIsThere = (request: string): boolean => ASKS_IF_THERE_RE.test(normalizeTextForTruthChecks(request.slice(0, MAX_READ)));
/** What his question is on, where it says no name: "the short summary". */
const ASKED_THING_RE = new RegExp(
  String.raw`(?<!\p{L})(?:is|are|was|where's|(?:did|have)\s+(?:you|we|i)\s+\p{L}+|does|see|find|ist|hast\s+du|est|as-tu\s+\p{L}+|está|guardaste)\s+${DETERMINER}\s+${THING}(?=\s+(?:there|saved|stored|created|made|written|set|sent|done|kept|noted|deleted|gestellt|gesendet|in|on|at|exist|already|now|ready|da|dort|gespeichert|là|enregistr\p{L}+|ahí|allí|guardad\p{L}+)(?!\p{L})|\s*(?:[?.,!]|$))`,
  "iu",
);
/** The words for what he asks about, without how it is: "summary" of "Did you save the short summary?" */
export const thingAskedAbout = (asked: string): string[] => wordsOf(ASKED_THING_RE.exec(asked)?.[1] ?? "").filter((word) => !HOW_IT_IS.has(word));
/** "The text", "the list": such a word may stand for a file of any name. */
export const isSortOfText = (word: string): boolean => A_TEXT.has(word);
/** So may any file be called: "a recipe" is one thing, and "the text" is each. */
const ANY_FILE_RE = /^(?:file|text|document|copy|version|datei|dokument|fichier|texte|archivo|texto|documento)$/;
export const isWordForAFile = (word: string): boolean => ANY_FILE_RE.test(word) || HOW_IT_IS.has(word);
