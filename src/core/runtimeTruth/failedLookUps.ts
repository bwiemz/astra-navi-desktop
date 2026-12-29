import type { LanguageCode } from "../languages.ts";
import { writtenIn, type WrittenIn } from "../writtenIn.ts";
import { asksBack } from "../claims.ts";
import { TOOLS_DEF } from "../permissions/toolsAndSets.ts";
import { isDeclinedOrFailedToolResult, withoutConnectorHeader } from "../toolFailureWords.ts";
import type { TracedCall } from "../trace.ts";
import { straightApostrophes } from "./claimPatterns.ts";
import { endsAsQuestion } from "./clauseSplitter.ts";
import { GUARD_LINES } from "./receiptMatching.ts";
import { classifyVerifiableSentences } from "./sentenceClassifier.ts";
import { asksForAStory, contentWords } from "./turnEvidence.ts";

/**
 * A search or a page that was asked for and brought nothing: what she says then is from memory, and
 * he takes it for what the search found unless she says so.
 */

const LOOKS_UP: ReadonlySet<string> = new Set([TOOLS_DEF.webSearch, TOOLS_DEF.readWebPage, TOOLS_DEF.weather]);
/**
 * A connector that reads the web, by its name: `mcp:brave.brave_web_search`, `mcp:fetch.fetch`. One
 * that searches his own mail or issues is none: that nothing is there is then the answer itself.
 */
const ON_THE_WEB: ReadonlySet<string> = new Set([
  "web", "internet", "wikipedia", "duckduckgo", "tavily", "exa", "crawl", "firecrawl", "scrape", "browse", "navigate", "fetch",
]); // prettier-ignore

function isLookUp({ tool }: TracedCall): boolean {
  if (LOOKS_UP.has(tool)) return true;
  if (!tool.startsWith("mcp:")) return false;
  const words = tool.slice("mcp:".length).split(/[^A-Za-z]+|(?<=[a-z])(?=[A-Z])/);
  return words.some((word) => ON_THE_WEB.has(word.toLowerCase()));
}

