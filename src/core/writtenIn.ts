import type { LanguageCode } from "./languages.ts";

/** The languages told apart here: those she can be set to, and those she answers in when he writes them. */
export type WrittenIn = LanguageCode | "de" | "fr" | "es" | "it" | "pt";

/**
 * The small words that tell them apart, and what a short request begins with. Many belong to two of
 * them; the whole sentence decides.
 */
const SMALL_WORDS: readonly (readonly [Exclude<WrittenIn, "ja" | "zh">, ReadonlySet<string>])[] = (
  [
    [
      "en",
      `the and is a an of to in it that for you on with are was this be at your have has not i from me my what how can
      please do does did who where when why which about there they we he she will would could should if or but as by
      one some any tell show make give find look write read search open much many more than up out no yes am its s t
      m re ve ll all into then so just let help get set put file folder see say said time use two three new old
      come due per plus die hat sin bin son hay van tell mean means good does cost costs`,
    ],
    [
      "de",
      `der die das und ist nicht ein eine einen einem einer den dem des du ich sie mit für auf von zu im es auch wird sind
      hat dir mir mein meine meinen meinem meiner bitte was wie so will in an kannst welche welcher welches welchen oder aber wenn
      dann doch nur noch schon sehr hier wo wer wann warum viel viele wieviel mehr als bei aus nach über unter vor
      durch gegen ohne um zum zur vom beim ins kein keine keinen haben habe hast bin bist sein seine ihr ihre wir uns
      kann können soll muss möchte gib zeig zeige sag sage such suche schau schreib schreibe mach mache fasse fass
      nenne erkläre erklär erzähl erzähle lies öffne lösche steht gibt heißt zwei drei heute morgen gestern jetzt mal
      etwas alles diese dieser dieses diesen zusammen zehn stell stelle sätze sätzen danke guten kostet kosten sagt sagte sagen macht machen machte neue neuen neuer
      neues geht gibts kommt kommen wohnt arbeitet passiert bedeutet laut wieso weshalb wessen wem wen heißen datei dateien
      termin woche monat jahr uhr morgens abends eigentlich gerade immer nie jeder jede jedes welchem alle allen da klar geschrieben gesagt gemacht s`,
    ],
    [
      "fr",
      `le la les de des et est une un du pour pas dans que qui sur avec vous tu il elle ce sont au aux ne ton ta tes votre
      vos moi mon ma mes quel quelle quels quelles peux plaît en ou où je j qu y nous se sa ses leur mais donc si plus
      moins très bien comment combien pourquoi quand cherche donne dis écris résume montre trouve explique fais fait
      lis ouvre supprime être avoir suis deux trois demain hier maintenant cette cet ces par après avant peut tout
      tous toi ça quoi a dix mets allume éteins raconte phrases merci beaucoup dit disent disait coûte coûtent fait font va vont vient habite travaille signifie
      veut veux faut quelqu fichier réunion semaine année toujours jamais chaque ici là était lequel laquelle c' d' j' l' m' n' qu' s' t'`,
    ],
    [
      "es",
      `el la los las es y una un del de para por que con está están su en se lo al son tu tus más pero hay fue me mi mis
      cuál cuáles qué puedes favor cómo cuándo dónde quién cuánto cuánta cuántos cuántas tiene tienen tengo tienes haz
      hace hacen dame dime busca muéstrame escribe resume explica abre borra lee mejor dos tres muy también porque
      como cuando donde quien sin sobre entre hasta desde este esta esto estos yo él ella ya hoy mañana ayer ahora
      todo todos unos unas ser soy eres puede a no si sí diez pon enciende apaga luz frases cuéntame muchas muchos gracias
      cual cuales cuanto cuanta cuantos cuantas cuesta cuestan dice dicen dijo está estan esta va van viene vive trabaja significa
      necesito quiero archivo reunión semana año siempre nunca cada ahí allí`,
    ],
    [
      "it",
      `il lo la gli le è e una uno un del della dello dei delle di per che con si nel nella sono ha non più ma questo
      questa questi queste alla al mi mio mia miei qual quale quali puoi favore cosa chi dove quando perché quanto
      quanta quanti quante come sei hai ho fammi dimmi cerca mostrami scrivi riassumi spiega spiegami trova dammi apri
      cancella leggi due tre molto anche se o ed allo alle sul sulla dal dalla quello tutto tutti oggi domani ieri
      adesso io tu lui lei noi i in da a ad file frasi accendi spegni raccontami metti grazie l' d' c' un' costa costano dice dicono ha detto fa fanno va viene vive lavora significa voglio
      riunione settimana anno sempre mai ogni qui lì stai sta bene grazie mille`,
    ],
    [
      "pt",
      `o a os as é e uma um do da dos das de para que com em não no na nos nas são se mais mas foi você vocês ao me meu
      minha meus qual quais pode favor eu ele ela isso isto esse essa este esta muito também porque como quando onde
      quem quanto quanta quantos quantas tem têm tenho faça diga procure pesquise mostre escreva resuma explique abra
      apague leia dê dois duas três melhor hoje amanhã ontem agora tudo todos ou seu sua pelo pela já está estão ser dez acenda apague luz frases conte obrigado obrigada custa custam diz dizem disse faz fazem vai vem mora trabalha
      significa preciso quero arquivo reunião semana ano sempre nunca cada aqui ali tudo bem`,
    ],
  ] as const
).map(([language, words]) => [language, new Set(words.split(/\s+/))] as const);

