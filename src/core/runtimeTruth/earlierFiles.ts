import { type TalkFile, type TalkFiles, HEAD, nameOfFile } from "../talkFiles.ts";
import type { UsualFolders } from "../usualFolders.ts";
import { isHypotheticalClause, normalizeTextForTruthChecks } from "./claimPatterns.ts";
import { ANOTHER_DEED_RE, folderOf, isAt, lettersOf, MAX_READ, namesIn, placesSaidIn, QUOTED_RE, WANTS_IT_MADE_RE } from "./fileStates.ts";
import { endsAsQuestion } from "./clauseSplitter.ts";
import { normalizePathTarget } from "./receiptTargets.ts";

/**
 * "Which files did you save for me, and which did I say no to?": the calls of the turn cannot back
 * the answer, since the files are from earlier ones, and a small model that is asked instead called
 * a true "The very first file was alpha.txt" a contradiction. So it is held against the app's own
 * list of the talk's files. This only ever backs a sentence. What the list does not say stays with
 * the other checks.
 */
export interface EarlierFilesTold {
  readonly files: TalkFiles;
  readonly request: string;
  readonly evidence: string;
  readonly folders?: UsualFolders | undefined;
}

/** He speaks of what was done or said before. */
const LOOKS_BACK_RE =
  /\b(?:did|have|had|'ve)\s+(?:you|we|i|astra)\b|\b(?:you|we|i|astra)(?:'ve|\s+have|\s+had)?\s+(?:just\s+|already\s+|ever\s+)?(?:saved|created|made|wrote|written|put|asked|wanted|declined|refused|rejected|said)\b|\b(?:so\s+far|up\s+to\s+now|until\s+now|in\s+this\s+(?:talk|chat|conversation)|hast\s+du|habe\s+ich|haben\s+wir|bisher|in\s+diesem\s+(?:gespräch|chat)|as-tu|ai-je|avons-nous|jusqu'(?:ici|à\s+présent)|has\s+(?:guardado|creado)|he\s+pedido|hasta\s+ahora)\b|これまで|今まで|さっき|(?:作っ|保存し|頼ん)た|到目前为止|刚才|之前/iu;
/** And asks about it: a wish to have something made now is no such question. */
const ASKS_RE =
  /^(?:\W|(?:and|so|ok|okay|then|now|please|astra|captain|und|also|et|alors|y|entonces)\b|(?:can|could|would|will)\s+you\b|(?:kannst|könntest)\s+du\b)*(?:(?:why|when|how|who|what|which|where|did|does|do|is|are|was|were|has|have|had|list|show|tell|name|remind|give\s+me|welche\p{L}*|wie|wo|hast|habe|ist|liste|nenn\p{L}*|zeig\p{L}*|sag|quel\p{L}*|combien|as-tu|ai-je|où|dis|montre|qué|cuál\p{L}*|cuántos|dónde|has|dime|lista|muestra)(?![\p{L}\p{N}])|何|どの|どれ|どんな|哪|什么|列出|几)/iu;

/** Whether his message only asks about what was before: then no sentence of the answer tells of a deed of now. */
export function onlyAsksAboutBefore(request: string): boolean {
  const said = normalizeTextForTruthChecks(request.slice(0, MAX_READ)).split(/(?<=[.!?])\s+|(?<=[。！？])|\n+/).filter((one) => /[\p{L}\p{N}]/u.test(one));
  return said.some((one) => LOOKS_BACK_RE.test(one)) && said.every((one) => !WANTS_IT_MADE_RE.test(one) || (LOOKS_BACK_RE.test(one) && ASKS_RE.test(one)));
}

const OF_FILES_RE = /\b(?:files?|documents?|notes?\s+files?|datei(?:en)?|dokumente?|fichiers?|archivos?|ficheros?)\b|ファイル|文件|档案/iu;

/** Whether his message asks after files of this talk that the app has in its list, and for nothing else. */
export function asksAfterEarlierFiles(request: string, files: TalkFiles | undefined): boolean {
  if (!files || files.files.length === 0 || !onlyAsksAboutBefore(request)) return false;
  const names = namesIn(normalizeTextForTruthChecks(request.slice(0, MAX_READ)));
  if (names.length === 0) return OF_FILES_RE.test(request.slice(0, MAX_READ));
  const known = new Set(files.files.map((file) => nameOfFile(file.path).toLowerCase()));
  return names.every((name) => known.has(name));
}

const DECLINED_RE =
  /\b(?:declin|refus|reject|denied|deny|abgelehn|lehnt|verweiger|rechaz)\p{L}*|\bsa(?:id|ying)\s+no\b|\bturned\s+(?:it\s+|them\s+)?down\b|(?:\b(?:not|never|nicht|pas|no)\b|n't\b)[^,;]{0,30}\b(?:sav|creat|made|writ|gespeichert|erstellt|enregistr|cré|guard|cread)\p{L}*|断っ|断り|拒否|拒绝/iu;
const SAVED_RE = /\b(?:sav|creat|made|wrote|writ|gespeichert|erstellt|enregistr|cré|guard|cread)\p{L}*|保存|作成|作り|作っ|创建/iu;
/** What a file that was saved is no proof of, beside `ANOTHER_DEED_RE`. */
const CHANGED_RE = /\b(?:updat|edit|chang|append|add(?:ed|ing)|overwr|replac|fix|correct|again|anew|just\s+now|re-?(?:sav|creat|wr))\p{L}*|\b(?:aktualisier|geänder|ergänz|modifi|actualiz|cambi)\p{L}*/iu;
/** "The first file you asked for": that may be one he then said no to. */
const ASKED_RE = /\b(?:ask|want|request|verlang|gewünscht|gebeten|demand|pedi)\p{L}*|頼|お願い|要求/iu;
const NEXT_CLAUSE_RE = /;|\n|[.!?](?=\s|$)|[。！？]|\s[\u2013\u2014]\s|,?\s+(?:but|while|whereas|aber|mais|pero)\s+|,\s+(?:and\s+)?(?=you\s+\p{L})/iu;

const PLACES_IN_BRACKETS: readonly (readonly [RegExp, string])[] = [
  [/\((?:in\s+)?(?:(?:your|the|his)\s+)?home\b[^)]*\)/i, "home"],
  [/\((?:on\s+)?(?:(?:your|the|his)\s+)?desktop\b[^)]*\)/i, "desktop"],
  [/\((?:in\s+)?(?:(?:your|the|his)\s+)?documents\b[^)]*\)/i, "documents"],
  [/\((?:in\s+)?(?:(?:your|the|his)\s+)?downloads\b[^)]*\)/i, "downloads"],
];

