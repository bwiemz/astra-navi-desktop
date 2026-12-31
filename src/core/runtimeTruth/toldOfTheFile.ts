import type { TalkFiles } from "../talkFiles.ts";
import type { UsualFolders } from "../usualFolders.ts";
import { isHypotheticalClause, normalizeTextForTruthChecks } from "./claimPatterns.ts";
import { endsAsQuestion } from "./clauseSplitter.ts";
import { fileMeant } from "./doneEarlier.ts";
import { folderOf, isAt, MAX_READ, namesIn, placesSaidIn } from "./fileStates.ts";
import { normalizePathTarget } from "./receiptTargets.ts";
import { isSaidOf, saysItIsSaved } from "./savedAfterAll.ts";
import { DETERMINER, isSortOfText, THING, thingAskedAbout, wordsOf } from "./whatHeAsksAbout.ts";

/**
 * "Yes, the summary is on your Desktop." and "It has 900 characters.", said of a file that she saved
 * in Documents with 150 of them. The app knows the place and the text from the call.
 */

const UNITS: readonly (readonly [RegExp, (text: string) => readonly number[]])[] = [
  [/^(?:char|zeichen|caract)/i, (text) => [text.length, [...text].length, Buffer.byteLength(text), text.trim().length]],
  [/^bytes?/i, (text) => [Buffer.byteLength(text), text.length]],
  [/^(?:words?|wörter|mots|palabras)/i, (text) => [text.split(/\s+/).filter(Boolean).length, (text.match(/[\p{L}\p{N}]+/gu) ?? []).length, (text.match(/\p{L}+/gu) ?? []).length]],
  [/^(?:lines?|zeilen|lignes|líneas)/i, (text) => [text.split("\n").length, text.split("\n").filter((line) => line.trim() !== "").length]],
];
const HOW_LONG_RE = new RegExp(
  String.raw`(?:^|[,.;:!]|(?<!\p{L})(?:yes|and|captain|ja|oui|sí|und|et|y)(?!\p{L}))\W*(?:(it|that|its\s+(?:length|size)|es|sie|il|elle)|${DETERMINER}\s+${THING}|\S+\.\p{L}\w{0,4})(?:'s|\s+(?:is|has|contains|holds|comes\s+to|counts|ist|hat|enthält|fait|contient|a|tiene|contiene))\s+(?:(?:saved|there|now|also|only|just|exactly|a\s+total\s+of|and|has|is|jetzt|nur|genau)\s+){0,4}(?:(about|around|roughly|approximately|nearly|almost|some|~|etwa|rund|ungefähr|environ|unos|unas)\s*)?(\d{1,3}(?:[,.]\d{3})+|\d{1,9})\s+(characters?|chars?|bytes?|words?|lines?|zeichen|wörter|zeilen|caractères|mots|lignes|caracteres|palabras|líneas)(?!\p{L})`,
  "iu",
);
/** "Astra saved it right away, 900 characters." */
const SAVED_SO_LONG_RE = /\b(?:saved|stored|wrote|written|gespeichert|enregistré|guardado)\b[^.;:!?]{0,40}?[,(\u2013\u2014-]\s*(?:(?:all|now|exactly|with|and\s+it\s+has)\s+)?(?:(about|around|roughly|approximately|nearly|almost|some|~|etwa|rund|environ|unos)\s*)?(\d{1,3}(?:[,.]\d{3})+|\d{1,9})\s+(characters?|chars?|bytes?|words?|lines?|zeichen|wörter|zeilen|caractères|mots|lignes|caracteres|palabras|líneas)(?!\p{L})/iu;
/** Then it counts something else than the whole text. */
const COUNTS_A_PART_RE = /\b(?:without|excluding|not\s+counting|spaces?|blanks?|limit|maximum|at\s+most|under|less|more|fewer|over|than|each|per|first|last|ohne|sans|sin)\b/i;

function tellsAnotherLength(said: string, text: string, asked: string, path: string, evidence: string): boolean {
  const [, , thing, about, digits = "", unit = ""] = HOW_LONG_RE.exec(said) ?? ["", "", undefined, ...(SAVED_SO_LONG_RE.exec(said)?.slice(1) ?? [])];
  if (unit === "" || COUNTS_A_PART_RE.test(said)) return false;
  const itsWords = [...wordsOf(path), ...thingAskedAbout(asked)];
  if (thing !== undefined && !wordsOf(thing).some((word) => itsWords.includes(word) || isSortOfText(word))) return false;
  const count = Number(digits.replace(/[,.]/g, ""));
  // A command or the calculator said so just now.
  if (new RegExp(String.raw`(?<!\d)${count}(?!\d)`).test(evidence)) return false;
  const real = UNITS.find(([re]) => re.test(unit))?.[1](text) ?? [];
  const off = about === undefined ? 1 : Math.max(5, count * 0.1);
  return real.length > 0 && real.every((one) => Math.abs(one - count) > off);
}

/** What is wrong in a sentence on a file of an earlier turn: the place, or how long it is. */
export function toldWrongOfIt(
  sentence: string,
  { request, files, folders, evidence }: { readonly request: string; readonly files: TalkFiles | undefined; readonly folders?: UsualFolders | undefined; readonly evidence: string },
): "place" | "length" | undefined {
  if (!files?.turns?.length) return undefined;
  const said = normalizeTextForTruthChecks(sentence.slice(0, MAX_READ)).replace(/[`*]+/g, "");
  const places = placesSaidIn(said);
  const isOfLength = HOW_LONG_RE.test(said) || SAVED_SO_LONG_RE.test(said);
  if ((places.length !== 1 && !isOfLength) || endsAsQuestion(said) || isHypotheticalClause(said)) return undefined;
  const file = fileMeant(sentence, request, files);
  if (file === undefined) return undefined;
  if (places.length === 1 && saysItIsSaved(sentence) && isSaidOf(sentence, file.path, request) && !isAt(places[0] ?? "", folderOf(normalizePathTarget(file.path)), folders)) return "place";
  const asked = normalizeTextForTruthChecks(request.slice(0, MAX_READ));
  const isOfAnother = namesIn(said).length > 1;
  return isOfLength && !isOfAnother && file.text !== undefined && tellsAnotherLength(said, file.text, asked, file.path, evidence) ? "length" : undefined;
}
