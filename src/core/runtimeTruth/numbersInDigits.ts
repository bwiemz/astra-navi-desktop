/**
 * "Forty-one people came" was held to contradict notes that say "41 people came", in every language
 * tried: the judge knows small numbers either way, and larger ones only when both texts write them
 * alike. So it reads both in digits.
 */

type Lexicon = ReadonlyMap<string, number>;

/** From here on the judge confuses them; below, "one" and "ein" are mostly no numbers at all. */
const LEAST = 13;
const MOST = 999;
/** The longest one of up to 999: "nine hundred and ninety-seven", "neuf cent quatre-vingt-dix-sept". */
const MOST_WORDS = 6;

const list = (words: string): string[] => words.split(" ");
/** What is written of `n` below 100 in a language that sets its tens and ones side by side. */
const belowHundred = (n: number, small: readonly string[], tens: readonly string[], joined: (ten: string, one: number) => string[]): string[] => {
  if (n < 20 && small[n] !== undefined) return [small[n]];
  const ten = tens[Math.floor(n / 10)] ?? "";
  return n % 10 === 0 ? [ten] : joined(ten, n % 10);
};

function english(n: number): string[] {
  const small = list("zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen");
  const tens = list("- - twenty thirty forty fifty sixty seventy eighty ninety");
  const rest = (m: number): string[] => belowHundred(m, small, tens, (ten, one) => [`${ten} ${small[one]}`]);
  if (n < 100) return rest(n);
  const hundreds = [`${small[Math.floor(n / 100)]} hundred`, ...(n < 200 ? ["a hundred"] : [])];
  return n % 100 === 0 ? hundreds : hundreds.flatMap((h) => rest(n % 100).flatMap((r) => [`${h} ${r}`, `${h} and ${r}`]));
}

function german(n: number): string[] {
  const small = list("null eins zwei drei vier fünf sechs sieben acht neun zehn elf zwölf dreizehn vierzehn fünfzehn sechzehn siebzehn achtzehn neunzehn");
  const tens = list("- - zwanzig dreißig vierzig fünfzig sechzig siebzig achtzig neunzig");
  const before = (one: number): string => (one === 1 ? "ein" : (small[one] ?? ""));
  const rest = (m: number): string[] => belowHundred(m, small, tens, (ten, one) => [`${before(one)}und${ten}`]);
  if (n < 100) return rest(n);
  const hundreds = [`${before(Math.floor(n / 100))}hundert`, ...(n < 200 ? ["hundert"] : [])];
  return n % 100 === 0 ? hundreds : hundreds.flatMap((h) => rest(n % 100).flatMap((r) => [`${h}${r}`, `${h}und${r}`]));
}

function french(n: number): string[] {
  const small = list("zéro un deux trois quatre cinq six sept huit neuf dix onze douze treize quatorze quinze seize");
  const tens = list("- - vingt trente quarante cinquante soixante");
  const rest = (m: number): string[] => {
    if (m <= 16) return m === 1 ? ["un", "une"] : [small[m] ?? ""];
    if (m < 20) return [`dix ${small[m - 10]}`];
    if (m === 80) return ["quatre vingts", "quatre vingt"];
    const [ten, over] = m >= 80 ? ["quatre vingt", m - 80] : m >= 60 ? ["soixante", m - 60] : [tens[Math.floor(m / 10)] ?? "", m % 10];
    if (over === 0) return [ten];
    const ones = rest(over);
    return ones.flatMap((one) => (m < 80 && (over === 1 || over === 11) ? [`${ten} et ${one}`, `${ten} ${one}`] : [`${ten} ${one}`]));
  };
  if (n < 100) return rest(n);
  const h = n < 200 ? "cent" : `${small[Math.floor(n / 100)]} cent`;
  return n % 100 === 0 ? [h, `${h}s`] : rest(n % 100).map((r) => `${h} ${r}`);
}

function spanish(n: number): string[] {
  const small = list("cero uno dos tres cuatro cinco seis siete ocho nueve diez once doce trece catorce quince dieciséis diecisiete dieciocho diecinueve");
  const tens = list("- - veinte treinta cuarenta cincuenta sesenta setenta ochenta noventa");
  const ones = (one: number): string[] => (one === 1 ? ["uno", "un", "una"] : [small[one] ?? ""]);
  const rest = (m: number): string[] => {
    if (m === 1) return ones(1);
    if (m > 20 && m < 30) return ones(m - 20).map((one) => `veinti${one}`);
    return belowHundred(m, small, tens, (ten, one) => ones(one).map((o) => `${ten} y ${o}`));
  };
  if (n < 100) return rest(n);
  const stem = list("- ciento doscient trescient cuatrocient quinient seiscient setecient ochocient novecient")[Math.floor(n / 100)] ?? "";
  const hundreds = n < 200 ? [n === 100 ? "cien" : stem] : [`${stem}os`, `${stem}as`];
  return n % 100 === 0 ? hundreds : hundreds.flatMap((h) => rest(n % 100).map((r) => `${h} ${r}`));
}

