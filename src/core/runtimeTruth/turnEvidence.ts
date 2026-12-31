import { normalizeTextForTruthChecks } from "./claimPatterns.ts";
import { containsVerifiableFactualSpecification } from "./sentenceClassifier.ts";

/**
 * What a sentence with a number, a version or a path in it can be held against. The small model
 * that compares two texts takes them for a contradiction when they are only about different
 * things, so it is asked only about a claim, and only with evidence that speaks of the same thing.
 */

const COMMON_WORDS = new Set(
  (
    "about after also and any are been before best both but can could does each even every few for from had has have her here his how " +
    "into its just least less like made make many more most much must new not now off one only onto other our out over own per " +
    "same should some such than that the their them then there these they this those too two under until use very was were what " +
    "when where which while who will with would you your yours captain astra " +
    "aber als am auch auf aus bei bis das dass dein deine deinem deinen deiner dem den der des die dies diese dir doch drei du ein " +
    "eine einem einen einer es für hat haben ich ihr im ist mehr mein meine mit nach nicht noch nur oder sein sich sie sind so über um " +
    "und uns unter vom von vor war was wenn wie wird zum zur zwei"
  ).split(" "),
);

/** The words of `text` that say what it is about, and its years; in Chinese and Japanese, pairs of signs. */
export function contentWords(text: string): Set<string> {
  const words = new Set<string>();
  for (const [word] of text.toLowerCase().matchAll(/[a-z\u00c0-\u024f\u0370-\u052f][\w\u00c0-\u024f\u0370-\u052f.-]*[a-z0-9\u00c0-\u024f\u0370-\u052f]/g)) {
    if (word.length < 3 || COMMON_WORDS.has(word)) continue;
    words.add(word.length > 4 ? word.replace(/s$/, "") : word);
  }
  for (const [year] of text.matchAll(/\b(?:19|20)\d\d\b/g)) words.add(year);
  for (const [run] of text.matchAll(/[\u30a0-\u30ff\u3400-\u9fff]{2,}/g)) {
    for (let at = 0; at + 2 <= run.length; at += 1) words.add(run.slice(at, at + 2));
  }
  return words;
}

