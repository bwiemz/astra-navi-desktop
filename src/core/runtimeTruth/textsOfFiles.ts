import { nameOfFile, type TalkFile } from "../talkFiles.ts";

/**
 * "I saved packing.txt with socks, charger, and passport.", "… with those three items.": asked which
 * files she had saved, she said that of one whose text the talk still has, and it was cut as a deed
 * that no tool had done. What a sentence says is in a file is held against that text here.
 */

const COUNTS = "zero one two three four five six seven eight nine ten eleven twelve".split(" ");
/** Where a sentence comes to what is in the file. */
const COMES_TO_ITS_TEXT_RE = /,?\s+(?:(?:and|which|that|it)\s+)*(?:with|contain(?:s|ing)|holds?|holding|listing|mit|avec|con)\s+/giu;
const IS_INSIDE_RE = /^\s*(?:with|contain(?:s|ing)|holds?|holding|listing|mit|avec|con)\s+/iu;
/** Where it may be past it again: "… in your Documents folder", "…, for you". */
const MAY_BE_PAST_IT_RE = /,?\s+(?=(?:in|on|to|at|under|for|as|and|im|auf|unter|gespeichert|erstellt|dans|sur|pour|en|para)\b)/giu;
/** "you specified", "that you gave me": what he said is to be in it. */
export const AS_HE_SAID = String.raw`(?:(?:that\s+|which\s+)?you(?:'d|\s+had|'ve|\s+have)?\s+(?:asked(?:\s+(?:me\s+)?(?:for|to\s+(?:write|save|include|put\s+in(?:\s+it)?)))?|requested|specified|wanted|gave(?:\s+me)?|given(?:\s+me)?|provided|listed|named|mentioned|dictated|described|told\s+me|sent(?:\s+me)?|typed|wrote|supplied))`;
/** "the three lines you asked for:", "your items". A group each for the number and for what is counted. */
const LEADS_TO_IT_RE = new RegExp(
  String.raw`^(?:(?:the|your|those|these|that|this|all|following|exact|same|requested|specified|given|provided|a|an)\s+)*(?:(\d{1,3}|\p{L}+)\s+)?(items?|lines?|things?|entries|entry|points?|words|text|contents?|list|note|message)(?![\p{L}\p{N}])(?:\s+of\s+(?:text|content)(?![\p{L}\p{N}]))?(?:\s+${AS_HE_SAID}(?![\p{L}\p{N}]))?(?:\s+(?:inside|in\s+it))?\s*[:,\u2013\u2014-]?\s*`,
  "iu",
);
/** "your list of socks and a charger", "a list of three items: …" */
const LIST_OF_RE = /^(?:(?:the|your|that|this|a|an)\s+)?(?:list|note)\s+of\s+(?!(?:text|content)(?![\p{L}\p{N}]))/iu;
/** "…, passport listed", "… inside": nothing more about it. */
const IS_IN_IT_RE = /,?\s+(?:(?:all\s+)?(?:listed|written|included|noted)(?:\s+(?:inside|in\s+it|there))?|inside|in\s+(?:it|there)|on\s+it|as\s+(?:requested|specified|asked))$/iu;
/** "… on separate lines": so where the text has lines. */
const LINE_BY_LINE_RE = /,?\s+(?:(?:each\s+(?:one\s+)?)?on\s+(?:separate\s+lines|(?:its|their)\s+own\s+lines?|(?:a|its\s+own)\s+(?:separate\s+|new\s+)?line)|(?:with\s+)?one\s+(?:item\s+)?(?:per|on\s+each)\s+line|line\s+by\s+line)$/iu;
const LIST_MARK_RE = /^\s*(?:[-*•]|\d{1,3}[.)])\s+/;
const BETWEEN_ITEMS_RE = /\s*[,;\n]\s*(?:(?:and|und|et|y)\s+)?|\s+(?:and|und|et|y)\s+/iu;
const HIS_WORD_FOR_IT_RE = /^(?:a|an|the|your|some)\s+/iu;

/** The words alone, with a space on each side, so that "art" is not found in "party". */
const wordsOf = (text: string): string => ` ${(text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).join(" ")} `;

/** How many a text may be said to have: its lines, those with a mark, or the parts of its one line. */
function countsOf(text: string): number[] {
  const lines = text.split("\n").filter((line) => /[\p{L}\p{N}]/u.test(line));
  const marked = lines.filter((line) => LIST_MARK_RE.test(line)).length;
  return [lines.length, marked, lines.length === 1 ? itemsOf(text).length : 0].filter((count) => count > 0);
}

const itemsOf = (said: string): string[] => said.split(BETWEEN_ITEMS_RE).filter((item) => /[\p{L}\p{N}]/u.test(item));

/** Whether `told` tells of nothing but what is in `text`, the one of the file `name`. */
function tellsOf(told: string, name: string, text: string): boolean {
  // "Your packing list" has become "your packing.txt list" on its way here.
  const whole = told.replace(`${name} `, "");
  const isInLines = text.split("\n").filter((line) => /[\p{L}\p{N}]/u.test(line)).length > 1;
  const said = (isInLines ? whole.replace(LINE_BY_LINE_RE, "") : whole).replace(IS_IN_IT_RE, "").replace(LIST_OF_RE, "");
  if (said === "") return true;
  const [lead = "", number, what] = LEADS_TO_IT_RE.exec(said) ?? [];
  // "your packing list" of packing.txt has no number either.
  const count = number === undefined || wordsOf(name).includes(wordsOf(number)) ? undefined : /^\d/.test(number) ? Number(number) : COUNTS.indexOf(number.toLowerCase());
  // "the wrong items": no number, and nobody knows what it says of them.
  if (count === -1) return false;
  if (count !== undefined && (/^(?:words|text|content)/i.test(what ?? "") || !countsOf(text).includes(count))) return false;
  const rest = said.slice(lead.length);
  const all = wordsOf(text);
  if (wordsOf(rest).trim() === "") return what !== undefined;
  if (all.includes(wordsOf(rest))) return true;
  const items = itemsOf(rest);
  return (count === undefined || items.length === count) && items.every((item) => all.includes(wordsOf(item.trim().replace(HIS_WORD_FOR_IT_RE, ""))));
}

/** The clause without what it says is in the file called `name`, where that is so. */
export function withoutItsText(clause: string, name: string, files: readonly TalkFile[]): string {
  const texts = files.filter((file) => nameOfFile(file.path).toLowerCase() === name).map((file) => file.text);
  const isSo = (said: string): boolean => texts.length > 0 && texts.every((text) => text !== undefined && tellsOf(said.trim(), name, text));
  const said = clause.replace(/\s*\(([^()]{2,400})\)/gu, (whole, inside: string) => (isSo(inside.replace(IS_INSIDE_RE, "")) ? "" : whole));
  for (const { 0: lead, index: at } of said.matchAll(COMES_TO_ITS_TEXT_RE)) {
    const from = at + lead.length;
    const tail = said.slice(from);
    const ends = [tail.length, ...[...tail.matchAll(MAY_BE_PAST_IT_RE)].map((one) => one.index).reverse()];
    const end = ends.find((one) => one > 0 && isSo(tail.slice(0, one).replace(/[.!]\s*$/, "")));
    if (end !== undefined) return `${said.slice(0, at)}${tail.slice(end)}`;
  }
  return said;
}