function italian(n: number): string[] {
  const small = list("zero uno due tre quattro cinque sei sette otto nove dieci undici dodici tredici quattordici quindici sedici diciassette diciotto diciannove");
  const tens = list("- - venti trenta quaranta cinquanta sessanta settanta ottanta novanta");
  const rest = (m: number): string[] =>
    belowHundred(m, small, tens, (ten, one) => [`${one === 1 || one === 8 ? ten.slice(0, -1) : ten}${small[one]}`]);
  if (n < 100) return rest(n);
  const h = n < 200 ? "cento" : `${small[Math.floor(n / 100)]}cento`;
  if (n % 100 === 0) return [h];
  return rest(n % 100).flatMap((r) => [`${h}${r}`, ...(r.startsWith("ott") ? [`${h.slice(0, -1)}${r}`] : [])]);
}

function portuguese(n: number): string[] {
  const small = list("zero um dois três quatro cinco seis sete oito nove dez onze doze treze catorze quinze dezesseis dezessete dezoito dezenove");
  const tens = list("- - vinte trinta quarenta cinquenta sessenta setenta oitenta noventa");
  const ones = (one: number): string[] => (one === 1 ? ["um", "uma"] : one === 2 ? ["dois", "duas"] : [small[one] ?? ""]);
  const elsewhere: Readonly<Record<number, string>> = { 14: "quatorze", 16: "dezasseis", 17: "dezassete", 19: "dezanove" };
  const rest = (m: number): string[] => [
    ...(m < 3 ? ones(m) : belowHundred(m, small, tens, (ten, one) => ones(one).map((o) => `${ten} e ${o}`))),
    ...(elsewhere[m] === undefined ? [] : [elsewhere[m]]),
  ];
  if (n < 100) return rest(n);
  const stem = list("- cento duzent trezent quatrocent quinhent seiscent setecent oitocent novecent")[Math.floor(n / 100)] ?? "";
  const hundreds = n < 200 ? [n === 100 ? "cem" : stem] : [`${stem}os`, `${stem}as`];
  return n % 100 === 0 ? hundreds : hundreds.flatMap((h) => rest(n % 100).map((r) => `${h} e ${r}`));
}

/** Without accents: "dreissig" beside "dreißig", "dieciseis" beside "dieciséis". */
function plain(word: string): string {
  return word.toLowerCase().replaceAll("ß", "ss").normalize("NFD").replace(/\p{M}/gu, "");
}

let known: { byWords: Lexicon; first: ReadonlySet<string> } | null = null;

function lexicon(): NonNullable<typeof known> {
  if (known) return known;
  const byWords = new Map<string, number>();
  for (let n = LEAST; n <= MOST; n += 1) {
    // A French "cent" is a coin in English, and nobody confuses a round hundred.
    if (n === 100) continue;
    for (const write of [english, german, french, spanish, italian, portuguese]) for (const said of write(n)) byWords.set(plain(said), n);
  }
  known = { byWords, first: new Set([...byWords.keys()].map((said) => said.split(" ")[0] ?? "")) };
  return known;
}

/** "Twenty-first", "quarante et unième": the number is only a part of the word. */
const ORDINAL_RE = /^(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth)$|ieme$/;

const HAN_DIGITS: Readonly<Record<string, number>> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
/** 四十一, 十五, 三百八十; not the 十分 of "very", nor 万一 or 千万. */
const HAN_NUMBER_RE = /(?<![一二两三四五六七八九十百千万零〇第])(?:([一二两三四五六七八九])百)?(?:零|([一二两三四五六七八九])?(十))?([一二三四五六七八九])?(?![一二两三四五六七八九十百千万零〇])/gu;

function hanInDigits(text: string): string {
  if (!/[十百]/.test(text)) return text;
  return text.replace(HAN_NUMBER_RE, (all: string, hundred?: string, ten?: string, hasTen?: string, one?: string) => {
    // 三百八 is 380 in speech, 308 to a parser: left as it is.
    if (all.length < 2 || (hundred !== undefined && hasTen === undefined && one !== undefined && !all.includes("零"))) return all;
    const value = (HAN_DIGITS[hundred ?? ""] ?? 0) * 100 + (hasTen === undefined ? 0 : (HAN_DIGITS[ten ?? ""] ?? 1) * 10) + (HAN_DIGITS[one ?? ""] ?? 0);
    return value >= LEAST ? String(value) : all;
  });
}

/** `text` with its numbers from 13 to 999 in digits where words write them. */
export function numbersInDigits(text: string): string {
  const { byWords, first } = lexicon();
  const words = [...text.matchAll(/\p{L}[\p{L}\p{M}]*/gu)].map((found) => ({ at: found.index, end: found.index + found[0].length, plain: plain(found[0]) }));
  let out = "";
  let from = 0;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    if (!word || !first.has(word.plain)) continue;
    let said = word.plain;
    let best: { end: number; value: number; next: number } | null = null;
    for (let next = i + 1; ; next += 1) {
      const value = byWords.get(said);
      const last = words[next - 1];
      if (value !== undefined && last) best = { end: last.end, value, next };
      const following = words[next];
      if (!following || !last || next - i >= MOST_WORDS || !/^(?:[ \u00a0]|[-\u2010\u2011])$/.test(text.slice(last.end, following.at))) break;
      said += ` ${following.plain}`;
    }
    if (!best) continue;
    const { end, value, next } = best;
    const joined = (at: number): string => words[at]?.plain ?? "";
    if (ORDINAL_RE.test(joined(next)) || (joined(next) === "et" && ORDINAL_RE.test(joined(next + 1)))) continue;
    out += text.slice(from, word.at) + String(value);
    from = end;
    i = next - 1;
  }
  return hanInDigits(out + text.slice(from));
}