const placesIn = (text: string): string[] => [
  ...new Set([...placesSaidIn(text), ...PLACES_IN_BRACKETS.filter(([re]) => re.test(text)).map(([, place]) => place)]),
];

const COUNTS = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty".split(" ");
const ORDINALS: readonly (readonly [RegExp, number])[] = [
  [/\b(?:first|erste[nrs]?|premi[eè]re?|primer[ao]?)\b|最初|第一/iu, 0],
  [/\b(?:second|zweite[nrs]?|deuxième|segund[ao])\b|二番目|第二/iu, 1],
  [/\b(?:third|dritte[nrs]?|troisième|tercer[ao]?)\b|三番目|第三/iu, 2],
  [/\b(?:last|latest|most\s+recent|letzte[nrs]?|derni[eè]re?|últim[ao])\b|最後|最后/iu, -1],
];
const OTHER_ORDINAL_RE = /\b(?:fourth|fifth|sixth|seventh|eighth|ninth|tenth|\d+(?:st|nd|rd|th)|next|previous|before|after|between)\b|番目/i;

const wasDeclined = ({ was }: TalkFile): boolean => was === "declined" || was === "failed";
const wasSaved = ({ was }: TalkFile): boolean => was === "saved";

function numbersIn(text: string): number[] {
  const words = [...text.toLowerCase().matchAll(/\b\p{L}+\b/gu)].map(([word]) => COUNTS.indexOf(word)).filter((count) => count > 1);
  return [...words, ...[...text.matchAll(/\d+/g)].map(([digits]) => Number(digits))];
}