/** "Des Moines", "Los Angeles", "La Paz", "Van Gogh". */
const PART_OF_A_NAME: ReadonlySet<string> = new Set(
  "der die das des den dem von zu la le les los las el de del di da do dos du santa san van il lo al que se va".split(" "),
);
const ENGLISH: ReadonlySet<string> = SMALL_WORDS.find(([language]) => language === "en")?.[1] ?? new Set();

/** Letters beside a to z. "Öffne Firefox" has one small word, and the Ö says the rest. */
const OWN_LETTERS: Readonly<Partial<Record<WrittenIn, RegExp>>> = {
  de: /^[äöüß]+$/u,
  fr: /^[àâçéèêëîïôùûœæ]+$/u,
  es: /^[áéíóúüñ]+$/u,
  it: /^[àèéìíòóù]+$/u,
  pt: /^[ãõáâàéêíóôúç]+$/u,
};
/** Whole words, and the "d'" of "d'habitants": the E and the E of "E2E" are none. */
const WORDS_RE = /(?<![\p{L}\p{N}_'])(?:(?:[cdjlmnst]|qu|un)'(?=\p{L})|\p{L}+(?![\p{L}\p{N}_]))|(?<=')\p{L}+(?![\p{L}\p{N}_])/gu;

/**
 * The language a text is written in, or null where too little of it tells. Kanji alone are Chinese or
 * Japanese: then the language she is set to decides. A few foreign words make no foreign sentence:
 * "who sang La Vie en Rose" is told apart from English by nothing, so nothing is said of it.
 */
export function writtenIn(text: string, set: LanguageCode): WrittenIn | null {
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return "ja";
  if (/\p{Script=Han}/u.test(text)) return set === "ja" ? "ja" : "zh";
  const start = text.slice(0, 4_000).normalize("NFC").toLowerCase().replaceAll("’", "'");
  const words = new Set(start.match(WORDS_RE) ?? []);
  const own = (start.match(/(?![a-z])\p{Script=Latin}/gu) ?? []).join("");
  const counts = SMALL_WORDS.map(([language, small]) => ({
    language,
    count: [...words].filter((word) => small.has(word)).length + (OWN_LETTERS[language]?.test(own) ? 1 : 0),
  }));
  const [best, next] = [...counts].sort((a, b) => b.count - a.count);
  if (!best || best.count < 2 || best.count === next?.count) return null;
  const english = counts.find(({ language }) => language === "en")?.count ?? 0;
  if (best.language === "en" || english === 0 || best.count - english > 1) return best.language;
  // "Was" is German as well as English: "Was sagt Bo?" has no word that is English only, and one
  // that is no part of a name, as the "des" of "weather in Des Moines" is.
  const hers = SMALL_WORDS.find(([language]) => language === best.language)?.[1];
  const known = [...words].filter((word) => hers?.has(word) || ENGLISH.has(word));
  return known.every((word) => hers?.has(word)) && known.some((word) => !ENGLISH.has(word) && !PART_OF_A_NAME.has(word))
    ? best.language
    : null;
}

const NAMES: Readonly<Record<WrittenIn, string>> = {
  en: "English",
  ja: "Japanese",
  zh: "Chinese",
  de: "German",
  fr: "French",
  es: "Spanish",
  it: "Italian",
  pt: "Portuguese",
};

const EASTERN = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}";
/** Text that he quotes or pastes is not what he says himself. */
const NOT_HIS_WORDS_RE = /```[\s\S]*?(?:```|$)|`[^`\n]*`|"[^"\n]*"|“[^”\n]*”|„[^“”\n]*[“”]|«[^»\n]*»|「[^」\n]*」|『[^』\n]*』|\(quoted\)[\s\S]*$/gu;
/** Addresses, paths and names of files are in no language. */
const ADDRESS_OR_FILE_RE = new RegExp(
  `(?:https?://|www\\.|~[\\\\/]|(?<![\\p{L}\\p{N}])(?:[A-Za-z]:)?[\\\\/])[^\\s，。、？！${EASTERN}]*|(?<![\\w.@-])[\\w-]+(?:[.@][\\w-]+)+`,
  "gu",
);
const EASTERN_LETTERS_RE = new RegExp(`[${EASTERN}]`, "gu");
/** He speaks of a language, so he may want the answer in another than his own. */
const SPEAKS_OF_A_LANGUAGE_RE =
  /(?<!\p{L})(?:translat|übersetz|tradu[cirz]|englis|anglais|inglés|ingles|inglês|deutsch|german|allemand|alemán|alemão|tedesc|french|französ|français|francés|francês|frances|spanis|español|espagnol|spagnol|espanhol|italian|italien|portug|japan|chines|chino|chinois|cinese|giappon|sprache|langue|language|idioma|lingua)|英語|英语|日本語|日语|中国語|中文|翻訳|翻译|ドイツ語|フランス語|德语|法语/iu;