const WITHHELD_RE = /^(?:\[QUARANTINED_DATA [^\]]*\]\s+Reading it did not work\b|Not searched\b)/;
const FOUND_NOTHING_RE =
  /^(?:no (?:[\w-]+ ){0,3}(?:results?|matches|pages?|hits|articles?|entries)\b|(?:0|zero) (?:results?|matches|hits)\b|nothing (?:was )?found\b|found (?:0|no|nothing)\b|\[\s*\]\s*$|\{[^{}[\]]{0,200}"(?:results|items|hits|data|organic)"\s*:\s*\[\s*\])/i;

/** What came of a call. An answer that may not be kept is empty, and was one. */
function broughtBy({ outcome, result }: TracedCall): "something" | "nothing" | "failed" {
  const answer = withoutConnectorHeader(result);
  if (outcome !== "done" || isDeclinedOrFailedToolResult(answer) || WITHHELD_RE.test(answer)) return "failed";
  return FOUND_NOTHING_RE.test(answer) ? "nothing" : "something";
}

const CANNOT = String.raw`(?:can't|cannot|can not|couldn't|could not|unable|not able|wasn't able|didn't|did not|haven't|have not|failed|no way|had (?:no luck|trouble|problems))`;
const LOOKING = String.raw`(?:look|search|check|verif|confirm|find|found|reach|access|connect|open|load|fetch|browse|google|pull|read|retrieve|get (?:to|through|online|any|the|a|hold))`;
const NOT_THERE = String.raw`(?:\b(?:down|offline|dropped|out of reach|unavailable|unreachable|blocked)|(?:\bnot|n't) (?:\w+ )?(?:available|possible|reachable|responding|answering|connected|loading|there|work\w*))\b`;
const WENT_WRONG = String.raw`(?:${NOT_THERE}|\b(?:fail\w*|error\w*|didn't|did not|wasn't|weren't|won't|tim(?:ed|ing) out|time-?outs?|empty|nothing|zero|broken|refus\w*|turn\w* (?:me|us|astra) away))`;
/** `\b` and `\w` as they are in "à", "échoué" and "falló" too. */
const withAccents = (source: string): string =>
  source
    .replaceAll("\\b", String.raw`(?:(?<=[\p{L}\p{N}])(?![\p{L}\p{N}])|(?<![\p{L}\p{N}])(?=[\p{L}\p{N}]))`)
    .replaceAll("\\w", String.raw`[\p{L}\p{N}]`);
const SAID_IN_ROMANCE_LANGUAGES: readonly string[] = [
  // French
  String.raw`\bde mémoire\b|\bà ma connaissance\b|\bd'après (?:ce que je sais|mes (?:souvenirs|connaissances))|\bsans (?:avoir (?:pu )?)?(?:vérifi|cherch|recherch|consult)\w*|\bnon vérifié\w*|\bhors ligne\b`,
  String.raw`(?:\bn(?:e |')|\bpas\b|\baucune?\b|\brien\b|\bimpossible\b|\béch(?:ec|ou\w*))[^.!?\n]{0,60}(?:\b(?:re)?cherch\w*|\bvérifi\w*|\btrouv\w*|\bconsult\w*|\baccéd\w*|\bjoindre\b|\bconnexion\b|\bconnect\w*|\binternet\b|\ben ligne\b|\brésultats?\b)|\b(?:recherche|connexion|internet|réseau|page|site)\b[^.!?\n]{0,50}(?:\bn(?:e |')[^.!?\n]{0,30}\b(?:pas|rien|aucun)|\béch(?:ec|ou\w*)|\bindisponible|\binjoignable|\berreur|\bcoupée?)`,
  // Spanish and Portuguese
  String.raw`\bde (?:memoria|memória|cabeça)\b|\b(?:que|hasta donde) (?:yo )?(?:sé|recuerdo)\b|\b(?:que|até onde) (?:eu )?(?:sei|lembro)\b|\bsin (?:haberlo )?(?:comprob|verific|busc|consult)\w*|\bsem (?:ter )?(?:verific|confirm|pesquis|consult)\w*|\bsin conexión\b|\bsem (?:conexão|internet|ligação)\b|\b(?:sin|não) verifica\w*`,
  String.raw`\b(?:no|não|ningún|ninguna|nenhum|nenhuma|nada|sin|sem|falló|falhou|error|erro)\b[^.!?\n]{0,60}\b(?:busc\w*|búsqueda|busca|pesquis\w*|consult\w*|encontr\w*|encontré|verific\w*|comprob\w*|confirmar|acced\w*|acess\w*|internet|conexión|conexão|conect\w*|en línea|online|resultados?)|\b(?:búsqueda|busca|pesquisa|conexión|conexão|internet|red|rede|página|sitio|site)\b[^.!?\n]{0,50}\b(?:no|não|falló|falhou|error|erro|caíd[ao]|indisponible|indisponível|fuera de servicio|fora do ar)\b`,
  // Italian
  String.raw`\ba memoria\b|\b(?:per quanto|da quel che|a quanto) (?:ne )?(?:so|ricordo)\b|\bsenza (?:aver(?:lo)? )?(?:verific|controll|cerc|consult)\w*|\bnon verificat\w*|\b(?:non|nessun[ao]?|niente|nulla|senza|fallit[ao]|errore)\b[^.!?\n]{0,60}\b(?:cerc\w*|ricerc\w*|trov\w*|verific\w*|controll\w*|consult\w*|acced\w*|raggiung\w*|internet|connession\w*|conness\w*|online|risultat\w*)|\b(?:ricerca|connessione|internet|rete|pagina|sito)\b[^.!?\n]{0,50}\b(?:non|fallit[ao]|errore|irraggiungibile|assente|giù)\b`,
];

/** Each looks at one sentence. */
const SAID_RES: readonly RegExp[] = [
  // From memory, not checked
  String.raw`(?<!\b(?:he|she|they)\b[^.!?\n]{0,60})\b(?:from|off|out of|by|on) (?:my |the top of my |her )?(?:own )?(?:general |training )?(?:memory|head|knowledge|recollection|training)\b|\b(?:my (?:\w+ )?|a (?:best |good )?)guess\b|\b(?:as far as|from what|if) (?:i|astra) (?:\w+ )?(?:know|recall|remember|learned)|\bif memory serves\b|\b(?:to|of) my knowledge\b|\bwithout (?:having )?(?:check|look|search|verif)\w*|\b(?:unverified|unchecked)\b|(?:\bnot|n't) (?:been |yet )?(?:checked|verified|confirmed|looked up)\b`,
  // She could not
  String.raw`(?:\b(?:i|i'm|we|astra)\b[^.!?\n]{0,40}|^\W*(?:(?:sorry|captain|unfortunately)\W+){0,2})\b(?:${CANNOT}|didn't manage to)\b[^.!?\n]{0,60}\b${LOOKING}`,
  String.raw`\b(?:i|we|astra)\b[^.!?\n]{0,20}\b(?:found|got|get) (?:nothing|no (?:results?|sources?|pages?|answers?))\b|\bno luck\b|\btried (?:to (?:look|search|check|find)|searching|looking|checking)\b|\b(?:i'm|i am|we're|astra is|astra's|currently|being) (?:\w+ )?offline\b`,
  // It did not work
  String.raw`\b(?:search(?:es|ing)?|look-?ups?|requests?|looking (?:it|that|this|them) up)\b[^.!?\n]{0,40}${WENT_WRONG}|\b(?:neither|none of|went wrong)\b[^.!?\n]{0,20}\b(?:search|look-?up)`,
  String.raw`\b(?:my|the) (?:\w+ )?(?:web|internet|network|connection|wi-?fi|search tools?|sources?)\b[^.!?\n]{0,25}${NOT_THERE}|(?:^\W*|\b(?:my|the) )(?:web|internet|net)(?:'s)?\b(?! (?:of|browser|page|site|server)s?\b)[^.!?\n]{0,15}(?:\bnot\b|n't\b|\b(?:refus|fail|stubborn))`,
  String.raw`\b(?:page|site|website|article|link)\b[^.!?\n]{0,30}\b(?:fail\w*|(?:didn|wouldn|won)'t (?:load|open|answer|respond)|(?:is|was|seems) down\b|unreachable|timed out)|\b(?:weather|search) (?:service|server|site|api)\b[^.!?\n]{0,30}${NOT_THERE}`,
  String.raw`\b(?:no|zero|without(?: an?| any| the)?|(?:don't|doesn't) have(?: an?| any)?) (?:\w+ )?(?:internet|web\b(?! (?:page|site|browser))|network|online|connection|search results?|results(?! (?:were|are|have|had) (?!found|returned|available)))|\bnothing (?:\w+ )?(?:came|turned) (?:up|back)\b|\blost (?:my |the )?(?:internet|web|network|connection)\b(?! (?:to|with|between|of)\b)|\bcame (?:up|back) (?:empty|with nothing|blank)\b|\bthere(?:'s| is| are| was| were) (?:nothing|no \w+) (?:\w+ )?(?:online|on the (?:web|internet)|about (?:it|that|this))\b`,
  // German
  String.raw`\baus dem (?:gedächtnis|kopf)\b|\b(?:soweit|soviel|so weit) (?:ich|astra) (?:\w+ )?(?:weiß|weiss)|\bmeines wissens\b|\bohne (?:(?:nachzu|es zu |das zu )?\w*(?:schauen|sehen|schlagen|prüfen|suchen)|internet|netz|verbindung)|\bungeprüft\b|\bnicht (?:geprüft|überprüft|nachgeschlagen|nachgeschaut|nachgesehen)\b`,
  String.raw`(?:\b(?:suchen?|suchanfragen?|websuchen?|nachschlagen|nachschauen|internet|netz|online|verbindung|seite|webseite)\b[^.!?\n]{0,60}(?:\bnicht\b|\bkein|fehlgeschlagen|gescheitert|erfolglos|fehler|\boffline\b|\bnichts\b)|(?:\bnicht\b|\bkeine?n?\b|\bnichts\b)[^.!?\n]{0,60}\b(?:suchen?|nach(?:schlagen|schauen|sehen|prüfen)|internet\w*|netz|online|verbindung|gefunden|finden|erreich\w*|(?:über)?prüfen))`,
  ...SAID_IN_ROMANCE_LANGUAGES.map(withAccents),
  // Japanese and Chinese
  String.raw`記憶|覚えている(?:範囲|限り)|知っている(?:範囲|限り)|知識(?:で|から|だけ|に)|調べ(?:られ|きれ|がつか|が付か|ることが(?:でき|出来))|(?:検索|ネット|接続|通信|調べもの)[^。！？\n]{0,20}(?:失敗|でき|出来|ない|ません|なかった|エラー|つながら|繋がら|オフライン|うまくいか)|見つ(?:から|かり|けられ)(?:な|ま)|確認(?:でき|が取れ|できて)(?:な|ま|て)|未確認|オフライン`,
  String.raw`(?:凭|憑|根据|根據|靠)(?:着|著)?(?:我的|自己的)?(?:记忆|記憶|印象|已有知识|知识|知識)|[记記][忆憶](?:中|里|裡)|据我所知|據我所知|(?:搜索|搜寻|搜尋|查询|查詢|查找|联网|聯網|网络|網路|網絡|检索|檢索|连接|連線)[^。！？\n]{0,14}(?:失败|失敗|出错|出錯|不了|不通|不上|没有|沒有|没能|沒能|无法|無法|未能|不可用|超时|超時|断)|(?<![他她它][^。！？\n]{0,10})(?:没|沒|未|无法|無法|没有|沒有|没能|沒能|未能|不能|没法|沒法)[^。！？\n]{0,8}(?:查|搜|找到|联网|聯網|上网|上網|核实|核實|确认|確認|验证|驗證)|(?:查|搜|找|连|連|联|聯)不[到上]|上不了|[查搜][^。！？\n]{0,8}(?:失败|失敗)|离线|離線`,
].map((source) => new RegExp(source, "iu"));

/** True when she says herself that nothing was looked up, that it failed, or that she tells it from memory. */
export function saysItWasNotLookedUp(reply: string): boolean {
  return straightApostrophes(reply)
    .split(/(?<=[.!?。！？])\s*|\n+/)
    .some((sentence) => SAID_RES.some((said) => said.test(sentence)));
}

const SMALL_TALK_RE =
  /^(?:\W*(?:ok(?:ay)?|sure(?: thing)?|al(?:l )?right|got it|understood|no (?:worries|problem)|of course|certainly|you're welcome|sorry|thanks|thank you|hm+|well|captain|klar|gern(?:e)?|alles klar|verstanden|了解(?:です|しました)?|わかりました|はい|キャプテン|好的?|明白|没问题|船长)(?![\p{L}\p{N}]))+\W*/iu;
const OFFERS_RE =
  /^(?:let me know|just (?:say|ask|tell|let)|tell me|feel free|if you(?:'d| would| want| need| like)|anything else|i(?:'ll| will| can)\b|let me\b|shall|want me|sag (?:mir )?|melde dich)/i;

/** What she tells him, sentence by sentence: no question, no offer and no small talk. */
function whatItStates(reply: string): string[] {
  return classifyVerifiableSentences(reply).flatMap(({ sentence, place }) => {
    if (place === "program") return [];
    const told = straightApostrophes(sentence).trim().replace(SMALL_TALK_RE, "");
    return !/[\p{L}\p{N}]/u.test(told) || endsAsQuestion(told) || OFFERS_RE.test(told) ? [] : [told];
  });
}

const READ_AT_THE_START = 12_000;
const READ_AT_THE_END = 4_000;

/** Where a very long reply says how she knows; every sentence of it would take too long to read. */
function atItsEnds(reply: string): string {
  return reply.length <= READ_AT_THE_START + READ_AT_THE_END
    ? reply
    : `${reply.slice(0, READ_AT_THE_START)}\n${reply.slice(-READ_AT_THE_END)}`;
}

/** A joke or an idea is as good from memory. */
const FOR_FUN_OR_IDEAS_RE =
  /\b(?:something (?:funny|nice|cute|interesting)|riddles?|puns?|memes?|fun facts?|inspiration|(?:gift|present|recipe|date|party|name|costume)s? (?:ideas?|for)|ideas? (?:for|to|what)|etwas (?:lustiges|schönes)|rätsel|geschenkideen?|idee(?:n)? für)\b|面白い|なぞなぞ|アイデア|搞笑|有趣的|谜语|礼物|主意/i;
const GREETS_RE =
  /^\W*(?:(?:good (?:morning|afternoon|evening|night)|hi|hello|hey|thanks|thank you|bye|guten (?:morgen|tag|abend)|gute nacht|hallo|danke|tschüss|astra|there|captain)\W*)+$|^[\p{P}\s]*(?:おはよう|こんにちは|こんばんは|おやすみ|ありがとう|你好|您好|早上好|晚上好|晚安|谢谢|再见)(?:ございます)?[\p{P}\s]*$/iu;

function asksForFacts(request: string): boolean {
  return !asksForAStory(request) && !FOR_FUN_OR_IDEAS_RE.test(request) && !GREETS_RE.test(request);
}

type NotLookedUp = (foundNothing: boolean, isFromMemory: boolean) => string;

/** Languages that she answers in when he writes them. */
const ALSO_SPOKEN: Readonly<Record<Exclude<WrittenIn, LanguageCode>, NotLookedUp>> = {
  de: (none, memory) =>
    `${none ? "Ich habe eben nichts dazu gefunden" : "Ich konnte das eben nicht nachschlagen"}${memory ? ", das ist also aus dem Gedächtnis" : ""}.`,
  fr: (none, memory) =>
    `${none ? "Je n'ai rien trouvé à ce sujet" : "Je n'ai pas pu vérifier en ligne"}${memory ? ", je réponds donc de mémoire" : ""}.`,
  es: (none, memory) =>
    `${none ? "No he encontrado nada sobre esto" : "No he podido buscarlo ahora"}${memory ? ", así que respondo de memoria" : ""}.`,
  it: (none, memory) =>
    `${none ? "Non ho trovato nulla su questo" : "Non sono riuscita a cercarlo adesso"}${memory ? ", quindi rispondo a memoria" : ""}.`,
  pt: (none, memory) =>
    `${none ? "Não encontrei nada sobre isso" : "Não consegui pesquisar isso agora"}${memory ? ", por isso respondo de memória" : ""}.`,
};

/** The sentence in the language she answered in, which need not be the one that is set. */
function noteIn(reply: string, set: LanguageCode): NotLookedUp {
  const language = writtenIn(reply, set) ?? "en";
  return language === "en" || language === "ja" || language === "zh" ? GUARD_LINES[language].notLookedUp : ALSO_SPOKEN[language];
}

/** What a call was made with, without the names of its fields. */
function askedFor(calls: readonly TracedCall[]): Set<string> {
  return contentWords(calls.map(({ input }) => input.replace(/"\w+":/g, " ")).join("\n"));
}

function shared(words: ReadonlySet<string>, others: ReadonlySet<string>): number {
  return [...words].filter((word) => others.has(word)).length;
}

/** True when she passes on what the look-up answered: "That address gives a 404." */
function passesItOn(reply: string, lookUps: readonly TracedCall[], lookedFor: ReadonlySet<string>): boolean {
  const answers = contentWords(lookUps.map(({ result }) => result).join("\n"));
  for (const word of lookedFor) answers.delete(word);
  return classifyVerifiableSentences(reply).some(({ sentence }) => shared(contentWords(sentence), answers) >= 2);
}

/**
 * The sentence for a reply that is silent about look-ups that all came to nothing, and null where
 * she says it herself, where one of them worked, or where the reply is about something else.
 */
export function noteOfFailedLookUp(
  calls: readonly TracedCall[],
  wholeReply: string,
  request: string,
  language: LanguageCode,
): string | null {
  const reply = atItsEnds(wholeReply);
  const lookUps = calls.filter(isLookUp);
  const brought = lookUps.map(broughtBy);
  if (brought.length === 0 || brought.includes("something")) return null;
  // It was his no, so he knows.
  if (lookUps.every(({ outcome }) => outcome === "declined")) return null;
  if (reply.trim() === "" || !asksForFacts(request) || saysItWasNotLookedUp(reply)) return null;

  const lookedFor = askedFor(lookUps);
  if (passesItOn(reply, lookUps, lookedFor)) return null;
  let stated = whatItStates(reply);
  if (stated.length === 0 && asksBack(reply)) return null;
  const others = calls.filter((call) => !isLookUp(call) && broughtBy(call) === "something");
  if (others.some(({ result }) => result === "")) return null;
  if (others.length > 0) {
    // The reply may be about those. It is about the look-up where it speaks more of that.
    const known = askedFor(others);
    for (const { result } of others) for (const word of contentWords(result)) known.add(word);
    stated = stated.filter((sentence) => {
      const words = contentWords(sentence);
      return shared(words, lookedFor) > shared(words, known);
    });
    if (stated.length === 0) return null;
  }
  // Nobody has today's weather in memory.
  const isFromMemory = stated.length > 0 && lookUps.some(({ tool }) => tool !== TOOLS_DEF.weather);
  return noteIn(reply, language)(brought.every((what) => what === "nothing"), isFromMemory);
}