function isOrderAsSaid(clause: string, name: string, isSaid: (file: TalkFile) => boolean, { files, leftOut, isWhole }: TalkFiles): boolean {
  const said = ORDINALS.filter(([re]) => re.test(clause)).map(([, at]) => at);
  if (OTHER_ORDINAL_RE.test(clause) || said.length > 1) return false;
  const [at] = said;
  if (at === undefined) return true;
  if (!isWhole || (leftOut > 0 && at >= HEAD)) return false;
  // "The first file you asked for", and "the first one I saved" where he had said no to the one before.
  const lists = SAVED_RE.test(clause) || DECLINED_RE.test(clause) ? [files.filter(isSaid)] : [files];
  if (leftOut > 0 && at !== -1 && lists[0] !== files) return false;
  return lists.some((list) => nameOfFile(list.at(at)?.path ?? "").toLowerCase() === name);
}

function isClauseSo(clause: string, { files, evidence, folders }: EarlierFilesTold): boolean {
  const names = [...new Set(namesIn(clause))];
  let rest = clause.toLowerCase();
  for (const [quote] of clause.matchAll(QUOTED_RE)) {
    if (!names.some((name) => lettersOf(name) === lettersOf(quote)) && !lettersOf(evidence).includes(lettersOf(quote))) return false;
    rest = rest.replace(quote.toLowerCase(), " ");
  }
  for (const name of names) rest = rest.replaceAll(name, " ");
  if (names.length === 0) return !SAVED_RE.test(rest) || DECLINED_RE.test(rest);
  if ([...rest.matchAll(ANOTHER_DEED_RE)].length > 0 || CHANGED_RE.test(rest)) return false;
  const placesOfAll = placesIn(clause);
  const hasOrder = ORDINALS.some(([re]) => re.test(rest)) || OTHER_ORDINAL_RE.test(rest);
  const isOfTheAsking = !SAVED_RE.test(rest) && (ASKED_RE.test(rest) || (hasOrder && placesOfAll.length === 0));
  const isSaid = DECLINED_RE.test(rest) ? wasDeclined : isOfTheAsking ? () => true : wasSaved;
  const lower = clause.toLowerCase();
  const starts = names.map((name) => lower.indexOf(name));
  const before = placesIn(clause.slice(0, Math.min(...starts)));
  const areThere = names.every((name, at) => {
    const next = Math.min(...starts.filter((start) => start > (starts[at] ?? 0)), clause.length);
    const own = placesIn(clause.slice(starts[at], next));
    const places = own.length > 0 ? own : before.length > 0 ? before : placesOfAll;
    return files.files.some((file) => {
      if (nameOfFile(file.path).toLowerCase() !== name || !isSaid(file)) return false;
      const folder = folderOf(normalizePathTarget(file.path));
      return places.length === 0 || places.some((place) => isAt(place, folder, folders));
    });
  });
  if (!areThere) return false;
  const counts = [names.length, files.files.length + files.leftOut, files.files.filter(isSaid).length];
  if (numbersIn(rest.replace(/\/[^\s,;)]*/g, " ")).some((count) => !counts.includes(count))) return false;
  return !hasOrder || (names.length === 1 && isOrderAsSaid(rest, names[0] ?? "", isSaid, files));
}

/** Whether all that a sentence tells of the files of this talk stands in the app's list of them. */
export function isSoInTheList(said: string, told: EarlierFilesTold): boolean {
  if (told.files.files.length === 0 || !onlyAsksAboutBefore(told.request)) return false;
  const sentence = normalizeTextForTruthChecks(said.slice(0, MAX_READ));
  if (namesIn(sentence).length === 0 || endsAsQuestion(sentence) || isHypotheticalClause(sentence)) return false;
  return sentence.split(NEXT_CLAUSE_RE).every((clause) => !clause || !/[\p{L}\p{N}]/u.test(clause) || isClauseSo(clause, told));
}
