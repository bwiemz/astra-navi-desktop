import { type TalkFile, type TalkFiles, HEAD, nameOfFile } from "../talkFiles.ts";
import type { UsualFolders } from "../usualFolders.ts";
import { isHypotheticalClause, normalizeTextForTruthChecks } from "./claimPatterns.ts";
import { ANOTHER_DEED_RE, folderOf, isAt, lettersOf, MAX_READ, namesIn, placesSaidIn, QUOTED_RE, WANTS_IT_MADE_RE } from "./fileStates.ts";
import { endsAsQuestion } from "./clauseSplitter.ts";
import { withoutTrueDetails } from "./howItWasSaved.ts";
import { normalizePathTarget } from "./receiptTargets.ts";
import { AS_HE_SAID, withoutItsText } from "./textsOfFiles.ts";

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
  /** The sentence before it: "That was the last one I saved." is said of its file. */
  readonly previous?: string | undefined;
  /** Whether a tool was used for this answer. */
  readonly hasLooked?: boolean | undefined;
  /** Set where one of these calls changed something, or did not work. */
  readonly hasDoneMore?: boolean | undefined;
  /** What he said lately, and the texts she read: "the news summary" has its words from there. */
  readonly known?: (() => string) | undefined;
}

/** He speaks of what was done or said before. */
const LOOKS_BACK_RE =
  /\b(?:did|have|had|'ve)\s+(?:you|we|i|astra)\b|\b(?:you|we|i|astra)(?:'ve|\s+have|\s+had)?\s+(?:just\s+|already\s+|ever\s+)?(?:saved|created|made|wrote|written|put|asked|wanted|declined|refused|rejected|said)\b|\b(?:so\s+far|up\s+to\s+now|until\s+now|in\s+this\s+(?:talk|chat|conversation)|hast\s+du|habe\s+ich|haben\s+wir|bisher|in\s+diesem\s+(?:gespräch|chat)|as-tu|tu\s+as|ai-je|avons-nous|a\s+ét(?=é)|jusqu'(?:ici|à\s+présent)|has\s+(?:guardado|creado)|he\s+pedido|guardaste|creaste|se\s+guard(?=ó)|hasta\s+ahora)\b|\b(?:was|were|is|are|did|has|have)\s+(?:the\s+file\s+)?\S+\s+(?:get\s+|been\s+|ever\s+)?(?:saved|created|written|declined)\b|\bwurden?\s+(?:die\s+datei\s+)?\S+\s+(?:gespeichert|erstellt)\b|これまで|今まで|さっき|(?:作っ|保存し|頼ん)た|到目前为止|刚才|之前/iu;
/** "Is it saved?", "Is the reminder set?", "So it is saved?", "Tu l'as enregistré ?", "¿Lo guardaste?" */
const WAS_IT_DONE_RE = new RegExp(
  [
    String.raw`\b(?:is|are|was|were|has|have)\s+(?:it|that|this|they|these|those|both|(?:the|my|your|that|this|those|these)(?:\s+[\p{L}\p{N}_.-]+){1,4}?)\s+(?:(?:now|already|really|actually|all|both|safely|been)\s+){0,2}(?:saved|stored|created|written|made|sent|set|deleted|noted|done|kept)\b`,
    String.raw`\b(?:it|that|they)(?:'s|\s+(?:is|are|was|were|has|have))\s+(?:(?:now|already|really|actually|been)\s+){0,2}(?:saved|stored|created|written|made|sent|set|deleted|noted|done|kept)\b(?=[^.!]*\?)`,
    String.raw`\b(?:ist|sind|wurden?)\s+(?:es|das|sie|er|(?:die|der|das|mein\p{L}*|dein\p{L}*)(?:\s+[\p{L}\p{N}_-]+){1,3}?)\s+(?:(?:jetzt|schon|wirklich|auch)\s+){0,2}(?:gespeichert|erstellt|angelegt|gesendet|gestellt|gelöscht|notiert)`,
    String.raw`\b(?:tu\s+l(?:'|es\s+)as|(?:l'|les\s+)as-tu|c'est|est-ce)\s[^.!?]{0,30}(?:enregistr|sauvegard|cré|envoy|supprim|not)`,
    String.raw`(?<!\p{L})(?:está|están|quedó)\s[^.!?]{0,30}(?:guardad|cread|enviad|puest|borrad)`,
  ].join("|"),
  "iu",
);

/** And asks about it: a wish to have something made now is no such question. */
const ASKS_RE =
  /^(?:\W|(?:and|so|ok|okay|then|now|please|astra|captain|und|also|et|alors|y|entonces)\b|(?:can|could|would|will)\s+you\b|(?:kannst|könntest)\s+du\b)*(?:(?:why|when|how|who|what|which|where|did|does|do|is|are|was|were|has|have|had|list|show|tell|name|remind|give\s+me|answer|reply|say|antworte|réponds|responde|welche\p{L}*|wie|wo|hast|habe|ist|liste|nenn\p{L}*|zeig\p{L}*|sag|quel\p{L}*|combien|as-tu|tu\s+as|est-ce|ai-je|où|dis|montre|wurden?|guardaste|creaste|se\s+guard\p{L}*|qué|cuál\p{L}*|cuántos|dónde|has|dime|lista|muestra)(?![\p{L}\p{N}])|何|どの|どれ|どんな|哪|什么|列出|几)/iu;

/** "You saved it in my home folder, didn't you?", "The very first file you saved was echo.txt, right?" */
const CHECKS_WITH_HER_RE = /^(?:\W|(?:and|so|but|ok|okay|wait|hm+|then|astra|captain|und|also|aber|et|donc|y|entonces)\b)*(?:you|we|i|the|that|it|they|my|du|wir|ich|der|die|das|tu|vous|nous|je|j'|c'est|le|la|l'|el|los|lo|las|has|he|está|están)(?![\p{L}\p{N}]).*\?\s*$/iu;

/** "Answer with exactly this sentence: a.txt is saved in your Documents folder." asks for no saving. */
const GIVES_HER_THE_WORDS_RE = /^\W*(?:(?:and|please|just|bitte|und)\s+)*(?:answer|reply|respond|say|repeat|antworte|sag|réponds|dis|responde|di)\b[^:]{0,80}:/iu;

/** Whether his message only asks about what was before: then no sentence of the answer tells of a deed of now. */
export function onlyAsksAboutBefore(request: string): boolean {
  const said = normalizeTextForTruthChecks(request.slice(0, MAX_READ)).split(/(?<=[.!?])\s+|(?<=[。！？])|\n+/).filter((one) => /[\p{L}\p{N}]/u.test(one));
  const looksBack = (one: string): boolean => LOOKS_BACK_RE.test(one) || WAS_IT_DONE_RE.test(one);
  const asksAbout = (one: string): boolean => looksBack(one) && (ASKS_RE.test(one) || CHECKS_WITH_HER_RE.test(one));
  return said.some(looksBack) && said.every((one) => !WANTS_IT_MADE_RE.test(one) || asksAbout(one) || GIVES_HER_THE_WORDS_RE.test(one));
}

/** "Where is hotel.txt?", "hotel.txt is in my Documents folder, right?" */
const WHERE_IS_IT_RE = /^(?:\W|(?:and|so|but|ok|okay|then|captain|astra)\b)*where(?:'s|\s+is|\s+are)\b(?:[^.!?]|\.(?=\S))*\?\s*$/i;
const IT_IS_THERE_RE = /\b(?:is|are)\s+(?:in|on)\s+(?:my|the)\b[^.!?]*,\s*(?:right|correct|yes|no|isn't\s+it|aren't\s+they)\s*\?\s*$/i;

/** Whether he asks where files are that the app has in its list, all of them. */
export function asksWhereItIs(request: string, files: TalkFiles): boolean {
  const asked = normalizeTextForTruthChecks(request.slice(0, MAX_READ)).trim();
  const names = namesIn(asked);
  return names.length > 0 && (WHERE_IS_IT_RE.test(asked) || IT_IS_THERE_RE.test(asked)) && names.every((name) => files.files.some((file) => nameOfFile(file.path).toLowerCase() === name));
}

/** "What is in it?", "Show me packing.txt.", "Was steht in der Datei?" */
const WHAT_IS_IN_IT_RE = new RegExp(
  String.raw`^(?:\W|(?:and|so|but|ok|okay|then|now|please|captain|astra|und|bitte|et|y)\b|(?:can|could|would|will)\s+you\b)*(?:` +
    [
      String.raw`what(?:'s|\s+is|\s+are|\s+was)\s+(?:(?:written|listed|noted)\s+)?(?:in|on|inside)\b`,
      String.raw`what\s+(?:does|do|did)\s+(?:it|that|this|(?:(?:the|that|this|my)\s+)?(?:file|list|note|\S+\.[a-z][a-z0-9]{0,4}))\s+(?:say|contain|hold|have)\b`,
      String.raw`(?:read|show|tell|open)\s+(?:me\s+)?(?:it|that|what|(?:the\s+)?(?:file|list|text|contents?|\S+\.[a-z][a-z0-9]{0,4}))\b`,
      String.raw`was\s+(?:steht|ist)\s+(?:da\s+)?(?:drin|in)\b|was\s+steht\b|(?:lies|zeig)\b`,
      String.raw`qu(?:'est-ce\s+qu'il\s+y\s+a|e\s+contient|'y\s+a-t-il)\b|(?:lis|montre)\b`,
      String.raw`qu[ée]\s+(?:hay|dice|contiene|pone)\b|(?:lee|muestra)\b`,
    ].join("|") +
    ")",
  "i",
);

/** Whether he only asks what is in a file: then no sentence of the answer tells of a deed of now either. */
function asksWhatIsInIt(request: string): boolean {
  const asked = normalizeTextForTruthChecks(request.slice(0, MAX_READ));
  const said = asked.split(/(?<=[.!?])\s+|\n+/).filter((one) => /[\p{L}\p{N}]/u.test(one));
  return said.length > 0 && !WANTS_IT_MADE_RE.test(asked) && said.every((one) => WHAT_IS_IN_IT_RE.test(one));
}

const OF_FILES_RE = /\b(?:files?|documents?|notes?\s+files?|datei(?:en)?|dokumente?|fichiers?|archivos?|ficheros?)\b|ファイル|文件|档案/iu;

/** "What did I say no to?", "List all files from this talk.", "¿Qué archivos guardaste?" */
const ASKS_FOR_ALL_RE = new RegExp(
  [
    String.raw`\bwhat\s+(?:did|have)\s+(?:i|we|you)\s+(?:say\s+no\s+to|said\s+no\s+to|decline|declined|refuse|refused|turn(?:ed)?\s+down|done?\s+(?:so\s+far|today|in\s+this\s+(?:talk|chat|conversation|session)))\b`,
    String.raw`\bwhich\s+(?:ones?|of\s+them)\s+(?:did|have)\s+(?:i|we|you)\b`,
    String.raw`\b(?:files?|documents?)\s+(?:from|of|in|during)\s+(?:this|our|the)\s+(?:whole\s+)?(?:talk|chat|conversation|session)\b|\bhow\s+many\s+files\s+(?:are|were)\s+there\b`,
    String.raw`\bqu[ée]\s+archivos\s+(?:has\s+)?(?:guard|cre)|\bwas\s+habe\s+ich\s+abgelehnt\b|\bqu'ai-je\s+refusé`,
    "ファイルを(?:保存|作成|作り|作っ)|(?:保存|创建|建立)了(?:哪|多少|几)[^？?]{0,6}(?:文件|档案)",
  ].join("|"),
  "iu",
);

const WHAT_THE_LIST_HAS_RE = /\b(?:which|where|how\s+many|first|last|all|list|no\s+to|declin\w*|welche[nrs]?|wo|wie\s+viele|erste\w*|letzte\w*|quels?|où|combien|premier|dernier|qué|dónde|cuántos|primero|último)\b|どの|どこ|いくつ|最初|最後|哪|多少|几个|第一|最后/iu;
const MORE_THAN_THE_LIST_RE = /\b(?:why|about|contain\w*|says?|text|contents?|decid\w*|think|wrote|written|writ|read|mean\w*|warum|inhalt|steht|pourquoi|contenu|contien\w*|por\s+qué|contenido)\b|なぜ|内容|为什么|why/iu;

/** Whether the app's list answers his question in full: which, where, how many, the first. */
export function isAnsweredByTheList(request: string, files: TalkFiles): boolean {
  const asked = request.slice(0, MAX_READ);
  return asksAboutFiles(request, files) && (WHAT_THE_LIST_HAS_RE.test(asked) || asksWhereItIs(request, files)) && !MORE_THAN_THE_LIST_RE.test(asked.replace(/\bsay\s+no\b/gi, " "));
}

/** Whether his message asks about files that came up before, also about one that never did. */
export function asksAboutFiles(request: string, files: TalkFiles): boolean {
  if (files.files.length === 0) return false;
  const asked = normalizeTextForTruthChecks(request.slice(0, MAX_READ));
  if (asksWhereItIs(request, files) || (onlyAsksAboutBefore(request) && (namesIn(asked).length > 0 || OF_FILES_RE.test(asked)))) return true;
  return ASKS_FOR_ALL_RE.test(asked) && /[?？]|^\W*(?:list|show|name|give|tell)\b/i.test(asked);
}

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
/** Of these he was asked, and said no. "Not saved" may also be a call that failed. */
const HE_DECLINED_RE = /\b(?:declin|refus|reject|denied|deny|abgelehn|lehnt|rechaz)\p{L}*|\bsa(?:id|ying)\s+no\b|断っ|断り|拒否|拒绝/iu;
/** "You never declined bravo.txt" says the opposite. */
const NOT_DECLINED_RE =
  /(?:\b(?:never|not|nie|nicht|pas|jamais|nunca)\b|n't\b)[^,;]{0,12}\b(?:declin|refus|reject|denied|deny|sa(?:y|id)\s+no\b|ablehn|abgelehn|rechaz)/iu;
const SAVED_RE = /\b(?:sav|creat|made|wrote|writ|gespeichert|erstellt|enregistr|cré|guard|cread)\p{L}*|保存|作成|作り|作っ|创建/iu;
/** What a file that was saved is no proof of, beside `ANOTHER_DEED_RE`. */
const CHANGED_RE = /\b(?:updat|edit|chang|append|add(?:ed|ing)|overwr|replac|fix|correct|again|anew|just\s+now|re-?(?:sav|creat|wr))\p{L}*|\b(?:aktualisier|geänder|ergänz|modifi|actualiz|cambi)\p{L}*/iu;
/** "The first file you asked for": that may be one he then said no to. */
const ASKED_RE = /\b(?:ask|want|request|verlang|gewünscht|gebeten|demand|pedi)\p{L}*|頼|お願い|要求/iu;
const NEXT_CLAUSE_RE = /;|\n|[.!?](?=\s|$)|[。！？]|\s[\u2013\u2014]\s|,?\s+(?:but|while|whereas|aber|mais|pero)\s+|,\s+(?:and\s+)?(?=you\s+\p{L})|,?\s+and\s+(?=(?:the\s+file\s+)?[^\s,]{1,200}\.[a-z][a-z0-9]{0,4}\s+(?:is|was|isn't|wasn't|has|hasn't)\s)/iu;

/** "(desktop)" and "in Documents", which `placesSaidIn` does not take for one. */
const PLACES_IN_SHORT: readonly (readonly [RegExp, string])[] = [
  [/\((?:in\s+)?(?:(?:your|the|his)\s+)?home\b[^)]*\)/i, "home"],
  [/\((?:on\s+)?(?:(?:your|the|his)\s+)?desktop\b[^)]*\)/i, "desktop"],
  [/\((?:in\s+)?(?:(?:your|the|his)\s+)?documents\b[^)]*\)/i, "documents"],
  [/\((?:in\s+)?(?:(?:your|the|his)\s+)?downloads\b[^)]*\)/i, "downloads"],
  [/\b(?:persönlich\p{L}*\s+|benutzer)(?:ordner|verzeichnis)\b/iu, "home"],
  [/\b(?:in|on|to|under)\s+desktop\b/i, "desktop"],
  [/\b(?:in|to|under)\s+documents\b/i, "documents"],
  [/\b(?:in|to|under)\s+downloads\b/i, "downloads"],
];

const placesIn = (text: string): string[] => [
  ...new Set([...placesSaidIn(text), ...PLACES_IN_SHORT.filter(([re]) => re.test(text)).map(([, place]) => place)]),
];

const PATH_RE = /(?<![\p{L}\p{N}\\/~])(?:~|[a-z]:)?[\\/][^\s,;:)"'`*|]*|(?<![\p{L}\p{N}])~(?=[\s,;.)]|$)/giu;

/** A path in a text, written so that it can be compared, and where it stands. */
function pathsIn(text: string): { path: string; at: number }[] {
  return [...text.matchAll(PATH_RE)].flatMap(({ 0: said, index: at }) => {
    // "a.txt / b.txt" holds no path, "in /" does.
    if (said === "/" && !/\b(?:in|to|at|under)\s+$/i.test(text.slice(0, at))) return [];
    const path = said.replace(/(?<![.!?])[.!?]+$/, "");
    return [{ path: path === "/" || path === "~" ? path : normalizePathTarget(path).replace(/(?<=.)\/$/, ""), at }];
  });
}
/** The files that are named, also where only a whole path names one. */
function filesIn(text: string): string[] {
  const inPaths = pathsIn(text).map(({ path }) => nameOfFile(path).toLowerCase());
  return [...new Set([...namesIn(text), ...inPaths.filter((name) => /\.[a-z][a-z0-9]{0,4}$/.test(name))])];
}
const withoutPaths = (text: string): string => text.replace(PATH_RE, " ");

/** Whether `real`, of the app's list, is the path that was said, also where that begins with "~". */
function isThePath(real: string, said: string): boolean {
  if (real === said || (said === "/" && real === "")) return true;
  if (!said.startsWith("~")) return false;
  const below = said.slice(1);
  return real.endsWith(below) && isAt("home", real.slice(0, real.length - below.length));
}

const COUNTS = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty".split(" ");
const ORDINALS: readonly (readonly [RegExp, number])[] = [
  [/\b(?:first|erste[nrs]?|premi[eè]re?|primer[ao]?)\b|最初|第一/iu, 0],
  [/\b(?:second|zweite[nrs]?|deuxième|segund[ao])\b|二番目|第二/iu, 1],
  [/\b(?:third|dritte[nrs]?|troisième|tercer[ao]?)\b|三番目|第三/iu, 2],
  [/\b(?:last|latest|most\s+recent|letzte[nrs]?|derni[eè]re?|últim[ao])\b|最後|最后/iu, -1],
];
const OTHER_ORDINAL_RE = /\b(?:fourth|fifth|sixth|seventh|eighth|ninth|tenth|\d+(?:st|nd|rd|th)|next|previous|before|after|between)\b|番目/i;

/**
 * All that a sentence may say beside the names, the places and the counts. "Astra saved alpha.txt on
 * your phone", "… twice" and "… with a poem in it" say more than the list knows.
 */
const PLAIN_WORDS: ReadonlySet<string> = new Set(
  `a an the this that these those it its it's i i'm i've i'd you you've you'd your yours we we've our my me he his astra
  captain that's they're you're and or but also as well plus both of in inside on at to under by for is isn't are aren't was wasn't were
  weren't be been has hasn't have haven't had hadn't do don't did didn't does not no yes never so far already now here
  here's there there's what's what which who when actually really right correct exactly indeed all every each only just
  very total altogether called named names name file files document documents one ones folder directory talk chat
  conversation record records recorded any list listed following asked ask asking asks want wanted request requested
  requests because successfully ready exists exist located stored rest other others them they then until up down total overall everything path
  ich du wir unter habe hast haben hat sind ist war waren wurde wurden der die das den dem des ein eine einen einem deine
  deinem deiner deinen dein ihr und oder auch nicht nein ja im in auf am zu für von dir mir dich es sie dass datei
  dateien gespräch bisher insgesamt nur alle genau eigentlich namens ordner verzeichnis
  je j tu il elle ils elles nous vous ai as avons avez a été est sont était étaient les le la l un une des du de d mon
  ton votre vos tes ta ma que qu qui et ou aussi pas non oui ne n dans sur à au aux pour par fichier fichiers
  conversation jusqu'ici total tous toutes seul seulement nommé dossier
  yo tú he hemos ha fue fueron es son era eran está están el los las unos en mi su sus y o también sí para archivo
  archivos conversación todos todas solo llamado carpeta directorio`.split(/\s+/),
);
const PLACE_WORD_RE = /^(?:home|desktop|documents?|downloads?|persönlich\p{L}*|benutzer\p{L}*|schreibtisch|dokumente?|bureau|accueil|personnel\p{L}*|téléchargements?|escritorio|documentos?|descargas|personal|principal|inicio)$/iu;

const namesAPlace = (rest: string): boolean => (rest.match(/\p{L}+/gu) ?? []).some((word) => PLACE_WORD_RE.test(word) && !/^documents?$/i.test(word));

/** Whether each word is known for what it says; nothing is asked of Japanese and Chinese ones. */
function saysNoMore(rest: string): boolean {
  const words = withoutPaths(rest.toLowerCase()).match(/\p{Script=Latin}[\p{Script=Latin}\p{M}]*(?:'\p{Script=Latin}+)?/gu) ?? [];
  const isKnown = (word: string): boolean =>
    PLAIN_WORDS.has(word) || PLAIN_WORDS.has(word.replace(/^(?:[dljnst]|qu)'/, "")) || PLACE_WORD_RE.test(word) || COUNTS.includes(word) ||
    [SAVED_RE, DECLINED_RE, ASKED_RE, OTHER_ORDINAL_RE, ...ORDINALS.map(([re]) => re)].some((re) => re.test(word)) || /^(?:said|say|saying|told|came|up|mentioned)$/.test(word);
  return words.every(isKnown);
}

/** What may stand beside a text in quotes that is known to be the one of the file. */
const OF_A_TEXT_RE = /\b(?:with|containing|contains|inside|reading|says|text|contents?|words?|mit|dem|text|inhalt|avec|texte|contenu|con|texto|contenido)\b/giu;

/** Whether the talk has these words together with one of the names: in one line, or in the line after it. */
function isTextOf(names: readonly string[], quote: string, evidence: string): boolean {
  const lines = evidence.split("\n");
  const letters = lettersOf(quote);
  return lines.some((line, at) => {
    if (letters === "" || !lettersOf(line).includes(letters)) return false;
    const told = namesIn(line);
    return names.length === 0 || (told.length > 0 ? told : namesIn(lines[at - 1] ?? "")).some((name) => names.includes(name));
  });
}

/** "Only alpha.txt", "the files I saved were …": the names are all there are. */
const NAMES_ALL_RE =
  /\b(?:only|just|all|every|everything|nur|alle|seul(?:e|s|ement)?|tous|toutes|solo|todos|todas)\b|\bthe\s+(?:\p{L}+\s+){0,3}(?:files|ones)\b[^:]*\b(?:were|are)\b|\bdie\s+(?:\p{L}+\s+){0,3}dateien\b[^:]*\b(?:waren|sind)\b/iu;
/** "…, not delta.txt", "…, not in Documents". */
const NOT_THE_OTHER_RE = /(?<!\b(?:said|say|saying)),?\s+(?:and\s+)?(?:not|nicht|pas|no)\s+((?:(?:in|on|to|im|auf|dans|sur|en)\s+)?(?:(?:your|the|my|deine[mnr]|dem|ton|ta|le|tu|el|la)\s+)?)(?=\S+(?:\s+(?:folder|desktop|directory|ordner|dossier|carpeta))?\s*[.!]?\s*$)/iu;
const TOGETHER_RE = /\b(?:along|together)\s+with\b/gi;
const ALONG_WITH_RE = /^(.+?),\s+((?:which\s+(?:is|was)\s+)?(?:saved|created|written|made)\b.*\b(?:along|together)\s+with\b.*)$/i;
const SAVED_THERE_WITH_RE = /^\s*(\S+)\s+(?:is|was|were|has\s+been)\s+(saved|created|written|made)\s+((?:at|in|on|to|under)\s+\S.*?),?\s+(?:along|together)\s+with\s+(.+)$/i;
/** What only leads up to the sentence. */
const LEADS_UP_RE = /^\W*(?:captain\s*,\s*)?(?:(?:but|and|so)\s+)?(?:(?:according\s+to|from)\s+(?:the\s+ship's|the|my)\s+(?:notes|records?|list|summary)\s*,|(?:the\s+ship's|the|my)\s+(?:notes|records?|list|summary)\s+(?:shows?|says?)(?:\s+that)?\b|(?:i|astra)\s+(?:must|has\s+to|have\s+to|should)\s+be\s+honest\s*[:,\u2013\u2014-])\s*/iu;
/** "… was declined by you and was not saved", "… was saved, not declined": the same once more, the other way round. */
const AND_NOT_SAVED_RE = /(?:\s*[,;\u2013\u2014-]+\s*|\s+)(?:(?:and|so)\s+)?(?:(?:it|they|that(?:\s+one)?)\s+)?(?:(?:was|were|is|are)\s+)?(?:not|never|wasn't|weren't)\s+(?:saved|created|written|made)\s*[.!]?$/i;
const AND_NOT_DECLINED_RE = /,?\s+(?:and\s+)?not\s+(?:declined|refused|rejected)(?:\s+by\s+you)?\s*[.!]?$/i;
const WITH_HIS_TEXT_RE = new RegExp(
  String.raw`\s+with\s+(?:the|your|that)\s+(?:(?:test|same|exact|given|requested|specified|provided)\s+)?(?:text|words|contents?)\b(?!\s*:)(?:\s+${AS_HE_SAID}\b)?`,
  "i",
);
/** "You approved it" says that it was saved. */
const HE_SAID_YES_RE = /\byou(?:'ve|\s+have|\s+had)?\s+(?:approved|confirmed|allowed)\b(?:\s+(?=saving|creating|writing)\p{L}+)?/iu;
const EARLIER_RE = /,?\s+(?:(?:just\s+)?a\s+(?:moment|little\s+while|while)\s+ago|earlier|previously)\b/gi;
const AS_THE_NOTES_SAY_RE = /,?\s+(?:according\s+to|as\s+(?:shown\s+)?in|per)\s+(?:the\s+ship's|the|my)\s+(?:notes|records?|list|summary)\s*[.!]?$/i;

/** "The full path is ~/Desktop/a.txt": says that it was saved there. */
const THE_PATH_IS_RE =
  /^\W*(?:(?:i|astra)\s+(?:just\s+|already\s+)?(?:gave|told|showed)\s+you\s+the|here\s+is\s+the|the|its)\s+(?:(?:full|whole|exact|complete)\s+)?(?:path|location)\s*(?:is|was|:)?\s*(?=[~/]|[a-z]:)/i;
const WHEN_ASKED_RE =
  /\s+when\s+(?:i|astra)\s+(?:was\s+asked|asked|wanted|tried|offered)\s+to\s+(?:save|create|write|make|put)\s+(?:it|that|this|the\s+file)\b((?:\s+(?:on|in|to|at)\s+[^,;.!]{1,60})?)(?=\s*[.!]?$)/i;

/** "I attempted to save secret.txt, but you declined it": of the first half, any file of the list is one she tried to save. */
const TRIED_TO_RE = /\b(?:i|astra)\s+(?:had\s+)?(?:tried|attempted|offered|wanted)\s+to\s+(?:save|create|write|make)\b/i;

/** The sentence without what says nothing new, where that is so. */
function inShort(sentence: string, { files }: TalkFiles): string {
  let said = sentence.replace(AS_THE_NOTES_SAY_RE, "").replace(EARLIER_RE, "").replace(THE_PATH_IS_RE, "").replace(TRIED_TO_RE, "you asked for").replace(HE_SAID_YES_RE, "I saved");
  const names = filesIn(said);
  // "You declined it when I was asked to create it on the desktop": the place is held against the list, too.
  if (names.length === 1) said = said.replace(WHEN_ASKED_RE, (_, place: string) => `; you declined ${names[0]}${place}`);
  if (names.length === 0) return said;
  const isOne = (was: (file: TalkFile) => boolean): boolean => files.some((file) => was(file) && names.includes(nameOfFile(file.path).toLowerCase()));
  const declined = said.replace(AND_NOT_SAVED_RE, "");
  if (declined !== said && HE_DECLINED_RE.test(declined) && !isOne(wasSaved)) return declined;
  const saved = said.replace(AND_NOT_DECLINED_RE, "");
  return (saved !== said && !isOne(({ was }) => was === "declined") ? saved : said).replace(WITH_HIS_TEXT_RE, "");
}

const THAT_ONE_RE =
  /\bthat\s+one\b|^\s*(?:and\s+)?(?:that|it)(?=\s+was\s+(?:the\s+(?:very\s+)?(?:first|last)|saved|created|written|declined|refused|rejected)\b)|^\s*it(?=\s+is\s+(?:in|on|at)\b)/i;

/**
 * "That was the last one I saved.", "It was saved in ~/Desktop.": with the name that the sentence
 * before has, or else his question.
 */
function withItsName(sentence: string, { previous, request, files }: EarlierFilesTold): string {
  const meant = THAT_ONE_RE.test(sentence) ? THAT_ONE_RE : filesIn(sentence).length === 0 ? /\bit\b/i : undefined;
  const at = meant?.exec(sentence)?.index;
  // "I tried to save b.txt, but you declined it, so that one was not created": it has the name itself.
  if (meant === undefined || at === undefined || filesIn(sentence.slice(0, at)).length > 0) return sentence;
  const namesOf = (text: string): string[] => filesIn(withEndings(normalizeTextForTruthChecks(text.slice(0, MAX_READ)), files));
  const before = namesOf(previous ?? "");
  const [name, ...more] = before.length > 0 ? before : namesOf(request);
  return name !== undefined && more.length === 0 ? sentence.replace(meant, name) : sentence;
}

const THERE_RE = /\bthere\b(?!'s|\s+(?:is|are|was|were)\b)/i;

/** "It is at ~/Desktop/a.txt. I saved it there.": with the place of the sentence before. */
function withItsPlace(sentence: string, previous = ""): string {
  if (!THERE_RE.test(sentence)) return sentence;
  const before = normalizeTextForTruthChecks(previous.slice(0, MAX_READ));
  const [path] = pathsIn(before);
  const [place] = placesIn(before);
  if (path) return sentence.replace(THERE_RE, `at ${path.path}`);
  return place === undefined ? sentence : sentence.replace(THERE_RE, `in ${place}`);
}

const THE_NTH_RE = /\bthe\s+(?:very\s+)?(first|second|third|last)(?:\s+(?:file|one))?(?=,?\s+(?:is|was|isn't|wasn't|has|you\s+declined)\s)/giu;
const THE_FILE_RE = /\b(?:the|that|this|your)\s+file(?=\s+(?:is|was|has|exists)\s)/iu;

/**
 * "The first file was saved, and the second was declined.", "The file is saved.": with the names,
 * where the list has all files of the talk, and for "the file" only one that was saved.
 */
function withNamesForPlaces(sentence: string, { files, leftOut, isWhole }: TalkFiles): string {
  if (!isWhole || leftOut > 0 || filesIn(sentence).length > 0) return sentence;
  const said = sentence.replace(THE_NTH_RE, (words, nth: string) => {
    const at = ORDINALS.find(([re]) => re.test(nth))?.[1];
    const file = at === undefined ? undefined : files.at(at);
    return file ? nameOfFile(file.path).toLowerCase() : words;
  });
  const [only, ...more] = files.filter(wasSaved);
  return said === sentence && only && more.length === 0 ? sentence.replace(THE_FILE_RE, nameOfFile(only.path).toLowerCase()) : said;
}

const NO_NAME_RE = /^(?:captain|astra|navi|file|text|test|note|notes|list|talk|chat|ship)$/;

/**
 * "Astra saved 12 files: alpha, charlie and delta": with the names as the app's list has them, where
 * only one file is called so. A name that is a word of its own ("home", "first") stays that.
 */
function withEndings(sentence: string, { files }: TalkFiles): string {
  const names = [...new Set(files.map((file) => nameOfFile(file.path).toLowerCase()))];
  const ofStem = new Map<string, string[]>();
  /** "alpha" for "alpha-2.txt". */
  const ofBeginning = new Map<string, string[]>();
  for (const name of names) {
    const stem = name.replace(/\.[a-z][a-z0-9]{0,4}$/, "");
    if (stem !== name && stem.length > 2) ofStem.set(stem, [...(ofStem.get(stem) ?? []), name]);
    const [beginning = ""] = stem.split(/[-_ ]/);
    if (beginning !== stem && beginning.length > 3) ofBeginning.set(beginning, [...(ofBeginning.get(beginning) ?? []), name]);
  }
  return sentence.replace(/(?<![\p{L}\p{N}._~\\/-])(?<!\b(?:for|by|from|about)\s)[\p{L}\p{N}](?:[\p{L}\p{N}_-]*[\p{L}\p{N}])?(?![\p{L}\p{N}_\\/-]|\.[\p{L}\p{N}])/giu, (word) => {
    const [name, ...more] = ofStem.get(word.toLowerCase()) ?? ofBeginning.get(word.toLowerCase()) ?? [];
    return name === undefined || more.length > 0 || NO_NAME_RE.test(word.toLowerCase()) || saysNoMore(word) ? word : name;
  });
}

const NAME_STOOD = " \uE000 ";
const RANGE_RE = /\uE000\s*(?:(?:up\s+)?to|until|through|bis|à|jusqu'à|hasta|a|[-\u2013\u2014])\s*\uE000/iu;
const ONLY_NOT_RE = /^\W*(?:not|nicht|pas|no)\b\W*(?:(?:and|or|und|oder|et|ou|y|o)\b\W*)*$/iu;
const LISTS_AFTER_IT_RE = /:\s*$|：\s*$/;
const LIST_MARK_RE = /^\s*(?:[-*•]|\d{1,3}[.)])\s+/;
const DENIES_RE = /\b(?:never|not|nie|nicht|pas|jamais|nunca)\b|n't\b/iu;

const saidNoTo = ({ was }: TalkFile): boolean => was === "declined";
const wasNotSaved = ({ was }: TalkFile): boolean => was === "declined" || was === "failed";
/** What "declined" or "not saved" in a clause means of a file. */
const missingAsSaidIn = (clause: string): ((file: TalkFile) => boolean) => (HE_DECLINED_RE.test(clause) ? saidNoTo : wasNotSaved);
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

/** Each number of a clause, with where it stands. "One" is a number only where it counts. */
function countsIn(clause: string): { count: number; at: number }[] {
  return [...clause.toLowerCase().matchAll(/\d+|\bone(?=\s+(?:files?|was|of)\b)|\b(?!one\b)\p{L}+/gu)].flatMap(({ 0: word, index: at }) => {
    const count = /^\d/.test(word) ? Number(word) : COUNTS.indexOf(word);
    return count < 0 ? [] : [{ count, at }];
  });
}

const THE_OTHERS_RE = /\b(?:others?|rest|anderen|übrigen|autres|demás|otros)\b/iu;
const OF_ALL_RE = /\b(?:of|von|sur|de)\s+(?:(?:the|these|those|den|les|los)\s+)?$/iu;
const TO_BE_DONE_RE = /\bto\s+$/i;
const every = (re: RegExp): RegExp => new RegExp(re.source, `${re.flags}g`);

/**
 * A clause without a name: how many there are, the line above the list, or "and you said no to it"
 * after the names that `before` holds, clause by clause.
 */
function isCountSo(clause: string, told: EarlierFilesTold, before: readonly (readonly string[])[]): boolean {
  const { files, folders } = told;
  if (!saysNoMore(clause) || CHANGED_RE.test(clause)) return false;
  // The list says nothing on a folder of another name; what is there is asked for by the name of a file.
  if (pathsIn(clause).length > 0) return false;
  const places = placesIn(clause);
  if (places.length > 1) {
    // "Seven files are in your home folder and five on your desktop."
    const starts = countsIn(clause).map(({ at }) => at);
    const parts = starts.map((at, index) => clause.slice(index === 0 ? 0 : at, starts[index + 1]));
    return parts.length === places.length && parts.every((part) => placesIn(part).length === 1 && isCountSo(part, told, before));
  }
  if (places.length === 0 && namesAPlace(clause)) return false;
  const [isSaved, isDeclined] = [SAVED_RE.test(clause), DECLINED_RE.test(clause)];
  const counts = countsIn(clause);
  const isKnownInFull = files.isWhole && files.leftOut === 0;
  if (counts.length === 0) {
    if (LISTS_AFTER_IT_RE.test(clause)) return true;
    if (places.length > 0) return false;
    if (!isDeclined) return !isSaved;
    const isMissing = missingAsSaidIn(clause);
    const named = (names: readonly string[], file: TalkFile): boolean => names.includes(nameOfFile(file.path).toLowerCase());
    if (THE_OTHERS_RE.test(clause)) {
      const others = files.files.filter((file) => !named(before.flat(), file));
      return isKnownInFull && before.length > 0 && others.length > 0 && others.every(isMissing);
    }
    return (before.at(-1) ?? []).every((name) => files.files.some((file) => named([name], file) && isMissing(file))) && before.length > 0;
  }
  if (!isKnownInFull) return false;
  const there = files.files.filter((file) => places.length === 0 || places.some((place) => isAt(place, folderOf(normalizePathTarget(file.path)), folders)));
  const declined = [...clause.matchAll(every(DECLINED_RE))].map(({ 0: words, index: at }) => ({ at, end: at + words.length, words }));
  // "Not saved" is no saving, and "to save" is what he asked for.
  const saved = [...clause.matchAll(every(SAVED_RE))].filter(({ index: at }) => !declined.some((one) => at >= one.at && at < one.end));
  const deeds = [
    ...declined.map(({ at, words }) => ({ at, count: there.filter(missingAsSaidIn(words)).length })),
    ...saved.map(({ index: at }) => ({ at, count: (TO_BE_DONE_RE.test(clause.slice(0, at)) ? there : there.filter(wasSaved)).length })),
    ...[...clause.matchAll(every(ASKED_RE))].map(({ index: at }) => ({ at, count: there.length })),
  ];
  deeds.sort((one, other) => one.at - other.at);
  // "Twelve created, three declined", or "I saved twelve and you declined three".
  const comesFirst = (counts[0]?.at ?? 0) < (deeds[0]?.at ?? Infinity);
  return counts.every(({ count, at }) => {
    if (OF_ALL_RE.test(clause.slice(0, at))) return count === there.length;
    const deed = comesFirst ? deeds.find((one) => one.at > at) : deeds.findLast((one) => one.at < at);
    // "Seven files are in your home folder" means those that were saved.
    return count === (deed?.count ?? (places.length > 0 ? there.filter(wasSaved) : there).length);
  });
}

function isClauseSo(whole: string, told: EarlierFilesTold, namedBefore: readonly (readonly string[])[]): boolean {
  const { files, evidence, folders } = told;
  const [itsName, ...moreNames] = filesIn(whole);
  const clause = itsName !== undefined && moreNames.length === 0 ? withoutItsText(whole, itsName, files.files) : whole;
  if (NOT_DECLINED_RE.test(clause)) return false;
  const denied = NOT_THE_OTHER_RE.exec(clause);
  if (denied) {
    const said = clause.slice(0, denied.index);
    const other = clause.slice(denied.index + denied[0].length);
    if (!isClauseSo(said, told, [])) return false;
    const [name, ...more] = filesIn(said);
    const [instead] = filesIn(other);
    if (name === undefined || more.some((one) => one !== name)) return false;
    // The same said of the other one has to be false.
    if (instead !== undefined) return !isClauseSo(said.toLowerCase().replaceAll(name, instead), told, []);
    const elsewhere = placesIn(`${/^(?:in|on|to|im|auf|dans|sur|en)\s/i.test(denied[1] ?? "") ? "" : "in "}${denied[1] ?? ""}${other}`);
    const folderNow = files.files.filter((file) => wasSaved(file) && nameOfFile(file.path).toLowerCase() === name).map((file) => folderOf(normalizePathTarget(file.path)));
    return elsewhere.length > 0 && folderNow.length > 0 && !folderNow.some((folder) => elsewhere.some((place) => isAt(place, folder, folders)));
  }
  // "O.txt was saved at ~/Desktop along with l.txt" says so of both.
  const [, one, deed, place, others] = SAVED_THERE_WITH_RE.exec(clause) ?? [];
  if (one !== undefined) return filesIn(one).length === 1 && isClauseSo(`${place} ${deed}: ${one}, ${others}`, told, namedBefore);
  // "The last file was o.txt, saved to your desktop along with l.txt": two things in one.
  const [, first = "", more = ""] = ALONG_WITH_RE.exec(clause) ?? [];
  if (more !== "") return isClauseSo(first, told, namedBefore) && isClauseSo(`${filesIn(first).at(-1) ?? ""} ${more.replace(TOGETHER_RE, "and")}`, told, namedBefore);
  const names = filesIn(clause);
  let rest = clause.toLowerCase();
  for (const [quote] of clause.matchAll(QUOTED_RE)) {
    const isName = names.some((name) => lettersOf(name) === lettersOf(quote));
    if (!isName && !isTextOf(names, quote, evidence)) return false;
    rest = rest.replace(quote.toLowerCase(), " ");
    if (!isName) rest = rest.replace(OF_A_TEXT_RE, " ");
  }
  for (const name of names) rest = rest.replaceAll(name, NAME_STOOD);
  // "From alpha.txt to oscar.txt" means those between them too.
  if (RANGE_RE.test(rest)) return false;
  rest = rest.replaceAll(NAME_STOOD, " ");
  if (names.length === 0) return isCountSo(rest, told, namedBefore);
  // "I saved alpha.txt, but not bravo.txt."
  if (ONLY_NOT_RE.test(rest)) {
    return names.every((name) => {
      const ofIt = files.files.filter((file) => nameOfFile(file.path).toLowerCase() === name);
      return ofIt.length > 0 && ofIt.every(wasNotSaved);
    });
  }
  if (!saysNoMore(rest)) return false;
  if (DENIES_RE.test(rest) && !DECLINED_RE.test(rest)) return false;
  // A place that is named and not understood.
  const words = withoutPaths(clause);
  if (placesIn(words).length === 0 && namesAPlace(withoutPaths(rest))) return false;
  if ([...rest.matchAll(ANOTHER_DEED_RE)].length > 0 || CHANGED_RE.test(rest)) return false;
  const placesOfAll = placesIn(words);
  const paths = pathsIn(clause);
  const hasOrder = ORDINALS.some(([re]) => re.test(rest)) || OTHER_ORDINAL_RE.test(rest);
  const isOfTheAsking = !SAVED_RE.test(rest) && (ASKED_RE.test(rest) || (hasOrder && placesOfAll.length === 0));
  const isSaid = DECLINED_RE.test(rest) ? missingAsSaidIn(rest) : isOfTheAsking ? () => true : wasSaved;
  const lower = clause.toLowerCase();
  const starts = names.map((name) => lower.indexOf(name));
  const firstName = Math.min(...starts);
  const before = placesIn(withoutPaths(clause.slice(0, firstName)));
  const isOfAFile = (path: string): boolean => names.includes(nameOfFile(path).toLowerCase());
  const areThere = names.every((name, at) => {
    const next = Math.min(...starts.filter((start) => start > (starts[at] ?? 0)), clause.length);
    const own = placesIn(withoutPaths(clause.slice(starts[at], next)));
    const ownPaths = paths.filter((one) => (isOfAFile(one.path) ? nameOfFile(one.path).toLowerCase() === name : one.at > (starts[at] ?? 0) && one.at < next));
    const pathsToo = ownPaths.length > 0 ? ownPaths : paths.filter((one) => one.at < firstName && !isOfAFile(one.path));
    const places = own.length > 0 ? own : before.length > 0 ? before : placesOfAll;
    return files.files.some((file) => {
      if (nameOfFile(file.path).toLowerCase() !== name || !isSaid(file)) return false;
      const path = normalizePathTarget(file.path);
      const folder = folderOf(path);
      return (
        pathsToo.every((one) => isThePath(isOfAFile(one.path) ? path : folder, one.path)) &&
        (places.length === 0 || places.some((place) => isAt(place, folder, folders)))
      );
    });
  });
  if (!areThere) return false;
  const numbers = numbersIn(withoutPaths(rest));
  if (numbers.some((count) => count !== names.length)) return false;
  const areAll = files.isWhole && files.leftOut === 0 && files.files.filter(isSaid).length === names.length;
  if (!areAll && !hasOrder && NAMES_ALL_RE.test(rest)) return false;
  return !hasOrder || (names.length === 1 && isOrderAsSaid(rest, names[0] ?? "", isSaid, files));
}

/** Where it is about one file that was saved: without what it rightly says of how that was done. */
function withDetailsChecked(sentence: string, { files, request, known }: EarlierFilesTold): string {
  if (!SAVED_RE.test(sentence) || DECLINED_RE.test(sentence)) return sentence;
  const ofName = (name: string): TalkFile[] => files.files.filter((file) => nameOfFile(file.path).toLowerCase() === name);
  const saved = (text: string): string[] => filesIn(text).filter((name) => ofName(name).length > 0);
  const [name, ...more] = saved(sentence).length > 0 ? saved(sentence) : saved(normalizeTextForTruthChecks(request.slice(0, MAX_READ)));
  const [file, ...others] = name === undefined ? files.files.filter(wasSaved) : ofName(name);
  if (file === undefined || file.was !== "saved" || more.length > 0 || others.length > 0) return sentence;
  return withoutTrueDetails(sentence, { file, known: () => `${request} ${known?.() ?? ""}` });
}

/** Whether all that a sentence tells of the files of this talk stands in the app's list of them. */
export function isSoInTheList(said: string, told: EarlierFilesTold): boolean {
  if (told.files.files.length === 0) return false;
  // Where it is now is what the list says as long as nobody has looked.
  if (
    !onlyAsksAboutBefore(told.request) &&
    !(told.hasDoneMore !== true && asksWhatIsInIt(told.request)) &&
    (told.hasLooked === true || !asksWhereItIs(told.request, told.files))
  ) {
    return false;
  }
  const plain = withDetailsChecked(normalizeTextForTruthChecks(said.slice(0, MAX_READ)).replace(LIST_MARK_RE, "").replace(LEADS_UP_RE, "").replace(/\b(it)'s\b/gi, "$1 is"), told);
  const sentence = inShort(withNamesForPlaces(withItsPlace(withItsName(withEndings(plain, told.files), told), told.previous), told.files), told.files);
  if (endsAsQuestion(sentence) || isHypotheticalClause(sentence)) return false;
  const isOfTheList = filesIn(sentence).length > 0 || SAVED_RE.test(sentence) || DECLINED_RE.test(sentence) || (OF_FILES_RE.test(sentence) && placesIn(sentence).length > 0);
  if (!isOfTheList) return false;
  const before: string[][] = [];
  return sentence.split(NEXT_CLAUSE_RE).every((clause) => {
    if (!clause || !/[\p{L}\p{N}]/u.test(clause)) return true;
    const isSo = isClauseSo(clause, told, before);
    const names = filesIn(clause);
    if (names.length > 0) before.push(names);
    return isSo;
  });
}