/** "port 3000", "version: 3.2": the word that says what the number after it is. */
function numberedWords(text: string): Set<string> {
  return new Set(
    [...text.toLowerCase().matchAll(/\b([a-z\u00c0-\u024f]{4,})(?: is| ist)?[ :=#]{1,3}v?\d/g)]
      .map((match) => match[1] ?? "")
      .filter((word) => word !== "" && !COMMON_WORDS.has(word)),
  );
}

const IS_ASKED_FOR_RE =
  /\b(?:please|can|could|would|will) you\b|\bplease\b|\b(?:need|want|(?:would|'d) like|give|show|tell|write|draft|create|make|explain|list|suggest)\b|\b(?:bitte|brauche|möchte|will|gib|zeig\w*|sag|schreib\w*|erstell\w*|mach|erklär\w*|nenn\w*|erzähl\w*)\b/i;
const OF_HIMSELF_RE = /\b(?:i|i'm|i've|my|mine|we|our|ich|mein\w*|wir|unser\w*)\b/i;
const A_PLAIN_FACT_RE = /^\s*["']?[\p{L}][\p{L}\p{N}_ .-]{0,40}["']?\s*[:=]\s*\S/u;

/** What he said that states something. A question or a wish tells nothing her answer could deny. */
function statedBy(message: string): string[] {
  const lines = message.split(/\n+/);
  return lines.flatMap((line) => {
    if (lines.length > 2 && A_PLAIN_FACT_RE.test(line)) return [line.trim()];
    return line
      .split(/(?<=[.!?。！？])\s+/)
      .filter((said) => !/[?？]\s*$/.test(said) && OF_HIMSELF_RE.test(said) && !IS_ASKED_FOR_RE.test(said));
  });
}

/** The evidence of one turn, line by line, without what is only his own request. */
export class TurnEvidence {
  private readonly lines: string[] = [];
  private readonly linesWith = new Map<string, number[]>();
  private readonly linesNumbering = new Map<string, number[]>();

  constructor(evidence: string, hisMessages: readonly string[]) {
    const his = new Set(hisMessages.flatMap((message) => message.split(/\n+/)).map((line) => line.trim()));
    const stated = new Set(hisMessages.flatMap(statedBy).map((line) => line.trim()));
    // "[voice] " and the like, put before his words for her.
    const given = evidence.split(/\n+/).map((line) => line.trim().replace(/^(?:\[[^\]\n]{1,40}\]\s*)+/, ""));
    for (const line of new Set([...given.filter((one) => !his.has(one)), ...stated])) {
      if (!/\d/.test(line) && !containsVerifiableFactualSpecification(line)) continue;
      const at = this.lines.push(line) - 1;
      const note = (into: Map<string, number[]>, word: string): void => {
        const known = into.get(word);
        if (known) known.push(at);
        else into.set(word, [at]);
      };
      const read = normalizeTextForTruthChecks(line);
      for (const word of contentWords(read)) note(this.linesWith, word);
      for (const word of numberedWords(read)) note(this.linesNumbering, word);
    }
  }

  /** The lines that share `words` words with the sentence, or name the same number. */
  about(sentence: string, words: number): string {
    const read = normalizeTextForTruthChecks(sentence);
    const shared = new Map<number, number>();
    for (const word of contentWords(read)) {
      for (const at of this.linesWith.get(word) ?? []) shared.set(at, (shared.get(at) ?? 0) + 1);
    }
    for (const word of numberedWords(read)) {
      for (const at of this.linesNumbering.get(word) ?? []) shared.set(at, words);
    }
    return this.lines.filter((_, at) => (shared.get(at) ?? 0) >= words).join("\n");
  }
}

/** More of a request or a sentence than this is not looked through for what it is about. */
const MAX_READ = 1_000;

const STORY_RE =
  /\b(?:story|stories|tale|poem|joke|lyrics|limerick|haiku|fairy|geschichte|märchen|gedicht|witz)\b|物語|小説|詩を|故事|笑话|诗/i;
export function asksForAStory(request: string): boolean {
  return STORY_RE.test(request.slice(0, MAX_READ));
}

/** Something to be made or explained: the answer is about such things in general. */
const IN_GENERAL_RE =
  /\b(?:write|draft|create|generate|explain|tips?|ideas?|advice|examples?|suggest\w*|how (?:do|does|can|should|to)|what(?: is|'s| are) (?:an?\s|(?!my|the|your|this)[\w.-]+\s*[?]?$)|why|was (?:ist|sind) (?:eine?\s|(?!mein|der|die|das)[\w.-]+\s*[?]?$)|schreib\w*|erstell\w*|erklär\w*|tipps?|ideen|beispiele?|vorschl\w*|ratschl\w*|warum|wie (?:kann|soll|macht|funktioniert))\b|コツ|ヒント|説明|書いて|作って|建议|技巧|解释|写/i;
const THING = String.raw`(?:system|pc|computer|machine|workstation|laptop|desktop|host|server|rig|box|os|distro|kernel|gpu|cpu|processor|graphics\s+card|memory|v?ram|disk|drive|ssd|storage|battery|files?|folders?|director(?:y|ies)|downloads|documents|project|repo(?:sitory)?|branch|build|tests?|code|database|container|daemon|service|app|browser|inbox|mailbox|e?-?mails?|messages?|calendar|meetings?|appointments?|events?|reminders?|tasks?|notes?|tabs?|windows?|screen|monitor|network|wi-?fi|port|volume|phone|config|settings|logs?|backups?|playlist|rechner|festplatte|platte|arbeitsspeicher|speicher|akku|datei(?:en)?|ordner|projekt|posteingang|nachrichten?|kalender|termine?|erinnerungen?|aufgaben?|notizen?|fenster|bildschirm|netzwerk|w-?lan|handy)`;
const IS_SO = String.raw`(?:is|are|has|have|runs?|uses?|contains?|holds?|shows?|sits?|takes?|reports?|comes|was|were|war|waren|'s|'re|ist|sind|hat|haben|läuft|laufen|nutzt|belegt|enthält|zeigt|liegt|liegen)`;

/** He asks about his own computer, his files or his dates. */
const ASKS_OF_HIS_THINGS_RE = new RegExp(
  [
    String.raw`\b(?:my|our|this|mein\w*|unser\w*|diese[mnrs]?)\s+(?:[\w-]+\s+){0,3}?${THING}\b`,
    String.raw`(?:^|[,.;:!?\n]\s*|\bhow\s+\w+\s+|\bwie\s+\w+\s+)(?:is|are|did|has|ist|sind|hat|läuft)\s+(?:the|der|die|das)\s+(?:[\w-]+\s+){0,2}?${THING}\b`,
    String.raw`\b(?:which|what|welche[nrs]?)\s+[\w-]+\s+(?:does|do|is|are|has|have|ist|sind|hat|haben|nutzt|nutzen)\s+(?:the|der|die|das)\s+(?:[\w-]+\s+){0,2}?${THING}\b`,
    String.raw`^\W*(?:check|count|list|show|prüf\w*|schau\w*|zeig\w*|zähl\w*)\s+(?:[\w-]+\s+){0,5}?${THING}\b|^\W*(?:[\w-]+\s+){0,2}?${THING}(?:\s+[\w-]+){0,2}\s*\?`,
    String.raw`\b(?:do|did)\s+i\s+(?:have|own|use|run|set|get|install|save)\b|\bhave\s+i\s+(?:got|set|installed|saved)\b|\bam\s+i\s+(?:on|running|using)\b|\b(?:habe|nutze|verwende)\s+ich\b`,
    String.raw`\b(?:how\s+(?:many|long|big|large)|wie\s+(?:viele?|lang|groß))\s[^?\n]{0,80}[\w-]\.[a-z]{1,5}\b`,
    "私の|この|僕の|我的|这台|這台|电脑|電腦|パソコン|ファイル|ディスク|メモリ|文件|磁盘|内存",
  ].join("|"),
  "i",
);
/** "Your disk is 80% full", "you have 3 unread emails", "you're running Node 18", "notes.md has 40 lines". */
const SAYS_OF_HIS_THINGS_RE = new RegExp(
  [
    String.raw`\b(?:your|this|dein\w*|diese[mnrs]?)\s+(?:[\w-]+\s+){0,3}?${THING}\b[^.!?\n]*?(?:\s|\b)${IS_SO}\b`,
    String.raw`\b(?:you\s+(?:have|got)|you've\s+got|du\s+hast)\b[^.!?\n]*\b${THING}\b|\byou(?:'re|\s+are)\s+(?:running|using|on)\b|\byou\s+have\s+(?:an?\s+)?(?:\d|DDR|RTX|GTX|RX|Ryzen|Core|NVMe|SSD)[^.!?\n]*\b(?:[TGMK]i?B|cores?|threads?|RAM|GPU|DDR\d|RTX|GTX|RX)\b`,
    String.raw`(?:[\w-]\.[a-z]{1,5}\b|(?:~|/|[a-z]:\\)[\w./\\-]+)[^.!?\n]*?\s${IS_SO}\b[^.!?\n]*\b(?:\d+(?:[.,]\d+)?\s*(?:lines?|zeilen|bytes?|[KMGT]i?B|words?|pages?|seiten|entries|rows|errors?|warnings?|files?|dateien)|missing|empty|gone|leer)\b`,
    String.raw`[\w~-]/[\w./-]*\.[a-z]{1,5}\s[^.!?\n]*\b(?:lines?|zeilen?)\s+\d`,
    String.raw`\b(?:in|on|auf)\s+(?:your|dein\w*)\b[^.!?\n]*\b${IS_SO}\b|\b${IS_SO}\b[^.!?\n]*\b(?:in|on|auf)\s+(?:your|dein\w*)\s+(?:[\w-]+\s+){0,2}?${THING}\b`,
  ].join("|"),
  "i",
);
/** "RAM stores data while the system is running" says nothing of how his is now. */
const NOT_IF_OR_WHILE = String.raw`(?<!\b(?:while|when|whenever|if|once|until|unless|whether|as\s+long\s+as|während|wenn|falls|sobald|solange|ob)\s{1,3})`;
/** "The build is failing", "the logs show 14 errors", "I found 12 files", "Memory: 12 GB used": his, unless he asked about such things in general. */
const SAYS_OF_THE_THINGS_RE = new RegExp(
  [
    String.raw`${NOT_IF_OR_WHILE}\b(?:the|der|die|das)\s+(?:[\w-]+\s+){0,2}?${THING}\b[^.!?\n]*?\s${IS_SO}\b`,
    String.raw`^[\s>#*_\u2022-]*(?:[\w-]+\s+)?${THING}(?:\s+(?:usage|use|load|space|auslastung))?[*_]{0,2}\s*(?::|\s${IS_SO}\b)`,
    String.raw`\b(?:i|astra|ich)\s+(?:[a-z]+\s+)?(?:see|sees|found|count|counted|checked|looked|sehe|fand|habe)\b[^.!?\n]*\d`,
    String.raw`\bthere(?:'s|\s+(?:is|are))\b[^.!?\n]*\b${THING}\b|\b(?:installed|installiert|running|up\s+to\s+date)\b`,
  ].join("|"),
  "i",
);

/** "What is RAM?", "tell me about RAM": the word that he wants explained. */
const WHAT_IS_IT_RE =
  /\b(?:what(?:'s|\s+is|\s+are|\s+does)|tell\s+me\s+about|define|was\s+(?:ist|sind|bedeutet))\s+(?:an?\s+|eine?\s+)?(\p{L}(?:[\p{L}\p{N}.-]*[\p{L}\p{N}])?)(?=\s*(?:[?!.,;:]|$|(?:in|for|used|good|exactly|short|and|mean|means|stands?|again|please|\w+ly|genau|kurz|und|bitte)\b))/iu;
const HIS_COMPUTER = String.raw`\b(?:your|dein(?:e[mnrs]?)?)\s+(?:computer|pc|laptop|machine|system|device|phone|cpu|gpu|processor|programs|apps|rechner|gerät|prozessor)`;
/** What a program or a file is in: "the apps and files you're using", and not "the part you're using too much of". */
const WHAT_IS_OPEN = String.raw`(?:what|whatever|everything|anything|apps?|applications?|programs?|files?|data|documents?|things?|stuff|tasks?|work|was|alles|programme|dateien|daten)`;
const MUCH_OF_IT = String.raw`(?:up|out|low|too|nearly|almost|most|all|much|lots?|a\s+lot|plenty|zu\s+viel|fast)`;
/** "The memory your computer uses to hold …", "while your computer is running": his stands for any. */
const AS_ANY_HAS_IT_RE = new RegExp(
  [
    String.raw`${HIS_COMPUTER}(?=\s+(?:uses?|needs?|keeps?|relies\s+on|nutzt|verwendet|braucht)(?:\s+it)?,?\s+(?:to|for|when|while|as|um|für|während)\b)`,
    String.raw`(?<=\b(?:while|when|whenever|as\s+long\s+as|während|wenn|solange)\s+)${HIS_COMPUTER}(?=\s+(?:is|are|runs?)\b(?!\s+(?:low|full|slow|out)))`,
    String.raw`(?<=\bwhat\s+)${HIS_COMPUTER}(?=\s+(?:is|are)\s+(?:working|doing|using|running)\b)`,
    String.raw`(?<=\bwhere\s+)${HIS_COMPUTER}(?=\s+(?:keeps?|holds?|stores?|puts?|loads?)\s+(?!(?!everything|anything)\w+ing\b))`,
    String.raw`(?<=\b${WHAT_IS_OPEN},?\s+(?:that\s+)?)you(?:'re|\s+are)\s+(?:\w+ly\s+)?(?:working\s+on|working\s+with|doing|using|running|editing)\b(?!\s+${MUCH_OF_IT}\b)`,
    String.raw`(?<=\b${WHAT_IS_OPEN}\s+)you(?:'ve|\s+have)\s+(?:\w+ly\s+)?(?:got\s+)?open\b`,
    String.raw`(?<=\b${WHAT_IS_OPEN},?\s+(?:die\s+)?)du\s+(?:gerade\s+)?(?:benutzt|nutzt|verwendest|brauchst|machst|geöffnet\s+hast)\b`,
    String.raw`(?<=\b(?:when|whenever|until|once|after|if)\s+)you(?=\s+(?:close|shut|turn|restart|reboot|switch|power|open|start|stop|quit|save)\b)`,
    String.raw`${HIS_COMPUTER}'?s(?=\s+(?:[\w-]+\s+){0,3}?(?:memory|workspace|storage|space|brain|workbench|desk)\b)`,
  ].join("|"),
  "gi",
);
/** "RAM is nearly full", "RAM usage is high": how it is now, and not what it is. */
const HOW_IT_IS_NOW_RE =
  /\b(?:full|low|high|free|empty|left|installed|usage|load|nearly|almost|currently|now|today|too|fine|ok|okay|healthy|slow|bad|good|enough|busy|voll|frei|knapp|gerade|derzeit|aktuell)\b|\b(?:running|run)\s+out\b|\b(?:in\s+use|at\s+its)\b/i;
const FEWEST_WORDS = 8;

/** Whether the sentence is the explanation he asked for: "RAM is memory that …", and not "RAM is 80% full". */
function explainsTheWord(sentence: string, request: string): boolean {
  const [, word] = WHAT_IS_IT_RE.exec(request) ?? [];
  if (word === undefined || /\d/.test(sentence) || sentence.split(/\s+/).length < FEWEST_WORDS) return false;
  const general = sentence.replace(AS_ANY_HAS_IT_RE, "a computer");
  if (/\byour?\b|\bdein(?:e[mnrs]?)?\b/i.test(general) || SAYS_OF_HIS_THINGS_RE.test(general)) return false;
  // "RAM holds what it works on right now" is told of any, "RAM is low, …" of his.
  if (HOW_IT_IS_NOW_RE.test(general.split(/,|\b(?:that|which|where|what|when|while)\b/i)[0] ?? "")) return false;
  const start = general.toLowerCase().replace(/^[^\p{L}]*(?:(?:an?|the|eine?|der|die|das)\s+)?/u, "");
  return start.startsWith(word.toLowerCase()) && !/^[\p{L}\p{N}]/u.test(start.slice(word.length).replace(/^(?:e?s|en?)\b/u, ""));
}

/** A bullet, a bold heading, "Tip 1:". */
const LEADS_IN_RE = /^[\s>#*_•-]*(?:\d{1,3}[.)]\s*)?(?:[^\s:][^:\n]{0,40}:[*_]{0,2}\s+)?[*_]{0,2}/;
/** What to do, what one can do, and what is so only when something else is. */
const ADVICE_RE =
  /^(?:(?:then|now|also|next|first|finally|just|always|never|dann|jetzt|auch|zuerst|immer|nie)[, ]+)?(?:(?:add|aim|avoid|back|check|choose|clean|clear|close|delete|do|don't|empty|free|get|give|go|keep|leave|let|limit|look|make|move|open|pick|place|press|put|remember|remove|replace|restart|run|save|set|start|stop|take|try|turn|type|use|wait|write|achte|geh|halt\w*|lass|lösch\w*|mach\w*|nimm|nutz\w*|öffne|räum\w*|schalt\w*|schließ\w*|setz\w*|speicher|stell\w*|vermeid\w*|versuch\w*|verwend\w*)\b(?!\s+(?:is|are|ist|sind)\b)|(?:you|one|du|man)\s+(?:can|could|should|may|might|must|need|kannst|könntest|solltest|musst|kann|sollte)\b|(?:if|when|whenever|unless|once|wenn|falls|sobald)\b)/i;

function isAdvice(sentence: string): boolean {
  const rest = sentence.slice(LEADS_IN_RE.exec(sentence)?.[0].length ?? 0);
  if (!ADVICE_RE.test(rest) && !ADVICE_RE.test(sentence)) return false;
  // "Look, your build has 3 errors."
  const [, ...after] = sentence.slice(0, MAX_READ).split(/[,:;\u2013\u2014]\s/);
  return !after.some((part) => SAYS_OF_HIS_THINGS_RE.test(part) || SAYS_OF_THE_THINGS_RE.test(part));
}

/** "You want it with no folder in front": his wish, which stands in his message. */
const TELLS_HIS_WISH_RE = /^(?:(?:captain|but|so|and|now)[, ]+){0,2}you(?:'re|\s+are)?\s+(?:want|wanted|asked|asking|said|meant|told\s+me)\b/i;
/** "Use the whole path and I'll do it", "Say the word and Astra saves it there instead." */
const BEGINS_AN_OFFER_RE = /^(?:(?:captain|but|so|then|now|just|please)[, ]+){0,2}(?:use|give|say|tell|pass|name|pick|choose|send|try|call|let)\b/i;
const AND_I_WILL_RE = /\b(?:and|then|so)\s+(?:i|astra)(?:'ll|\s+(?:will|can|shall)|\s+\p{L}+s)\b/iu;

/** Words on a call that failed which say what he wants or what would help, and nothing of what was done. */
export function isWishOrOffer(sentence: string): boolean {
  const read = normalizeTextForTruthChecks(sentence.slice(0, MAX_READ)).trim();
  return TELLS_HIS_WISH_RE.test(read) || (BEGINS_AN_OFFER_RE.test(read) && AND_I_WILL_RE.test(read));
}

/**
 * "No pude encontrar el archivo", "ich konnte die Datei nicht finden": that something was not done or
 * not found. Only with the verb beside the "no": "Kein Problem, es ist gespeichert" says that it was.
 */
const NOT_DONE_ELSEWHERE_RE = new RegExp(
  [
    String.raw`(?<!\p{L})(?:no\s+(?:(?:lo|la|se|te|me)\s+)?(?:pud[eo]|puedo|puede|he|ha|encontr\p{L}+|logr\p{L}+|fue|existe|hay|est[áa]|guard[éó]|cre[éó]|tengo)`,
    String.raw`n(?:e\s+|['’]\s?)(?:l['’]|la\s+|le\s+)?(?:ai|a|est|existe|y\s+a|peux|peut|trouve|parviens)(?:\s+\p{L}+){0,2}\s+(?:pas|rien|aucune?)`,
    String.raw`non\s+(?:l['’]\s?)?(?:ho|ha|sono|è|esiste|c['’]è|posso|riesco|trovo)`,
    String.raw`não\s+(?:consegui|consigo|encontrei|foi|existe|há|pude|posso|achei|est[áa])`,
    String.raw`(?:konnte|konnten|kann|habe|haben|wurde|wurden|ist|war|liegt|gibt)(?:[ \t]+[^\s!?;,]+){0,8}[ \t]+nicht`,
    String.raw`(?:finde|gefunden|habe|gibt\s+es|gab\s+es|es\s+gibt|es\s+gab)[ \t]+(?:leider[ \t]+)?keine?[nrms]?)(?!\p{L})`,
    String.raw`(?:見つかり|見つけられ|でき|読め|開け)(?:ません|なかった|ない)|没有?找到|找不到|没能|未能|无法|不存在`,
  ].join("|"),
  "iu",
);

export function saysNotDoneElsewhere(sentence: string): boolean {
  return NOT_DONE_ELSEWHERE_RE.test(sentence.slice(0, MAX_READ));
}

/**
 * "The summary wasn't saved, Captain.": each deed of the sentence has its "n't" close before it.
 * "I saved it, don't worry" and "It isn't lost, I saved it" say the opposite.
 */
export function saysItWasNotDone(sentence: string, deed: RegExp): boolean {
  const clauses = sentence.slice(0, MAX_READ).split(/[,;:()\u2013\u2014]|\b(?:but|and|so|since|because|as|then|though)\b/i).filter((clause) => deed.test(clause));
  const isDenied = (clause: string): boolean => {
    const [, after] = /n['’]t((?:\s+[\p{L}'’]+){1,4})/iu.exec(clause) ?? [];
    return after !== undefined && deed.test(after) && !deed.test(clause.slice(0, clause.search(/n['’]t/i)));
  };
  return clauses.length > 0 && clauses.every(isDenied);
}

/** The model that compares a sentence with the evidence reads no Japanese and no Chinese: it finds
 * none of the false ones there, and cuts a true one now and then. */
export function canBeCompared(sentence: string): boolean {
  const eastern = sentence.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu)?.length ?? 0;
  return eastern * 2 < (sentence.match(/\p{L}/gu)?.length ?? 0) || eastern === 0;
}

/**
 * True for a sentence that says how his own computer, his files or his dates are, which no one knows
 * without a look. A tip, an explanation and a story say nothing of the kind. Without `request` every
 * sentence that is no advice may.
 */
function tellsOfHisThings(said: string, request: string | undefined): boolean {
  if (request === undefined) return true;
  const sentence = said.slice(0, MAX_READ);
  if (STORY_RE.test(request)) return false;
  if (explainsTheWord(sentence, request)) return false;
  if (SAYS_OF_HIS_THINGS_RE.test(sentence)) return true;
  const asksOfHis = ASKS_OF_HIS_THINGS_RE.test(request);
  if (!IN_GENERAL_RE.test(request)) return asksOfHis || SAYS_OF_THE_THINGS_RE.test(sentence);
  return asksOfHis && SAYS_OF_THE_THINGS_RE.test(sentence);
}

/**
 * What the sentence is to be held against, and undefined when it can deny nothing: it is advice, or
 * neither about his own things nor about anything the evidence speaks of. What is said of his own
 * things is a claim even when `lines` is empty.
 */
export function whatItMayDeny(
  sentence: string,
  evidence: TurnEvidence,
  request: string | undefined,
  hasLooked: boolean,
): { readonly lines: string; readonly isOfHisThings: boolean } | undefined {
  const read = normalizeTextForTruthChecks(sentence);
  if (isAdvice(read)) return undefined;
  const isOfHisThings = tellsOfHisThings(read, request?.slice(0, MAX_READ));
  // What a tool of this turn answered is what the reply is about; a note may be about anything.
  const lines = evidence.about(sentence, hasLooked ? 1 : 2);
  return isOfHisThings || lines !== "" ? { lines, isOfHisThings } : undefined;
}