export function speaksOfALanguage(text: string): boolean {
  return SPEAKS_OF_A_LANGUAGE_RE.test(text);
}

/**
 * The language he writes a message in, or null where too little of it tells. "What does 猫 mean?" is
 * English, and in "总结 ~/Documents/club.txt" the path is no English.
 */
export function languageOfMessage(message: string, set: LanguageCode): WrittenIn | null {
  const his = message.slice(0, 4_000).replace(NOT_HIS_WORDS_RE, " ").replace(ADDRESS_OR_FILE_RE, " ");
  const eastern = his.match(EASTERN_LETTERS_RE)?.length ?? 0;
  const latin = his.match(/\p{Script=Latin}/gu)?.length ?? 0;
  return writtenIn(eastern * 2 < latin ? his.replace(EASTERN_LETTERS_RE, " ") : his, set);
}

/**
 * What is said to her with a message in another language than English while English is only what she
 * is set to from the start. Her instructions say English, and after a look-up a small model follows
 * them although he asked in German. Set to Japanese or Chinese, she speaks that: he chose it.
 */
export function answerInHisLanguage(message: string, set: LanguageCode): string {
  if (set !== "en" || speaksOfALanguage(message)) return "";
  const language = languageOfMessage(message, set);
  return language === null || language === "en" ? "" : ` This message is in ${NAMES[language]}: answer in ${NAMES[language]}.`;
}
