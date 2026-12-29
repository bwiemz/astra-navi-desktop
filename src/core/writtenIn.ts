import type { LanguageCode } from "./languages.ts";

/** The languages told apart here: those she can be set to, and those she answers in when he writes them. */
export type WrittenIn = LanguageCode | "de" | "fr" | "es" | "it" | "pt";

/** The small words that tell them apart. Many belong to two of them; the whole sentence decides. */
const SMALL_WORDS: readonly (readonly [Exclude<WrittenIn, "ja" | "zh">, ReadonlySet<string>])[] = (
  [
    ["en", "the and is a an of to in it that for you on with are was this be at your have has not i from me my what how can please do"],
    ["de", "der die das und ist nicht ein eine einen den dem du ich sie mit für auf von zu im es auch wird sind hat dir mir mein bitte was wie kannst"],
    ["fr", "le la les des et est une un du pour pas dans que qui sur avec vous tu il elle ce sont au aux ne ton votre moi mon quel quelle peux plaît"],
    ["es", "el la los las es y una un del para por que con está su en se lo al son tu más pero hay fue me mi cuál qué puedes favor"],
    ["it", "il lo la gli le è e una un del della per che con di si nel sono ha non più ma questo dei alla mi mio qual puoi favore"],
    ["pt", "o a os as é e uma um do da para que com não em no na são se mais mas foi você dos das ao me meu qual pode favor"],
  ] as const
).map(([language, words]) => [language, new Set(words.split(" "))] as const);

/**
 * The language a text is written in, or null where too little of it tells. Kanji alone are Chinese or
 * Japanese: then the language she is set to decides.
 */
export function writtenIn(text: string, set: LanguageCode): WrittenIn | null {
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return "ja";
  if (/\p{Script=Han}/u.test(text)) return set === "ja" ? "ja" : "zh";
  const words = text.slice(0, 4_000).toLowerCase().match(/\p{L}+/gu) ?? [];
  let best: { language: WrittenIn | null; count: number } = { language: null, count: 1 };
  for (const [language, small] of SMALL_WORDS) {
    const count = words.filter((word) => small.has(word)).length;
    if (count > best.count) best = { language, count };
  }
  return best.language;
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

/** Text that he quotes, pastes or names is not what he says himself. */
const NOT_HIS_WORDS_RE = /```[\s\S]*?(?:```|$)|`[^`\n]*`|"[^"\n]*"|“[^”\n]*”|„[^“”\n]*[“”]|«[^»\n]*»|「[^」\n]*」|『[^』\n]*』|\(quoted\)[\s\S]*$/gu;
/** He speaks of a language, so he may want the answer in another than his own. */
const SPEAKS_OF_A_LANGUAGE_RE =
  /(?<!\p{L})(?:translat|übersetz|tradu[cirz]|englis|anglais|inglés|ingles|inglês|deutsch|german|allemand|alemán|alemão|tedesc|french|französ|français|francés|francês|frances|spanis|español|espagnol|spagnol|espanhol|italian|italien|portug|japan|chines|chino|chinois|cinese|giappon|sprache|langue|language|idioma|lingua)|英語|英语|日本語|日语|中国語|中文|翻訳|翻译|ドイツ語|フランス語|德语|法语/iu;

/**
 * What is said to her with a message in another language than English while English is only what she
 * is set to from the start. Her instructions say English, and after a look-up a small model follows
 * them although he asked in German. Set to Japanese or Chinese, she speaks that: he chose it.
 */
export function answerInHisLanguage(message: string, set: LanguageCode): string {
  if (set !== "en" || SPEAKS_OF_A_LANGUAGE_RE.test(message)) return "";
  const his = message.slice(0, 4_000).replace(NOT_HIS_WORDS_RE, " ");
  const eastern = his.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu)?.length ?? 0;
  const latin = his.match(/\p{Script=Latin}/gu)?.length ?? 0;
  // "What does 猫 mean?" is an English question.
  if (eastern > 0 && eastern * 2 < latin) return "";
  const language = writtenIn(his, set);
  return language === null || language === "en" ? "" : ` This message is in ${NAMES[language]}: answer in ${NAMES[language]}.`;
}
